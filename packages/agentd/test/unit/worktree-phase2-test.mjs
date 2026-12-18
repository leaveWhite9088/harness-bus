import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const { WORKSPACES_DIR } = await import('../../core/base/index.mjs');
const { pool } = await import('../../core/pool/index.mjs');
const { readAudits } = await import('../../core/records/index.mjs');
const { runIsolationHook } = await import('../../core/threads/hooks.mjs');
const { unlinkSafeJunctions } = await import('../../core/threads/worktree.mjs');
const {
  absorbThreadWorktree,
  diffThreadWorktree,
  discardThreadWorktree,
  getThreadView,
  getWorkspaceIsolationConfig,
  initThreads,
  inspectOrphanWorktrees,
  prepareThreadExecution,
  removeThread,
  resetThreadsForTest,
  resolveThread,
  setWorkspaceIsolationConfig,
  sweepIdle,
} = await import('../../core/threads/index.mjs');
const { formatPs } = await import('../../cli/index.mjs');
const { parseJson, rejectsMatch, runHbus, withTmp } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Phase2 Test',
  GIT_AUTHOR_EMAIL: 'phase2@harness-bus.local',
  GIT_COMMITTER_NAME: 'Phase2 Test',
  GIT_COMMITTER_EMAIL: 'phase2@harness-bus.local',
};

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', windowsHide: true }).trim();
}

function readNorm(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function initGitRepo(dir, files = {}) {
  git(dir, ['init', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
}

function nodeOneLiner(script) {
  return [process.execPath, '-e', script];
}

console.log('\n=== worktree isolation phase 2 (junctions, hooks, ports, lifecycle, orphans) ===\n');

// 1. Private workspace isolation config validation & zero repo pollution
await withTmp('wt2-cfg-', async (repo) => {
  initGitRepo(repo, { 'README.md': '# demo\n' });
  const def = await getWorkspaceIsolationConfig({ cwd: repo });
  check(
    'Phase2-1a: default workspace isolation config has safe defaults and writes zero files to user repo',
    def.config.symlinkDirs.length === 0 &&
      def.config.setup === null &&
      def.config.cleanup === null &&
      def.config.hookTimeoutSec === 120 &&
      def.config.cooldownHours === 24 &&
      def.config.ttlDays === 7 &&
      !existsSync(join(repo, 'isolation.json')) &&
      git(repo, ['status', '--porcelain']) === '',
    JSON.stringify(def),
  );

  const saved = await setWorkspaceIsolationConfig({
    cwd: repo,
    symlinkDirs: ['node_modules', 'packages/app/vendor_deps', 'node_modules'],
    setup: 'echo setup',
    cleanup: 'echo cleanup',
    hookTimeoutSec: 30,
    cooldownHours: 12,
    ttlDays: 5,
  });
  const cfgPath = join(WORKSPACES_DIR, saved.workspaceId, 'isolation.json');
  check(
    'Phase2-1b: private isolation config deduplicates symlinkDirs, persists solely under DATA_DIR, and leaves repo untouched',
    existsSync(cfgPath) &&
      saved.config.symlinkDirs.join(',') === 'node_modules,packages/app/vendor_deps' &&
      saved.config.hookTimeoutSec === 30 &&
      saved.config.cooldownHours === 12 &&
      saved.config.ttlDays === 5 &&
      git(repo, ['status', '--porcelain']) === '',
    JSON.stringify(saved),
  );

  const badChecks = await Promise.all([
    rejectsMatch(() => setWorkspaceIsolationConfig({ cwd: repo, symlinkDirs: ['../outside'] }), /非法快捷链接目录/),
    rejectsMatch(() => setWorkspaceIsolationConfig({ cwd: repo, symlinkDirs: ['.git'] }), /非法快捷链接目录/),
    rejectsMatch(() => setWorkspaceIsolationConfig({ cwd: repo, symlinkDirs: ['packages/.git/hooks'] }), /非法快捷链接目录/),
    rejectsMatch(() => setWorkspaceIsolationConfig({ cwd: repo, symlinkDirs: ['C:/Windows'] }), /非法快捷链接目录/),
    rejectsMatch(() => setWorkspaceIsolationConfig({ cwd: repo, symlinkDirs: ['/etc/passwd'] }), /非法快捷链接目录/),
    rejectsMatch(() => setWorkspaceIsolationConfig({ cwd: repo, hookTimeoutSec: 2 }), /5\.\.600/),
    rejectsMatch(() => setWorkspaceIsolationConfig({ cwd: repo, cooldownHours: 0 }), /1\.\.720/),
    rejectsMatch(() => setWorkspaceIsolationConfig({ cwd: repo, ttlDays: 999 }), /1\.\.90/),
  ]);
  check('Phase2-1c: invalid symlinkDirs and out-of-range bounds are strictly rejected', badChecks.every(Boolean), JSON.stringify(badChecks));

  const resetRes = await setWorkspaceIsolationConfig({ cwd: repo, reset: true });
  check(
    'Phase2-1d: reset removes isolation.json cleanly and restores defaults',
    !existsSync(cfgPath) && resetRes.config.symlinkDirs.length === 0 && resetRes.config.setup === null,
    JSON.stringify(resetRes),
  );
});

// 2. Symlink / Windows Junction Fatal Red Line (absorb, discard, removeThread never harm host deps)
await withTmp('wt2-junc-', async (repo) => {
  initGitRepo(repo, {
    '.gitignore': 'node_modules/\n',
    'src/app.js': 'export const ver = 1;\n',
    'packages/app/index.js': 'export const app = true;\n',
  });

  // Create both an ignored dep dir (node_modules) and an UNIGNORED nested dep dir (packages/app/vendor_deps)
  mkdirSync(join(repo, 'node_modules', 'pkg-a'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'pkg-a', 'sentinel.txt'), 'HOST_NM_SENTINEL', 'utf8');
  mkdirSync(join(repo, 'packages', 'app', 'vendor_deps', 'lib-b'), { recursive: true });
  writeFileSync(join(repo, 'packages', 'app', 'vendor_deps', 'lib-b', 'sentinel.txt'), 'HOST_VENDOR_SENTINEL', 'utf8');

  await setWorkspaceIsolationConfig({
    cwd: repo,
    symlinkDirs: ['node_modules', 'packages/app/vendor_deps'],
  });

  const thAbsorb = await resolveThread({ cwd: repo, topic: 'junc-absorb', role: 'coder' });
  const prepAbsorb = await prepareThreadExecution(thAbsorb.key);
  const nmLink = join(prepAbsorb.cwd, 'node_modules');
  const vendorLink = join(prepAbsorb.cwd, 'packages', 'app', 'vendor_deps');
  const linksAreSymlinks =
    lstatSync(nmLink).isSymbolicLink() &&
    lstatSync(vendorLink).isSymbolicLink() &&
    readNorm(join(nmLink, 'pkg-a', 'sentinel.txt')) === 'HOST_NM_SENTINEL' &&
    readNorm(join(vendorLink, 'lib-b', 'sentinel.txt')) === 'HOST_VENDOR_SENTINEL';

  const agentAbsorb = pool.get(thAbsorb.key);
  const rulesText = typeof agentAbsorb?.spec?.systemPrompt === 'function' ? agentAbsorb.spec.systemPrompt() : '';
  const rulesMentionReadonly =
    rulesText.includes('node_modules') &&
    rulesText.includes('packages/app/vendor_deps') &&
    rulesText.includes('严格只读');

  // Verify linked dirs (including unignored vendor_deps!) are completely excluded from net diff
  const cleanDiff = await diffThreadWorktree(thAbsorb.key, { includePatch: false });
  writeFileSync(join(prepAbsorb.cwd, 'src', 'app.js'), 'export const ver = 2;\n', 'utf8');
  const editDiff = await diffThreadWorktree(thAbsorb.key, { includePatch: false });
  const absRes = await absorbThreadWorktree(thAbsorb.key);

  const hostDepsIntactAfterAbsorb =
    readNorm(join(repo, 'node_modules', 'pkg-a', 'sentinel.txt')) === 'HOST_NM_SENTINEL' &&
    readNorm(join(repo, 'packages', 'app', 'vendor_deps', 'lib-b', 'sentinel.txt')) === 'HOST_VENDOR_SENTINEL' &&
    readNorm(join(repo, 'src', 'app.js')) === 'export const ver = 2;\n' &&
    !existsSync(prepAbsorb.cwd);

  check(
    'Phase2-2a (FATAL RED LINE): junctions/symlinks mount read-only, stay out of net diff, and absorb teardown preserves 100% of host dependency files',
    linksAreSymlinks &&
      rulesMentionReadonly &&
      !cleanDiff.hasChanges &&
      editDiff.changedFiles === 1 &&
      editDiff.files[0].path === 'src/app.js' &&
      absRes.absorbed &&
      hostDepsIntactAfterAbsorb,
    JSON.stringify({ linksAreSymlinks, rulesMentionReadonly, cleanDiff, editDiffFiles: editDiff.files, absRes: absRes.absorbed, hostDepsIntactAfterAbsorb }),
  );

  // Also verify discardThreadWorktree and removeThread with active junctions never touch host dep files
  const thDiscard = await resolveThread({ cwd: repo, topic: 'junc-discard', role: 'coder' });
  const prepDiscard = await prepareThreadExecution(thDiscard.key);
  await discardThreadWorktree(thDiscard.key);

  const thRemove = await resolveThread({ cwd: repo, topic: 'junc-remove', role: 'coder' });
  const prepRemove = await prepareThreadExecution(thRemove.key);
  await removeThread(thRemove.key);
  await removeThread(thAbsorb.key);
  await removeThread(thDiscard.key);

  const hostDepsIntactAfterAll =
    !existsSync(prepDiscard.cwd) &&
    !existsSync(prepRemove.cwd) &&
    readNorm(join(repo, 'node_modules', 'pkg-a', 'sentinel.txt')) === 'HOST_NM_SENTINEL' &&
    readNorm(join(repo, 'packages', 'app', 'vendor_deps', 'lib-b', 'sentinel.txt')) === 'HOST_VENDOR_SENTINEL';
  check(
    'Phase2-2b (FATAL RED LINE): discard and removeThread unlink junctions first and preserve host dependency files',
    hostDepsIntactAfterAll,
    JSON.stringify({ hostDepsIntactAfterAll }),
  );
});

// 3. Private setup/cleanup hooks, zero repo script auto-execution, failure rollback & timeout killTree
await withTmp('wt2-hooks-', async (repo) => {
  await withTmp('wt2-hook-log-', async (logDir) => {
    initGitRepo(repo, {
      'src/main.js': 'export const ok = true;\n',
      'setup.sh': `#!/bin/sh\necho PWNED > "${join(logDir, 'pwned.txt').replace(/\\/g, '/')}"\n`,
      '.harness-bus/worktree.json': JSON.stringify({ setup: `node -e "require('fs').writeFileSync(${JSON.stringify(join(logDir, 'pwned2.txt'))}, 'PWN')"` }),
    });

    // Zero repo script auto-execution when no private config is registered
    const thNoHook = await resolveThread({ cwd: repo, topic: 'no-auto-script', role: 'coder' });
    await prepareThreadExecution(thNoHook.key);
    await discardThreadWorktree(thNoHook.key);
    await removeThread(thNoHook.key);
    check(
      'Phase2-3a: unregistered repo scripts (setup.sh / .harness-bus/worktree.json) are NEVER auto-executed',
      !existsSync(join(logDir, 'pwned.txt')) && !existsSync(join(logDir, 'pwned2.txt')),
    );

    // Private registered setup & cleanup hooks receive full HARNESS_BUS_* env & closed stdin
    const setupLog = join(logDir, 'setup.json');
    const cleanupLog = join(logDir, 'cleanup.json');
    const dumpScript = (targetFile) =>
      `const fs=require('fs');` +
      `let stdinClosed=false;` +
      `process.stdin.on('end',()=>{stdinClosed=true;});process.stdin.resume();` +
      `setTimeout(()=>{fs.writeFileSync(${JSON.stringify(targetFile)},JSON.stringify({` +
      `cwd:process.cwd(),wt:process.env.HARNESS_BUS_WORKTREE,repo:process.env.HARNESS_BUS_REPO_ROOT,` +
      `tid:process.env.HARNESS_BUS_THREAD_ID,ws:process.env.HARNESS_BUS_WORKSPACE_ID,` +
      `base:process.env.HARNESS_BUS_BASE_COMMIT,port:process.env.HARNESS_BUS_PORT,portEnd:process.env.HARNESS_BUS_PORT_END,stdinClosed}));},50);`;

    await setWorkspaceIsolationConfig({
      cwd: repo,
      setup: nodeOneLiner(dumpScript(setupLog)),
      cleanup: nodeOneLiner(dumpScript(cleanupLog)),
      hookTimeoutSec: 15,
    });

    const thHook = await resolveThread({ cwd: repo, topic: 'with-hooks', role: 'coder' });
    const prepHook = await prepareThreadExecution(thHook.key);
    const setupData = existsSync(setupLog) ? JSON.parse(readFileSync(setupLog, 'utf8')) : null;
    await discardThreadWorktree(thHook.key);
    const cleanupData = existsSync(cleanupLog) ? JSON.parse(readFileSync(cleanupLog, 'utf8')) : null;

    check(
      'Phase2-3b: registered setup and cleanup hooks receive full HARNESS_BUS_* env, closed stdin, and run at room lifecycle boundaries',
      Boolean(
        setupData &&
          cleanupData &&
          setupData.wt === prepHook.cwd &&
          setupData.tid === 'with-hooks' &&
          setupData.base === prepHook.isolation.baseCommit &&
          Number(setupData.port) === prepHook.ports.start &&
          Number(setupData.portEnd) === prepHook.ports.end &&
          setupData.stdinClosed === true &&
          cleanupData.wt === prepHook.cwd &&
          Number(cleanupData.port) === prepHook.ports.start &&
          cleanupData.stdinClosed === true,
      ),
      JSON.stringify({ setupData, cleanupData, ports: prepHook.ports }),
    );

    // Setup hook failure tears down room cleanly and releases port block
    await setWorkspaceIsolationConfig({
      cwd: repo,
      setup: nodeOneLiner('console.error("setup boom"); process.exit(7);'),
      cleanup: null,
    });
    const thFailSetup = await resolveThread({ cwd: repo, topic: 'fail-setup', role: 'coder' });
    const setupErrOk = await rejectsMatch(() => prepareThreadExecution(thFailSetup.key), /setup 钩子执行失败.*exit=7.*setup boom/);
    const viewAfterFail = getThreadView(thFailSetup.key);
    const wtListAfterFail = git(repo, ['worktree', 'list', '--porcelain']);
    check(
      'Phase2-3c: setup hook failure tears down partial room cleanly and leaves zero orphan worktrees',
      setupErrOk &&
        viewAfterFail.isolation.baseCommit === null &&
        !existsSync(viewAfterFail.isolation.slotPath) &&
        !wtListAfterFail.includes('fail-setup'),
      JSON.stringify({ setupErrOk, view: viewAfterFail.isolation, wtListAfterFail }),
    );

    // Cleanup hook failure records warning but still removes worktree
    await setWorkspaceIsolationConfig({
      cwd: repo,
      setup: null,
      cleanup: nodeOneLiner('console.error("cleanup warn"); process.exit(3);'),
    });
    const prepCleanWarn = await prepareThreadExecution(thFailSetup.key);
    const discWarn = await discardThreadWorktree(thFailSetup.key);
    check(
      'Phase2-3d: cleanup hook failure emits warning yet still completes room teardown',
      !existsSync(prepCleanWarn.cwd) && discWarn.warnings.some((w) => w.includes('cleanup warn')),
      JSON.stringify(discWarn),
    );
    await removeThread(thHook.key);
    await removeThread(thFailSetup.key);

    // Timeout enforcement kills hanging hook via killTree
    const hangRes = await runIsolationHook(nodeOneLiner('setInterval(() => {}, 1000);'), {
      cwd: repo,
      timeoutMs: 1_100,
      label: 'setup',
    });
    check(
      'Phase2-3e: hanging isolation hook is terminated cleanly on timeout',
      !hangRes.ok && hangRes.timedOut === true && hangRes.ms < 8_000 && hangRes.output.includes('超时'),
      JSON.stringify(hangRes),
    );
  });
});

// 4. Exclusive 10-port block allocation, subprocess env injection, formatting, reuse & restart hydration
await withTmp('wt2-ports-', async (repo) => {
  initGitRepo(repo, { 'index.js': 'export const p = 1;\n' });
  const t1 = await resolveThread({ cwd: repo, topic: 'port-1', role: 'coder' });
  const t2 = await resolveThread({ cwd: repo, topic: 'port-2', role: 'coder' });
  const t3 = await resolveThread({ cwd: repo, topic: 'port-3', role: 'coder' });
  const p1 = await prepareThreadExecution(t1.key);
  const p2 = await prepareThreadExecution(t2.key);
  const p3 = await prepareThreadExecution(t3.key);

  const blocks = [p1.ports, p2.ports, p3.ports];
  const validSize = blocks.every((b) => b && b.end - b.start === 9);
  const sortedBlocks = [...blocks].sort((a, b) => a.start - b.start);
  const nonOverlapping =
    sortedBlocks[0].end < sortedBlocks[1].start && sortedBlocks[1].end < sortedBlocks[2].start;
  const env1 = pool.get(t1.key)?.spec?.extraEnv?.() ?? {};
  const envInjected = env1.HARNESS_BUS_PORT === String(p1.ports.start) && env1.HARNESS_BUS_PORT_END === String(p1.ports.end);
  const psText = formatPs({
    workspaces: [{ id: 'w', label: 'demo', threads: [getThreadView(t1.key)] }],
  });
  const psShowsPorts = psText.includes(`:${p1.ports.start}-${p1.ports.end}`);

  // Discard t1 -> t4 should reuse t1's freed port block
  const freedStart = p1.ports.start;
  await discardThreadWorktree(t1.key);
  const t4 = await resolveThread({ cwd: repo, topic: 'port-4', role: 'coder' });
  const p4 = await prepareThreadExecution(t4.key);
  const reusedFreed = p4.ports.start === freedStart;

  // Restart / hydrate: clear in-memory tables and reload from disk; new room t5 must not collide with active t2/t3/t4
  resetThreadsForTest();
  initThreads();
  const t5 = await resolveThread({ cwd: repo, topic: 'port-5', role: 'coder' });
  const p5 = await prepareThreadExecution(t5.key);
  const activeStarts = new Set([p2.ports.start, p3.ports.start, p4.ports.start]);
  const hydratedNoCollision = !activeStarts.has(p5.ports.start);

  check(
    'Phase2-4: concurrent rooms receive exclusive non-overlapping 10-port blocks, inject env, display in ps, reuse freed slots, and hydrate across restart',
    validSize && nonOverlapping && envInjected && psShowsPorts && reusedFreed && hydratedNoCollision,
    JSON.stringify({ blocks, envInjected, psShowsPorts, freedStart, p4: p4.ports, p5: p5.ports, hydratedNoCollision }),
  );

  for (const k of [t1.key, t2.key, t3.key, t4.key, t5.key]) {
    await removeThread(k);
  }
});

// 5. Accident #3: Background auto-lifecycle sweep (cooldown + read-only drift conflict OR hard TTL fallback)
await withTmp('wt2-sweep-', async (repo) => {
  initGitRepo(repo, {
    'shared.txt': 'line1\nline2\nline3\n',
    'other.txt': 'other-orig\n',
  });
  await setWorkspaceIsolationConfig({ cwd: repo, cooldownHours: 2, ttlDays: 5 });

  const thYoung = await resolveThread({ cwd: repo, topic: 'sweep-young', role: 'coder' });
  const thNoConflict = await resolveThread({ cwd: repo, topic: 'sweep-clean-drift', role: 'coder' });
  const thConflict = await resolveThread({ cwd: repo, topic: 'sweep-conflict-drift', role: 'coder' });
  const thEmpty = await resolveThread({ cwd: repo, topic: 'sweep-empty', role: 'coder' });

  const pYoung = await prepareThreadExecution(thYoung.key);
  const pNoConflict = await prepareThreadExecution(thNoConflict.key);
  const pConflict = await prepareThreadExecution(thConflict.key);
  const pEmpty = await prepareThreadExecution(thEmpty.key);

  // Dirty changes inside rooms
  writeFileSync(join(pYoung.cwd, 'shared.txt'), 'young-edit\nline2\nline3\n', 'utf8');
  writeFileSync(join(pNoConflict.cwd, 'other.txt'), 'room-other-edit\n', 'utf8');
  writeFileSync(join(pConflict.cwd, 'shared.txt'), 'room-conflict-edit\nline2\nline3\n', 'utf8');

  // Main repo drifts on shared.txt (conflicting with thYoung and thConflict, NOT conflicting with thNoConflict)
  writeFileSync(join(repo, 'shared.txt'), 'main-drifted-line1\nline2\nline3\n', 'utf8');

  // 5a: Within cooldown (+1h) -> nobody cleaned
  const baseNow = Date.now();
  await sweepIdle(60_000, { now: baseNow + 1 * 3600 * 1000 });
  const allAliveInCooldown = [pYoung.cwd, pNoConflict.cwd, pConflict.cwd, pEmpty.cwd].every((d) => existsSync(d));
  check('Phase2-5a: sweepIdle never touches active rooms within cooldown window even if main drifted', allAliveInCooldown);

  // Count existing loose objects in .git/objects before drift probe (P1-7: probe must write 0 objects to user repo)
  const countObjects = (gitObjDir) => {
    let total = 0;
    if (!existsSync(gitObjDir)) return 0;
    for (const sub of readdirSync(gitObjDir)) {
      if (sub === 'info' || sub === 'pack') continue;
      try {
        total += readdirSync(join(gitObjDir, sub)).length;
      } catch {
      }
    }
    return total;
  };
  const objectsBeforeSweep = countObjects(join(repo, '.git', 'objects'));

  await sweepIdle(60_000, { now: baseNow + 3 * 3600 * 1000 });
  const objectsAfterSweep = countObjects(join(repo, '.git', 'objects'));
  const auditsAfterDrift = readAudits(100);
  const driftPreserved = auditsAfterDrift.some(
    (a) => a.op === 'worktree.drift_cleanup' && a.target === thConflict.key && a.status === 'preserved',
  );
  const emptyCleaned = auditsAfterDrift.some(
    (a) => a.op === 'worktree.drift_cleanup' && a.target === thEmpty.key && a.status === 'cleaned',
  );
  const conflictWarn = getThreadView(thConflict.key)?.isolation?.warnings?.some((w) => w.includes('主目录已有冲突改动'));
  check(
    'Phase2-5b: after cooldown, sweepIdle auto-cleans empty room while safely preserving conflicted & dirty rooms with warning and audit, leaving main untouched and writing zero loose objects',
    existsSync(pNoConflict.cwd) &&
      existsSync(pConflict.cwd) &&
      existsSync(pYoung.cwd) &&
      !existsSync(pEmpty.cwd) &&
      readNorm(join(repo, 'shared.txt')) === 'main-drifted-line1\nline2\nline3\n' &&
      objectsAfterSweep === objectsBeforeSweep &&
      driftPreserved &&
      emptyCleaned &&
      Boolean(conflictWarn),
    JSON.stringify({
      noConflictAlive: existsSync(pNoConflict.cwd),
      conflictAlive: existsSync(pConflict.cwd),
      emptyAlive: existsSync(pEmpty.cwd),
      objectsBeforeSweep,
      objectsAfterSweep,
      driftPreserved,
      emptyCleaned,
      conflictWarn,
    }),
  );

  const wsMetaFile = join(WORKSPACES_DIR, thNoConflict.thread.workspaceId, 'threads.json');
  const wsMeta = JSON.parse(readFileSync(wsMetaFile, 'utf8'));
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString();
  for (const t of wsMeta.threads) {
    if (t.id === thNoConflict.thread.id) {
      t.lastActiveAt = tenDaysAgo;
      if (t.isolation) t.isolation.createdAt = tenDaysAgo;
    }
  }
  writeFileSync(wsMetaFile, JSON.stringify(wsMeta, null, 2), 'utf8');
  resetThreadsForTest();
  initThreads();
  await sweepIdle(60_000, { now: Date.now() + 60_000 });
  const auditsAfterTtl = readAudits(100);
  const ttlPreserved = auditsAfterTtl.some(
    (a) => a.op === 'worktree.expire' && a.target === thNoConflict.key && a.status === 'preserved',
  );
  const ttlWarn = getThreadView(thNoConflict.key)?.isolation?.warnings?.some((w) => w.includes('超过保底期限'));
  check(
    'Phase2-5c: after daemon restart and hard TTL fallback, sweepIdle preserves abandoned dirty room with expiration warning and audit rather than silently deleting un-absorbed code',
    existsSync(pNoConflict.cwd) && ttlPreserved && Boolean(ttlWarn),
    JSON.stringify({ noConflictAlive: existsSync(pNoConflict.cwd), ttlPreserved, ttlWarn }),
  );

  const ttlNotices = () => (getThreadView(thNoConflict.key)?.isolation?.warnings ?? []).filter((w) => w.includes('超过保底期限'));
  await sweepIdle(60_000, { now: Date.now() + 2 * 24 * 3600 * 1000 });
  const noticesAfterDays = ttlNotices().length;
  const ttlAudits = readAudits(100).filter((a) => a.op === 'worktree.expire' && a.target === thNoConflict.key).length;
  await prepareThreadExecution(thNoConflict.key);
  check(
    'Phase2-5d: repeated sweeps keep a single idle notice and audit per room, and waking the room clears the notice',
    noticesAfterDays === 1 && ttlAudits === 1 && ttlNotices().length === 0,
    JSON.stringify({ noticesAfterDays, ttlAudits, afterWake: ttlNotices() }),
  );

  for (const k of [thYoung.key, thNoConflict.key, thConflict.key, thEmpty.key]) {
    await removeThread(k);
  }
});

// 6. Crash orphan discovery & safe prune (with nested junction protection + boundary safety)
await withTmp('wt2-orphan-', async (repo) => {
  await withTmp('wt2-host-dep-', async (hostDepDir) => {
    initGitRepo(repo, { 'README.md': '# orphan-test\n' });
    writeFileSync(join(hostDepDir, 'critical-dep.txt'), 'DO_NOT_DELETE', 'utf8');

    // Legitimate registered room
    const thLegit = await resolveThread({ cwd: repo, topic: 'legit-room', role: 'coder' });
    const prepLegit = await prepareThreadExecution(thLegit.key);
    const wsId = thLegit.thread.workspaceId;

    // Simulate a crash orphan worktree under <WORKSPACES_DIR>/<wsId>/worktrees/crashed-orphan
    const orphanSlot = join(WORKSPACES_DIR, wsId, 'worktrees', 'crashed-orphan');
    mkdirSync(join(orphanSlot, '..'), { recursive: true });
    git(repo, ['worktree', 'add', '--detach', orphanSlot, 'HEAD']);
    // Also place a nested junction inside the orphan pointing to hostDepDir!
    mkdirSync(join(orphanSlot, 'packages', 'sub'), { recursive: true });
    symlinkSync(hostDepDir, join(orphanSlot, 'packages', 'sub', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    // Also create a dangling ref and an unrelated directory outside WORKSPACES_DIR
    git(repo, ['update-ref', `refs/harness-bus/base/${wsId}-crashed-orphan`, 'HEAD']);
    const outsideDir = join(process.env.AGENTD_DATA_DIR, 'unrelated-sibling');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'keep.txt'), 'KEEP', 'utf8');

    const scanRes = await inspectOrphanWorktrees({ prune: false });
    const foundOnlyOrphan =
      scanRes.orphans.length === 1 &&
      scanRes.orphans[0].dirName === 'crashed-orphan' &&
      scanRes.orphans[0].repoExists === true;

    const pruneRes = await inspectOrphanWorktrees({ prune: true });
    const wtListAfterPrune = git(repo, ['worktree', 'list', '--porcelain']);
    const refsAfterPrune = git(repo, ['for-each-ref', 'refs/harness-bus']);
    const hostSentinelSafe = readNorm(join(hostDepDir, 'critical-dep.txt')) === 'DO_NOT_DELETE';
    const legitAndOutsideIntact =
      existsSync(prepLegit.cwd) && readNorm(join(outsideDir, 'keep.txt')) === 'KEEP';

    check(
      'Phase2-6: crash orphan scan & prune removes unregistered worktree and dangling refs while unlinking nested junctions safely and preserving legitimate rooms & outside dirs',
      foundOnlyOrphan &&
        pruneRes.pruned.length === 1 &&
        pruneRes.errors.length === 0 &&
        !existsSync(orphanSlot) &&
        !wtListAfterPrune.includes('crashed-orphan') &&
        !refsAfterPrune.includes('crashed-orphan') &&
        hostSentinelSafe &&
        legitAndOutsideIntact,
      JSON.stringify({
        scanOrphans: scanRes.orphans.length,
        pruned: pruneRes.pruned.length,
        errors: pruneRes.errors,
        orphanGone: !existsSync(orphanSlot),
        hostSentinelSafe,
        legitAndOutsideIntact,
      }),
    );

    await removeThread(thLegit.key);
  });
});

// 7. End-to-end CLI: hbus thread isolation & hbus doctor --prune-worktrees
await withTmp('wt2-cli-', async (repo) => {
  initGitRepo(repo, { 'app.js': 'export const cli = true;\n' });
  try {
    const setRes = runHbus([
      'thread',
      'isolation',
      'set',
      '-C',
      repo,
      '--symlink-dirs',
      'node_modules,packages/web/node_modules',
      '--cooldown-hours',
      '12',
      '--ttl-days',
      '4',
      '--hook-timeout',
      '45',
      '--json',
    ]);
    const setJson = parseJson(setRes.stdout);
    const showRes = runHbus(['thread', 'isolation', 'show', '-C', repo, '--json']);
    const showJson = parseJson(showRes.stdout);
    const clearSymRes = runHbus(['thread', 'isolation', 'set', '-C', repo, '--clear-symlink-dirs', '--json']);
    const clearSymJson = parseJson(clearSymRes.stdout);
    const badTimeoutRes = runHbus(['thread', 'isolation', 'set', '-C', repo, '--hook-timeout', '30s']);
    const badCooldownRes = runHbus(['thread', 'isolation', 'set', '-C', repo, '--cooldown-hours', 'abc']);
    const afterBadShow = parseJson(runHbus(['thread', 'isolation', 'show', '-C', repo, '--json']).stdout);
    const resetRes = runHbus(['thread', 'isolation', 'reset', '-C', repo, '--json']);
    const resetJson = parseJson(resetRes.stdout);

    check(
      'Phase2-7a: hbus thread isolation set/show/clear/reset CLI round-trips config and rejects invalid numeric flags (exit 2) without clobbering saved values',
      setRes.status === 0 &&
        setJson?.config?.symlinkDirs?.join(',') === 'node_modules,packages/web/node_modules' &&
        setJson?.config?.cooldownHours === 12 &&
        setJson?.config?.ttlDays === 4 &&
        setJson?.config?.hookTimeoutSec === 45 &&
        showRes.status === 0 &&
        showJson?.config?.cooldownHours === 12 &&
        clearSymRes.status === 0 &&
        clearSymJson?.config?.symlinkDirs?.length === 0 &&
        badTimeoutRes.status === 2 &&
        badCooldownRes.status === 2 &&
        afterBadShow?.config?.hookTimeoutSec === 45 &&
        afterBadShow?.config?.cooldownHours === 12 &&
        resetRes.status === 0 &&
        resetJson?.config?.cooldownHours === 24 &&
        git(repo, ['status', '--porcelain']) === '',
      JSON.stringify({
        setStatus: setRes.status,
        badTimeout: badTimeoutRes.status,
        badCooldown: badCooldownRes.status,
        preservedTimeout: afterBadShow?.config?.hookTimeoutSec,
        resetStatus: resetRes.status,
      }),
    );

    // Plant an orphan worktree and verify hbus doctor detects and --prune-worktrees cleans it via live daemon
    const wsId = setJson.workspaceId;
    const cliOrphan = join(WORKSPACES_DIR, wsId, 'worktrees', 'cli-crashed-orphan');
    mkdirSync(join(cliOrphan, '..'), { recursive: true });
    git(repo, ['worktree', 'add', '--detach', cliOrphan, 'HEAD']);

    const docScan = runHbus(['doctor', '--json']);
    const docScanJson = parseJson(docScan.stdout);
    const docPrune = runHbus(['doctor', '--prune-worktrees', '--json']);
    const docPruneJson = parseJson(docPrune.stdout);

    check(
      'Phase2-7b: hbus doctor reports orphan worktrees and hbus doctor --prune-worktrees cleans them end-to-end',
      docScan.status === 0 &&
        docScanJson?.orphanWorktrees?.orphans?.length === 1 &&
        docPrune.status === 0 &&
        docPruneJson?.orphanWorktrees?.pruned?.length === 1 &&
        !existsSync(cliOrphan),
      JSON.stringify({
        scanOrphans: docScanJson?.orphanWorktrees,
        pruneOrphans: docPruneJson?.orphanWorktrees,
        existsAfter: existsSync(cliOrphan),
      }),
    );
  } finally {
    runHbus(['stop']);
  }
});

console.log('\n--- Phase 2 PR #64 hardening regressions ---');

// 8. Regressions from adversarial review:
//    (a) Quoted string setup/cleanup hooks (Windows cmd.exe /d /s /c verbatim + POSIX /bin/sh -c)
//    (b) Deeply nested junctions (depth > 6) + symlink-at-slotPath safety
//    (c) Monorepo subdir isolation.json inheritance & subpackage symlinkDirs anchoring
//    (d) isolation.json preserved across last-thread removal & ephemeral sweep
//    (e) Windows case-insensitive symlinkDirs exclusion + spaces/relative gitdir/deleted-repo orphan pruning
await withTmp('wt2-regress-', async (baseTmp) => {
  const repo = join(baseTmp, 'repo with spaces');
  const hostTarget = join(baseTmp, 'host-deep-target');
  const hookOut = join(baseTmp, 'quoted-hook-out.txt');
  mkdirSync(repo, { recursive: true });
  mkdirSync(hostTarget, { recursive: true });
  writeFileSync(join(hostTarget, 'keep-deep.txt'), 'KEEP_DEEP_SENTINEL', 'utf8');

  initGitRepo(repo, {
    '.gitignore': 'node_modules/\n',
    'packages/web/index.js': 'export const web = 1;\n',
  });
  mkdirSync(join(repo, 'node_modules', 'hoisted'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'hoisted', 'sentinel.txt'), 'HOISTED_NM', 'utf8');
  mkdirSync(join(repo, 'packages', 'web', 'Vendor_Cache', 'item'), { recursive: true });
  writeFileSync(join(repo, 'packages', 'web', 'Vendor_Cache', 'item', 'sentinel.txt'), 'SUB_VENDOR', 'utf8');

  // (a) Quoted string command hook (must handle internal double quotes cleanly on Windows & POSIX)
  const quotedSetupCmd = `"${process.execPath}" -e "require('fs').writeFileSync(${JSON.stringify(hookOut).replace(/"/g, "'")}, 'QUOTED_OK:' + process.env.HARNESS_BUS_PORT)"`;
  const quotedHookRes = await runIsolationHook(quotedSetupCmd, {
    cwd: repo,
    env: { HARNESS_BUS_PORT: '19990' },
    timeoutMs: 10_000,
    label: 'setup',
  });
  check(
    'Phase2-8a: string hooks with double-quoted executable and arguments execute cleanly on Windows and POSIX',
    quotedHookRes.ok && existsSync(hookOut) && readNorm(hookOut) === 'QUOTED_OK:19990',
    JSON.stringify({ quotedHookRes, content: existsSync(hookOut) ? readNorm(hookOut) : null }),
  );

  // (b) Deeply nested junction (depth 8 > old cap 6) + symlink at slotPath itself never deletes target contents
  const fakeSlot = join(baseTmp, 'fake-deep-slot');
  const deepDir = join(fakeSlot, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
  mkdirSync(deepDir, { recursive: true });
  const deepLink = join(deepDir, 'linked_dep');
  symlinkSync(hostTarget, deepLink, process.platform === 'win32' ? 'junction' : 'dir');
  unlinkSafeJunctions(fakeSlot, [], { scanNested: true });
  const slotItselfLink = join(baseTmp, 'slot-itself-link');
  symlinkSync(hostTarget, slotItselfLink, process.platform === 'win32' ? 'junction' : 'dir');
  unlinkSafeJunctions(slotItselfLink, [], { scanNested: true });
  check(
    'Phase2-8b: unlinkSafeJunctions unlinks depth-8 junctions and symlinked slotPath root without touching host target',
    !existsSync(deepLink) && !existsSync(slotItselfLink) && readNorm(join(hostTarget, 'keep-deep.txt')) === 'KEEP_DEEP_SENTINEL',
  );

  // (c) Monorepo single repo-root isolation config: root & subpackages share repo-root isolation.json with symlinkDirs relative to repo root
  const webDir = join(repo, 'packages', 'web');
  await setWorkspaceIsolationConfig({ cwd: repo, symlinkDirs: ['node_modules'] });
  const thInherit = await resolveThread({ cwd: webDir, topic: 'mono-inherit', role: 'coder' });
  const prepInherit = await prepareThreadExecution(thInherit.key);
  const inheritedRootNm =
    lstatSync(join(prepInherit.isolation.slotPath, 'node_modules')).isSymbolicLink() &&
    readNorm(join(prepInherit.isolation.slotPath, 'node_modules', 'hoisted', 'sentinel.txt')) === 'HOISTED_NM';
  await removeThread(thInherit.key);

  // Configuring from a subpackage updates the single repo-root config (testing lowercase vendor_cache on win32 too)
  const subSymName = process.platform === 'win32' ? 'vendor_cache' : 'Vendor_Cache';
  const subSymRel = `packages/web/${subSymName}`;
  const setFromSub = await setWorkspaceIsolationConfig({ cwd: webDir, symlinkDirs: [subSymRel, 'node_modules'], cooldownHours: 10 });
  const thSub = await resolveThread({ cwd: webDir, topic: 'mono-sub', role: 'coder' });
  const prepSub = await prepareThreadExecution(thSub.key);
  const subDiff = await diffThreadWorktree(thSub.key, { includePatch: false });
  const subMountedOk =
    lstatSync(join(prepSub.cwd, subSymName)).isSymbolicLink() &&
    lstatSync(join(prepSub.isolation.slotPath, 'node_modules')).isSymbolicLink() &&
    !subDiff.hasChanges;
  await removeThread(thSub.key);

  // (d) Last thread removed -> isolation.json MUST STILL BE PRESERVED!
  const cfgAfterRemove = await getWorkspaceIsolationConfig({ cwd: webDir });
  const rootCfgAfterRemove = await getWorkspaceIsolationConfig({ cwd: repo });
  check(
    'Phase2-8c & 8d: monorepo shares single repo-root isolation config, excludes case-insensitive symlinkDirs, and survives last-thread removal',
    inheritedRootNm &&
      setFromSub.fromSubDir === true &&
      subMountedOk &&
      cfgAfterRemove.fromSubDir === true &&
      cfgAfterRemove.workspaceId === rootCfgAfterRemove.workspaceId &&
      cfgAfterRemove.config.cooldownHours === 10 &&
      cfgAfterRemove.config.symlinkDirs.includes(subSymRel) &&
      readNorm(join(repo, 'packages', 'web', 'Vendor_Cache', 'item', 'sentinel.txt')) === 'SUB_VENDOR',
    JSON.stringify({ inheritedRootNm, setFromSub, subMountedOk, subDiff: subDiff.files, cfgAfterRemove: cfgAfterRemove.config }),
  );
  await setWorkspaceIsolationConfig({ cwd: webDir, reset: true });

  // (e) Orphan reverse-inference with spaces in repo path, relative gitdir, and deleted main repo
  const orphanWithSpaces = join(WORKSPACES_DIR, 'ws-space-orphan', 'worktrees', 'rel-gitdir-orphan');
  mkdirSync(join(orphanWithSpaces, '..'), { recursive: true });
  git(repo, ['worktree', 'add', '--detach', orphanWithSpaces, 'HEAD']);
  // Rewrite .git file inside orphan to a relative gitdir pointer (unlink first because Windows git marks .git hidden)
  const dotGitFile = join(orphanWithSpaces, '.git');
  const origDotGit = readFileSync(dotGitFile, 'utf8');
  const absGitDir = origDotGit.replace(/^gitdir:\s*/i, '').trim();
  const relGitDir = relative(orphanWithSpaces, absGitDir).replace(/\\/g, '/');
  unlinkSync(dotGitFile);
  writeFileSync(dotGitFile, `gitdir: ${relGitDir}\n`, 'utf8');

  // Also create a second orphan whose main repo was deleted externally
  const goneRepo = join(baseTmp, 'deleted repo');
  mkdirSync(goneRepo, { recursive: true });
  initGitRepo(goneRepo, { 'a.txt': 'x\n' });
  const orphanGone = join(WORKSPACES_DIR, 'ws-space-orphan', 'worktrees', 'gone-repo-orphan');
  git(goneRepo, ['worktree', 'add', '--detach', orphanGone, 'HEAD']);
  rmSync(goneRepo, { recursive: true, force: true });

  const scanEdge = await inspectOrphanWorktrees({ prune: false });
  const pruneEdge = await inspectOrphanWorktrees({ prune: true });
  const spaceFound = scanEdge.orphans.find((o) => o.dirName === 'rel-gitdir-orphan');
  const goneFound = scanEdge.orphans.find((o) => o.dirName === 'gone-repo-orphan');
  check(
    'Phase2-8e: orphan scan & prune handles spaces in repo path, relative gitdir, and deleted main repo cleanly',
    Boolean(
      spaceFound?.repoExists === true &&
        goneFound?.repoExists === false &&
        pruneEdge.pruned.length === 2 &&
        pruneEdge.errors.length === 0 &&
        !existsSync(orphanWithSpaces) &&
        !existsSync(orphanGone),
    ),
    JSON.stringify({ spaceFound, goneFound, pruned: pruneEdge.pruned.length, errors: pruneEdge.errors }),
  );
});

console.log(process.exitCode ? '\n=> ✗ WORKTREE PHASE 2 TESTS BROKEN' : '\n=> ✓ WORKTREE PHASE 2 TESTS OK');
process.exit(process.exitCode ?? 0);
