import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { displayModelLabel, workspaceDir } from '../../core/base/index.mjs';
import { pool } from '../../core/pool/index.mjs';
import { appendReceipt, computeStats } from '../../core/records/index.mjs';
import {
  absorbThreadWorktree,
  discardThreadWorktree,
  findThreadByKey,
  getThreadView,
  prepareThreadExecution,
  resetThreadsForTest,
  resolveThread,
} from '../../core/threads/index.mjs';
import { threadOps } from '../../daemon/ops/threads.mjs';
import { runOps } from '../../daemon/ops/run.mjs';
import { parseArgv, splitListArg } from '../../cli/common.mjs';
import {
  formatPs,
  formatRunResult,
  formatStats,
  formatThreadAbsorb,
  formatThreadDetail,
  formatThreadDiff,
  formatTranscript,
  threadCommandRef,
} from '../../cli/format.mjs';
import { parseSymlinkDirsFlag } from '../../cli/manage.mjs';
import { parseContextMap } from '../../cli/provider.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== dogfood round 1 regression tests ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-r1-test-'));

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@local',
    },
  }).trim();
}

try {
  // R1-1: Receipt persists cli + topic; stats recovers legacy run-<cli>-<hex> & normalizes tuple model labels
  resetThreadsForTest();
  const wsA = join(tmp, 'repo-a');
  const wsB = join(tmp, 'repo-b');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });

  const thTemp = await resolveThread({ cwd: wsA, topic: 'named-gone', cli: 'dsh', model: 'deepseek-v4-flash' });
  appendReceipt(
    thTemp.key,
    { sessionId: 's1', metrics: { jobId: 'j1', outcome: 'done', durationMs: 900, toolCalls: 2, model: '["opencode-go","deepseek-v4.1-flash"]' } },
    'test task',
    'ev-1',
    { taskId: 't1', cli: 'dsh', topic: 'named-gone', receiptModel: 'deepseek-v4.1-flash' },
  );
  // Simulate legacy receipts written before `cli` was persisted, for deleted ephemeral threads
  const wsAId = thTemp.key.slice(0, thTemp.key.indexOf('~'));
  const legacyRows = [
    {
      ts: new Date().toISOString(),
      jobId: 'j-leg-1',
      agent: `${wsAId}~run-mcode-c1c15f`,
      status: 'done',
      durationMs: 500,
      toolCalls: 1,
      model: '["opencode-go","deepseek-v4.1-flash"]',
    },
    {
      ts: new Date().toISOString(),
      jobId: 'j-leg-2',
      agent: `${wsAId}~run-agy-71f239`,
      status: 'done',
      durationMs: 700,
      toolCalls: 1,
      model: 'Gemini 4 Carbon',
    },
  ];
  writeFileSync(
    join(workspaceDir(wsAId), 'receipts.jsonl'),
    `${legacyRows.map((r) => JSON.stringify(r)).join('\n')}\n`,
    { flag: 'a', encoding: 'utf8' },
  );
  // Compute stats with an EMPTY threadsByKey (simulating evicted/deleted threads)
  const statsRes = computeStats({ workspace: wsAId, threadsByKey: new Map(), workspacesById: new Map() });
  const cliCounts = Object.fromEntries(statsRes.byCli.map((x) => [x.cli, x.total]));
  check(
    'R1-1: receipts persist cli and stats recovers legacy ephemeral CLIs & tuple models without live threads',
    cliCounts.dsh === 1 &&
      cliCounts.mcode === 1 &&
      cliCounts.agy === 1 &&
      !cliCounts.unknown &&
      statsRes.byModel.some((x) => x.model === 'deepseek-v4.1-flash' && x.cli === 'mcode'),
    JSON.stringify({ cliCounts, byModel: statsRes.byModel }),
  );

  // R1-2: formatPs clearly reports offline daemon instead of "0 sessions"
  const offlinePs = formatPs({ daemonRunning: false, workspaces: [] });
  check(
    'R1-2: formatPs reports daemon offline clearly instead of empty 0-session table',
    offlinePs.includes('守护进程当前未运行') && !offlinePs.includes('共 0 个会话'),
    offlinePs,
  );

  // R1-3: PowerShell unquoted comma-list resilience across splitListArg, parseContextMap, repeated --symlink-dirs & parseSymlinkDirsFlag
  const dupList = splitListArg('codex codex');
  const uniqList = splitListArg('dsh,claude dsh', { unique: true });
  const ctxMap = parseContextMap('m1=200k m2=1m');
  const repParsed = parseArgv(['thread', 'isolation', 'set', '--symlink-dirs', 'backend/node_modules', '--symlink-dirs', 'web/node_modules']);
  mkdirSync(join(wsA, 'backend', 'node_modules'), { recursive: true });
  mkdirSync(join(wsA, 'web', 'node_modules'), { recursive: true });
  mkdirSync(join(wsA, 'my deps', 'node_modules'), { recursive: true });
  const psSplitDirs = parseSymlinkDirsFlag('backend/node_modules web/node_modules', wsA, { platform: 'win32' });
  const realSpaceDir = parseSymlinkDirsFlag('my deps/node_modules', wsA, { platform: 'win32' });
  check(
    'R1-3: comma/space list parsing handles PowerShell shims while preserving real dirs with spaces and repeated flags',
    dupList.join(',') === 'codex,codex' &&
      uniqList.join(',') === 'dsh,claude' &&
      ctxMap.m1 === 200_000 &&
      ctxMap.m2 === 1_000_000 &&
      repParsed.flags['symlink-dirs'] === 'backend/node_modules,web/node_modules' &&
      psSplitDirs.join(',') === 'backend/node_modules,web/node_modules' &&
      realSpaceDir.length === 1 &&
      realSpaceDir[0] === 'my deps/node_modules',
    JSON.stringify({ dupList, uniqList, ctxMap, repFlag: repParsed.flags['symlink-dirs'], psSplitDirs, realSpaceDir }),
  );

  // R1-4 & R1-5: displayModelLabel + provider.model wins over claude opus(default) and dsh JSON tuple
  check(
    'R1-4/R1-5: displayModelLabel extracts model ID from JSON 2-tuple and leaves normal IDs untouched',
    displayModelLabel('["opencode-go","deepseek-v4.1-flash"]') === 'deepseek-v4.1-flash' &&
      displayModelLabel('gpt-5.4') === 'gpt-5.4' &&
      displayModelLabel(null) === null,
    JSON.stringify([displayModelLabel('["opencode-go","deepseek-v4.1-flash"]'), displayModelLabel('gpt-5.4')]),
  );

  const thClaude = await resolveThread({ cwd: wsA, topic: 'prov-claude', cli: 'claude' });
  const thDsh = await resolveThread({ cwd: wsA, topic: 'prov-dsh', cli: 'dsh' });
  const recClaude = findThreadByKey(thClaude.key);
  const recDsh = findThreadByKey(thDsh.key);
  recClaude.th.provider = { id: 'opencode-go', model: 'deepseek-v4.1-flash' };
  recDsh.th.provider = { id: 'opencode-go', model: 'deepseek-v4.1-flash' };
  const agentClaude = pool.get(thClaude.key);
  const agentDsh = pool.get(thDsh.key);
  // Mock live child + ACP configOptions returning alias "opus" + "default" effort (claude) and JSON tuple (dsh)
  agentClaude.transport.child = { pid: 1 };
  agentClaude.sessions.sessionId = 'sess-c';
  agentClaude.sessions.configOptions = [
    { id: 'model', currentValue: 'opus' },
    { id: 'reasoning_effort', currentValue: 'default' },
  ];
  agentDsh.transport.child = { pid: 2 };
  agentDsh.sessions.sessionId = 'sess-d';
  agentDsh.sessions.configOptions = [{ id: 'model', currentValue: '["opencode-go","deepseek-v4.1-flash"]' }];

  const viewClaude = getThreadView(thClaude.key);
  const viewDsh = getThreadView(thDsh.key);
  // Clear mocked child objects so teardown never tries to kill fake pids
  agentClaude.transport.child = null;
  agentDsh.transport.child = null;
  check(
    'R1-4/R1-5: getThreadView prefers provider.model over claude opus(default) and dsh tuple',
    viewClaude.model === 'deepseek-v4.1-flash' &&
      viewClaude.activeEffort === null &&
      viewDsh.model === 'deepseek-v4.1-flash',
    JSON.stringify({ viewClaude: { m: viewClaude.model, e: viewClaude.activeEffort }, viewDsh: { m: viewDsh.model } }),
  );

  // R1-6, R1-7, R1-8: formatPs running isolation badge + readable model@provider + formatRunResult async isolation + formatThreadDetail workspaceRoot
  const psRunningText = formatPs({
    workspaces: [
      {
        id: 'ws-j',
        label: 'journal',
        threads: [
          {
            id: 'backend-stats',
            topic: 'backend-stats',
            type: 'dsh',
            model: 'deepseek-v4.1-flash',
            provider: { id: 'opencode-go', model: 'deepseek-v4.1-flash' },
            busy: true,
            waiting: 0,
            activity: { phase: 'tool', elapsedMs: 12_000, idleMs: 500, tool: 'edit' },
            isolation: { mode: 'worktree', state: 'active', ports: { start: 19100, end: 19109 }, slotPath: '/tmp/wt/backend-stats' },
          },
        ],
      },
    ],
  });
  const asyncRunText = formatRunResult({
    async: true,
    cli: 'dsh',
    model: 'deepseek-v4.1-flash',
    topic: 'backend-stats',
    jobId: 'j-async',
    thread: 'ws-j~backend-stats',
    isolation: { mode: 'worktree', state: 'active', ports: { start: 19100, end: 19109 }, slotPath: '/tmp/wt/backend-stats' },
  });
  const detailText = formatThreadDetail({
    key: 'ws-j~backend-stats',
    id: 'backend-stats',
    topic: 'backend-stats',
    workspaceRoot: wsA,
    cwd: '/tmp/wt/backend-stats',
    dir: '.',
    type: 'dsh',
    model: 'deepseek-v4.1-flash',
    activeEffort: 'default',
    provider: { id: 'opencode-go', model: 'deepseek-v4.1-flash' },
    isolation: { mode: 'worktree', state: 'active', slotPath: '/tmp/wt/backend-stats', ports: { start: 19100, end: 19109 } },
  });
  check(
    'R1-6/R1-7/R1-8: ps shows running isolation ports and clear model@provider; async run prints room; detail shows workspaceRoot',
    psRunningText.includes('[隔离 :19100-19109] edit') &&
      psRunningText.includes('deepseek-v4.1-flash@') &&
      asyncRunText.includes('隔离房间: 隔离·施工中 :19100-19109 (/tmp/wt/backend-stats)') &&
      detailText.includes(`目录: ${wsA}`) &&
      detailText.includes('隔离房间: /tmp/wt/backend-stats') &&
      !detailText.includes('(default)'),
    JSON.stringify({ psRunningText, asyncRunText, detailText }),
  );

  // R1-9 & R1-10: diff truncation Chinese hint + local time formatting in transcript and stats
  const diffShort = formatThreadDiff({
    active: true,
    thread: 'ws-j~backend-stats',
    topic: 'backend-stats',
    workspaceRoot: wsA,
    slotPath: '/tmp/wt/backend-stats',
    baseCommit: '1234567890abcdef',
    hasChanges: true,
    changedFiles: 1,
    addedLines: 10,
    deletedLines: 0,
    files: [{ status: 'M', path: 'a.js', added: 10, deleted: 0 }],
    patch: 'diff ...\n... (差异已截断，省略 500 字符)',
    patchTruncated: true,
  }, { isFull: false, invokeCwd: wsB });
  const sampleIso = '2026-12-10T17:04:09.000Z';
  const dLocal = new Date(sampleIso);
  const pad2 = (n) => String(n).padStart(2, '0');
  const expectHms = `${pad2(dLocal.getHours())}:${pad2(dLocal.getMinutes())}:${pad2(dLocal.getSeconds())}`;
  const expectMdHm = `${pad2(dLocal.getMonth() + 1)}-${pad2(dLocal.getDate())} ${pad2(dLocal.getHours())}:${pad2(dLocal.getMinutes())}`;
  const trText = formatTranscript({ entries: [{ seq: 1, ts: sampleIso, role: 'user', text: 'hi' }], total: 1 });
  const stText = formatStats({
    window: { days: 1 },
    summary: { total: 1, done: 1, successRate: 1, avgDurationMs: 100, p50DurationMs: 100, p95DurationMs: 100, totalDurationMs: 100, toolCalls: 0, tokens: { total: 0, measuredRuns: 0 } },
    byCli: [],
    byModel: [],
    recent: [{ ts: sampleIso, cli: 'dsh', topic: 't1', status: 'done', durationMs: 100, prompt: 'hi' }],
  });
  check(
    'R1-9/R1-10: diff truncation prints Chinese --full hint with cross-cwd key; transcript and stats use local timezone',
    diffShort.includes('hbus thread diff ws-j~backend-stats --full') &&
      trText.includes(`[#1 ${expectHms}]`) &&
      stText.includes(`[${expectMdHm}]`),
    JSON.stringify({ diffShort, expectHms, expectMdHm, trLine: trText.split('\n')[2], stLine: stText.split('\n').at(-1) }),
  );

  // R1-11 & R1-12: cross-cwd resolveKey error + managed silence + threadCommandRef + run --thread short topic
  const tOps = threadOps({});
  const rOps = runOps({});
  let crossUserErr = '';
  try {
    tOps['thread.get']({ cwd: wsB, topic: 'named-gone' });
  } catch (e) {
    crossUserErr = e.message;
  }
  let crossManagedErr = '';
  try {
    tOps['thread.get']({ cwd: wsB, topic: 'named-gone', _scopedWorkspaceId: 'ws-other' });
  } catch (e) {
    crossManagedErr = e.message;
  }
  let missingShortRunErr = '';
  try {
    await rOps.run({ cwd: wsA, thread: 'nonexistent-short', prompt: 'hi' });
  } catch (e) {
    missingShortRunErr = e.message;
  }
  const refSame = threadCommandRef({ thread: thTemp.key, topic: 'named-gone', workspaceRoot: wsA }, wsA);
  const refOther = threadCommandRef({ thread: thTemp.key, topic: 'named-gone', workspaceRoot: wsA }, wsB);
  check(
    'R1-11/R1-12: cross-cwd lookup gives clear error + hint (suppressed for managed), command refs adapt to cwd, and short --thread reports clear error',
    crossUserErr.includes('unknown thread "named-gone"') &&
      crossUserErr.includes(thTemp.key) &&
      !crossUserErr.includes('is required') &&
      crossManagedErr.includes('unknown thread "named-gone"') &&
      !crossManagedErr.includes(thTemp.key) &&
      missingShortRunErr.includes('--topic nonexistent-short') &&
      refSame === 'named-gone' &&
      refOther === thTemp.key,
    JSON.stringify({ crossUserErr, crossManagedErr, missingShortRunErr, refSame, refOther }),
  );

  // R1-13 & R1-14: Real git repo conflict markers + copyable discard hint + lazy worktree reset
  const gitRepo = join(tmp, 'git-repo');
  mkdirSync(gitRepo, { recursive: true });
  git(gitRepo, 'init', '-b', 'main');
  writeFileSync(join(gitRepo, 'app.txt'), 'line1\nline2\nline3\n', 'utf8');
  git(gitRepo, 'add', '.');
  git(gitRepo, 'commit', '-m', 'init');

  const wtTh = await resolveThread({ cwd: gitRepo, topic: 'wt-demo', cli: 'codex', isolate: true });
  const prep = await prepareThreadExecution(wtTh.key);
  const slotPath = prep.isolation.slotPath;
  // Create a Flow A conflict
  writeFileSync(join(slotPath, 'app.txt'), 'line1\nfrom-room\nline3\n', 'utf8');
  writeFileSync(join(gitRepo, 'app.txt'), 'line1\nfrom-main\nline3\n', 'utf8');
  const absConf = await absorbThreadWorktree(wtTh.key);
  const conflictedMain = readFileSync(join(gitRepo, 'app.txt'), 'utf8');
  const absTextCross = formatThreadAbsorb(absConf, { invokeCwd: wsB });
  const absTextLocal = formatThreadAbsorb(absConf, { invokeCwd: gitRepo });
  check(
    'R1-13: Flow A conflict labels markers with 主目录 & 隔离房间 (topic) and absorb text prints copyable discard command',
    absConf.conflicted === true &&
      conflictedMain.includes('<<<<<<< 主目录 (current)') &&
      conflictedMain.includes('>>>>>>> 隔离房间 (wt-demo)') &&
      !/<<<<<<< [0-9a-f]{40}/.test(conflictedMain) &&
      absTextCross.includes(`清理命令: hbus thread discard ${wtTh.key}`) &&
      absTextLocal.includes('清理命令: hbus thread discard wt-demo'),
    JSON.stringify({ conflictedMain, absTextCross, absTextLocal }),
  );

  // R1-14: Dirty room still blocks reset; after discard (torn down), thread.new resets lazily without rebuilding worktree or spawning process
  let dirtyResetBlocked = false;
  try {
    await tOps['thread.new']({ thread: wtTh.key });
  } catch (e) {
    dirtyResetBlocked = /仍有未收编的净改动/.test(e.message);
  }
  await discardThreadWorktree(wtTh.key);
  const recWt = findThreadByKey(wtTh.key);
  recWt.th.sessionId = 'old-sess-123';
  const wtAgent = pool.get(wtTh.key);
  wtAgent.sessionId = 'old-sess-123';
  wtAgent.preferSession = 'old-sess-123';

  const resetOut = await tOps['thread.new']({ thread: wtTh.key });
  const viewAfterReset = getThreadView(wtTh.key);
  check(
    'R1-14: thread.new blocks dirty worktree, and resets torn-down worktree lazily without recreating worktree, grabbing ports, or spawning process',
    dirtyResetBlocked &&
      resetOut.sessionId === null &&
      !existsSync(slotPath) &&
      viewAfterReset.sessionId === null &&
      viewAfterReset.alive === false &&
      viewAfterReset.isolation?.state === 'removed' &&
      viewAfterReset.isolation?.ports === null,
    JSON.stringify({ dirtyResetBlocked, resetOut, exists: existsSync(slotPath), viewAfterReset: { sid: viewAfterReset.sessionId, alive: viewAfterReset.alive, iso: viewAfterReset.isolation } }),
  );

  // Also verify resetting a CLEAN active worktree tears it down and leaves it removed (not immediately rebuilt)
  await prepareThreadExecution(wtTh.key);
  const existsBeforeCleanReset = existsSync(slotPath);
  const cleanResetOut = await tOps['thread.new']({ thread: wtTh.key });
  const viewAfterCleanReset = getThreadView(wtTh.key);
  check(
    'R1-14b: thread.new on clean active worktree tears down room lazily without rebuilding it until next run',
    existsBeforeCleanReset &&
      cleanResetOut.sessionId === null &&
      !existsSync(slotPath) &&
      viewAfterCleanReset.isolation?.state === 'removed' &&
      viewAfterCleanReset.isolation?.ports === null,
    JSON.stringify({ existsBeforeCleanReset, cleanResetOut, existsAfter: existsSync(slotPath), iso: viewAfterCleanReset.isolation }),
  );
} finally {
  resetThreadsForTest();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ DOGFOOD ROUND 1 TEST FAILED' : '\n=> ✓ DOGFOOD ROUND 1 TEST OK');
process.exit(process.exitCode ?? 0);
