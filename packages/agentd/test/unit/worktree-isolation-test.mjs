import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const {
  absorbThreadWorktree,
  diffThreadWorktree,
  discardThreadWorktree,
  finishThreadIsolationTurn,
  getThreadView,
  prepareThreadExecution,
  removeThread,
  resetThreadContext,
  resetThreadsForTest,
  resolveThread,
  sweepIdle,
} = await import('../../core/threads/index.mjs');
const { getAgent, injectionFor } = await import('../../core/pool/index.mjs');
const { formatIsoTurnLine, formatThreadAbsorb, formatThreadDiff } = await import('../../cli/format.mjs');
const { runOps } = await import('../../daemon/ops/run.mjs');
const { threadOps } = await import('../../daemon/ops/threads.mjs');
const { check } = await import('../lib/scheduler.mjs');
const { rejectsMatch, withTmp } = await import('../lib/helpers.mjs');

console.log('\n=== worktree isolation (Phase 1) ===\n');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Bot',
  GIT_AUTHOR_EMAIL: 'test@local',
  GIT_COMMITTER_NAME: 'Test Bot',
  GIT_COMMITTER_EMAIL: 'test@local',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

const readNorm = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', windowsHide: true }).trim();
}

function initRepo(dir, files = {}) {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function writeFakeAcp(file, logFile) {
  writeFileSync(
    file,
    `import { appendFileSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';
let cwd = process.cwd();
let heldFd = null;
const log = (rec) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(rec) + '\\n', 'utf8');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-wt', version: '1.0' } } });
    return;
  }
  if (m.method === 'session/new') {
    cwd = m.params?.cwd || cwd;
    log({ op: 'new', cwd, envWorktree: process.env.HARNESS_BUS_WORKTREE || null });
    out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-WT-FIXED-1' } });
    return;
  }
  if (m.method === 'session/resume') {
    cwd = m.params?.cwd || cwd;
    log({ op: 'resume', sessionId: m.params?.sessionId, cwd, envWorktree: process.env.HARNESS_BUS_WORKTREE || null });
    out({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params?.sessionId } });
    return;
  }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt ?? []).map((p) => p.text ?? '').join('');
    log({ op: 'prompt', cwd, text });
    if (text.includes('FAIL_EMPTY')) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'simulated failure without edits' } });
      return;
    }
    if (text.includes('FAIL_AFTER_EDIT')) {
      writeFileSync(join(cwd, 'partial.txt'), 'kept on fail\\n', 'utf8');
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'simulated failure after edits' } });
      return;
    }
    if (text.includes('HOLD_HANDLE')) {
      const lockFile = join(cwd, 'held.lock');
      writeFileSync(lockFile, 'busy\\n', 'utf8');
      heldFd = openSync(lockFile, 'r+');
      if (heldFd < 0) throw new Error('fd');
    }
    if (text.includes('WRITE_ROUND_1')) {
      writeFileSync(join(cwd, 'feature.txt'), 'round-1\\n', 'utf8');
    }
    if (text.includes('WRITE_ROUND_2')) {
      writeFileSync(join(cwd, 'feature.txt'), 'round-2\\n', 'utf8');
    }
    out({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DONE:' + cwd } } },
    });
    out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
});`,
    'utf8',
  );
}

function patchFakeLaunch(key, fakeAcp) {
  const a = getAgent(key);
  a.spec = {
    ...a.spec,
    launch: () => ({ cmd: process.execPath, args: [fakeAcp], env: {}, missing: [] }),
    driver: {
      ...a.spec.driver,
      rules: () => ({ args: [], env: {}, meta: null, prefix: false }),
      spawnEnv: () => ({}),
    },
  };
  a.resetRulesChannel?.();
}

const rOps = runOps({});
const tOps = threadOps({});

// 1. Base snapshot completeness + net diff precision + ignored config dual-condition copy
await withTmp('wt-snap-', async (tmp) => {
  const repo = join(tmp, 'repo');
  const outside = join(tmp, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.env'), 'OUTSIDE=1\n', 'utf8');

  const headBefore = initRepo(repo, {
    '.gitignore': '.env\n.env.*\nconfig/local.json\nnode_modules/\ndist/\nignored-only.txt\nescape.env\n',
    '.worktreeinclude': '.env\n.env.*\nconfig/local.json\nnode_modules/\ndist/\nescape.env\nREADME.md\n',
    'README.md': 'base readme\n',
    'tracked.txt': 'line-1\nline-2\nline-3\n',
    'staged.txt': 'staged-v1\n',
  });

  // (b) staged edit + staged brand-new file
  writeFileSync(join(repo, 'staged.txt'), 'staged-v2\n', 'utf8');
  writeFileSync(join(repo, 'staged-new.txt'), 'brand-new-staged\n', 'utf8');
  git(repo, ['add', 'staged.txt', 'staged-new.txt']);
  // (c) unstaged edit
  writeFileSync(join(repo, 'tracked.txt'), 'line-1-dirty\nline-2\nline-3\n', 'utf8');
  // (d) untracked non-ignored source file
  writeFileSync(join(repo, 'untracked-src.txt'), 'fresh-untracked\n', 'utf8');
  // (e) ignored files (matching vs non-matching + blacklisted dirs + escaping symlink)
  writeFileSync(join(repo, '.env'), 'SECRET_LOCAL=1\n', 'utf8');
  writeFileSync(join(repo, '.env.local'), 'LOCAL_PORT=3000\n', 'utf8');
  mkdirSync(join(repo, 'config'), { recursive: true });
  writeFileSync(join(repo, 'config', 'local.json'), '{"debug":true}\n', 'utf8');
  writeFileSync(join(repo, 'ignored-only.txt'), 'should-not-copy\n', 'utf8');
  mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports=1\n', 'utf8');
  mkdirSync(join(repo, 'dist'), { recursive: true });
  writeFileSync(join(repo, 'dist', 'bundle.js'), 'bundle\n', 'utf8');
  try {
    symlinkSync(join(outside, 'secret.env'), join(repo, 'escape.env'), 'file');
  } catch {
    // Windows without Developer Mode may forbid file symlinks; junction/dir symlink tested in security-audit-test.
  }
  // (f) oversized (>5MB) untracked non-ignored file
  writeFileSync(join(repo, 'huge.bin'), Buffer.alloc(5 * 1024 * 1024 + 64, 65));

  const res = await resolveThread({ cwd: repo, topic: 'snap-check', role: 'coder' });
  const prep = await prepareThreadExecution(res.key);
  const slot = prep.cwd;

  const headAfter = git(repo, ['rev-parse', 'HEAD']);
  const stagedAfter = git(repo, ['diff', '--cached', '--name-only']);

  check(
    'Base snapshot captures HEAD, staged edits/new files, unstaged edits, and untracked non-ignored files while excluding ignored & >5MB files without mutating main repo',
    prep.isolated === true &&
      headAfter === headBefore &&
      stagedAfter.includes('staged.txt') &&
      stagedAfter.includes('staged-new.txt') &&
      readNorm(join(slot, 'staged.txt')) === 'staged-v2\n' &&
      readNorm(join(slot, 'staged-new.txt')) === 'brand-new-staged\n' &&
      readNorm(join(slot, 'tracked.txt')) === 'line-1-dirty\nline-2\nline-3\n' &&
      readNorm(join(slot, 'untracked-src.txt')) === 'fresh-untracked\n' &&
      !existsSync(join(slot, 'ignored-only.txt')) &&
      !existsSync(join(slot, 'huge.bin')) &&
      prep.warnings.some((w) => w.includes('huge.bin')),
    JSON.stringify({ slot, warnings: prep.warnings, stagedAfter }),
  );

  check(
    'Ignored small config dual-condition copy copies .env/.env.local/config/local.json, hard-blocks node_modules/dist, blocks escaping symlink, and keeps non-matched ignored files out',
    readFileSync(join(slot, '.env'), 'utf8') === 'SECRET_LOCAL=1\n' &&
      readFileSync(join(slot, '.env.local'), 'utf8') === 'LOCAL_PORT=3000\n' &&
      readFileSync(join(slot, 'config', 'local.json'), 'utf8') === '{"debug":true}\n' &&
      !existsSync(join(slot, 'node_modules')) &&
      !existsSync(join(slot, 'dist')) &&
      !existsSync(join(slot, 'escape.env')) &&
      !existsSync(join(slot, 'ignored-only.txt')),
    JSON.stringify(prep.copiedConfigs),
  );

  // Net diff precision: room modifies ONLY delta.txt + package.json; pre-existing dirty D (tracked.txt / staged.txt / untracked-src.txt) MUST NOT appear!
  writeFileSync(join(slot, 'delta.txt'), 'subagent-only\n', 'utf8');
  writeFileSync(join(slot, 'package.json'), '{"name":"demo","dependencies":{"zod":"^3.0.0"}}\n', 'utf8');
  const diff = await diffThreadWorktree(res.key);
  const diffPaths = diff.files.map((f) => f.path).sort();
  check(
    'Net diff extracts ONLY subagent delta (excluding pre-existing main dirty edits & copied .env) and flags dependency manifest touches',
    diff.hasChanges === true &&
      diffPaths.join(',') === 'delta.txt,package.json' &&
      diff.dependencyManifests.includes('package.json') &&
      Boolean(diff.dependencyNotice),
    JSON.stringify({ diffPaths, dep: diff.dependencyManifests }),
  );

  // Clean baseline ref (--base HEAD) excludes main repo dirty changes
  const cleanRes = await resolveThread({ cwd: repo, topic: 'clean-head', role: 'coder', baseRef: 'HEAD' });
  const cleanPrep = await prepareThreadExecution(cleanRes.key, { baseRef: 'HEAD' });
  check(
    '--base HEAD starts isolated room from clean HEAD without main repo uncommitted edits',
    readNorm(join(cleanPrep.cwd, 'tracked.txt')) === 'line-1\nline-2\nline-3\n' &&
      !existsSync(join(cleanPrep.cwd, 'untracked-src.txt')),
  );

  await discardThreadWorktree(res.key);
  await discardThreadWorktree(cleanRes.key);
  await removeThread(res.key);
  await removeThread(cleanRes.key);
});

// 2. Seamless 3-way absorb (single add/mod/del/rename + dual concurrent non-conflicting rooms + conflict Flow A + rollback)
await withTmp('wt-absorb-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initRepo(repo, {
    'shared.txt': 'top\nmiddle-1\nmiddle-2\nmiddle-3\nmiddle-4\nbottom\n',
    'obsolete.txt': 'remove me\n',
    'oldname.txt': 'rename content line 1\nrename content line 2\n',
    'conflict.txt': 'alpha\nbeta\ngamma\n',
  });
  // Uncommitted local work on main
  writeFileSync(join(repo, 'local-wip.txt'), 'user wip\n', 'utf8');

  // Dual concurrent rooms
  const r1 = await resolveThread({ cwd: repo, topic: 'worker-1', role: 'coder' });
  const r2 = await resolveThread({ cwd: repo, topic: 'worker-2', role: 'coder' });
  const [p1, p2] = await Promise.all([prepareThreadExecution(r1.key), prepareThreadExecution(r2.key)]);

  // Room 1 edits top of shared.txt, adds a.txt, deletes obsolete.txt, renames oldname.txt -> newname.txt
  writeFileSync(join(p1.cwd, 'shared.txt'), 'TOP-BY-R1\nmiddle-1\nmiddle-2\nmiddle-3\nmiddle-4\nbottom\n', 'utf8');
  writeFileSync(join(p1.cwd, 'added-by-r1.txt'), 'hello r1\n', 'utf8');
  unlinkSync(join(p1.cwd, 'obsolete.txt'));
  unlinkSync(join(p1.cwd, 'oldname.txt'));
  writeFileSync(join(p1.cwd, 'newname.txt'), 'rename content line 1\nrename content line 2\n', 'utf8');

  // Room 2 edits bottom of shared.txt and adds b.txt
  writeFileSync(join(p2.cwd, 'shared.txt'), 'top\nmiddle-1\nmiddle-2\nmiddle-3\nmiddle-4\nBOTTOM-BY-R2\n', 'utf8');
  writeFileSync(join(p2.cwd, 'added-by-r2.txt'), 'hello r2\n', 'utf8');

  const abs1 = await absorbThreadWorktree(r1.key);
  const abs2 = await absorbThreadWorktree(r2.key);
  const refsLeft = git(repo, ['for-each-ref', 'refs/harness-bus']);

  check(
    'Sequential 3-way absorb merges two concurrent rooms cleanly (add/modify/delete/rename + same-file non-overlapping hunks), preserves user WIP, tears down both rooms, and leaves zero internal refs',
    abs1.absorbed === true &&
      abs1.tornDown === true &&
      abs2.absorbed === true &&
      abs2.tornDown === true &&
      !existsSync(p1.cwd) &&
      !existsSync(p2.cwd) &&
      refsLeft === '' &&
      readNorm(join(repo, 'shared.txt')) === 'TOP-BY-R1\nmiddle-1\nmiddle-2\nmiddle-3\nmiddle-4\nBOTTOM-BY-R2\n' &&
      readNorm(join(repo, 'added-by-r1.txt')) === 'hello r1\n' &&
      readNorm(join(repo, 'added-by-r2.txt')) === 'hello r2\n' &&
      !existsSync(join(repo, 'obsolete.txt')) &&
      !existsSync(join(repo, 'oldname.txt')) &&
      readNorm(join(repo, 'newname.txt')).includes('rename content') &&
      readNorm(join(repo, 'local-wip.txt')) === 'user wip\n',
    JSON.stringify({ abs1, abs2, refsLeft }),
  );

  // Flow A conflict: main and room edit the exact same line
  const rConf = await resolveThread({ cwd: repo, topic: 'worker-conflict', role: 'coder' });
  const pConf = await prepareThreadExecution(rConf.key);
  writeFileSync(join(repo, 'conflict.txt'), 'alpha\nBETA-MAIN\ngamma\n', 'utf8');
  writeFileSync(join(pConf.cwd, 'conflict.txt'), 'alpha\nBETA-ROOM\ngamma\n', 'utf8');

  const confRes = await absorbThreadWorktree(rConf.key);
  const confText = readFileSync(join(repo, 'conflict.txt'), 'utf8');
  const confView = getThreadView(rConf.key);
  check(
    'Flow A conflict writes conflict markers into main repo without silently overwriting main edits, marks room conflicted, and leaves room cleanable via discard',
    confRes.conflicted === true &&
      confRes.absorbed === false &&
      confRes.conflicts.includes('conflict.txt') &&
      confText.includes('<<<<<<<') &&
      confText.includes('BETA-MAIN') &&
      confText.includes('BETA-ROOM') &&
      confView.isolation?.state === 'conflicted' &&
      existsSync(pConf.cwd),
    JSON.stringify({ confRes, confText }),
  );
  await discardThreadWorktree(rConf.key);
  check('discard cleans handed-off conflicted room cleanly', !existsSync(pConf.cwd));

  // Rollback protection on simulated mid-write failure
  writeFileSync(join(repo, 'conflict.txt'), 'alpha\nBETA-ORIGINAL\ngamma\n', 'utf8');
  const rRoll = await resolveThread({ cwd: repo, topic: 'worker-rollback', role: 'coder' });
  const pRoll = await prepareThreadExecution(rRoll.key);
  writeFileSync(join(pRoll.cwd, 'conflict.txt'), 'alpha\nBETA-NEW\ngamma\n', 'utf8');
  writeFileSync(join(pRoll.cwd, 'should-rollback.txt'), 'temp\n', 'utf8');

  const rollbackThrew = await rejectsMatch(
    () =>
      absorbThreadWorktree(rRoll.key, {
        beforeWriteHook: () => {
          // Simulate partial corruption right before crash
          writeFileSync(join(repo, 'conflict.txt'), 'CORRUPTED\n', 'utf8');
          writeFileSync(join(repo, 'should-rollback.txt'), 'PARTIAL\n', 'utf8');
          throw new Error('simulated mid-write disk error');
        },
      }),
    /simulated mid-write disk error/,
  );
  const rollbackRefs = git(repo, ['for-each-ref', 'refs/harness-bus/rollback']);
  check(
    'Mid-write absorb failure atomically rolls back main repo working tree and deletes temporary rollback ref',
    rollbackThrew &&
      readNorm(join(repo, 'conflict.txt')) === 'alpha\nBETA-ORIGINAL\ngamma\n' &&
      !existsSync(join(repo, 'should-rollback.txt')) &&
      rollbackRefs === '',
    JSON.stringify({ rollbackThrew, content: readFileSync(join(repo, 'conflict.txt'), 'utf8'), rollbackRefs }),
  );

  await discardThreadWorktree(rRoll.key);
  for (const k of [r1.key, r2.key, rConf.key, rRoll.key]) await removeThread(k);
});

// 3. Long-term session continuity, same-path lazy rebuild, rework, Accidents #1 & #2, Windows handle teardown
await withTmp('wt-lifecycle-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initRepo(repo, { 'app.txt': 'v1\n' });
  const fakeAcp = join(tmp, 'fake-acp.mjs');
  const acpLog = join(tmp, 'acp-log.jsonl');
  writeFakeAcp(fakeAcp, acpLog);

  const r = await resolveThread({ cwd: repo, topic: 'long-session', role: 'coder' });
  patchFakeLaunch(r.key, fakeAcp);

  // Round 1: creates room, modifies feature.txt, leaves pending_review
  const turn1 = await rOps.run({ thread: r.key, prompt: 'WRITE_ROUND_1', caller: 'user' });
  const slotPath = getThreadView(r.key).isolation.slotPath;
  const base1 = getThreadView(r.key).isolation.baseCommit;

  // Rework before absorb: reuses EXACT same room & baseCommit
  const turn1b = await rOps.run({ thread: r.key, prompt: 'WRITE_ROUND_2', caller: 'user' });
  const base1b = getThreadView(r.key).isolation.baseCommit;
  check(
    'Rework before absorb reuses same room & baseCommit without resetting snapshot',
    turn1.isolation?.state === 'pending_review' &&
      turn1b.isolation?.state === 'pending_review' &&
      base1 === base1b &&
      readFileSync(join(slotPath, 'feature.txt'), 'utf8') === 'round-2\n',
    JSON.stringify({ base1, base1b }),
  );

  // Accident #2: reset & new baseRef blocked while room has unabsorbed net changes
  const resetBlocked = await rejectsMatch(() => resetThreadContext(r.key), /仍有未收编的净改动/);
  const runResetBlocked = await rejectsMatch(() => rOps.run({ thread: r.key, prompt: 'fresh', reset: true, caller: 'user' }), /仍有未收编的净改动/);
  const baseSwitchBlocked = await rejectsMatch(() => prepareThreadExecution(r.key, { baseRef: 'HEAD' }), /仍有未收编的净改动/);
  check(
    'Accident #2: reset, run --reset, and switching baseRef are blocked while isolated room has unabsorbed net changes',
    resetBlocked && runResetBlocked && baseSwitchBlocked,
  );

  // Absorb tears down room; modify main repo; Round 2 rebuilds at EXACT SAME slotPath and resumes sessionId!
  const abs = await tOps['thread.absorb']({ thread: r.key });
  const goneAfterAbsorb = !existsSync(slotPath);
  writeFileSync(join(repo, 'app.txt'), 'v2-from-main\n', 'utf8');

  const turn2 = await rOps.run({ thread: r.key, prompt: 'FOLLOW_UP_AFTER_ABSORB', caller: 'user' });
  const logs = readFileSync(acpLog, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  const resumeEv = logs.find((e) => e.op === 'resume');
  const round2Prompt = logs.find((e) => e.op === 'prompt' && e.text.includes('FOLLOW_UP_AFTER_ABSORB'));
  check(
    'After absorb + teardown, waking the same session rebuilds at the EXACT SAME slotPath with latest main code, resumes sessionId cleanly, and prepends refresh notice',
    abs.absorbed === true &&
      goneAfterAbsorb &&
      existsSync(slotPath) &&
      readNorm(join(slotPath, 'app.txt')) === 'v2-from-main\n' &&
      resumeEv?.sessionId === 'S-WT-FIXED-1' &&
      resumeEv?.cwd === slotPath &&
      Boolean(round2Prompt?.text?.includes('隔离工作树已按主目录最新代码原地重建')) &&
      turn2.sessionId === 'S-WT-FIXED-1',
    JSON.stringify({ goneAfterAbsorb, resumeEv, slotPath }),
  );

  // Teardown while child process holds open file handle in worktree (Windows EBUSY defense)
  await rOps.run({ thread: r.key, prompt: 'HOLD_HANDLE', caller: 'user' });
  const discRes = await discardThreadWorktree(r.key, { force: true });
  const wtList = git(repo, ['worktree', 'list', '--porcelain']);
  check(
    '4-step teardown kills child holding open handle in worktree and cleanly removes slot with zero prunable residue',
    discRes.tornDown === true && !existsSync(slotPath) && !wtList.includes('prunable'),
    JSON.stringify({ discRes, wtList }),
  );

  // Accident #1: empty failure auto-cleans room silently; failure AFTER edit preserves room
  const rEmpty = await resolveThread({ cwd: repo, topic: 'empty-fail', role: 'coder' });
  patchFakeLaunch(rEmpty.key, fakeAcp);
  const emptyFailErr = await rejectsMatch(() => rOps.run({ thread: rEmpty.key, prompt: 'FAIL_EMPTY', caller: 'user' }), /simulated failure without edits/);
  const emptyView = getThreadView(rEmpty.key);
  check(
    'Accident #1a: failed turn with zero net edits auto-cleans empty room silently',
    emptyFailErr && emptyView.isolation?.state === 'removed' && !existsSync(emptyView.isolation.slotPath),
    JSON.stringify(emptyView.isolation),
  );

  const rDirtyFail = await resolveThread({ cwd: repo, topic: 'dirty-fail', role: 'coder' });
  patchFakeLaunch(rDirtyFail.key, fakeAcp);
  const dirtyFailErr = await rejectsMatch(() => rOps.run({ thread: rDirtyFail.key, prompt: 'FAIL_AFTER_EDIT', caller: 'user' }), /simulated failure after edits/);
  const dirtyView = getThreadView(rDirtyFail.key);
  check(
    'Accident #1b: failed turn with actual edits preserves room for inspection/rework instead of discarding',
    dirtyFailErr && dirtyView.isolation?.state === 'pending_review' && existsSync(join(dirtyView.isolation.slotPath, 'partial.txt')),
    JSON.stringify(dirtyView.isolation),
  );

  await discardThreadWorktree(rDirtyFail.key);
  for (const k of [r.key, rEmpty.key, rDirtyFail.key]) await removeThread(k);
});

// 3b. Skipped >5 MiB untracked files: visible in diff/turn summary and protected from silent absorb/failure teardown
await withTmp('wt-large-files-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initRepo(repo, { 'README.md': 'base\n' });

  const rLarge = await resolveThread({ cwd: repo, topic: 'large-only', role: 'coder' });
  const prepLarge = await prepareThreadExecution(rLarge.key);
  const largePath = join(prepLarge.cwd, 'artifacts', 'weights.bin');
  mkdirSync(join(prepLarge.cwd, 'artifacts'), { recursive: true });
  writeFileSync(largePath, Buffer.alloc(5 * 1024 * 1024 + 256, 66));

  const largeDiff = await diffThreadWorktree(rLarge.key);
  const largeDiffText = formatThreadDiff(largeDiff, { invokeCwd: repo });
  const largeResetBlocked = await rejectsMatch(() => resetThreadContext(rLarge.key), /未纳入快照的大文件/);
  check(
    'Large-file diff surfaces >5 MiB untracked files even when hasChanges=false and blocks silent reset',
    largeDiff.hasChanges === false &&
      largeDiff.skippedLargeFiles.length === 1 &&
      largeDiff.skippedLargeFiles[0].path === 'artifacts/weights.bin' &&
      largeDiffText.includes('artifacts/weights.bin') &&
      largeDiffText.includes('5.0 MiB') &&
      largeDiffText.includes(prepLarge.cwd) &&
      largeDiffText.includes('hbus thread discard large-only') &&
      largeResetBlocked,
    JSON.stringify({ skipped: largeDiff.skippedLargeFiles, text: largeDiffText }),
  );

  // Failure path must NOT auto-clean a room containing skipped large files
  const failedTurnIso = await finishThreadIsolationTurn(rLarge.key, { ok: false, error: new Error('turn failed after generating asset') });
  const failedTurnLine = formatIsoTurnLine(failedTurnIso, 'large-only');
  check(
    'Failure turn with only >5 MiB untracked file preserves room (autoCleaned=false) and warns in turn summary',
    failedTurnIso?.autoCleaned === false &&
      failedTurnIso?.state === 'pending_review' &&
      failedTurnIso?.diff?.skippedLargeFiles?.length === 1 &&
      existsSync(largePath) &&
      failedTurnLine.includes('超过 5 MiB') &&
      failedTurnLine.includes('hbus thread diff large-only'),
    JSON.stringify({ failedTurnIso, failedTurnLine }),
  );

  // Absorb with ONLY >5 MiB untracked file must NOT silently tear down the room
  const absorbLargeOnly = await absorbThreadWorktree(rLarge.key);
  const absorbLargeOnlyText = formatThreadAbsorb(absorbLargeOnly, { invokeCwd: repo });
  check(
    'Absorb with only >5 MiB untracked file preserves worktree and guides manual extraction before discard',
    absorbLargeOnly.absorbed === true &&
      absorbLargeOnly.changed === false &&
      absorbLargeOnly.tornDown === false &&
      absorbLargeOnly.skippedLargeFiles?.length === 1 &&
      existsSync(largePath) &&
      absorbLargeOnlyText.includes('artifacts/weights.bin') &&
      absorbLargeOnlyText.includes(prepLarge.cwd) &&
      absorbLargeOnlyText.includes('hbus thread discard large-only'),
    JSON.stringify({ absorbLargeOnly, absorbLargeOnlyText }),
  );

  // Hybrid: small tracked edit + >5 MiB untracked file -> merges small edit to main AND preserves room for large file
  writeFileSync(join(prepLarge.cwd, 'README.md'), 'updated-with-asset\n', 'utf8');
  const absorbHybrid = await absorbThreadWorktree(rLarge.key);
  const absorbHybridText = formatThreadAbsorb(absorbHybrid, { invokeCwd: repo });
  check(
    'Absorb with tracked edit plus >5 MiB untracked file merges edit to main while keeping worktree intact for large file',
    absorbHybrid.absorbed === true &&
      absorbHybrid.changed === true &&
      absorbHybrid.tornDown === false &&
      readNorm(join(repo, 'README.md')) === 'updated-with-asset\n' &&
      existsSync(largePath) &&
      absorbHybridText.includes('artifacts/weights.bin') &&
      absorbHybridText.includes('hbus thread discard large-only'),
    JSON.stringify({ absorbHybrid, absorbHybridText }),
  );

  const postHybridView = getThreadView(rLarge.key);
  const postHybridDiff = await diffThreadWorktree(rLarge.key);
  writeFileSync(join(repo, 'README.md'), 'updated-in-main-after-hybrid-absorb\n', 'utf8');
  const reabsorbNoop = await absorbThreadWorktree(rLarge.key);
  writeFileSync(join(prepLarge.cwd, 'notes.txt'), 'follow-up-after-hybrid\n', 'utf8');
  const absorbFollowUp = await absorbThreadWorktree(rLarge.key);
  check(
    'Hybrid absorb advances baseCommit and clears persisted net diff so post-absorb main edits never trigger false conflicts and follow-up edits absorb cleanly',
    postHybridView.isolation?.lastDiff?.hasChanges === false &&
      postHybridView.isolation?.lastDiff?.skippedLargeFiles?.length === 1 &&
      postHybridDiff.hasChanges === false &&
      postHybridDiff.skippedLargeFiles.length === 1 &&
      reabsorbNoop.absorbed === true &&
      reabsorbNoop.changed === false &&
      reabsorbNoop.tornDown === false &&
      absorbFollowUp.absorbed === true &&
      absorbFollowUp.changed === true &&
      absorbFollowUp.tornDown === false &&
      readNorm(join(repo, 'notes.txt')) === 'follow-up-after-hybrid\n' &&
      existsSync(largePath),
    JSON.stringify({ postHybridView: postHybridView.isolation?.lastDiff, postHybridDiff, reabsorbNoop, absorbFollowUp }),
  );

  const tornFailChanged = formatThreadAbsorb({
    topic: 'warn-case',
    absorbed: true,
    changed: true,
    tornDown: false,
    diff: { changedFiles: 1, addedLines: 2, deletedLines: 1 },
    warnings: ['收编已写入主目录，但拆房未彻底完成: EBUSY'],
  });
  const tornFailEmpty = formatThreadAbsorb({
    topic: 'warn-empty',
    absorbed: true,
    changed: false,
    tornDown: false,
    warnings: ['清理钩子退出码 1'],
  });
  const tornOkWarn = formatThreadAbsorb({
    topic: 'warn-ok',
    absorbed: true,
    changed: true,
    tornDown: true,
    diff: { changedFiles: 1, addedLines: 1, deletedLines: 0 },
    warnings: ['目录被占用，稍后清理'],
  });
  check(
    'formatThreadAbsorb surfaces teardown warnings and never claims room removal when tornDown=false',
    !tornFailChanged.includes('并拆除隔离房间') &&
      tornFailChanged.includes('拆房未彻底完成') &&
      tornFailChanged.includes('EBUSY') &&
      !tornFailEmpty.includes('已自动拆除房间') &&
      tornFailEmpty.includes('拆房未彻底完成') &&
      tornFailEmpty.includes('清理钩子退出码 1') &&
      tornOkWarn.includes('目录被占用，稍后清理'),
    JSON.stringify({ tornFailChanged, tornFailEmpty, tornOkWarn }),
  );

  writeFileSync(join(repo, 'README.md'), 'updated-with-asset\n', 'utf8');

  // Conflicted drift + >5 MiB untracked file past cooldown: sweepIdle MUST preserve room to avoid deleting the large file
  writeFileSync(join(repo, 'README.md'), 'main-conflicting-edit\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, env: GIT_ENV, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'main conflict'], { cwd: repo, env: GIT_ENV, stdio: 'pipe' });
  writeFileSync(join(prepLarge.cwd, 'README.md'), 'room-conflicting-edit\n', 'utf8');
  await sweepIdle(60_000, { now: Date.now() + 3 * 3600 * 1000 });
  check(
    'sweepIdle preserves conflicted room after cooldown when >5 MiB untracked files are present',
    existsSync(largePath) && existsSync(prepLarge.cwd),
    `largeExists=${existsSync(largePath)}`,
  );

  await discardThreadWorktree(rLarge.key);
  check('Manual discard cleans preserved large-file worktree cleanly', !existsSync(prepLarge.cwd));
  await removeThread(rLarge.key);
});

// 4. Mode non-hot-switch guard, non-Git strict rejection, monorepo subdir anchoring, special chars & concurrency
await withTmp('wt-edges-', async (tmp) => {
  // Non-Git directory checks
  const nonGit = join(tmp, 'plain-dir');
  mkdirSync(nonGit, { recursive: true });
  const explicitNonGitBlocked = await rejectsMatch(
    () => resolveThread({ cwd: nonGit, topic: 'must-fail', role: 'coder', isolate: true }),
    /不是 Git 仓库/,
  );
  const autoNonGitDirect = await resolveThread({ cwd: nonGit, topic: 'auto-plain', role: 'coder' });
  check(
    'Non-Git dir: explicit isolate=true rejects without silent fallback, while auto mode smoothly stays direct',
    explicitNonGitBlocked && autoNonGitDirect.thread.isolation === null,
  );
  await removeThread(autoNonGitDirect.key);

  // Monorepo subdir anchoring + mode non-hot-switch + special chars + concurrent 4-room lock
  const mono = join(tmp, 'mono repo');
  initRepo(mono, {
    'packages/backend/index.js': 'export const v = 1;\n',
    'root.txt': 'root\n',
  });
  const subDir = join(mono, 'packages', 'backend');

  const directTh = await resolveThread({ cwd: subDir, topic: 'review-only', role: 'reviewer' });
  const hotToIsoBlocked = await rejectsMatch(
    () => resolveThread({ cwd: subDir, topic: 'review-only', isolate: true }),
    /不支持中途热切换/,
  );
  const isoSub = await resolveThread({ cwd: subDir, topic: 'sub-fix', role: 'coder' });
  const hotToDirectBlocked = await rejectsMatch(
    () => resolveThread({ cwd: subDir, topic: 'sub-fix', isolate: false }),
    /不支持中途热切换/,
  );
  const badBaseBlocked = await rejectsMatch(
    () => resolveThread({ cwd: subDir, topic: 'bad-base', role: 'coder', baseRef: '--upload-pack=evil' }),
    /非法基线引用/,
  );
  const subPrep = await prepareThreadExecution(isoSub.key);
  writeFileSync(join(subPrep.cwd, 'index.js'), 'export const v = 2;\n', 'utf8');
  const subAbs = await absorbThreadWorktree(isoSub.key);
  check(
    'Monorepo subdir anchors worktree at repo root, starts agent in matching subdir, absorbs back to exact subdir, and blocks hot mode switch & flag-injection baseRef',
    directTh.thread.isolation === null &&
      hotToIsoBlocked &&
      hotToDirectBlocked &&
      badBaseBlocked &&
      subPrep.cwd.replace(/\\/g, '/').endsWith('/packages/backend') &&
      subAbs.absorbed === true &&
      readNorm(join(subDir, 'index.js')) === 'export const v = 2;\n',
    JSON.stringify({ subCwd: subPrep.cwd, subAbs }),
  );

  // Special chars (Chinese, spaces, %PATH%, shell metacharacters) + 4 concurrent rooms
  const topics = ['中文 主题 & %PATH%', 'feat $(echo pwn);ls', 'fix-package.lock', 'parallel-d'];
  mkdirSync(join(mono, 'app', 'users', '[id]'), { recursive: true });
  writeFileSync(join(mono, 'app', 'users', '[id]', 'page.tsx'), 'export default function Page(){}\n', 'utf8');
  const created = await Promise.all(topics.map((topic) => resolveThread({ cwd: mono, topic, role: 'coder' })));
  const preps = await Promise.all(created.map((c) => prepareThreadExecution(c.key)));
  for (let i = 0; i < preps.length; i++) {
    writeFileSync(join(preps[i].cwd, `file-${i}.txt`), `from-${i}\n`, 'utf8');
  }
  const bracketSnapOk = preps.every((p) => existsSync(join(p.cwd, 'app', 'users', '[id]', 'page.tsx')));
  const diffs = await Promise.all(created.map((c) => diffThreadWorktree(c.key)));
  const absorbs = await Promise.all(created.map((c) => absorbThreadWorktree(c.key)));
  const leftoverRefs = git(mono, ['for-each-ref', 'refs/harness-bus']);
  check(
    '4 concurrent worktrees (CJK, spaces, %PATH%, shell metacharacters, .lock topic, Next.js [id] routes) serialize cleanly with zero lock contention, zero injection, and zero leftover refs',
    bracketSnapOk &&
      diffs.every((d) => d.changedFiles === 1) &&
      absorbs.every((a) => a.absorbed === true && a.tornDown === true) &&
      [0, 1, 2, 3].every((i) => readNorm(join(mono, `file-${i}.txt`)) === `from-${i}\n`) &&
      leftoverRefs === '',
    JSON.stringify({ bracketSnapOk, diffs: diffs.map((d) => d.changedFiles), absorbs: absorbs.map((a) => a.absorbed), leftoverRefs }),
  );

  // P0-1 & P1-1 & P1-3 regression checks:
  // (a) neverStarted queued cancellation does NOT tear down live room
  const rLive = await resolveThread({ cwd: mono, topic: 'queued-safe', role: 'coder' });
  const pLive = await prepareThreadExecution(rLive.key);
  const cancelledQueued = await finishThreadIsolationTurn(rLive.key, { ok: false, cancelled: true, neverStarted: true });
  check(
    'P0-1: finishThreadIsolationTurn ignores neverStarted queued cancellations and preserves active room',
    cancelledQueued === null && existsSync(pLive.cwd) && getThreadView(rLive.key).isolation?.state === 'active',
  );
  // (b) pre-existing ignored file collision refuses to silently overwrite
  writeFileSync(join(mono, '.gitignore'), 'local-secret.txt\n', 'utf8');
  writeFileSync(join(mono, 'local-secret.txt'), 'KEEP-MY-SECRET\n', 'utf8');
  writeFileSync(join(pLive.cwd, '.gitignore'), '# unignored in room\n', 'utf8');
  writeFileSync(join(pLive.cwd, 'local-secret.txt'), 'OVERWRITE-ATTEMPT\n', 'utf8');
  const collisionBlocked = await rejectsMatch(() => absorbThreadWorktree(rLive.key), /收编中止.*local-secret\.txt/);
  check(
    'P1-1: absorb aborts cleanly instead of silently overwriting a pre-existing ignored file in main repo',
    collisionBlocked && readNorm(join(mono, 'local-secret.txt')) === 'KEEP-MY-SECRET\n',
  );
  await discardThreadWorktree(rLive.key);
  await removeThread(rLive.key);

  // (c) missing subdir in clean baseRef cleans up worktree & internal ref cleanly on failure
  mkdirSync(join(mono, 'new-uncommitted-sub'), { recursive: true });
  const rMissSub = await resolveThread({ cwd: mono, dir: 'new-uncommitted-sub', topic: 'miss-sub', role: 'coder', baseRef: 'HEAD' });
  const missSubErr = await rejectsMatch(() => prepareThreadExecution(rMissSub.key, { baseRef: 'HEAD' }), /不存在目标子目录/);
  const missView = getThreadView(rMissSub.key);
  const missRefs = git(mono, ['for-each-ref', 'refs/harness-bus']);
  check(
    'P1-3: ensureRoomReady cleans up slot dir, worktree metadata, and base ref when subdir does not exist in baseRef',
    missSubErr && !existsSync(missView.isolation.slotPath) && missView.isolation.state === 'removed' && missRefs === '',
    JSON.stringify({ missSubErr, iso: missView.isolation, missRefs }),
  );
  await removeThread(rMissSub.key);

  const rLock = await resolveThread({ cwd: mono, topic: 'lock-order-race', role: 'coder' });
  await prepareThreadExecution(rLock.key);
  const injected = injectionFor('codex', 'temp rules content for cleanup test', rLock.key);
  const rulesExistedBefore = Boolean(injected.file && existsSync(injected.file));
  const otherDir = join(tmp, 'unrelated-ws');
  mkdirSync(otherDir, { recursive: true });
  const raceResult = await Promise.race([
    (async () => {
      const [rmRes, rstRes, otherRes] = await Promise.allSettled([
        removeThread(rLock.key),
        resetThreadContext(rLock.key),
        resolveThread({ cwd: otherDir, topic: 'unblocked-ws', role: 'reviewer' }),
      ]);
      if (otherRes.status === 'fulfilled') await removeThread(otherRes.value.key);
      return { rmRes, rstRes, otherOk: otherRes.status === 'fulfilled' };
    })(),
    new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 8000)),
  ]);
  check(
    'Concurrent removeThread + resetThreadContext avoids AB-BA deadlock and cleans up thread rules file',
    !raceResult.timedOut &&
      raceResult.rmRes?.status === 'fulfilled' &&
      raceResult.otherOk === true &&
      rulesExistedBefore &&
      Boolean(injected.file && !existsSync(injected.file)),
    JSON.stringify({ raceResult, rulesExistedBefore, rulesExistsAfter: Boolean(injected.file && existsSync(injected.file)) }),
  );

  await removeThread(directTh.key);
  await removeThread(isoSub.key);
  for (const c of created) await removeThread(c.key);
  resetThreadsForTest();
});

console.log(process.exitCode ? '\n=> ✗ WORKTREE ISOLATION BROKEN' : '\n=> ✓ WORKTREE ISOLATION OK');
process.exit(process.exitCode ?? 0);
