import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = false;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed = true;
};
const rejectsMatch = async (fn, re) => {
  try {
    await fn();
    return false;
  } catch (err) {
    return re.test(err?.message ?? String(err));
  }
};
const readNorm = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'WT Fix Test',
  GIT_AUTHOR_EMAIL: 'wt-fix@local',
  GIT_COMMITTER_NAME: 'WT Fix Test',
  GIT_COMMITTER_EMAIL: 'wt-fix@local',
};
const git = (cwd, args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', windowsHide: true }).trim();
const initRepo = (dir, files = { 'base.txt': 'hello\n' }) => {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
};

console.log('\n=== worktree & threads reliability fixes ===\n');

const dataDir = process.env.AGENTD_DATA_DIR;
{
  const {
    absorbThreadWorktree,
    diffThreadWorktree,
    discardThreadWorktree,
    getThreadView,
    initThreads,
    prepareThreadExecution,
    removeThread,
    resetThreadsForTest,
    resolveInside,
    resolveThread,
    threadIdForTopic,
  } = await import('../../core/threads/index.mjs');

  const tmp = mkdtempSync(join(tmpdir(), 'hbus-wt-fixes-'));
  try {
    initThreads();

    {
      const dotEnv = resolveInside(tmp, '..env');
      const dotCfg = resolveInside(tmp, '..config/app.json');
      let escaped = false;
      try {
        resolveInside(tmp, '../outside');
      } catch {
        escaped = true;
      }
      check(
        'resolveInside allows ..prefixed names and still blocks ../ escapes',
        dotEnv.endsWith('..env') && dotCfg.endsWith('app.json') && escaped,
        JSON.stringify({ escaped }),
      );
    }

    {
      const ids = ['中文_test', '_internal', '___', 'CON', 'v1.'].map((t) => threadIdForTopic(t));
      const allValid = ids.every((id) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) && !id.endsWith('.'));
      const conSafe = !/^con$/i.test(ids[3]);
      check(
        'threadIdForTopic produces checkId-valid, Windows-safe IDs for leading underscore, trailing dot, and reserved names',
        allValid && conSafe,
        JSON.stringify(ids),
      );
    }

    {
      const parentWs = join(tmp, 'multi-repo-ws');
      const nestedRepo = join(parentWs, 'repo-a');
      initRepo(nestedRepo, { 'src/app.js': 'export const x = 1;\n' });
      const r1 = await resolveThread({ cwd: parentWs, dir: 'repo-a/src', topic: 'nested-sub', role: 'coder' });
      const p1 = await prepareThreadExecution(r1.key);
      writeFileSync(join(p1.cwd, 'app.js'), 'export const x = 2;\n', 'utf8');
      const d1 = await diffThreadWorktree(r1.key);
      const a1 = await absorbThreadWorktree(r1.key);
      await removeThread(r1.key);
      check(
        'nested git repo under non-git parent workspace resolves, prepares, diffs, and absorbs cleanly',
        r1.thread.isolation?.mode === 'worktree' &&
          p1.cwd.endsWith('src') &&
          d1.changedFiles === 1 &&
          a1.absorbed === true &&
          readNorm(join(nestedRepo, 'src/app.js')) === 'export const x = 2;\n',
        JSON.stringify({ cwd: p1.cwd, files: d1.changedFiles, absorbed: a1.absorbed }),
      );
    }

    {
      const repo = join(tmp, 'absorb-edges');
      initRepo(repo, { 'base.txt': 'v1\n' });

      const rBlock = await resolveThread({ cwd: repo, topic: 'ancestor-block', role: 'coder' });
      const pBlock = await prepareThreadExecution(rBlock.key);
      writeFileSync(join(repo, '.gitignore'), 'dist\n', 'utf8');
      writeFileSync(join(repo, 'dist'), 'LOCAL_FILE_DO_NOT_DESTROY\n', 'utf8');
      mkdirSync(join(pBlock.cwd, 'dist'), { recursive: true });
      writeFileSync(join(pBlock.cwd, 'dist/index.js'), 'console.log(1);\n', 'utf8');
      const blocked = await rejectsMatch(() => absorbThreadWorktree(rBlock.key), /收编中止.*"dist"/);
      await discardThreadWorktree(rBlock.key);
      await removeThread(rBlock.key);
      check(
        'absorb refuses to destroy untracked ancestor file blocking a new directory',
        blocked && readNorm(join(repo, 'dist')) === 'LOCAL_FILE_DO_NOT_DESTROY\n',
        String(blocked),
      );
    }

    {
      const repo = join(tmp, 'base-and-conflict');
      initRepo(repo, { 'main.txt': 'line1\nline2\n' });

      const rBase = await resolveThread({ cwd: repo, topic: 'bad-base-keep', role: 'coder' });
      const pBase = await prepareThreadExecution(rBase.key);
      const badBaseErr = await rejectsMatch(() => prepareThreadExecution(rBase.key, { baseRef: 'nonexistent-ref-xyz' }), /找不到基线提交/);
      const stillAlive = existsSync(pBase.cwd) && getThreadView(rBase.key).isolation?.state === 'active';
      await discardThreadWorktree(rBase.key);
      await removeThread(rBase.key);
      check(
        'ensureRoomReady validates new baseRef before tearing down an active worktree',
        badBaseErr && stillAlive,
        JSON.stringify({ badBaseErr, stillAlive }),
      );

      const rConf = await resolveThread({ cwd: repo, topic: 'conflict-guard', role: 'coder' });
      const pConf = await prepareThreadExecution(rConf.key);
      writeFileSync(join(pConf.cwd, 'main.txt'), 'room-edit\nline2\n', 'utf8');
      writeFileSync(join(repo, 'main.txt'), 'main-edit\nline2\n', 'utf8');
      const firstAbs = await absorbThreadWorktree(rConf.key);
      const secondBlocked = await rejectsMatch(() => absorbThreadWorktree(rConf.key), /冲突待解决状态/);
      await discardThreadWorktree(rConf.key);
      await removeThread(rConf.key);
      check(
        're-absorbing a conflicted room is refused cleanly instead of nesting conflict markers',
        firstAbs.conflicted === true && secondBlocked,
        JSON.stringify({ conflicted: firstAbs.conflicted, secondBlocked }),
      );
    }

    {
      const repo = join(tmp, 'big-diff-repo');
      initRepo(repo, { 'big.txt': 'seed\n' });
      const rBig = await resolveThread({ cwd: repo, topic: 'big-diff', role: 'coder' });
      const pBig = await prepareThreadExecution(rBig.key);
      const chunk = `${'a'.repeat(1023)}\n`;
      writeFileSync(join(pBig.cwd, 'big.txt'), chunk.repeat(17_500), 'utf8');
      const dBig = await diffThreadWorktree(rBig.key, { maxDiffChars: 2000, includePatch: true });
      await discardThreadWorktree(rBig.key);
      await removeThread(rBig.key);
      check(
        'computeNetDiff streams >16MB git diffs without MAXBUFFER failure and truncates cleanly',
        dBig.hasChanges === true && dBig.patchTruncated === true && dBig.patchOmittedChars > 16_000_000 && dBig.patch.length < 2200,
        JSON.stringify({ omitted: dBig.patchOmittedChars, len: dBig.patch.length }),
      );
    }

    {
      const repo = join(tmp, 'race-remove-repo');
      initRepo(repo, { 'x.txt': '1\n' });
      const rRace = await resolveThread({ cwd: repo, topic: 'same-topic', role: 'coder' });
      await prepareThreadExecution(rRace.key);
      const remP = removeThread(rRace.key);
      const resP = resolveThread({ cwd: repo, topic: 'same-topic', role: 'coder' });
      const [, recreated] = await Promise.all([remP, resP]);
      const prepNew = await prepareThreadExecution(recreated.key);
      const intact = existsSync(prepNew.cwd) && getThreadView(recreated.key)?.isolation?.state === 'active';
      await discardThreadWorktree(recreated.key);
      await removeThread(recreated.key);
      check(
        'concurrent removeThread and same-topic resolveThread preserve the recreated thread and worktree',
        intact,
        JSON.stringify({ key: recreated.key, intact }),
      );
    }

    {
      const repo = join(tmp, 'stale-restart-repo');
      initRepo(repo, { 's.txt': '1\n' });
      const rStale = await resolveThread({ cwd: repo, topic: 'stale-room', role: 'coder' });
      const pStale = await prepareThreadExecution(rStale.key);
      rmSync(pStale.cwd, { recursive: true, force: true });
      const wsId = rStale.thread.workspaceId;
      const tFile = join(dataDir, 'workspaces', wsId, 'threads.json');
      const raw = JSON.parse(readFileSync(tFile, 'utf8'));
      raw.threads[0].isolation.state = 'pending_review';
      writeFileSync(tFile, JSON.stringify(raw, null, 2), 'utf8');

      resetThreadsForTest();
      initThreads();
      const afterView = getThreadView(rStale.key);
      const persisted = JSON.parse(readFileSync(tFile, 'utf8')).threads[0].isolation;
      await removeThread(rStale.key);
      check(
        'initThreads cleans and persists stale pending_review state and ghost ports when slotPath is missing',
        afterView.isolation?.state === 'removed' &&
          afterView.isolation?.ports === null &&
          afterView.isolation?.baseCommit === null &&
          persisted.state === 'removed' &&
          persisted.ports === null,
        JSON.stringify({ mem: afterView.isolation, disk: persisted }),
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(failed ? '\n=> ✗ WORKTREE RELIABILITY FIXES FAILED' : '\n=> ✓ WORKTREE RELIABILITY FIXES OK');
process.exit(failed ? 1 : 0);
