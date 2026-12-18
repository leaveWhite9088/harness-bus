import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRoleMarkdown } from '../../cli/index.mjs';
import { getRole, removeRole, saveRole } from '../../core/prompts/index.mjs';
import { initThreads, listWorkspaces, removeThread, resetThreadsForTest, resolveThread, updateThread } from '../../core/threads/index.mjs';
import { withTmp } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== custom role explicit isolate: true ===\n');

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@local',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env: gitEnv, windowsHide: true });
  execFileSync('git', ['add', '-A'], { cwd: dir, env: gitEnv, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: gitEnv, windowsHide: true });
}

await withTmp('hbus-role-isolate-', async (tmp) => {
  const repo = join(tmp, 'repo');
  initGitRepo(repo);

  resetThreadsForTest();
  initThreads();

  const mdText = '---\nname: 重构专家\nrole: 负责模块化重构\ncli: codex\nisolate: true\n---\n\n仅重构指定模块并跑通单测。\n';
  const parsed = parseRoleMarkdown(mdText, { filePath: '/tmp/refactorer.md' });
  const saved = saveRole({ ...parsed });
  const reloaded = getRole('refactorer', { cwd: repo });
  const updatedWithoutIsolate = saveRole({ id: 'refactorer', name: '重构专家 v2', role: parsed.role, dir: '.', type: 'codex', model: '', prompt: parsed.prompt });
  check(
    'parseRoleMarkdown + saveRole preserves explicit isolate: true across import and partial edits',
    parsed.isolate === true && saved.isolate === true && reloaded?.isolate === true && updatedWithoutIsolate?.isolate === true,
    JSON.stringify({ parsed: parsed.isolate, saved: saved.isolate, reloaded: reloaded?.isolate, afterEdit: updatedWithoutIsolate?.isolate }),
  );

  const isoTh = await resolveThread({ cwd: repo, topic: 'refactor-run', cli: 'codex', role: 'refactorer' });
  const directTh = await resolveThread({ cwd: repo, topic: 'discuss-first', cli: 'codex', role: 'reviewer' });
  const switched = await updateThread(directTh.key, { role: 'refactorer' });
  check(
    'custom role with isolate: true defaults to worktree mode and emits directWriteNotice when switching a direct thread to it',
    isoTh.thread.isolation?.mode === 'worktree' &&
      directTh.thread.isolation === null &&
      Boolean(switched.directWriteNotice?.includes('直通模式')),
    JSON.stringify({ isoMode: isoTh.thread.isolation?.mode, notice: switched.directWriteNotice }),
  );

  // Workspace role with isolate: false must NEVER weaken built-in coder default isolation
  mkdirSync(join(repo, '.harness-bus', 'roles'), { recursive: true });
  writeFileSync(
    join(repo, '.harness-bus', 'roles', 'coder.md'),
    '---\nname: Local Coder\nrole: Custom coder prompt\nisolate: false\n---\n\nWrite clean code.\n',
    'utf8',
  );
  const coderTh = await resolveThread({ cwd: repo, topic: 'coder-still-iso', cli: 'codex', role: 'coder' });
  const coderDirect = await resolveThread({ cwd: repo, topic: 'coder-explicit-direct', cli: 'codex', role: 'coder', isolate: false });
  check(
    'workspace role isolate: false cannot disable built-in coder default worktree isolation (explicit --no-worktree still works)',
    coderTh.thread.isolation?.mode === 'worktree' && coderDirect.thread.isolation === null,
    JSON.stringify({ coderIso: coderTh.thread.isolation?.mode, explicitDirect: coderDirect.thread.isolation }),
  );

  removeRole('refactorer');
  for (const ws of listWorkspaces({ cwd: repo })) {
    for (const th of ws.threads) await removeThread(th.key);
  }
});

console.log(process.exitCode ? '\n=> ✗ ROLE ISOLATE TESTS FAILED' : '\n=> ✓ ROLE ISOLATE TESTS OK');
process.exit(process.exitCode ?? 0);
