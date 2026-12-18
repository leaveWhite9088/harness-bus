import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const {
  HEAVY_GIT_TIMEOUT_MS,
  gitExec,
  isPathInCone,
  normalizeScopeDirs,
} = await import('../../core/threads/git.mjs');
const { waitForProcessExit } = await import('../../core/base/index.mjs');
const { probeRoomDrift } = await import('../../core/threads/worktree.mjs');
const {
  absorbThreadWorktree,
  diffThreadWorktree,
  discardThreadWorktree,
  findThreadByKey,
  getThreadView,
  prepareThreadExecution,
  removeThread,
  resetThreadsForTest,
  resolveThread,
} = await import('../../core/threads/index.mjs');
const { check } = await import('../lib/scheduler.mjs');
const { rejectsMatch, withTmp } = await import('../lib/helpers.mjs');

console.log('\n=== worktree sparse monorepo & git reliability ===\n');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Sparse Test',
  GIT_AUTHOR_EMAIL: 'sparse@harness-bus.local',
  GIT_COMMITTER_NAME: 'Sparse Test',
  GIT_COMMITTER_EMAIL: 'sparse@harness-bus.local',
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

function createMonorepoFixture(repo, { untrackedCount = 1050 } = {}) {
  initRepo(repo, {
    '.gitignore': '.env\n.env.*\n',
    'root.txt': 'root-v1\n',
    'apps/shared.json': '{"shared":1}\n',
    'apps/target/index.js': 'export const target = 1;\n',
    'apps/target/remove-me.txt': 'obsolete in target\n',
    'apps/sibling/tracked.js': 'export const sib = 1;\n',
    'apps/sibling/keep-other.js': 'export const keep = 1;\n',
    'apps/sibling/deleted-in-main.txt': 'will be deleted in main\n',
    'other-bench/base.txt': 'bench-base\n',
  });

  // 1000+ untracked files in other-bench
  for (let i = 0; i < untrackedCount; i += 1) {
    const bucket = `b${Math.floor(i / 200)}`;
    const dir = join(repo, 'other-bench', 'untracked', bucket);
    if (i % 200 === 0) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `u-${i}.txt`), `untracked-${i}\n`, 'utf8');
  }

  // Uncommitted modification and uncommitted deletion in sibling dir
  writeFileSync(join(repo, 'apps', 'sibling', 'tracked.js'), 'export const sib = "main-dirty";\n', 'utf8');
  unlinkSync(join(repo, 'apps', 'sibling', 'deleted-in-main.txt'));

  // Ignored .env files at root, ancestor, target, and sibling dirs
  writeFileSync(join(repo, '.env'), 'ROOT_ENV=1\n', 'utf8');
  writeFileSync(join(repo, 'apps', '.env'), 'APPS_ENV=1\n', 'utf8');
  writeFileSync(join(repo, 'apps', 'target', '.env'), 'TARGET_ENV=1\n', 'utf8');
  writeFileSync(join(repo, 'apps', 'sibling', '.env'), 'SIBLING_ENV=1\n', 'utf8');
  writeFileSync(join(repo, 'other-bench', '.env'), 'OTHER_ENV=1\n', 'utf8');
}

// 0. Cone path normalization & matching unit checks
{
  const norm = normalizeScopeDirs(['apps\\target/', './apps/target', '.', '', 'apps/target/sub']);
  const emptyNorm = normalizeScopeDirs(['.', '']);
  check(
    'Cone helpers normalize scopeDirs, expose HEAVY_GIT_TIMEOUT_MS, and match Git --cone semantics',
    HEAVY_GIT_TIMEOUT_MS === 300_000 &&
      norm.join(',') === 'apps/target' &&
      emptyNorm.length === 0 &&
      isPathInCone('root.txt', norm) === true &&
      isPathInCone('apps/shared.json', norm) === true &&
      isPathInCone('apps/target', norm) === true &&
      isPathInCone('apps/target/src/a.js', norm) === true &&
      isPathInCone('apps/target/nested/', norm) === true &&
      isPathInCone('apps/sibling/tracked.js', norm) === false &&
      isPathInCone('apps/sibling/', norm) === false &&
      isPathInCone('other-bench/base.txt', norm) === false &&
      isPathInCone('other-bench/', norm) === false &&
      isPathInCone('apps/', norm) === false &&
      isPathInCone('apps/sibling/tracked.js', null) === true,
    JSON.stringify({ norm, emptyNorm }),
  );
}

// 1 & 2. Monorepo sparse checkout (-C <repo>/apps/target & -C <repo> --dir apps/target),
//        in-cone edit/add/delete, diff, probeRoomDrift, absorb & discard with 0 sibling damage
await withTmp('wt-sparse-mono-', async (tmp) => {
  const repo = join(tmp, 'mono');
  const untrackedCount = 1050;
  createMonorepoFixture(repo, { untrackedCount });

  // 1a. -C <repo>/apps/target
  const targetDir = join(repo, 'apps', 'target');
  const thSubCwd = await resolveThread({ cwd: targetDir, topic: 'sparse-sub-cwd', role: 'coder' });
  const prepSubCwd = await prepareThreadExecution(thSubCwd.key);
  const slot1 = prepSubCwd.isolation.slotPath;
  const status1 = git(slot1, ['status', '--porcelain']);

  check(
    'Scenario 1a (-C <repo>/apps/target): enables sparse cone checkout, copies only in-cone .env, excludes sibling/other-bench, and leaves clean git status',
    Array.isArray(prepSubCwd.isolation.sparseDirs) &&
      prepSubCwd.isolation.sparseDirs.join(',') === 'apps/target' &&
      prepSubCwd.cwd.replace(/\\/g, '/').endsWith('/apps/target') &&
      existsSync(join(slot1, 'root.txt')) &&
      existsSync(join(slot1, 'apps', 'shared.json')) &&
      existsSync(join(slot1, 'apps', 'target', 'index.js')) &&
      readNorm(join(slot1, '.env')) === 'ROOT_ENV=1\n' &&
      readNorm(join(slot1, 'apps', '.env')) === 'APPS_ENV=1\n' &&
      readNorm(join(slot1, 'apps', 'target', '.env')) === 'TARGET_ENV=1\n' &&
      !existsSync(join(slot1, 'apps', 'sibling')) &&
      !existsSync(join(slot1, 'other-bench')) &&
      !existsSync(join(slot1, 'apps', 'sibling', '.env')) &&
      status1 === '',
    JSON.stringify({ sparseDirs: prepSubCwd.isolation.sparseDirs, copied: prepSubCwd.copiedConfigs, status1 }),
  );

  // 1b. -C <repo> --dir apps/target
  const thDirFlag = await resolveThread({ cwd: repo, dir: 'apps/target', topic: 'sparse-dir-flag', role: 'coder' });
  const prepDirFlag = await prepareThreadExecution(thDirFlag.key);
  const slot2 = prepDirFlag.isolation.slotPath;
  const status2 = git(slot2, ['status', '--porcelain']);

  check(
    'Scenario 1b (-C <repo> --dir apps/target): enables identical sparse cone checkout with clean git status and zero sibling leakage',
    Array.isArray(prepDirFlag.isolation.sparseDirs) &&
      prepDirFlag.isolation.sparseDirs.join(',') === 'apps/target' &&
      prepDirFlag.cwd.replace(/\\/g, '/').endsWith('/apps/target') &&
      existsSync(join(slot2, 'root.txt')) &&
      existsSync(join(slot2, 'apps', 'shared.json')) &&
      existsSync(join(slot2, 'apps', 'target', 'index.js')) &&
      readNorm(join(slot2, 'apps', 'target', '.env')) === 'TARGET_ENV=1\n' &&
      !existsSync(join(slot2, 'apps', 'sibling')) &&
      !existsSync(join(slot2, 'other-bench')) &&
      status2 === '',
    JSON.stringify({ sparseDirs: prepDirFlag.isolation.sparseDirs, status2 }),
  );

  // 2. Edit/add/delete target files and root file -> diff, probeRoomDrift, absorb, discard
  writeFileSync(join(slot1, 'apps', 'target', 'index.js'), 'export const target = 2;\n', 'utf8');
  writeFileSync(join(slot1, 'apps', 'target', 'added.js'), 'export const added = true;\n', 'utf8');
  unlinkSync(join(slot1, 'apps', 'target', 'remove-me.txt'));
  writeFileSync(join(slot1, 'root.txt'), 'root-v2\n', 'utf8');

  const diff1 = await diffThreadWorktree(thSubCwd.key, { includePatch: false });
  const diff1Summary = diff1.files.map((f) => `${f.status}:${f.path}`).sort();

  const found1 = findThreadByKey(thSubCwd.key);
  const drift1 = await probeRoomDrift(found1.ws, found1.th);
  const abs1 = await absorbThreadWorktree(thSubCwd.key);

  // Discard second room and verify sparseDirs reset to null
  await discardThreadWorktree(thDirFlag.key);
  const viewAfterDiscard = getThreadView(thDirFlag.key);

  // Verify ALL 1050 untracked files, uncommitted sibling edit, and uncommitted sibling deletion are 100% intact
  let allUntrackedIntact = true;
  for (let i = 0; i < untrackedCount; i += 1) {
    const bucket = `b${Math.floor(i / 200)}`;
    if (!existsSync(join(repo, 'other-bench', 'untracked', bucket, `u-${i}.txt`))) {
      allUntrackedIntact = false;
      break;
    }
  }
  const siblingIntact =
    readNorm(join(repo, 'apps', 'sibling', 'tracked.js')) === 'export const sib = "main-dirty";\n' &&
    readNorm(join(repo, 'apps', 'sibling', 'keep-other.js')) === 'export const keep = 1;\n' &&
    !existsSync(join(repo, 'apps', 'sibling', 'deleted-in-main.txt')) &&
    readNorm(join(repo, 'apps', 'sibling', '.env')) === 'SIBLING_ENV=1\n' &&
    readNorm(join(repo, 'other-bench', 'base.txt')) === 'bench-base\n';

  check(
    'Scenario 2: in-cone modify/add/delete + root edit diff, drift probe, absorb, and discard leave zero sibling deletions and preserve all main sibling WIP and 1050 untracked files',
    diff1Summary.join(',') === 'A:apps/target/added.js,D:apps/target/remove-me.txt,M:apps/target/index.js,M:root.txt' &&
      drift1.active === true &&
      drift1.hasChanges === true &&
      drift1.conflicted === false &&
      abs1.absorbed === true &&
      abs1.tornDown === true &&
      readNorm(join(repo, 'apps', 'target', 'index.js')) === 'export const target = 2;\n' &&
      readNorm(join(repo, 'apps', 'target', 'added.js')) === 'export const added = true;\n' &&
      !existsSync(join(repo, 'apps', 'target', 'remove-me.txt')) &&
      readNorm(join(repo, 'root.txt')) === 'root-v2\n' &&
      viewAfterDiscard.isolation.state === 'removed' &&
      viewAfterDiscard.isolation.sparseDirs === null &&
      allUntrackedIntact &&
      siblingIntact,
    JSON.stringify({ diff1Summary, drift1, abs1: { absorbed: abs1.absorbed, tornDown: abs1.tornDown }, allUntrackedIntact, siblingIntact }),
  );

  await removeThread(thSubCwd.key);
  await removeThread(thDirFlag.key);
});

// 3. Out-of-scope physical writes inside sparse room (new file + overwrite tracked file + conflict when main also edits)
await withTmp('wt-sparse-oos-', async (tmp) => {
  const repo = join(tmp, 'mono');
  initRepo(repo, {
    '.gitignore': '.env\nignored-oos/\n',
    'root.txt': 'root\n',
    'apps/target/index.js': 'export const t = 1;\n',
    'apps/sibling/tracked.js': 'line1\norig-sib\nline3\n',
    'apps/sibling/untouched-1.js': 'keep-1\n',
    'apps/sibling/untouched-2.js': 'keep-2\n',
  });

  // 3a. Clean out-of-scope absorb (new file + overwrite tracked file + gitignored out-of-scope file ignored)
  const thOos = await resolveThread({ cwd: join(repo, 'apps', 'target'), topic: 'oos-clean', role: 'coder' });
  const prepOos = await prepareThreadExecution(thOos.key);
  const slotOos = prepOos.isolation.slotPath;

  mkdirSync(join(slotOos, 'apps', 'sibling', 'ignored-oos'), { recursive: true });
  writeFileSync(join(slotOos, 'apps', 'sibling', 'brand-new.js'), 'export const created = 1;\n', 'utf8');
  writeFileSync(join(slotOos, 'apps', 'sibling', 'tracked.js'), 'line1\nroom-sib\nline3\n', 'utf8');
  writeFileSync(join(slotOos, 'apps', 'sibling', '.env'), 'SHOULD_STAY_IGNORED=1\n', 'utf8');
  writeFileSync(join(slotOos, 'apps', 'sibling', 'ignored-oos', 'temp.log'), 'ignored\n', 'utf8');

  const oosDiff = await diffThreadWorktree(thOos.key, { includePatch: false });
  const oosDiffSummary = oosDiff.files.map((f) => `${f.status}:${f.path}`).sort();
  const oosAbs = await absorbThreadWorktree(thOos.key);

  check(
    'Scenario 3a: out-of-scope new file and tracked-file overwrite are captured by diff & absorb without deleting un-checked-out sibling files or staging ignored files',
    oosDiffSummary.join(',') === 'A:apps/sibling/brand-new.js,M:apps/sibling/tracked.js' &&
      oosAbs.absorbed === true &&
      oosAbs.tornDown === true &&
      readNorm(join(repo, 'apps', 'sibling', 'brand-new.js')) === 'export const created = 1;\n' &&
      readNorm(join(repo, 'apps', 'sibling', 'tracked.js')) === 'line1\nroom-sib\nline3\n' &&
      readNorm(join(repo, 'apps', 'sibling', 'untouched-1.js')) === 'keep-1\n' &&
      readNorm(join(repo, 'apps', 'sibling', 'untouched-2.js')) === 'keep-2\n' &&
      !existsSync(join(repo, 'apps', 'sibling', '.env')) &&
      !existsSync(join(repo, 'apps', 'sibling', 'ignored-oos')),
    JSON.stringify({ oosDiffSummary, oosAbs: { absorbed: oosAbs.absorbed, conflicts: oosAbs.conflicts } }),
  );

  // 3b. Conflict when main ALSO edits the same out-of-scope tracked file
  const thOosConf = await resolveThread({ cwd: join(repo, 'apps', 'target'), topic: 'oos-conflict', role: 'coder' });
  const prepOosConf = await prepareThreadExecution(thOosConf.key);
  const slotConf = prepOosConf.isolation.slotPath;

  mkdirSync(join(slotConf, 'apps', 'sibling'), { recursive: true });
  writeFileSync(join(slotConf, 'apps', 'sibling', 'tracked.js'), 'line1\nroom-conflict-edit\nline3\n', 'utf8');
  writeFileSync(join(repo, 'apps', 'sibling', 'tracked.js'), 'line1\nmain-conflict-edit\nline3\n', 'utf8');

  const foundConf = findThreadByKey(thOosConf.key);
  const oosDrift = await probeRoomDrift(foundConf.ws, foundConf.th);
  const oosConfAbs = await absorbThreadWorktree(thOosConf.key);
  const confText = readNorm(join(repo, 'apps', 'sibling', 'tracked.js'));

  check(
    'Scenario 3b: concurrent edit to same out-of-scope file in main and sparse room is detected by drift probe and reports 3-way conflict without harming untouched sibling files',
    oosDrift.conflicted === true &&
      oosDrift.conflicts.includes('apps/sibling/tracked.js') &&
      oosConfAbs.conflicted === true &&
      oosConfAbs.absorbed === false &&
      oosConfAbs.conflicts.includes('apps/sibling/tracked.js') &&
      confText.includes('<<<<<<<') &&
      confText.includes('main-conflict-edit') &&
      confText.includes('room-conflict-edit') &&
      readNorm(join(repo, 'apps', 'sibling', 'untouched-1.js')) === 'keep-1\n' &&
      readNorm(join(repo, 'apps', 'sibling', 'untouched-2.js')) === 'keep-2\n',
    JSON.stringify({ oosDrift, oosConfAbs: { conflicted: oosConfAbs.conflicted, conflicts: oosConfAbs.conflicts } }),
  );

  await discardThreadWorktree(thOosConf.key);
  await removeThread(thOos.key);
  await removeThread(thOosConf.key);
});

// 4. Concurrent room creation: 2 distinct sparse subdirs + 1 full repo-root room in parallel
await withTmp('wt-sparse-conc-', async (tmp) => {
  const repo = join(tmp, 'mono');
  initRepo(repo, {
    'root.txt': 'root\n',
    'apps/alpha/a.js': 'export const a = 1;\n',
    'apps/beta/b.js': 'export const b = 1;\n',
    'apps/gamma/g.js': 'export const g = 1;\n',
  });

  const [thA, thB, thRoot] = await Promise.all([
    resolveThread({ cwd: join(repo, 'apps', 'alpha'), topic: 'conc-alpha', role: 'coder' }),
    resolveThread({ cwd: repo, dir: 'apps/beta', topic: 'conc-beta', role: 'coder' }),
    resolveThread({ cwd: repo, topic: 'conc-root', role: 'coder' }),
  ]);

  const [pA, pB, pRoot] = await Promise.all([
    prepareThreadExecution(thA.key),
    prepareThreadExecution(thB.key),
    prepareThreadExecution(thRoot.key),
  ]);

  const slotA = pA.isolation.slotPath;
  const slotB = pB.isolation.slotPath;
  const slotRoot = pRoot.isolation.slotPath;

  check(
    'Scenario 4: concurrent creation of 2 sparse rooms + 1 full repo-root room avoids .git/config.lock races and checks out exact scopes for each room',
    pA.isolation.sparseDirs?.join(',') === 'apps/alpha' &&
      existsSync(join(slotA, 'apps', 'alpha', 'a.js')) &&
      !existsSync(join(slotA, 'apps', 'beta')) &&
      !existsSync(join(slotA, 'apps', 'gamma')) &&
      pB.isolation.sparseDirs?.join(',') === 'apps/beta' &&
      existsSync(join(slotB, 'apps', 'beta', 'b.js')) &&
      !existsSync(join(slotB, 'apps', 'alpha')) &&
      !existsSync(join(slotB, 'apps', 'gamma')) &&
      pRoot.isolation.sparseDirs === null &&
      existsSync(join(slotRoot, 'apps', 'alpha', 'a.js')) &&
      existsSync(join(slotRoot, 'apps', 'beta', 'b.js')) &&
      existsSync(join(slotRoot, 'apps', 'gamma', 'g.js')) &&
      git(slotA, ['status', '--porcelain']) === '' &&
      git(slotB, ['status', '--porcelain']) === '' &&
      git(slotRoot, ['status', '--porcelain']) === '',
    JSON.stringify({
      a: pA.isolation.sparseDirs,
      b: pB.isolation.sparseDirs,
      root: pRoot.isolation.sparseDirs,
    }),
  );

  await Promise.all([
    discardThreadWorktree(thA.key),
    discardThreadWorktree(thB.key),
    discardThreadWorktree(thRoot.key),
  ]);
  for (const k of [thA.key, thB.key, thRoot.key]) await removeThread(k);
});

// 5. gitExec short timeout + killTree, fatal:/tail error prioritization, and --base HEAD missing subdir rollback
await withTmp('wt-sparse-diag-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initRepo(repo, { 'apps/present/a.txt': 'ok\n' });

  // 5a. Short timeout produces clear stage+elapsed error and reaps process tree promptly
  const pidFile = join(tmp, 'slow-child.pid').replace(/\\/g, '/');
  const nodeExe = process.execPath.replace(/\\/g, '/');
  const slowCmd = `!"${nodeExe}" -e "require('fs').writeFileSync('${pidFile}', String(process.pid)); setTimeout(()=>{}, 15000);"`;
  const t0 = Date.now();
  let timeoutErr = null;
  try {
    await gitExec(['-c', `alias.slowtest=${slowCmd}`, 'slowtest'], { cwd: repo, timeoutMs: 600 });
  } catch (err) {
    timeoutErr = err;
  }
  const elapsed = Date.now() - t0;
  const childPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : null;
  const childReaped = childPid ? await waitForProcessExit(childPid, 3_000) : true;
  const allowFailTimeout = await gitExec(['-c', `alias.slowtest=${slowCmd}`, 'slowtest'], {
    cwd: repo,
    timeoutMs: 350,
    allowFail: true,
  });

  check(
    'Scenario 5a: gitExec enforces short timeoutMs, reports stage and elapsed ms, and terminates child tree promptly',
    Boolean(timeoutErr) &&
      /git slowtest timed out after \d+ms/.test(timeoutErr.message) &&
      timeoutErr.timedOut === true &&
      elapsed < 6_000 &&
      childPid !== null &&
      childReaped === true &&
      allowFailTimeout.timedOut === true &&
      allowFailTimeout.code === 124 &&
      typeof allowFailTimeout.durationMs === 'number',
    JSON.stringify({
      msg: timeoutErr?.message,
      elapsed,
      childPid,
      childReaped,
      allowFailTimeout: { code: allowFailTimeout.code, timedOut: allowFailTimeout.timedOut },
    }),
  );

  // 5b. fatal:/error: priority and tail retention are never swallowed by >400 chars of leading warnings
  const warnFatalAlias =
    "!sh -c 'i=0; while [ $i -lt 25 ]; do printf \"warning: leading crlf noise line %d padding padding padding\\n\" $i >&2; i=$((i+1)); done; printf \"fatal: REAL_ROOT_CAUSE_BOOM\\n\" >&2; printf \"hint: trailing extra context\\n\" >&2; exit 128'";
  const warnTailAlias =
    "!sh -c 'i=0; while [ $i -lt 25 ]; do printf \"warning: leading noise line %d padding padding padding\\n\" $i >&2; i=$((i+1)); done; printf \"TAIL_DIAGNOSTIC_MARKER\\n\" >&2; exit 2'";

  const fatalOk = await rejectsMatch(
    () => gitExec(['-c', `alias.warnfatal=${warnFatalAlias}`, 'warnfatal'], { cwd: repo }),
    /git warnfatal failed \(128\):.*fatal: REAL_ROOT_CAUSE_BOOM/s,
  );
  const tailOk = await rejectsMatch(
    () => gitExec(['-c', `alias.warntail=${warnTailAlias}`, 'warntail'], { cwd: repo }),
    /git warntail failed \(2\):.*TAIL_DIAGNOSTIC_MARKER/s,
  );

  check(
    'Scenario 5b: gitExec prioritizes fatal:/error: lines and retains stderr tail even after >1000 chars of leading warnings',
    fatalOk && tailOk,
    JSON.stringify({ fatalOk, tailOk }),
  );

  // 5c. --base HEAD with nonexistent target subdir rolls back Step B cleanly (no slot, no ref, sparseDirs=null)
  mkdirSync(join(repo, 'apps', 'not-in-head'), { recursive: true });
  writeFileSync(join(repo, 'apps', 'not-in-head', 'draft.txt'), 'uncommitted\n', 'utf8');

  const thMiss = await resolveThread({
    cwd: repo,
    dir: 'apps/not-in-head',
    topic: 'miss-base-sparse',
    role: 'coder',
    baseRef: 'HEAD',
  });
  const missRejected = await rejectsMatch(
    () => prepareThreadExecution(thMiss.key, { baseRef: 'HEAD' }),
    /工作树基线中不存在目标子目录/,
  );
  const missView = getThreadView(thMiss.key);
  const missRefs = git(repo, ['for-each-ref', 'refs/harness-bus']);
  const missWtList = git(repo, ['worktree', 'list', '--porcelain']);

  check(
    'Scenario 5c: --base HEAD with missing target subdir rolls back Step B cleanly with zero slot, zero internal ref, and sparseDirs=null',
    missRejected &&
      !existsSync(missView.isolation.slotPath) &&
      missView.isolation.state === 'removed' &&
      missView.isolation.sparseDirs === null &&
      missRefs === '' &&
      !missWtList.includes('miss-base-sparse'),
    JSON.stringify({ missRejected, iso: missView.isolation, missRefs }),
  );

  await removeThread(thMiss.key);
  resetThreadsForTest();
});

console.log(process.exitCode ? '\n=> ✗ WORKTREE SPARSE MONOREPO TESTS BROKEN' : '\n=> ✓ WORKTREE SPARSE MONOREPO TESTS OK');
process.exit(process.exitCode ?? 0);
