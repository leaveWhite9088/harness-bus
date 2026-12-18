import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const {
  HEAVY_GIT_TIMEOUT_MS,
  gitExec,
  isPathInCone,
  normalizeScopeDirs,
} = await import('../../core/threads/git.mjs');
const { waitForProcessExit } = await import('../../core/base/index.mjs');
const { isolationRulesFor, probeRoomDrift } = await import('../../core/threads/worktree.mjs');
const {
  absorbThreadWorktree,
  diffThreadWorktree,
  discardThreadWorktree,
  findThreadByKey,
  finishThreadIsolationTurn,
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

await withTmp('wt-sparse-rename-wip-', async (tmp) => {
  const repo = join(tmp, 'mono');
  initRepo(repo, {
    'apps/t/x.txt': 'line1\norig\nline3\n',
    'apps/b/other.txt': 'other\n',
  });

  const thRename = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'rename-wip', role: 'coder' });
  const prepRename = await prepareThreadExecution(thRename.key);
  const slotRename = prepRename.isolation.slotPath;

  git(repo, ['mv', 'apps/t/x.txt', 'apps/b/new.txt']);
  git(repo, ['commit', '-m', 'move to sibling']);
  writeFileSync(join(repo, 'apps', 'b', 'new.txt'), 'line1\nMAIN_WIP\nline3\n', 'utf8');
  writeFileSync(join(slotRename, 'apps', 't', 'x.txt'), 'line1\nAGENT_EDIT\nline3\n', 'utf8');

  const foundRename = findThreadByKey(thRename.key);
  const driftRename = await probeRoomDrift(foundRename.ws, foundRename.th);
  const absRename = await absorbThreadWorktree(thRename.key);
  const afterWip = readNorm(join(repo, 'apps', 'b', 'new.txt'));

  check(
    'Scenario 6a: cross-scope rename in main with uncommitted WIP is caught by drift probe and absorb conflict without silent overwrite',
    driftRename.conflicted === true &&
      driftRename.conflicts.includes('apps/b/new.txt') &&
      absRename.absorbed === false &&
      absRename.conflicted === true &&
      absRename.conflicts.includes('apps/b/new.txt') &&
      afterWip.includes('主目录 (current):apps/b/new.txt') &&
      afterWip.includes('隔离房间 (rename-wip):apps/t/x.txt') &&
      afterWip.includes('MAIN_WIP') &&
      afterWip.includes('AGENT_EDIT'),
    JSON.stringify({ driftRename, absRename: { absorbed: absRename.absorbed, conflicted: absRename.conflicted, conflicts: absRename.conflicts }, afterWip }),
  );

  await discardThreadWorktree(thRename.key);
  await removeThread(thRename.key);

  const repoDir = join(tmp, 'mono-dir');
  initRepo(repoDir, {
    'apps/t/x.txt': 'line1\norig\nline3\n',
    'apps/b/other.txt': 'other\n',
  });
  const thDir = await resolveThread({ cwd: join(repoDir, 'apps', 't'), topic: 'rename-dir', role: 'coder' });
  const prepDir = await prepareThreadExecution(thDir.key);
  const slotDir = prepDir.isolation.slotPath;

  git(repoDir, ['mv', 'apps/t/x.txt', 'apps/b/new.txt']);
  git(repoDir, ['commit', '-m', 'move to sibling']);
  unlinkSync(join(repoDir, 'apps', 'b', 'new.txt'));
  mkdirSync(join(repoDir, 'apps', 'b', 'new.txt'), { recursive: true });
  writeFileSync(join(repoDir, 'apps', 'b', 'new.txt', 'keep.txt'), 'preserve-me\n', 'utf8');
  writeFileSync(join(slotDir, 'apps', 't', 'x.txt'), 'line1\nAGENT_EDIT\nline3\n', 'utf8');

  let dirProtected = false;
  try {
    const absDir = await absorbThreadWorktree(thDir.key);
    dirProtected = absDir.conflicted === true && absDir.absorbed === false;
  } catch {
    dirProtected = true;
  }

  check(
    'Scenario 6b: cross-scope rename target replaced by directory with untracked file in main is never wiped on absorb',
    dirProtected &&
      existsSync(join(repoDir, 'apps', 'b', 'new.txt', 'keep.txt')) &&
      readNorm(join(repoDir, 'apps', 'b', 'new.txt', 'keep.txt')) === 'preserve-me\n',
    JSON.stringify({ dirProtected, kept: existsSync(join(repoDir, 'apps', 'b', 'new.txt', 'keep.txt')) }),
  );

  await discardThreadWorktree(thDir.key);
  await removeThread(thDir.key);
});

await withTmp('wt-sparse-nested-ignore-', async (tmp) => {
  const repo = join(tmp, 'mono');
  initRepo(repo, {
    'apps/t/x.txt': 'x\n',
    'apps/b/.gitignore': '.env\n*.secret\nlocal-gen/\n',
    'apps/b/y.txt': 'y\n',
  });
  writeFileSync(join(repo, 'apps', 'b', 'tracked.secret'), 'tracked-v1\n', 'utf8');
  git(repo, ['add', '-f', 'apps/b/tracked.secret']);
  git(repo, ['commit', '-m', 'force track secret']);
  mkdirSync(join(repo, 'apps', 'b', 'local-gen'), { recursive: true });
  writeFileSync(join(repo, 'apps', 'b', 'local-gen', 'out.js'), 'main-build\n', 'utf8');

  const th = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'nested-ign', role: 'coder' });
  const prep = await prepareThreadExecution(th.key);
  const slot = prep.isolation.slotPath;

  writeFileSync(join(slot, 'apps', 't', 'x.txt'), 'x2\n', 'utf8');
  mkdirSync(join(slot, 'apps', 'b', 'local-gen'), { recursive: true });
  writeFileSync(join(slot, 'apps', 'b', '.env'), 'SECRET=1\n', 'utf8');
  writeFileSync(join(slot, 'apps', 'b', 'new.secret'), 'untracked-secret\n', 'utf8');
  writeFileSync(join(slot, 'apps', 'b', 'local-gen', 'out.js'), 'room-build\n', 'utf8');
  writeFileSync(join(slot, 'apps', 'b', 'tracked.secret'), 'tracked-v2\n', 'utf8');
  writeFileSync(join(slot, 'apps', 'b', 'forced.secret'), 'force-staged\n', 'utf8');
  git(slot, ['add', '-f', '--sparse', 'apps/b/forced.secret']);

  const diff = await diffThreadWorktree(th.key, { includePatch: false });
  const summary = diff.files.map((f) => `${f.status}:${f.path}`).sort();
  const abs = await absorbThreadWorktree(th.key);

  check(
    'Scenario 7: nested sibling .gitignore excludes untracked ignored artifacts while preserving tracked & force-staged sibling files',
    summary.join(',') === 'A:apps/b/forced.secret,M:apps/b/tracked.secret,M:apps/t/x.txt' &&
      abs.absorbed === true &&
      !existsSync(join(repo, 'apps', 'b', '.env')) &&
      !existsSync(join(repo, 'apps', 'b', 'new.secret')) &&
      readNorm(join(repo, 'apps', 'b', 'local-gen', 'out.js')) === 'main-build\n' &&
      readNorm(join(repo, 'apps', 'b', 'tracked.secret')) === 'tracked-v2\n' &&
      readNorm(join(repo, 'apps', 'b', 'forced.secret')) === 'force-staged\n',
    JSON.stringify({ summary, abs: { absorbed: abs.absorbed, conflicted: abs.conflicted } }),
  );

  await removeThread(th.key);

  const repoUncomm = join(tmp, 'mono-uncommitted-ign');
  initRepo(repoUncomm, {
    'apps/t/x.txt': 'x\n',
    'apps/b/y.txt': 'y\n',
  });
  writeFileSync(join(repoUncomm, 'apps', 'b', '.gitignore'), '.env\n', 'utf8');
  const thUncomm = await resolveThread({ cwd: join(repoUncomm, 'apps', 't'), topic: 'uncomm-ign', role: 'coder' });
  const prepUncomm = await prepareThreadExecution(thUncomm.key);
  mkdirSync(join(prepUncomm.isolation.slotPath, 'apps', 'b'), { recursive: true });
  writeFileSync(join(prepUncomm.isolation.slotPath, 'apps', 'b', '.env'), 'HOST_IGNORED=1\n', 'utf8');
  const diffUncomm = await diffThreadWorktree(thUncomm.key, { includePatch: false });
  const absUncomm = await absorbThreadWorktree(thUncomm.key);
  check(
    'Scenario 7b: uncommitted sibling .gitignore in host repo still filters untracked out-of-cone ignored files',
    diffUncomm.hasChanges === false &&
      absUncomm.absorbed === true &&
      !existsSync(join(repoUncomm, 'apps', 'b', '.env')),
    JSON.stringify({ diffUncomm: diffUncomm.files, absUncomm: { absorbed: absUncomm.absorbed, changed: absUncomm.changed } }),
  );
  await removeThread(thUncomm.key);
});

await withTmp('wt-sparse-oos-ops-', async (tmp) => {
  const repo = join(tmp, 'mono');
  initRepo(repo, {
    'apps/t/x.txt': 'x\n',
    'apps/t/keep.txt': 'keep\n',
    'apps/b/del.txt': 'delete-me\n',
    'apps/b/move.txt': 'move-me\n',
  });
  writeFileSync(join(repo, 'apps', 'b', 'huge.bin'), Buffer.alloc(6 * 1024 * 1024, 65));
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'add tracked huge file']);

  const thRm = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'oos-rm', role: 'coder' });
  const prepRm = await prepareThreadExecution(thRm.key);
  const slotRm = prepRm.isolation.slotPath;

  git(slotRm, ['rm', '--sparse', 'apps/b/del.txt']);
  git(slotRm, ['mv', '--sparse', 'apps/b/move.txt', 'apps/t/moved.txt']);
  let createdSymlink = false;
  if (process.platform !== 'win32') {
    mkdirSync(join(slotRm, 'apps', 'b'), { recursive: true });
    symlinkSync('../t/x.txt', join(slotRm, 'apps', 'b', 'link.txt'));
    createdSymlink = true;
  }

  const diffRm = await diffThreadWorktree(thRm.key, { includePatch: false });
  const finFail = await finishThreadIsolationTurn(thRm.key, { ok: false, error: new Error('sim fail') });
  const absRm = await absorbThreadWorktree(thRm.key);

  const expectedParts = ['D:apps/b/del.txt', 'R:apps/b/move.txt->apps/t/moved.txt'];
  if (createdSymlink) expectedParts.unshift('A:apps/b/link.txt');
  const gotParts = diffRm.files.map((f) => `${f.status}:${f.oldPath ? `${f.oldPath}->` : ''}${f.path}`).sort();

  check(
    'Scenario 8a: out-of-cone git rm/mv --sparse and symlinks are detected, never auto-cleaned on failure, and absorb cleanly',
    gotParts.join(',') === expectedParts.sort().join(',') &&
      finFail?.autoCleaned === false &&
      absRm.absorbed === true &&
      !existsSync(join(repo, 'apps', 'b', 'del.txt')) &&
      !existsSync(join(repo, 'apps', 'b', 'move.txt')) &&
      readNorm(join(repo, 'apps', 't', 'moved.txt')) === 'move-me\n' &&
      (!createdSymlink || lstatSync(join(repo, 'apps', 'b', 'link.txt')).isSymbolicLink()),
    JSON.stringify({ gotParts, finFail: { autoCleaned: finFail?.autoCleaned, state: finFail?.state }, absRm: { absorbed: absRm.absorbed } }),
  );
  await removeThread(thRm.key);

  const thDis = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'oos-disable', role: 'coder' });
  const prepDis = await prepareThreadExecution(thDis.key);
  const slotDis = prepDis.isolation.slotPath;
  git(slotDis, ['sparse-checkout', 'disable']);
  writeFileSync(join(slotDis, 'apps', 't', 'x.txt'), 'x-updated\n', 'utf8');
  const diffDis = await diffThreadWorktree(thDis.key, { includePatch: false });
  const absDis = await absorbThreadWorktree(thDis.key);

  check(
    'Scenario 8b: tracked >5 MiB sibling file exposed by sparse-checkout disable is not misclassified as skippedLargeFiles',
    diffDis.skippedLargeFiles.length === 0 &&
      absDis.absorbed === true &&
      absDis.tornDown === true &&
      readNorm(join(repo, 'apps', 't', 'x.txt')) === 'x-updated\n',
    JSON.stringify({ skipped: diffDis.skippedLargeFiles, absDis: { absorbed: absDis.absorbed, tornDown: absDis.tornDown } }),
  );
  await removeThread(thDis.key);

  const thVirt = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'oos-virtual', role: 'coder' });
  const prepVirt = await prepareThreadExecution(thVirt.key);
  const slotVirt = prepVirt.isolation.slotPath;
  git(slotVirt, ['mv', '--sparse', 'apps/t/x.txt', 'apps/b/moved-out.txt']);
  git(slotVirt, ['mv', '--sparse', 'apps/t/moved.txt', 'apps/b/moved-again.txt']);
  const diffVirt = await diffThreadWorktree(thVirt.key, { includePatch: false });
  const absVirt = await absorbThreadWorktree(thVirt.key);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'commit moved-out baseline']);

  const thSibMv = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'oos-sib-mv', role: 'coder' });
  const prepSibMv = await prepareThreadExecution(thSibMv.key);
  git(prepSibMv.isolation.slotPath, ['mv', '--sparse', 'apps/b/moved-again.txt', 'apps/b/moved-sib.txt']);
  const absSibMv = await absorbThreadWorktree(thSibMv.key);

  const thReapply = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'oos-reapply', role: 'coder' });
  const prepReapply = await prepareThreadExecution(thReapply.key);
  const slotReapply = prepReapply.isolation.slotPath;
  mkdirSync(join(slotReapply, 'apps', 'b'), { recursive: true });
  writeFileSync(join(slotReapply, 'apps', 'b', 'moved-out.txt'), 'edited-then-reapplied\n', 'utf8');
  git(slotReapply, ['add', '--sparse', 'apps/b/moved-out.txt']);
  git(slotReapply, ['commit', '-m', 'edit out-of-cone']);
  git(slotReapply, ['sparse-checkout', 'reapply']);
  const diffReapply = await diffThreadWorktree(thReapply.key, { includePatch: false });
  const absReapply = await absorbThreadWorktree(thReapply.key);

  const thShift = await resolveThread({ cwd: join(repo, 'apps', 'b'), topic: 'cone-shift', role: 'coder' });
  const prepShift = await prepareThreadExecution(thShift.key);
  git(prepShift.isolation.slotPath, ['sparse-checkout', 'set', '--cone', 'apps/t']);
  const diffShift = await diffThreadWorktree(thShift.key, { includePatch: false });
  const absShift = await absorbThreadWorktree(thShift.key);

  check(
    'Scenario 8c: unmaterialized sparse mv (in->out & out->out), committed+reapplied out-of-cone edits, and cone shifts preserve every file without false deletions',
    diffVirt.files.some((f) => f.path === 'apps/b/moved-out.txt') &&
      absVirt.absorbed === true &&
      absSibMv.absorbed === true &&
      !existsSync(join(repo, 'apps', 't', 'x.txt')) &&
      !existsSync(join(repo, 'apps', 'b', 'moved-again.txt')) &&
      readNorm(join(repo, 'apps', 'b', 'moved-sib.txt')) === 'move-me\n' &&
      readNorm(join(repo, 'apps', 'b', 'moved-out.txt')) === 'edited-then-reapplied\n' &&
      diffReapply.files.some((f) => f.status === 'M' && f.path === 'apps/b/moved-out.txt') &&
      absReapply.absorbed === true &&
      diffShift.hasChanges === false &&
      absShift.absorbed === true &&
      existsSync(join(repo, 'apps', 'b', 'moved-out.txt')),
    JSON.stringify({
      virt: diffVirt.files,
      sibMv: absSibMv.absorbed,
      reapply: diffReapply.files,
      shift: diffShift.files,
    }),
  );
  await removeThread(thVirt.key);
  await removeThread(thSibMv.key);
  await removeThread(thReapply.key);
  await removeThread(thShift.key);
});

await withTmp('wt-sparse-hybrid-', async (tmp) => {
  const repo = join(tmp, 'mono');
  initRepo(repo, {
    'apps/t/x.txt': 'x\n',
    'apps/b/y.txt': 'y1\n',
  });

  const th = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'hybrid-oos', role: 'coder' });
  const prep = await prepareThreadExecution(th.key);
  const slot = prep.isolation.slotPath;

  mkdirSync(join(slot, 'apps', 'b'), { recursive: true });
  writeFileSync(join(slot, 'apps', 'b', 'y.txt'), 'y2\n', 'utf8');
  writeFileSync(join(slot, 'apps', 'b', 'z.txt'), 'z1\n', 'utf8');
  writeFileSync(join(slot, 'apps', 't', 'big.bin'), Buffer.alloc(6 * 1024 * 1024, 66));

  const abs1 = await absorbThreadWorktree(th.key);
  unlinkSync(join(slot, 'apps', 'b', 'y.txt'));
  unlinkSync(join(slot, 'apps', 'b', 'z.txt'));
  writeFileSync(join(slot, 'apps', 'b', 'z2.txt'), 'z1\n', 'utf8');
  rmSync(join(slot, 'apps', 't', 'big.bin'));

  const diff2 = await diffThreadWorktree(th.key, { includePatch: false });
  const abs2 = await absorbThreadWorktree(th.key);

  check(
    'Scenario 9: hybrid absorb tracks absorbed out-of-cone paths so round-2 deletes and renames propagate to main',
    abs1.absorbed === true &&
      abs1.tornDown === false &&
      diff2.hasChanges === true &&
      abs2.absorbed === true &&
      abs2.tornDown === true &&
      !existsSync(join(repo, 'apps', 'b', 'y.txt')) &&
      !existsSync(join(repo, 'apps', 'b', 'z.txt')) &&
      readNorm(join(repo, 'apps', 'b', 'z2.txt')) === 'z1\n',
    JSON.stringify({ abs1: { absorbed: abs1.absorbed, tornDown: abs1.tornDown }, diff2: diff2.files, abs2: { absorbed: abs2.absorbed, tornDown: abs2.tornDown } }),
  );
  await removeThread(th.key);

  const repoRe = join(tmp, 'mono-hybrid-reapply');
  initRepo(repoRe, {
    'apps/t/x.txt': 'x\n',
    'apps/b/y.txt': 'y1\n',
  });
  const thRe = await resolveThread({ cwd: join(repoRe, 'apps', 't'), topic: 'hybrid-reapply', role: 'coder' });
  const prepRe = await prepareThreadExecution(thRe.key);
  const slotRe = prepRe.isolation.slotPath;
  mkdirSync(join(slotRe, 'apps', 'b'), { recursive: true });
  writeFileSync(join(slotRe, 'apps', 'b', 'z.txt'), 'z-committed\n', 'utf8');
  writeFileSync(join(slotRe, 'apps', 't', 'big.bin'), Buffer.alloc(6 * 1024 * 1024, 67));
  const absRe1 = await absorbThreadWorktree(thRe.key);
  git(slotRe, ['add', '--sparse', 'apps/b/z.txt']);
  git(slotRe, ['commit', '-m', 'commit z']);
  git(slotRe, ['sparse-checkout', 'reapply']);
  rmSync(join(slotRe, 'apps', 't', 'big.bin'));
  const diffRe2 = await diffThreadWorktree(thRe.key, { includePatch: false });
  const absRe2 = await absorbThreadWorktree(thRe.key);

  check(
    'Scenario 9b: hybrid absorb round 2 does not delete committed and re-sparsified out-of-cone files',
    absRe1.absorbed === true &&
      absRe1.tornDown === false &&
      diffRe2.hasChanges === false &&
      absRe2.absorbed === true &&
      absRe2.tornDown === true &&
      readNorm(join(repoRe, 'apps', 'b', 'z.txt')) === 'z-committed\n',
    JSON.stringify({ diffRe2: diffRe2.files, absRe2: { absorbed: absRe2.absorbed, tornDown: absRe2.tornDown } }),
  );
  await removeThread(thRe.key);
});

await withTmp('wt-sparse-main-repo-', async (tmp) => {
  const repo = join(tmp, 'mono');
  initRepo(repo, {
    'root.txt': 'r1\n',
    'apps/t/a.js': 'a=1\n',
    'apps/b/b.js': 'b=1\n',
  });
  git(repo, ['sparse-checkout', 'set', '--cone', 'apps/t']);

  const th = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'sparse-main-oos', role: 'coder' });
  const prep = await prepareThreadExecution(th.key);
  const slot = prep.isolation.slotPath;

  mkdirSync(join(slot, 'apps', 'b'), { recursive: true });
  writeFileSync(join(slot, 'apps', 'b', 'b.js'), 'b=2\n', 'utf8');

  const abs = await absorbThreadWorktree(th.key);
  check(
    'Scenario 10: sparse main repo absorbs out-of-cone edits without sparse pathspec errors',
    abs.absorbed === true &&
      abs.tornDown === true &&
      readNorm(join(repo, 'apps', 'b', 'b.js')) === 'b=2\n',
    JSON.stringify({ abs: { absorbed: abs.absorbed, conflicted: abs.conflicted, tornDown: abs.tornDown } }),
  );
  await removeThread(th.key);

  const repoDel = join(tmp, 'mono-sparse-main-del');
  initRepo(repoDel, {
    'apps/t/a.js': 'a=1\n',
    'apps/b/b.js': 'b=1\n',
  });
  git(repoDel, ['sparse-checkout', 'set', '--cone', 'apps/t']);
  const thDel = await resolveThread({ cwd: join(repoDel, 'apps', 't'), topic: 'sparse-main-del', role: 'coder' });
  const prepDel = await prepareThreadExecution(thDel.key);
  git(prepDel.isolation.slotPath, ['rm', '--sparse', 'apps/b/b.js']);
  const delBlocked = await rejectsMatch(
    () => absorbThreadWorktree(thDel.key),
    /未检出到主目录磁盘/,
  );
  const delView = getThreadView(thDel.key);
  check(
    'Scenario 10b: sparse main repo refuses unmaterialized deletion instead of falsely reporting absorb success',
    delBlocked && delView.isolation.state === 'active' && existsSync(delView.isolation.slotPath),
    JSON.stringify({ delBlocked, state: delView.isolation.state }),
  );
  await discardThreadWorktree(thDel.key);
  await removeThread(thDel.key);
});

await withTmp('wt-sparse-edge-harden-', async (tmp) => {
  const repo = join(tmp, 'mono');
  initRepo(repo, {
    '!hi/a.txt': 'a=1\n',
    'apps/t/x.txt': 'x=1\n',
    'apps/b/other.txt': 'o=1\n',
  });

  const thBang = await resolveThread({ cwd: join(repo, '!hi'), topic: 'bang-dir', role: 'coder' });
  const prepBang = await prepareThreadExecution(thBang.key);
  const foundBang = findThreadByKey(thBang.key);
  const rulesText = isolationRulesFor(foundBang.th) || '';
  writeFileSync(join(prepBang.isolation.slotPath, '!hi', 'a.txt'), 'a=2\n', 'utf8');
  const absBang = await absorbThreadWorktree(thBang.key);

  const bufRes = await gitExec(['cat-file', '-p', 'HEAD:!hi/a.txt'], { cwd: repo, allowFail: true, maxBuffer: 1 });

  const thDup = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'dedup-large', role: 'coder' });
  const prepDup = await prepareThreadExecution(thDup.key);
  mkdirSync(join(prepDup.isolation.slotPath, 'apps', 'b'), { recursive: true });
  writeFileSync(join(prepDup.isolation.slotPath, 'apps', 'b', 'huge-staged.bin'), Buffer.alloc(6 * 1024 * 1024, 68));
  git(prepDup.isolation.slotPath, ['add', '-f', '--sparse', 'apps/b/huge-staged.bin']);
  const diffDup = await diffThreadWorktree(thDup.key, { includePatch: false });
  const dedupLargeOk = diffDup.skippedLargeFiles.length === 1 && diffDup.skippedLargeFiles[0].path === 'apps/b/huge-staged.bin';
  await discardThreadWorktree(thDup.key);
  await removeThread(thDup.key);

  let spaceConflictOk = true;
  if (process.platform !== 'win32') {
    writeFileSync(join(repo, 'apps', 'b', 'y '), 'orig\n', 'utf8');
    git(repo, ['add', 'apps/b/y ']);
    git(repo, ['commit', '-m', 'add trailing space file']);
    const thSp = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'space-path', role: 'coder' });
    const prepSp = await prepareThreadExecution(thSp.key);
    mkdirSync(join(prepSp.isolation.slotPath, 'apps', 'b'), { recursive: true });
    writeFileSync(join(prepSp.isolation.slotPath, 'apps', 'b', 'y '), 'room-val\n', 'utf8');
    writeFileSync(join(repo, 'apps', 'b', 'y '), 'main-val\n', 'utf8');
    const absSp = await absorbThreadWorktree(thSp.key);
    spaceConflictOk = absSp.conflicted === true && absSp.absorbed === false && readNorm(join(repo, 'apps', 'b', 'y ')).includes('main-val');
    await discardThreadWorktree(thSp.key);
    await removeThread(thSp.key);
  }

  let permFailClosedOk = true;
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const thPerm = await resolveThread({ cwd: join(repo, 'apps', 't'), topic: 'perm-dir', role: 'coder' });
    const prepPerm = await prepareThreadExecution(thPerm.key);
    const lockedDir = join(prepPerm.isolation.slotPath, 'apps', 'b', 'locked');
    mkdirSync(lockedDir, { recursive: true });
    writeFileSync(join(lockedDir, 'f.txt'), 'secret\n', 'utf8');
    chmodSync(lockedDir, 0o000);
    try {
      permFailClosedOk = await rejectsMatch(() => diffThreadWorktree(thPerm.key, { includePatch: false }), /EACCES|EPERM/);
    } finally {
      chmodSync(lockedDir, 0o755);
      await discardThreadWorktree(thPerm.key);
      await removeThread(thPerm.key);
    }
  }

  check(
    'Scenario 11: leading-! subdir, sparse isolation rules notice, bufferExceeded flag, trailing-space paths, and EACCES fail-closed all hold',
    prepBang.isolation.sparseDirs?.join(',') === '!hi' &&
      rulesText.includes('稀疏检出') &&
      rulesText.includes('!hi') &&
      absBang.absorbed === true &&
      readNorm(join(repo, '!hi', 'a.txt')) === 'a=2\n' &&
      bufRes.bufferExceeded === true &&
      dedupLargeOk &&
      spaceConflictOk &&
      permFailClosedOk,
    JSON.stringify({
      sparseDirs: prepBang.isolation.sparseDirs,
      hasRulesNotice: rulesText.includes('稀疏检出'),
      absBang: absBang.absorbed,
      bufferExceeded: bufRes.bufferExceeded,
      dedupLargeOk,
      spaceConflictOk,
      permFailClosedOk,
    }),
  );

  await removeThread(thBang.key);
  resetThreadsForTest();
});

console.log(process.exitCode ? '\n=> ✗ WORKTREE SPARSE MONOREPO TESTS BROKEN' : '\n=> ✓ WORKTREE SPARSE MONOREPO TESTS OK');
process.exit(process.exitCode ?? 0);
