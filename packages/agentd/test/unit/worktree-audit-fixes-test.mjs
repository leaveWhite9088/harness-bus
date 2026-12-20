import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const { WORKSPACES_DIR } = await import('../../core/base/index.mjs');
const { pool } = await import('../../core/pool/index.mjs');
const { removeProvider, saveProvider } = await import('../../core/providers/index.mjs');
const { readAudits } = await import('../../core/records/index.mjs');
const {
  applyTreeDelta,
  checkGitVersion,
  collectExtraDirFiles,
  detectGitRepo,
  gitExec,
  parseGitVersion,
  roomBaseRefName,
  roomRollbackRefName,
  sanitizeRefSegment,
  worktreeSlotDirName,
} = await import('../../core/threads/git.mjs');
const { worktreeWorkCwd } = await import('../../core/threads/worktree.mjs');
const {
  absorbThreadWorktree,
  detachThreadsForProvider,
  diffThreadWorktree,
  discardThreadWorktree,
  findThreadByKey,
  getThreadView,
  initThreads,
  inspectOrphanWorktrees,
  prepareThreadExecution,
  removeThread,
  resetThreadContext,
  resetThreadsForTest,
  resolveThread,
  setWorkspaceIsolationConfig,
  sweepIdle,
  updateThread,
} = await import('../../core/threads/index.mjs');
const { rejectsMatch, sleep, withEnv, withTmp } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== threads & worktree audit hardening tests ===\n');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Audit Test',
  GIT_AUTHOR_EMAIL: 'audit@harness-bus.local',
  GIT_COMMITTER_NAME: 'Audit Test',
  GIT_COMMITTER_EMAIL: 'audit@harness-bus.local',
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
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']);
}

const isNonRootPosix = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;

await withTmp('wt-audit-p02-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initRepo(repo, { 'a.txt': 'v1\n', 'b.txt': 'v1\n' });

  const slotLower = worktreeSlotDirName('fixbug');
  const slotMixed = worktreeSlotDirName('FixBug');
  const slotDots = worktreeSlotDirName('a..b');
  const slotDash = worktreeSlotDirName('a-b');
  const slotLock = worktreeSlotDirName('pkg.lock');
  const slotNoLock = worktreeSlotDirName('pkg-lock');
  const slotCon = worktreeSlotDirName('CON');

  const refs = [
    roomBaseRefName('ws-demo', 'fixbug'),
    roomBaseRefName('ws-demo', 'FixBug'),
    roomBaseRefName('ws-demo', 'a..b'),
    roomBaseRefName('ws-demo', 'a-b'),
    roomBaseRefName('ws-demo', 'pkg.lock'),
    roomBaseRefName('ws-demo', 'pkg-lock'),
    roomRollbackRefName('ws-demo', 'FixBug'),
    roomRollbackRefName('ws-demo', 'fixbug'),
  ];
  const uniqueRefsLower = new Set(refs.map((r) => r.toLowerCase()));
  const allRefsValid = refs.every((r) => {
    try {
      git(repo, ['check-ref-format', r]);
      return true;
    } catch {
      return false;
    }
  });
  const sanitizedLock = sanitizeRefSegment('pkg..foo.lock');

  check(
    'P0-2a: slot names and internal refs stay backward-compatible on clean lowercase IDs while guaranteeing case-insensitive uniqueness for mixed-case, .., and .lock IDs',
    slotLower === 'fixbug' &&
      slotDash === 'a-b' &&
      slotNoLock === 'pkg-lock' &&
      slotMixed === slotMixed.toLowerCase() &&
      slotMixed !== slotLower &&
      slotDots !== slotDash &&
      slotLock !== slotNoLock &&
      slotCon !== 'con' &&
      uniqueRefsLower.size === refs.length &&
      allRefsValid &&
      !sanitizedLock.includes('..') &&
      !sanitizedLock.endsWith('.lock'),
    JSON.stringify({ slotLower, slotMixed, slotDots, slotLock, refs, sanitizedLock }),
  );

  const thUpper = await resolveThread({ cwd: repo, topic: 'FixBug', role: 'coder' });
  const thLower = await resolveThread({ cwd: repo, topic: 'fixbug', role: 'coder' });
  const [pUpper, pLower] = await Promise.all([
    prepareThreadExecution(thUpper.key),
    prepareThreadExecution(thLower.key),
  ]);
  writeFileSync(join(pUpper.cwd, 'a.txt'), 'from-FixBug\n', 'utf8');
  writeFileSync(join(pLower.cwd, 'b.txt'), 'from-fixbug\n', 'utf8');

  const absUpper = await absorbThreadWorktree(thUpper.key);
  const absLower = await absorbThreadWorktree(thLower.key);
  const leftoverRefs = git(repo, ['for-each-ref', 'refs/harness-bus']);

  check(
    'P0-2b: concurrent FixBug and fixbug worktrees occupy distinct lowercase slot dirs and refs without wiping each other',
    pUpper.isolation.slotPath.toLowerCase() !== pLower.isolation.slotPath.toLowerCase() &&
      absUpper.absorbed === true &&
      absLower.absorbed === true &&
      readNorm(join(repo, 'a.txt')) === 'from-FixBug\n' &&
      readNorm(join(repo, 'b.txt')) === 'from-fixbug\n' &&
      leftoverRefs === '',
    JSON.stringify({ upper: pUpper.isolation.slotPath, lower: pLower.isolation.slotPath, leftoverRefs }),
  );

  const wsId = thUpper.thread.workspaceId;
  const mixedDirName = worktreeSlotDirName('CrashCase');
  const mixedOrphanSlot = join(WORKSPACES_DIR, wsId, 'worktrees', mixedDirName);
  mkdirSync(dirname(mixedOrphanSlot), { recursive: true });
  git(repo, ['worktree', 'add', '--detach', mixedOrphanSlot, 'HEAD']);
  const mixedBaseRef = roomBaseRefName(wsId, 'CrashCase');
  git(repo, ['update-ref', mixedBaseRef, 'HEAD']);

  const pruneRes = await inspectOrphanWorktrees({ prune: true });
  const refsAfterMixedPrune = git(repo, ['for-each-ref', 'refs/harness-bus']);
  check(
    'P0-2c: orphan prune cleans crashed mixed-case slot directory and its exact hashed base ref',
    pruneRes.pruned.some((p) => p.dirName === mixedDirName) &&
      !existsSync(mixedOrphanSlot) &&
      refsAfterMixedPrune === '',
    JSON.stringify({ pruned: pruneRes.pruned.map((p) => p.dirName), refsAfterMixedPrune }),
  );

  await removeThread(thUpper.key);
  await removeThread(thLower.key);
});

await withTmp('wt-audit-p18-', async (tmp) => {
  const wsCap = join(tmp, 'ws-cap');
  mkdirSync(wsCap, { recursive: true });

  const named = [];
  for (let i = 1; i <= 15; i += 1) {
    named.push(await resolveThread({ cwd: wsCap, topic: `cap-${String(i).padStart(2, '0')}`, cli: 'codex' }));
  }
  const ephOld = await resolveThread({ cwd: wsCap, cli: 'codex' });
  const wsId = named[0].thread.workspaceId;
  const threadsFile = join(WORKSPACES_DIR, wsId, 'threads.json');
  const disk = JSON.parse(readFileSync(threadsFile, 'utf8'));
  const oldTs = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  disk.threads.push({
    id: 'cap-00',
    topic: 'cap-00',
    title: 'old-title',
    ephemeral: false,
    type: 'codex',
    dir: '.',
    role: null,
    model: null,
    effort: null,
    provider: null,
    sessionId: null,
    createdAt: oldTs,
    lastActiveAt: oldTs,
  });
  for (const t of disk.threads) {
    if (t.id === ephOld.thread.id) {
      t.createdAt = oldTs;
      t.lastActiveAt = oldTs;
    }
  }
  writeFileSync(threadsFile, JSON.stringify(disk, null, 2), 'utf8');
  resetThreadsForTest();
  initThreads();

  const wsObj = findThreadByKey(named[0].key).ws;
  wsObj.threads.push({
    id: 'cap-over',
    topic: 'cap-over',
    title: 'before',
    ephemeral: false,
    type: 'codex',
    dir: '.',
    role: null,
    model: null,
    effort: null,
    provider: null,
    sessionId: null,
    createdAt: oldTs,
    lastActiveAt: oldTs,
  });
  const overKey = `${wsId}~cap-over`;
  const renamedOver = await updateThread(overKey, { title: 'after-over' });

  wsObj.threads.push({
    id: 'eph-expired',
    topic: null,
    title: 'before-eph',
    ephemeral: true,
    type: 'codex',
    dir: '.',
    role: null,
    model: null,
    effort: null,
    provider: null,
    sessionId: null,
    createdAt: oldTs,
    lastActiveAt: oldTs,
  });
  const ephKey = `${wsId}~eph-expired`;
  const renamedEph = await updateThread(ephKey, { title: 'after-eph' });

  check(
    'P1-8a: title-only updateThread protects over-cap named thread and >24h ephemeral thread from self-eviction without bumping lastActiveAt',
    renamedOver.title === 'after-over' &&
      renamedOver.lastActiveAt === oldTs &&
      renamedEph.title === 'after-eph' &&
      renamedEph.lastActiveAt === oldTs,
    JSON.stringify({ over: renamedOver.title, eph: renamedEph.title }),
  );

  const repoLock = join(tmp, 'repo-lock');
  const otherWs = join(tmp, 'other-ws');
  initRepo(repoLock, { 'x.txt': '1\n' });
  mkdirSync(otherWs, { recursive: true });
  const thLock = await resolveThread({ cwd: repoLock, topic: 'lock-order', role: 'coder', cli: 'codex' });
  const lockAgent = pool.get(thLock.key);
  const origLockShutdown = lockAgent.shutdown.bind(lockAgent);
  let releaseShutdown;
  const shutdownEntered = new Promise((r) => {
    Object.defineProperty(lockAgent, 'child', { value: { pid: 99101 }, configurable: true });
    lockAgent.shutdown = async () => {
      lockAgent.shutdown = origLockShutdown;
      r();
      await new Promise((done) => (releaseShutdown = done));
      delete lockAgent.child;
    };
  });
  const events = [];
  const updP = updateThread(thLock.key, { model: 'gpt-next' }).then((v) => {
    events.push('update-done');
    return v;
  });
  await shutdownEntered;
  const prepP = prepareThreadExecution(thLock.key).then((p) => {
    events.push('prepare-done');
    return p;
  });
  const otherStart = Date.now();
  const otherRes = await resolveThread({ cwd: otherWs, topic: 'unblocked', cli: 'codex' });
  const otherMs = Date.now() - otherStart;
  await sleep(30);
  const prepWaitedForUpdate = events.length === 0;
  releaseShutdown();
  const [updView, prepRes] = await Promise.all([updP, prepP]);

  check(
    'P1-8b: updateThread holds per-thread iso lock across shutdown so prepareThreadExecution waits while other workspaces resolve unblocked',
    prepWaitedForUpdate &&
      events.join(',') === 'update-done,prepare-done' &&
      updView.model === 'gpt-next' &&
      existsSync(prepRes.cwd) &&
      otherMs < 500,
    JSON.stringify({ prepWaitedForUpdate, events, otherMs }),
  );

  saveProvider({
    id: 'p18-prov',
    name: 'P18 Prov',
    endpoints: { openai: 'https://p18.example.test/v1' },
    apiKey: 'sk-test-p18-12345678',
    models: ['p18-m1'],
    types: ['codex'],
  });
  const d1 = await resolveThread({ cwd: otherWs, topic: 'det-a', cli: 'codex', provider: 'p18-prov', model: 'p18-m1' });
  const d2 = await resolveThread({ cwd: otherWs, topic: 'det-b', cli: 'codex', provider: 'p18-prov', model: 'p18-m1' });
  for (const k of [d1.key, d2.key]) {
    const a = pool.get(k);
    Object.defineProperty(a, 'child', { value: { pid: 99102 }, configurable: true });
    a.shutdown = async () => {
      await sleep(25);
      delete a.child;
    };
  }
  const detachRace = await Promise.race([
    Promise.allSettled([
      detachThreadsForProvider('p18-prov'),
      resetThreadContext(d2.key),
      updateThread(d1.key, { title: 'concurrent-title' }),
    ]),
    sleep(5_000).then(() => 'TIMEOUT'),
  ]);
  removeProvider('p18-prov');

  check(
    'P1-8c: detachThreadsForProvider serializes across multiple threads in deterministic lock order with zero deadlock',
    detachRace !== 'TIMEOUT' &&
      detachRace[0]?.status === 'fulfilled' &&
      detachRace[0].value.detached.length === 2 &&
      getThreadView(d1.key).providerDetached?.providerId === 'p18-prov' &&
      getThreadView(d2.key).providerDetached?.providerId === 'p18-prov',
    JSON.stringify({ timedOut: detachRace === 'TIMEOUT', statuses: Array.isArray(detachRace) ? detachRace.map((r) => r.status) : null }),
  );

  saveProvider({
    id: 'reval-prov',
    name: 'Reval Prov',
    endpoints: { anthropic: 'https://reval.example.test/anthropic' },
    apiKey: 'sk-test-reval-12345678',
    models: ['reval-m1'],
    types: ['claude'],
  });
  const thReval = await resolveThread({ cwd: otherWs, topic: 'reval-dispose-guard', cli: 'codex' });
  const revalAgent = pool.get(thReval.key);
  const origRevalShutdown = revalAgent.shutdown.bind(revalAgent);
  revalAgent.shutdown = async (opts) => {
    revalAgent.shutdown = origRevalShutdown;
    await origRevalShutdown(opts);
    removeProvider('reval-prov');
  };
  const revalFailed = await rejectsMatch(
    () => updateThread(thReval.key, { type: 'claude', provider: 'reval-prov', model: 'reval-m1' }),
    /unknown provider|reval-prov/i,
  );
  const agentStillHealthy =
    pool.get(thReval.key) === revalAgent &&
    revalAgent._disposed === false &&
    revalAgent._hardStopping === false;
  const switchedAfterRevalFail = await updateThread(thReval.key, { type: 'claude' });
  const replacedAgent = pool.get(thReval.key);
  check(
    'P1-8d: updateThread type-switch re-validation failure keeps existing agent undisposed until commitThreadUpdate replaces it',
    revalFailed &&
      agentStillHealthy &&
      switchedAfterRevalFail.type === 'claude' &&
      revalAgent._disposed === true &&
      revalAgent._hardStopping === true &&
      replacedAgent !== revalAgent &&
      replacedAgent._disposed === false,
    JSON.stringify({
      revalFailed,
      agentStillHealthy,
      oldDisposed: revalAgent._disposed,
      newType: switchedAfterRevalFail.type,
      newDisposed: replacedAgent._disposed,
    }),
  );

  saveProvider({
    id: 'race-det-prov',
    name: 'Race Detach Prov',
    endpoints: { openai: 'https://race-det.example.test/v1' },
    apiKey: 'sk-test-racedet-12345678',
    models: ['r-m1'],
    types: ['codex'],
  });
  const da = await resolveThread({ cwd: otherWs, topic: 'det-race-first', cli: 'codex', provider: 'race-det-prov', model: 'r-m1' });
  const daAgent = pool.get(da.key);
  const origDaShutdown = daAgent.shutdown.bind(daAgent);
  let releaseDaShutdown;
  const daShutdownEntered = new Promise((r) => {
    Object.defineProperty(daAgent, 'child', { value: { pid: 99103 }, configurable: true });
    daAgent.shutdown = async () => {
      daAgent.shutdown = origDaShutdown;
      r();
      await new Promise((done) => (releaseDaShutdown = done));
      delete daAgent.child;
    };
  });
  const detachRaceLateP = detachThreadsForProvider('race-det-prov');
  await daShutdownEntered;
  const db = await resolveThread({ cwd: otherWs, topic: 'det-race-late', cli: 'codex', provider: 'race-det-prov', model: 'r-m1' });
  const dbAgent = pool.get(db.key);
  let dbShutdowns = 0;
  Object.defineProperty(dbAgent, 'child', { value: { pid: 99104 }, configurable: true });
  dbAgent.shutdown = async () => {
    dbShutdowns += 1;
    delete dbAgent.child;
  };
  releaseDaShutdown();
  const lateDetachRes = await detachRaceLateP;
  removeProvider('race-det-prov');
  const detachedKeys = lateDetachRes.detached.map((d) => d.key).sort();
  const expectedKeys = [da.key, db.key].sort();
  check(
    'P1-8e: detachThreadsForProvider re-checks newly bound threads after shutdown and retries cleanly to detach the complete set',
    detachedKeys.join(',') === expectedKeys.join(',') &&
      dbShutdowns === 1 &&
      getThreadView(da.key).providerDetached?.providerId === 'race-det-prov' &&
      getThreadView(db.key).providerDetached?.providerId === 'race-det-prov',
    JSON.stringify({ detachedKeys, expectedKeys, dbShutdowns }),
  );

  await discardThreadWorktree(thLock.key);
  for (const k of [thLock.key, otherRes.key, d1.key, d2.key, thReval.key, da.key, db.key]) await removeThread(k);
  resetThreadsForTest();
});

await withTmp('wt-audit-p19-', async (tmp) => {
  const sparseRepo = join(tmp, 'sparse-main');
  initRepo(sparseRepo, {
    'root.txt': 'root-v1\n',
    'apps/t/a.js': 'export const a = 1;\n',
    'apps/b/b.js': 'export const b = 1;\n',
    'apps/c/c.js': 'export const c = 1;\n',
  });
  git(sparseRepo, ['sparse-checkout', 'set', '--cone', 'apps/t']);
  writeFileSync(join(sparseRepo, 'apps', 't', 'a.js'), 'export const a = 2;\n', 'utf8');

  const thRoot = await resolveThread({ cwd: sparseRepo, topic: 'sparse-root', role: 'coder' });
  const prepRoot = await prepareThreadExecution(thRoot.key);
  const baseTreeFiles = git(sparseRepo, ['ls-tree', '-r', '--name-only', prepRoot.isolation.baseCommit]).split(/\r?\n/);
  const bPreservedInBase = baseTreeFiles.includes('apps/b/b.js');
  const cPreservedInBase = baseTreeFiles.includes('apps/c/c.js');
  const dirtyPickedUp = readNorm(join(prepRoot.cwd, 'apps', 't', 'a.js')) === 'export const a = 2;\n';

  writeFileSync(join(prepRoot.cwd, 'apps', 't', 'a.js'), 'export const a = 3;\n', 'utf8');
  const rootDiff = await diffThreadWorktree(thRoot.key, { includePatch: false });
  const rootAbs = await absorbThreadWorktree(thRoot.key);
  const mainStatus = git(sparseRepo, ['status', '--porcelain']);

  check(
    'P1-9a: root worktree (!cone) on sparse-checkout main repo preserves all skip-worktree files on snapshot and absorb',
    prepRoot.isolation.sparseDirs === null &&
      bPreservedInBase &&
      cPreservedInBase &&
      dirtyPickedUp &&
      rootDiff.changedFiles === 1 &&
      rootDiff.files[0].path === 'apps/t/a.js' &&
      rootAbs.absorbed === true &&
      readNorm(join(sparseRepo, 'apps', 't', 'a.js')) === 'export const a = 3;\n' &&
      !mainStatus.includes('apps/b/b.js') &&
      !mainStatus.includes('apps/c/c.js'),
    JSON.stringify({ bPreservedInBase, cPreservedInBase, dirtyPickedUp, diffFiles: rootDiff.files, mainStatus }),
  );
  await removeThread(thRoot.key);

  const mono = join(tmp, 'mono-extra');
  initRepo(mono, {
    '.gitignore': 'node_modules/\ntarget/\napps/b/partial/*\n!apps/b/partial/keep.txt\n',
    'apps/t/index.js': 'export const t = 1;\n',
    'apps/b/orig.js': 'export const b = 1;\n',
  });
  const thExtra = await resolveThread({ cwd: join(mono, 'apps', 't'), topic: 'extra-harden', role: 'coder' });
  const prepExtra = await prepareThreadExecution(thExtra.key);
  const slotExtra = prepExtra.isolation.slotPath;

  const nestedGitDir = join(slotExtra, 'apps', 'b', 'nested-subrepo');
  initRepo(nestedGitDir, { 'inside.txt': 'nested\n' });
  mkdirSync(join(slotExtra, 'apps', 'b', 'node_modules', 'giant'), { recursive: true });
  for (let i = 0; i < 40; i += 1) {
    writeFileSync(join(slotExtra, 'apps', 'b', 'node_modules', 'giant', `f-${i}.js`), 'x\n', 'utf8');
  }
  mkdirSync(join(slotExtra, 'apps', 'b', 'partial'), { recursive: true });
  writeFileSync(join(slotExtra, 'apps', 'b', 'partial', 'drop.tmp'), 'drop\n', 'utf8');
  writeFileSync(join(slotExtra, 'apps', 'b', 'partial', 'keep.txt'), 'keep\n', 'utf8');
  writeFileSync(join(slotExtra, 'apps', 'b', 'real.js'), 'export const real = 1;\n', 'utf8');

  const extraDiff = await diffThreadWorktree(thExtra.key, { includePatch: false });
  const extraPaths = extraDiff.files.map((f) => f.path).sort();
  const extraAbs = await absorbThreadWorktree(thExtra.key);

  const capDir = join(tmp, 'cap-extra');
  mkdirSync(join(capDir, 'oos'), { recursive: true });
  for (let i = 0; i < 25; i += 1) {
    writeFileSync(join(capDir, 'oos', `file-${i}.txt`), 'x\n', 'utf8');
  }
  const capOut = [];
  const capState = await collectExtraDirFiles(capDir, 'oos', new Set(), capOut, { maxFiles: 10 });

  check(
    'P1-9b: out-of-cone scan skips nested .git repos, prunes ignored dirs early without breaking !negation, and enforces safety cap with warning',
    extraPaths.join(',') === 'apps/b/partial/keep.txt,apps/b/real.js' &&
      extraAbs.absorbed === true &&
      readNorm(join(mono, 'apps', 'b', 'real.js')) === 'export const real = 1;\n' &&
      readNorm(join(mono, 'apps', 'b', 'partial', 'keep.txt')) === 'keep\n' &&
      !existsSync(join(mono, 'apps', 'b', 'nested-subrepo')) &&
      capState.truncated === true &&
      capOut.length === 10 &&
      Boolean(capState.warning?.includes('安全上限')),
    JSON.stringify({ extraPaths, absorbed: extraAbs.absorbed, capState, capLen: capOut.length }),
  );
  await removeThread(thExtra.key);
});

await withTmp('wt-scan-limit-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initRepo(repo, { 'app/main.js': 'base\n' });
  const th = await resolveThread({ cwd: join(repo, 'app'), topic: 'scan-limit', role: 'coder' });
  const { cwd, isolation } = await prepareThreadExecution(th.key);
  const extra = join(isolation.slotPath, 'generated');
  for (let i = 0; i < 2000; i++) mkdirSync(join(extra, String(i)), { recursive: true });
  writeFileSync(join(cwd, 'main.js'), 'edited\n');
  writeFileSync(join(extra, '999', 'keep.txt'), 'keep\n');
  const blocked = await rejectsMatch(() => absorbThreadWorktree(th.key), /扫描超过安全上限/);
  check('Incomplete sparse scan blocks absorb before any main edits or room cleanup',
    blocked && readNorm(join(repo, 'app/main.js')) === 'base\n' && existsSync(join(extra, '999', 'keep.txt')));
  if (blocked) {
    rmSync(join(extra, '0'), { recursive: true });
    const result = await absorbThreadWorktree(th.key);
    check('Absorb succeeds after reducing the scan to the limit',
      result.absorbed && readNorm(join(repo, 'generated/999/keep.txt')) === 'keep\n');
  }
  await removeThread(th.key);
});

await withTmp('wt-index-adds-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initRepo(repo, { '.gitignore': '*.generated\n', 'old.txt': 'original\n' });
  const th = await resolveThread({ cwd: repo, topic: 'index-adds', role: 'coder' });
  const { cwd } = await prepareThreadExecution(th.key);
  writeFileSync(join(cwd, 'kept.generated'), 'committed\n');
  git(cwd, ['add', '-f', 'kept.generated']);
  git(cwd, ['commit', '-m', 'include generated fixture']);
  git(cwd, ['mv', 'old.txt', 'new.generated']);
  writeFileSync(join(cwd, 'other.generated'), 'ignored\n');
  const diff = await diffThreadWorktree(th.key, { includePatch: false });
  const result = await absorbThreadWorktree(th.key);
  check('Snapshot keeps committed and staged rename targets under ignore rules but skips untracked outputs',
    result.absorbed && diff.files.some((f) => f.path === 'new.generated' && f.oldPath === 'old.txt') &&
      !existsSync(join(repo, 'old.txt')) && !existsSync(join(repo, 'other.generated')) &&
      existsSync(join(repo, 'kept.generated')) && readNorm(join(repo, 'kept.generated')) === 'committed\n' &&
      readNorm(join(repo, 'new.generated')) === 'original\n' && git(repo, ['diff', '--cached', '--name-only']) === '',
    JSON.stringify(diff.files));
  await removeThread(th.key);
});

if (process.platform !== 'win32') {
  await withTmp('wt-literal-path-', async (tmp) => {
    const repo = join(tmp, 'repo');
    const removed = ['src\\test.js', ' notes /draft.txt'];
    const kept = ['src/test.js', 'notes/draft.txt'];
    initRepo(repo, Object.fromEntries([...removed, ...kept].map((p) => [p, p])));
    const th = await resolveThread({ cwd: repo, topic: 'literal-path', role: 'coder' });
    const { cwd } = await prepareThreadExecution(th.key);
    for (const p of removed) unlinkSync(join(cwd, p));
    await absorbThreadWorktree(th.key);
    check('POSIX deletions use the literal Git path, including backslashes and directory whitespace',
      removed.every((p) => !existsSync(join(repo, p))) && kept.every((p) => readNorm(join(repo, p)) === p),
      git(repo, ['status', '--short']));
    await removeThread(th.key);
  });
}

await withTmp('wt-audit-p110-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initRepo(repo, {
    '.gitignore': '.env\n.env.*\ncustom_deps/\n',
    'src/app.js': 'export const ok = 1;\n',
  });
  writeFileSync(join(repo, '.env'), 'ROOT=1\n', 'utf8');
  mkdirSync(join(repo, 'custom_deps'), { recursive: true });
  writeFileSync(join(repo, 'custom_deps', '.env'), 'DEP_ENV=1\n', 'utf8');
  writeFileSync(join(repo, 'custom_deps', 'lib.js'), 'export const lib = 1;\n', 'utf8');

  await setWorkspaceIsolationConfig({ cwd: repo, symlinkDirs: ['custom_deps'] });
  const th = await resolveThread({ cwd: repo, topic: 'sym-env-order', role: 'coder' });
  const prep = await prepareThreadExecution(th.key);
  const customLink = join(prep.cwd, 'custom_deps');

  check(
    'P1-10: copyIgnoredConfigs skips symlinkDirs so .env inside custom symlinkDir never blocks createSafeJunctions',
    lstatSync(customLink).isSymbolicLink() &&
      readNorm(join(prep.cwd, '.env')) === 'ROOT=1\n' &&
      readNorm(join(customLink, 'lib.js')) === 'export const lib = 1;\n' &&
      !prep.warnings.some((w) => w.includes('已存在同名路径')),
    JSON.stringify({ isLink: lstatSync(customLink).isSymbolicLink(), warnings: prep.warnings, copied: prep.copiedConfigs }),
  );

  await discardThreadWorktree(th.key);
  await removeThread(th.key);
});

await withTmp('wt-audit-p111-', async (tmp) => {
  const repoDir2File = join(tmp, 'dir-to-file');
  initRepo(repoDir2File, { '.gitignore': '*.local\n', 'foo/a.txt': 'old-a\n', 'foo/sub/b.txt': 'old-b\n' });
  const thD2F = await resolveThread({ cwd: repoDir2File, topic: 'dir-to-file', role: 'coder' });
  const prepD2F = await prepareThreadExecution(thD2F.key);
  rmSync(join(prepD2F.cwd, 'foo'), { recursive: true, force: true });
  writeFileSync(join(prepD2F.cwd, 'foo'), 'now-a-file\n', 'utf8');

  writeFileSync(join(repoDir2File, 'foo', 'keep.local'), 'DO_NOT_WIPE\n', 'utf8');
  const blockedWithUntracked = await rejectsMatch(() => absorbThreadWorktree(thD2F.key), /收编中止.*"foo"/);
  const localKept = readNorm(join(repoDir2File, 'foo', 'keep.local')) === 'DO_NOT_WIPE\n';

  unlinkSync(join(repoDir2File, 'foo', 'keep.local'));
  const absD2F = await absorbThreadWorktree(thD2F.key);
  check(
    'P1-11a: Dir->File replacement blocks when ignored/unmentioned files exist in dir and succeeds cleanly when all files are deleted',
    blockedWithUntracked &&
      localKept &&
      absD2F.absorbed === true &&
      lstatSync(join(repoDir2File, 'foo')).isFile() &&
      readNorm(join(repoDir2File, 'foo')) === 'now-a-file\n',
    JSON.stringify({ blockedWithUntracked, localKept, absorbed: absD2F.absorbed }),
  );
  await removeThread(thD2F.key);

  let sym2DirOk = true;
  if (process.platform !== 'win32') {
    const outsideTarget = join(tmp, 'outside-link-target');
    mkdirSync(outsideTarget, { recursive: true });
    writeFileSync(join(outsideTarget, 'sentinel.txt'), 'OUTSIDE_SAFE\n', 'utf8');
    const repoS2D = join(tmp, 'sym-to-dir');
    initRepo(repoS2D, { 'base.txt': 'base\n' });
    symlinkSync(outsideTarget, join(repoS2D, 'link'));
    git(repoS2D, ['add', 'link']);
    git(repoS2D, ['commit', '-m', 'add symlink']);

    const thS2D = await resolveThread({ cwd: repoS2D, topic: 'sym-to-dir', role: 'coder' });
    const prepS2D = await prepareThreadExecution(thS2D.key);
    unlinkSync(join(prepS2D.cwd, 'link'));
    mkdirSync(join(prepS2D.cwd, 'link'), { recursive: true });
    writeFileSync(join(prepS2D.cwd, 'link', 'a.txt'), 'real-dir-file\n', 'utf8');

    const absS2D = await absorbThreadWorktree(thS2D.key);
    sym2DirOk =
      absS2D.absorbed === true &&
      lstatSync(join(repoS2D, 'link')).isDirectory() &&
      !lstatSync(join(repoS2D, 'link')).isSymbolicLink() &&
      readNorm(join(repoS2D, 'link', 'a.txt')) === 'real-dir-file\n' &&
      readNorm(join(outsideTarget, 'sentinel.txt')) === 'OUTSIDE_SAFE\n';
    await removeThread(thS2D.key);
  }
  check('P1-11b: Symlink->Dir replacement unlinks symlink without dereferencing target and writes real directory cleanly', sym2DirOk);

  const repoCase = join(tmp, 'case-file-to-dir');
  const fromCommit = initRepo(repoCase, { foo: 'orig-file\n' });
  unlinkSync(join(repoCase, 'foo'));
  mkdirSync(join(repoCase, 'Foo'), { recursive: true });
  writeFileSync(join(repoCase, 'Foo', 'a.txt'), 'nested-file\n', 'utf8');
  git(repoCase, ['add', '-A']);
  const toTree = git(repoCase, ['write-tree']);
  git(repoCase, ['reset', '--hard', fromCommit]);
  await applyTreeDelta(repoCase, fromCommit, toTree, { caseInsensitive: true });
  const caseEntries = readdirSync(repoCase);
  check(
    'P1-11c: case-only File->Dir replacement (D foo, A Foo/a.txt) succeeds with caseInsensitive ancestor check',
    caseEntries.includes('Foo') &&
      !caseEntries.includes('foo') &&
      lstatSync(join(repoCase, 'Foo')).isDirectory() &&
      readNorm(join(repoCase, 'Foo', 'a.txt')) === 'nested-file\n',
    JSON.stringify({ caseEntries }),
  );

  let rollbackRefPreservedOk = true;
  if (isNonRootPosix) {
    const repoRb = join(tmp, 'rb-fail');
    initRepo(repoRb, { 'sub/target.txt': 'orig\n' });
    const thRb = await resolveThread({ cwd: repoRb, topic: 'rb-fail', role: 'coder' });
    const prepRb = await prepareThreadExecution(thRb.key);
    writeFileSync(join(prepRb.cwd, 'sub', 'target.txt'), 'changed\n', 'utf8');
    const subDir = join(repoRb, 'sub');
    let caught = null;
    try {
      await absorbThreadWorktree(thRb.key, {
        beforeWriteHook: () => {
          chmodSync(subDir, 0o555);
          throw new Error('simulated disk error');
        },
      });
    } catch (err) {
      caught = err;
    } finally {
      chmodSync(subDir, 0o755);
    }
    const pinnedRefs = git(repoRb, ['for-each-ref', 'refs/harness-bus/rollback']);
    rollbackRefPreservedOk = Boolean(
      caught &&
        caught.rollbackFailed === true &&
        caught.rollbackRef &&
        caught.rollbackCommit &&
        caught.message.includes(caught.rollbackRef) &&
        caught.message.includes(caught.rollbackCommit) &&
        pinnedRefs.includes(caught.rollbackRef),
    );
    await discardThreadWorktree(thRb.key);
    await removeThread(thRb.key);
  }
  check(
    'P1-11d: mid-write failure with failed rollback preserves refs/harness-bus/rollback/* and exposes recovery commit/ref',
    rollbackRefPreservedOk,
  );
});

await withTmp('wt-audit-p2-', async (tmp) => {
  const vOld = parseGitVersion('git version 2.39.3 (Apple Git-146)');
  const vEdge = parseGitVersion('git version 2.40.0');
  const vWin = parseGitVersion('git version 2.45.2.windows.1');
  const vFuture = parseGitVersion('git version 3.1');
  const realVer = await checkGitVersion({ forceRefresh: true });
  const repoGit = join(tmp, 'git-ver-repo');
  initRepo(repoGit, { 'a.txt': '1\n' });
  const realDetect = await detectGitRepo(repoGit);
  const realOrphans = await inspectOrphanWorktrees({ prune: false });

  let oldGitShimOk = true;
  if (process.platform !== 'win32') {
    const fakeBin = join(tmp, 'fake-git-bin');
    mkdirSync(fakeBin, { recursive: true });
    const realGitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeGit = join(fakeBin, 'git');
    writeFileSync(
      fakeGit,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.39.2"; exit 0; fi\nexec "${realGitPath}" "$@"\n`,
      'utf8',
    );
    chmodSync(fakeGit, 0o755);

    await withEnv({ PATH: `${fakeBin}:${process.env.PATH ?? ''}` }, async () => {
      resetThreadsForTest();
      const oldDetect = await detectGitRepo(repoGit);
      const oldOrphans = await inspectOrphanWorktrees({ prune: false });
      const autoFallback = await resolveThread({ cwd: repoGit, topic: 'old-git-auto', role: 'coder' });
      const explicitBlocked = await rejectsMatch(
        () => resolveThread({ cwd: repoGit, topic: 'old-git-force', isolate: true }),
        /2\.40/,
      );
      oldGitShimOk =
        oldDetect.gitVersion === '2.39.2' &&
        oldDetect.gitSupportsMergeTree === false &&
        oldOrphans.gitVersion === '2.39.2' &&
        oldOrphans.gitSupportsMergeTree === false &&
        autoFallback.thread.isolation === null &&
        Boolean(autoFallback.thread.directWriteNotice?.includes('2.40')) &&
        explicitBlocked;
      await removeThread(autoFallback.key);
    });
    resetThreadsForTest();
  }

  check(
    'P2-1: upfront Git >= 2.40 check parses versions, exposes gitVersion/gitSupportsMergeTree, falls back with notice on auto, and rejects explicit --worktree on Git < 2.40',
    vOld?.supportsMergeTree === false &&
      vEdge?.supportsMergeTree === true &&
      vWin?.supportsMergeTree === true &&
      vFuture?.supportsMergeTree === true &&
      Boolean(realVer.version) &&
      realDetect.gitVersion === realVer.version &&
      realOrphans.gitVersion === realVer.version &&
      oldGitShimOk,
    JSON.stringify({ vOld, vEdge, vWin, realVer: realVer.version, oldGitShimOk }),
  );

  const thScrub = await resolveThread({ cwd: repoGit, topic: 'scrub-env', role: 'coder' });
  const prepScrub = await prepareThreadExecution(thScrub.key);
  writeFileSync(join(prepScrub.cwd, 'a.txt'), 'scrubbed-edit\n', 'utf8');
  const scrubRes = await withEnv(
    {
      GIT_DIR: join(tmp, 'nonexistent-git-dir'),
      GIT_WORK_TREE: join(tmp, 'nonexistent-wt'),
      GIT_INDEX_FILE: join(tmp, 'nonexistent-idx'),
      GIT_PREFIX: 'bogus/',
    },
    async () => {
      const top = await gitExec(['rev-parse', '--show-toplevel'], { cwd: repoGit });
      const diff = await diffThreadWorktree(thScrub.key, { includePatch: true });
      return { top: top.stdout.trim(), diff };
    },
  );
  check(
    'P2-2: gitExec and gitDiffPreview scrub inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/GIT_PREFIX env vars',
    scrubRes.top.endsWith('git-ver-repo') &&
      scrubRes.diff.hasChanges === true &&
      scrubRes.diff.patch.includes('scrubbed-edit'),
    JSON.stringify({ top: scrubRes.top, hasChanges: scrubRes.diff.hasChanges }),
  );
  await discardThreadWorktree(thScrub.key);
  await removeThread(thScrub.key);

  let lockedTeardownOk = true;
  if (isNonRootPosix) {
    const thLocked = await resolveThread({ cwd: repoGit, topic: 'locked-slot', role: 'coder' });
    const prepLocked = await prepareThreadExecution(thLocked.key);
    const wtParent = dirname(prepLocked.isolation.slotPath);
    const origPortStart = prepLocked.ports.start;
    chmodSync(wtParent, 0o555);
    let partialDiscard;
    let thOther;
    let prepOther;
    try {
      partialDiscard = await discardThreadWorktree(thLocked.key);
      thOther = await resolveThread({ cwd: repoGit, topic: 'other-port-check', role: 'coder' });
      const repoOther = join(tmp, 'other-port-repo');
      initRepo(repoOther, { 'z.txt': 'z\n' });
      const thOtherRepo = await resolveThread({ cwd: repoOther, topic: 'other-port-check', role: 'coder' });
      prepOther = await prepareThreadExecution(thOtherRepo.key);
      const portPreserved = prepOther.ports.start !== origPortStart;
      await discardThreadWorktree(thOtherRepo.key);
      await removeThread(thOtherRepo.key);
      await removeThread(thOther.key);

      lockedTeardownOk =
        partialDiscard.tornDown === false &&
        existsSync(prepLocked.isolation.slotPath) &&
        partialDiscard.warnings.some((w) => w.includes('未能彻底移除')) &&
        portPreserved;
    } finally {
      chmodSync(wtParent, 0o755);
    }
    const thSweepLock = await resolveThread({ cwd: repoGit, topic: 'sweep-locked', role: 'coder' });
    await setWorkspaceIsolationConfig({ cwd: repoGit, cooldownHours: 1, ttlDays: 2 });
    const prepSweepLock = await prepareThreadExecution(thSweepLock.key);
    const sweepParent = dirname(prepSweepLock.isolation.slotPath);
    chmodSync(sweepParent, 0o555);
    try {
      await sweepIdle(60_000, { now: Date.now() + 3 * 3600 * 1000 });
    } finally {
      chmodSync(sweepParent, 0o755);
    }
    const audits = readAudits(100).filter((a) => a.target === thSweepLock.key);
    const auditedPartialOnly =
      audits.some((a) => a.status === 'partial') && !audits.some((a) => a.status === 'cleaned');
    const secondDiscard = await discardThreadWorktree(thLocked.key);
    await discardThreadWorktree(thSweepLock.key);
    await removeThread(thLocked.key);
    await removeThread(thSweepLock.key);
    await setWorkspaceIsolationConfig({ cwd: repoGit, reset: true });
    lockedTeardownOk = lockedTeardownOk && auditedPartialOnly && secondDiscard.tornDown === true;
  }
  check(
    'P2-3: locked slotPath reports tornDown=false, preserves port block until actually removed, and sweepIdle audits partial instead of cleaned',
    lockedTeardownOk,
  );

  const wsRestart = join(tmp, 'ws-eph-ttl');
  mkdirSync(wsRestart, { recursive: true });
  const ephTtl = await resolveThread({ cwd: wsRestart, cli: 'codex' });
  const ephFile = join(WORKSPACES_DIR, ephTtl.thread.workspaceId, 'threads.json');
  const ephMeta = JSON.parse(readFileSync(ephFile, 'utf8'));
  const twentyThreeHoursAgo = new Date(Date.now() - 23 * 3600 * 1000).toISOString();
  ephMeta.threads[0].lastActiveAt = twentyThreeHoursAgo;
  ephMeta.threads[0].createdAt = twentyThreeHoursAgo;
  writeFileSync(ephFile, JSON.stringify(ephMeta, null, 2), 'utf8');
  resetThreadsForTest();
  initThreads();
  const stillLoaded = Boolean(findThreadByKey(ephTtl.key));
  await sweepIdle(60_000, { now: Date.now() + 2 * 3600 * 1000 });
  check(
    'P2-4: sweepIdle respects persisted ephemeral lastActiveAt across daemon restart instead of resetting TTL at boot',
    stillLoaded && !findThreadByKey(ephTtl.key) && !pool.has(ephTtl.key),
    JSON.stringify({ stillLoaded, existsAfterSweep: Boolean(findThreadByKey(ephTtl.key)) }),
  );

  const uncommSub = join(repoGit, 'apps', 'not-in-head');
  mkdirSync(uncommSub, { recursive: true });
  writeFileSync(join(uncommSub, 'draft.txt'), 'draft\n', 'utf8');
  const thSubErr = await resolveThread({ cwd: uncommSub, topic: 'sub-err-msg', role: 'coder', baseRef: 'HEAD' });
  const subErrAccurate = await rejectsMatch(
    () => prepareThreadExecution(thSubErr.key, { baseRef: 'HEAD' }),
    /目标子目录 "apps\/not-in-head"/,
  );
  await removeThread(thSubErr.key);
  rmSync(join(repoGit, 'apps'), { recursive: true, force: true });
  check('P2-5: missing subdir in baseRef reports actual repoSubDir instead of "."', subErrAccurate);

  await setWorkspaceIsolationConfig({
    cwd: repoGit,
    cleanup: [process.execPath, '-e', 'console.error("rm-cleanup-warn"); process.exit(4);'],
  });
  const thRmWarn = await resolveThread({ cwd: repoGit, topic: 'rm-warn', role: 'coder' });
  await prepareThreadExecution(thRmWarn.key);
  const rmWarnRes = await removeThread(thRmWarn.key);
  await setWorkspaceIsolationConfig({ cwd: repoGit, reset: true });
  check(
    'P2-6: removeThread surfaces teardownRoom warnings instead of silently swallowing them',
    rmWarnRes.removed === thRmWarn.key && Boolean(rmWarnRes.warnings?.some((w) => w.includes('rm-cleanup-warn'))),
    JSON.stringify(rmWarnRes),
  );

  const thVanish = await resolveThread({ cwd: repoGit, topic: 'vanished-slot', role: 'coder' });
  const prepVanish = await prepareThreadExecution(thVanish.key);
  rmSync(prepVanish.isolation.slotPath, { recursive: true, force: true });
  const refsBeforeBoot = git(repoGit, ['for-each-ref', 'refs/harness-bus']);
  resetThreadsForTest();
  initThreads();
  let refsAfterBoot = refsBeforeBoot;
  for (let i = 0; i < 20; i += 1) {
    refsAfterBoot = git(repoGit, ['for-each-ref', 'refs/harness-bus']);
    if (refsAfterBoot === '') break;
    await sleep(50);
  }
  await removeThread(thVanish.key);
  check(
    'P2-7: initThreads cleans stale refs/harness-bus/base/* when slotPath vanished while daemon was down',
    refsBeforeBoot.includes('vanished-slot') && refsAfterBoot === '',
    JSON.stringify({ refsBeforeBoot, refsAfterBoot }),
  );

  const repoGlob = join(tmp, 'glob-symlink');
  initRepo(repoGlob, { 'README.md': 'ok\n' });
  mkdirSync(join(repoGlob, 'packages', '[id]', 'deps'), { recursive: true });
  writeFileSync(join(repoGlob, 'packages', '[id]', 'deps', 'linked.txt'), 'LINKED\n', 'utf8');
  await setWorkspaceIsolationConfig({ cwd: repoGlob, symlinkDirs: ['packages/[id]/deps'] });

  const thGlob = await resolveThread({ cwd: repoGlob, topic: 'glob-sym', role: 'coder' });
  const prepGlob = await prepareThreadExecution(thGlob.key);
  mkdirSync(join(prepGlob.cwd, 'packages', 'i', 'deps'), { recursive: true });
  writeFileSync(join(prepGlob.cwd, 'packages', 'i', 'deps', 'real.txt'), 'REAL_I\n', 'utf8');
  const globDiff = await diffThreadWorktree(thGlob.key, { includePatch: false });
  await discardThreadWorktree(thGlob.key);
  await removeThread(thGlob.key);
  check(
    'P2-8: glob metacharacters in symlinkDirs are escaped in git ls-files --exclude so packages/i/deps is not mis-excluded by packages/[id]/deps',
    lstatSync(join(repoGlob, 'packages', '[id]', 'deps')).isDirectory() &&
      globDiff.files.length === 1 &&
      globDiff.files[0].path === 'packages/i/deps/real.txt',
    JSON.stringify(globDiff.files),
  );

  const ciCwd = worktreeWorkCwd(
    { mode: 'worktree', slotPath: join(tmp, 'slot-ci'), repoAnchorDir: 'Repo-A' },
    'repo-a/src/sub',
    { caseInsensitive: true },
  );
  check(
    'P2-9: worktreeWorkCwd compares repoAnchorDir case-insensitively on macOS/Windows',
    ciCwd === join(tmp, 'slot-ci', 'src', 'sub'),
    ciCwd,
  );
});

console.log(process.exitCode ? '\n=> ✗ WORKTREE AUDIT FIXES TESTS BROKEN' : '\n=> ✓ WORKTREE AUDIT FIXES TESTS OK');
process.exit(process.exitCode ?? 0);
