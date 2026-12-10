import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { displayModelLabel, workspaceDir } from '../../core/base/index.mjs';
import { pool } from '../../core/pool/index.mjs';
import { appendReceipt, computeStats, journalStart, recordInterruptedJobs } from '../../core/records/index.mjs';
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
import { findMissingValueFlag, parseArgv, splitListArg } from '../../cli/common.mjs';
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
import { parseJson, runHbus } from '../lib/helpers.mjs';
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
  // R1-1: Receipt persists cli + topic; stats recovers legacy run-<cli>-<hex> & normalizes tuple model labels;
  // journalStart -> recordInterruptedJobs also preserves cli & topic on crash recovery.
  resetThreadsForTest();
  const wsA = join(tmp, 'repo-a');
  const wsB = join(tmp, 'repo-b');
  const wsC = join(tmp, 'repo-c');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  mkdirSync(wsC, { recursive: true });

  const thTemp = await resolveThread({ cwd: wsA, topic: 'named-gone', cli: 'dsh', model: 'deepseek-v4-flash' });
  appendReceipt(
    thTemp.key,
    { sessionId: 's1', metrics: { jobId: 'j1', outcome: 'done', durationMs: 900, toolCalls: 2, model: '["opencode-go","deepseek-v4.1-flash"]' } },
    'test task',
    'ev-1',
    { taskId: 't1', cli: 'dsh', topic: 'named-gone', receiptModel: 'deepseek-v4.1-flash' },
  );
  const wsAId = thTemp.key.slice(0, thTemp.key.indexOf('~'));
  journalStart({
    jobId: 'j-crash-1',
    agent: `${wsAId}~deleted-crashed`,
    project: wsAId,
    prompt: 'interrupted task',
    cli: 'codex',
    topic: 'deleted-crashed',
  });
  recordInterruptedJobs();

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
  const statsRes = computeStats({ workspace: wsAId, threadsByKey: new Map(), workspacesById: new Map() });
  const cliCounts = Object.fromEntries(statsRes.byCli.map((x) => [x.cli, x.total]));
  check(
    'R1-1: receipts & crash-recovery journal persist cli/topic, and stats recovers legacy ephemeral CLIs & tuple models without live threads',
    cliCounts.dsh === 1 &&
      cliCounts.codex === 1 &&
      cliCounts.mcode === 1 &&
      cliCounts.agy === 1 &&
      !cliCounts.unknown &&
      statsRes.byModel.some((x) => x.model === 'deepseek-v4.1-flash' && x.cli === 'mcode'),
    JSON.stringify({ cliCounts, byModel: statsRes.byModel }),
  );

  // R1-2: formatPs & real offline `hbus ps` clearly report offline daemon instead of "0 sessions"
  const offlinePs = formatPs({ daemonRunning: false, workspaces: [] });
  const offlineCliPs = runHbus(['ps']);
  check(
    'R1-2: formatPs and offline hbus ps report daemon offline clearly instead of empty 0-session table',
    offlinePs.includes('守护进程当前未运行') &&
      !offlinePs.includes('共 0 个会话') &&
      offlineCliPs.status === 0 &&
      offlineCliPs.stdout.includes('守护进程当前未运行'),
    JSON.stringify({ offlinePs, cliStatus: offlineCliPs.status, cliOut: offlineCliPs.stdout }),
  );

  // R1-3: PowerShell unquoted comma-list resilience + space-containing dirs + repeatable flag safety + context map spacing
  const dupList = splitListArg('codex codex');
  const uniqList = splitListArg('dsh,claude dsh', { unique: true });
  const ctxSpaceJoin = parseContextMap('m1=200k m2=1m');
  const ctxSpacedEq = parseContextMap('glm-4.7 = 200 k, gpt-5 = 1 m');
  const repParsed = parseArgv(['thread', 'isolation', 'set', '--symlink-dirs', 'backend/node_modules', '--symlink-dirs', 'web/node_modules']);
  const missingValRep = parseArgv(['thread', 'isolation', 'set', '--symlink-dirs', '--symlink-dirs', 'web/node_modules']);
  const emptyValRep = parseArgv(['thread', 'isolation', 'set', '--symlink-dirs', 'backend/node_modules', '--symlink-dirs=']);
  mkdirSync(join(wsA, 'backend', 'node_modules'), { recursive: true });
  mkdirSync(join(wsA, 'web', 'node_modules'), { recursive: true });
  mkdirSync(join(wsA, 'my deps', 'node_modules'), { recursive: true });
  mkdirSync(join(wsA, 'custom pkg'), { recursive: true });
  const psSplitDirs = parseSymlinkDirsFlag('backend/node_modules web/node_modules', wsA, { platform: 'win32' });
  const psSplitSubThenBare = parseSymlinkDirsFlag('backend/node_modules node_modules', wsA, { platform: 'win32' });
  const psSplitBareAndSub = parseSymlinkDirsFlag('node_modules web/.venv', wsA, { platform: 'win32' });
  const realSpaceDir = parseSymlinkDirsFlag('my deps/node_modules', wsA, { platform: 'win32' });
  const futureSpaceDir = parseSymlinkDirsFlag('future space/node_modules', wsA, { platform: 'win32' });
  const parentExistsSpaceDir = parseSymlinkDirsFlag('custom pkg/node_modules', wsA, { platform: 'win32' });
  check(
    'R1-3: comma/space parsing handles PowerShell shims, preserves space dirs (existing & non-existing), keeps missing-value/empty guards, and allows spaced contexts',
    dupList.join(',') === 'codex,codex' &&
      uniqList.join(',') === 'dsh,claude' &&
      ctxSpaceJoin.m1 === 200_000 &&
      ctxSpaceJoin.m2 === 1_000_000 &&
      ctxSpacedEq['glm-4.7'] === 200_000 &&
      ctxSpacedEq['gpt-5'] === 1_000_000 &&
      repParsed.flags['symlink-dirs'] === 'backend/node_modules,web/node_modules' &&
      findMissingValueFlag(missingValRep.flags) === 'symlink-dirs' &&
      emptyValRep.flags['symlink-dirs'] === 'backend/node_modules' &&
      psSplitDirs.join(',') === 'backend/node_modules,web/node_modules' &&
      psSplitSubThenBare.join(',') === 'backend/node_modules,node_modules' &&
      psSplitBareAndSub.join(',') === 'node_modules,web/.venv' &&
      realSpaceDir.length === 1 &&
      realSpaceDir[0] === 'my deps/node_modules' &&
      futureSpaceDir.length === 1 &&
      futureSpaceDir[0] === 'future space/node_modules' &&
      parentExistsSpaceDir.length === 1 &&
      parentExistsSpaceDir[0] === 'custom pkg/node_modules',
    JSON.stringify({
      dupList,
      uniqList,
      ctxSpaceJoin,
      ctxSpacedEq,
      repFlag: repParsed.flags['symlink-dirs'],
      missingVal: findMissingValueFlag(missingValRep.flags),
      emptyVal: emptyValRep.flags['symlink-dirs'],
      psSplitDirs,
      psSplitSubThenBare,
      psSplitBareAndSub,
      realSpaceDir,
      futureSpaceDir,
      parentExistsSpaceDir,
    }),
  );

  // R1-4 & R1-5: displayModelLabel + provider.model wins over claude opus(default) and dsh tuple in view, run, tail, and receipt
  check(
    'R1-4/R1-5: displayModelLabel extracts model ID from JSON 2-tuple and leaves normal IDs untouched',
    displayModelLabel('["opencode-go","deepseek-v4.1-flash"]') === 'deepseek-v4.1-flash' &&
      displayModelLabel('gpt-5.4') === 'gpt-5.4' &&
      displayModelLabel(null) === null,
    JSON.stringify([displayModelLabel('["opencode-go","deepseek-v4.1-flash"]'), displayModelLabel('gpt-5.4')]),
  );

  const thClaude = await resolveThread({ cwd: wsA, topic: 'prov-claude', cli: 'claude', effort: 'high' });
  const thDsh = await resolveThread({ cwd: wsA, topic: 'prov-dsh', cli: 'dsh' });
  const recClaude = findThreadByKey(thClaude.key);
  const recDsh = findThreadByKey(thDsh.key);
  recClaude.th.provider = { id: 'opencode-go', model: 'deepseek-v4.1-flash' };
  recDsh.th.provider = { id: 'opencode-go', model: 'deepseek-v4.1-flash' };
  const agentClaude = pool.get(thClaude.key);
  const agentDsh = pool.get(thDsh.key);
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
  // Exercise real daemon/ops/run.mjs executeRun (with valid short `--thread`!), tailSnapshot, modelMeta & receiptModelOf
  const rOps = runOps({});
  const origStart = agentClaude.startPrompt.bind(agentClaude);
  agentClaude.startPrompt = (_promptText) => {
    const jobId = `${agentClaude.name}-mock-1`;
    const metrics = {
      jobId,
      outcome: 'done',
      durationMs: 320,
      toolCalls: 1,
      model: 'opus',
      modelName: 'Opus',
      effort: 'default',
    };
    const rec = {
      jobId,
      agent: agentClaude.name,
      startedAt: Date.now() - 320,
      endedAt: Date.now(),
      text: 'ok',
      chunks: 1,
      thoughtChars: 0,
      thought: '',
      toolTrace: [],
      toolCalls: 1,
      model: 'opus',
      effort: 'default',
      sessionId: 'sess-c',
      metrics,
    };
    agentClaude.jobs.set(jobId, rec);
    return { jobId, ahead: 0, done: Promise.resolve({ text: 'ok', sessionId: 'sess-c', metrics }) };
  };
  const runShortRes = await rOps.run({ cwd: wsA, thread: 'prov-claude', prompt: 'verify short thread & provider model' });
  const tailShortRes = rOps.tail({ thread: thClaude.key, jobId: runShortRes.jobId, mode: 'summary' });
  agentClaude.startPrompt = origStart;
  agentClaude.transport.child = null;
  agentDsh.transport.child = null;

  check(
    'R1-4/R1-5/R1-12: view, run (via short --thread), tail, and receipt prefer provider.model and fall back past "default" to explicit th.effort',
    viewClaude.model === 'deepseek-v4.1-flash' &&
      viewClaude.activeEffort === 'high' &&
      viewDsh.model === 'deepseek-v4.1-flash' &&
      runShortRes.thread === thClaude.key &&
      runShortRes.model === 'deepseek-v4.1-flash' &&
      runShortRes.effort === 'high' &&
      runShortRes.receipt?.cli === 'claude' &&
      runShortRes.receipt?.topic === 'prov-claude' &&
      runShortRes.receipt?.model === 'deepseek-v4.1-flash' &&
      tailShortRes?.model === 'deepseek-v4.1-flash' &&
      tailShortRes?.effort === 'high',
    JSON.stringify({
      viewClaude: { m: viewClaude.model, e: viewClaude.activeEffort },
      viewDsh: { m: viewDsh.model },
      runShort: { thread: runShortRes.thread, m: runShortRes.model, e: runShortRes.effort, rec: runShortRes.receipt },
      tailShort: { m: tailShortRes?.model, e: tailShortRes?.effort },
    }),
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

  // R1-9 & R1-10: diff truncation Chinese hint (both normal and --full) + local time formatting in transcript and stats
  const diffPayload = {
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
  };
  const diffShort = formatThreadDiff(diffPayload, { isFull: false, invokeCwd: wsB });
  const diffFull = formatThreadDiff(diffPayload, { isFull: true, invokeCwd: wsA });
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
    'R1-9/R1-10: diff truncation prints Chinese --full hint (and status+baseCommit when already --full); transcript and stats use local timezone',
    diffShort.includes('hbus thread diff ws-j~backend-stats --full') &&
      diffFull.includes('git -C "/tmp/wt/backend-stats" status') &&
      diffFull.includes('diff 1234567890abcdef') &&
      trText.includes(`[#1 ${expectHms}]`) &&
      stText.includes(`[${expectMdHm}]`),
    JSON.stringify({ diffShort, diffFull, expectHms, expectMdHm }),
  );

  // R1-11 & R1-12: cross-cwd resolveKey & executeRun (1 match, >1 matches, managed silence) + threadCommandRef quoting
  const tOps = threadOps({});
  await resolveThread({ cwd: wsA, topic: 'dup-topic', cli: 'dsh' });
  await resolveThread({ cwd: wsB, topic: 'dup-topic', cli: 'codex' });
  let crossUserErr = '';
  try {
    tOps['thread.get']({ cwd: wsB, topic: 'named-gone' });
  } catch (e) {
    crossUserErr = e.message;
  }
  let crossMultiRunErr = '';
  try {
    await rOps.run({ cwd: wsC, thread: 'dup-topic', prompt: 'hi' });
  } catch (e) {
    crossMultiRunErr = e.message;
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
  const fanoutMissingCwd = await rOps.fanout({
    cwd: wsA,
    prompt: 'hi',
    targets: [{ thread: 'short-bad-cwd', cwd: join(tmp, 'does-not-exist-dir') }],
  });
  const refSame = threadCommandRef({ thread: thTemp.key, topic: 'named-gone', workspaceRoot: wsA }, wsA);
  const refOther = threadCommandRef({ thread: thTemp.key, topic: 'named-gone', workspaceRoot: wsA }, wsB);
  const refSpaced = threadCommandRef({ thread: 'ws~my-topic', topic: 'my topic', workspaceRoot: wsA }, wsA);
  check(
    'R1-11/R1-12: cross-cwd lookup gives clear 1-match & multi-match hints (suppressed for managed), fanout survives bad target cwd, and command refs adapt to cwd and quote spaces',
    crossUserErr.includes('unknown thread "named-gone"') &&
      crossUserErr.includes(thTemp.key) &&
      !crossUserErr.includes('is required') &&
      crossMultiRunErr.includes('存在 2 个同名会话') &&
      crossManagedErr.includes('unknown thread "named-gone"') &&
      !crossManagedErr.includes(thTemp.key) &&
      missingShortRunErr.includes('--topic nonexistent-short') &&
      fanoutMissingCwd.failed === 1 &&
      fanoutMissingCwd.results[0]?.ok === false &&
      refSame === 'named-gone' &&
      refOther === thTemp.key &&
      refSpaced === '"my topic"',
    JSON.stringify({ crossUserErr, crossMultiRunErr, crossManagedErr, missingShortRunErr, fanoutMissingCwd, refSame, refOther, refSpaced }),
  );

  // R1-13: Real git repo conflict markers (diff3 + `$& $$` topic injection safety + non-UTF-8 GBK preservation + binary safety)
  const gitRepo = join(tmp, 'git-repo');
  mkdirSync(gitRepo, { recursive: true });
  git(gitRepo, 'init', '-b', 'main');
  git(gitRepo, 'config', 'merge.conflictStyle', 'diff3');
  writeFileSync(join(gitRepo, 'app.txt'), 'line1\nline2\nline3\n', 'utf8');
  writeFileSync(join(gitRepo, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('top\nmid\nbot\n', 'utf8')]));
  // Non-UTF-8 (GBK bytes for "你好") + ASCII line to trigger conflict without NUL bytes
  const gbkPrefix = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]);
  writeFileSync(join(gitRepo, 'gbk.txt'), Buffer.concat([gbkPrefix, Buffer.from('mid\nend\n')]));
  git(gitRepo, 'add', '.');
  git(gitRepo, 'commit', '-m', 'init');

  const wtTh = await resolveThread({ cwd: gitRepo, topic: 'fix $& $$ bug', cli: 'codex', isolate: true });
  const prep = await prepareThreadExecution(wtTh.key);
  const slotPath = prep.isolation.slotPath;
  writeFileSync(join(slotPath, 'app.txt'), 'line1\nfrom-room\nline3\n', 'utf8');
  writeFileSync(join(gitRepo, 'app.txt'), 'line1\nfrom-main\nline3\n', 'utf8');
  writeFileSync(join(slotPath, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('top\nroom-bom\nbot\n', 'utf8')]));
  writeFileSync(join(gitRepo, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('top\nmain-bom\nbot\n', 'utf8')]));
  writeFileSync(join(slotPath, 'gbk.txt'), Buffer.concat([gbkPrefix, Buffer.from('mid-room\nend\n')]));
  writeFileSync(join(gitRepo, 'gbk.txt'), Buffer.concat([gbkPrefix, Buffer.from('mid-main\nend\n')]));

  const absConf = await absorbThreadWorktree(wtTh.key);
  const conflictedMain = readFileSync(join(gitRepo, 'app.txt'), 'utf8');
  const bomBufAfter = readFileSync(join(gitRepo, 'bom.txt'));
  const bomIntact =
    bomBufAfter.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) &&
    bomBufAfter.toString('utf8').includes('<<<<<<< 主目录 (current)');
  const gbkBufAfter = readFileSync(join(gitRepo, 'gbk.txt'));
  const gbkIntact = gbkBufAfter.subarray(0, 4).equals(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));
  const absTextCross = formatThreadAbsorb(absConf, { invokeCwd: wsB });
  const absTextLocal = formatThreadAbsorb(absConf, { invokeCwd: gitRepo });
  check(
    'R1-13: Flow A conflict labels diff3 markers safely (immune to $&/$$ in topic), preserves UTF-8 BOM & non-UTF-8 bytes, and prints copyable quoted discard command',
    absConf.conflicted === true &&
      conflictedMain.includes('<<<<<<< 主目录 (current)') &&
      conflictedMain.includes('||||||| 起点快照 (base)') &&
      conflictedMain.includes('>>>>>>> 隔离房间 (fix $& $$ bug)') &&
      !/<<<<<<< [0-9a-f]{40}/.test(conflictedMain) &&
      !/\|\|\|\|\|\|\| [0-9a-f]{40}/.test(conflictedMain) &&
      !/>>>>>>> [0-9a-f]{40}/.test(conflictedMain) &&
      bomIntact &&
      gbkIntact &&
      absTextCross.includes(`清理命令: hbus thread discard ${wtTh.key}`) &&
      absTextLocal.includes('清理命令: hbus thread discard "fix $& $$ bug"'),
    JSON.stringify({ conflictedMain, bomIntact, gbkIntact, absTextCross, absTextLocal }),
  );

  // R1-14: Dirty room blocks reset; torn-down / clean / externally-deleted worktree & cold direct thread reset lazily without spawning or leaking state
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
  wtAgent.tracker.lastUsage = { used: 5000, size: 100000 };

  const resetOut = await tOps['thread.new']({ thread: wtTh.key });
  const viewAfterReset = getThreadView(wtTh.key);
  check(
    'R1-14a: thread.new blocks dirty worktree, resets torn-down worktree lazily, clears stale lastUsage, and leaves no worktree/ports/process',
    dirtyResetBlocked &&
      resetOut.sessionId === null &&
      !existsSync(slotPath) &&
      viewAfterReset.sessionId === null &&
      viewAfterReset.alive === false &&
      wtAgent.tracker.lastUsage === null &&
      viewAfterReset.isolation?.state === 'removed' &&
      viewAfterReset.isolation?.ports === null,
    JSON.stringify({ dirtyResetBlocked, resetOut, exists: existsSync(slotPath), lastUsage: wtAgent.tracker.lastUsage, iso: viewAfterReset.isolation }),
  );

  // Clean active worktree + externally deleted slotPath + cold non-worktree direct thread
  await prepareThreadExecution(wtTh.key);
  const cleanResetOut = await tOps['thread.new']({ thread: wtTh.key });
  await prepareThreadExecution(wtTh.key);
  rmSync(slotPath, { recursive: true, force: true }); // simulate external deletion while baseCommit/ports still set
  const deletedSlotResetOut = await tOps['thread.new']({ thread: wtTh.key });
  const viewAfterDeletedSlot = getThreadView(wtTh.key);

  const directTh = await resolveThread({ cwd: wsA, topic: 'cold-direct', cli: 'codex', isolate: false });
  const recDirect = findThreadByKey(directTh.key);
  recDirect.th.sessionId = 'direct-old';
  const directAgent = pool.get(directTh.key);
  directAgent.sessionId = 'direct-old';
  directAgent.preferSession = 'direct-old';
  directAgent.tracker.lastUsage = { used: 1000, size: 50000 };
  const coldDirectReset = await tOps['thread.new']({ thread: directTh.key });
  const viewDirectAfter = getThreadView(directTh.key);
  check(
    'R1-14b: thread.new cleans clean/externally-deleted worktrees and resets cold direct thread lazily without spawning child',
    cleanResetOut.sessionId === null &&
      deletedSlotResetOut.sessionId === null &&
      viewAfterDeletedSlot.isolation?.state === 'removed' &&
      viewAfterDeletedSlot.isolation?.baseCommit === null &&
      viewAfterDeletedSlot.isolation?.ports === null &&
      coldDirectReset.sessionId === null &&
      viewDirectAfter.sessionId === null &&
      viewDirectAfter.alive === false &&
      directAgent.tracker.lastUsage === null,
    JSON.stringify({ viewAfterDeletedSlot: viewAfterDeletedSlot.isolation, coldDirectReset, viewDirectAfter: { sid: viewDirectAfter.sessionId, alive: viewDirectAfter.alive } }),
  );

  // R1-13 CLI end-to-end: `hbus thread absorb` returns exit code 1 on conflict and 0 on clean absorb
  const cliRepo = join(tmp, 'cli-absorb-repo');
  mkdirSync(cliRepo, { recursive: true });
  git(cliRepo, 'init', '-b', 'main');
  writeFileSync(join(cliRepo, 'f.txt'), 'a\nb\nc\n', 'utf8');
  git(cliRepo, 'add', '.');
  git(cliRepo, 'commit', '-m', 'init');

  const cliConfTh = await resolveThread({ cwd: cliRepo, topic: 'cli-conf', cli: 'codex', isolate: true });
  const cliConfPrep = await prepareThreadExecution(cliConfTh.key);
  writeFileSync(join(cliConfPrep.isolation.slotPath, 'f.txt'), 'a\nroom-conflict\nc\n', 'utf8');
  writeFileSync(join(cliRepo, 'f.txt'), 'a\nmain-conflict\nc\n', 'utf8');

  const cliCleanTh = await resolveThread({ cwd: cliRepo, topic: 'cli-clean', cli: 'codex', isolate: true });
  const cliCleanPrep = await prepareThreadExecution(cliCleanTh.key);
  writeFileSync(join(cliCleanPrep.isolation.slotPath, 'new-file.txt'), 'clean\n', 'utf8');

  try {
    const confCliRes = runHbus(['thread', 'absorb', '-C', cliRepo, 'cli-conf', '--json']);
    const confCliJson = parseJson(confCliRes.stdout);
    const cleanCliRes = runHbus(['thread', 'absorb', '-C', cliRepo, 'cli-clean', '--json']);
    const cleanCliJson = parseJson(cleanCliRes.stdout);
    check(
      'R1-13b: real CLI hbus thread absorb exits 1 on Flow A conflict and exits 0 on clean absorb',
      confCliRes.status === 1 &&
        confCliJson?.conflicted === true &&
        cleanCliRes.status === 0 &&
        cleanCliJson?.absorbed === true,
      JSON.stringify({ confStatus: confCliRes.status, confJson: confCliJson, cleanStatus: cleanCliRes.status, cleanJson: cleanCliJson }),
    );
  } finally {
    runHbus(['stop']);
  }
} finally {
  resetThreadsForTest();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ DOGFOOD ROUND 1 TEST FAILED' : '\n=> ✓ DOGFOOD ROUND 1 TEST OK');
process.exit(process.exitCode ?? 0);
