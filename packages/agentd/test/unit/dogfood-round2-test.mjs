import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunLog } from '../../core/pool/acp/runs.mjs';
import { RunTracker } from '../../core/pool/acp/run-tracker.mjs';
import { listInstances, pool } from '../../core/pool/index.mjs';
import { providerSupport } from '../../core/providers/index.mjs';
import {
  getWorkspaceIsolationConfig,
  resetThreadsForTest,
  resolveThread,
  setWorkspaceIsolationConfig,
} from '../../core/threads/index.mjs';
import { runOps } from '../../daemon/ops/run.mjs';
import { threadOps } from '../../daemon/ops/threads.mjs';
import {
  formatFanoutResult,
  formatIsoTurnLine,
  formatIsolationConfig,
  formatList,
  formatProviderShow,
  formatPs,
  formatRunResult,
  formatStats,
  formatThreadDetail,
} from '../../cli/format.mjs';
import { parseJson, runHbus } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== dogfood round 2 regression tests ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-r2-test-'));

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
  // R2-1: formatDuration never produces "60s" or "60.0s", handles null/float 999.6, and formats >= 1h cleanly as XhYm
  const durStats = formatStats({
    window: { days: 7 },
    summary: {
      total: 3,
      done: 3,
      successRate: 1,
      avgDurationMs: 59_980, // should round to 1m0s, never 60.0s
      p50DurationMs: 119_700, // should round to 2m0s, never 1m60s
      p95DurationMs: 3_599_700, // should round to 1h, never 59m60s or 60m0s
      totalDurationMs: (1501 * 60 + 59.7) * 1000, // was "1501m60s", now "25h2m"
      toolCalls: 10,
      tokens: { total: 0, measuredRuns: 0 },
    },
    byCli: [],
    byModel: [],
    recent: [],
  });
  const durEdgeStats = formatStats({
    window: { days: 7 },
    summary: {
      total: 1,
      done: 1,
      successRate: 1,
      avgDurationMs: 999.6, // should carry to 1.0s, never 1000ms
      p50DurationMs: null, // should render '-', never 0ms
      p95DurationMs: '', // should render '-', never 0ms
      totalDurationMs: 999.4, // should render 999ms
      toolCalls: 0,
      tokens: { total: 0, measuredRuns: 0 },
    },
    byCli: [],
    byModel: [],
    recent: [],
  });
  check(
    'R2-1: formatDuration carries seconds/minutes/999.6ms properly and renders null/empty as "-"',
    durStats.includes('平均 1m0s') &&
      durStats.includes('P50 2m0s') &&
      durStats.includes('P95 1h') &&
      durStats.includes('累计 25h2m') &&
      !durStats.includes('60s') &&
      !durStats.includes('60.0s') &&
      durEdgeStats.includes('平均 1.0s') &&
      durEdgeStats.includes('P50 -') &&
      durEdgeStats.includes('P95 -') &&
      durEdgeStats.includes('累计 999ms') &&
      !durEdgeStats.includes('1000ms'),
    JSON.stringify({ durStats, durEdgeStats }),
  );

  // R2-2: providerSupport emits structured Chinese reasons directly; formatProviderShow renders them & local timezone updatedAt
  const sampleIso = '2026-11-22T11:56:51.718Z';
  const d = new Date(sampleIso);
  const pad2 = (n) => String(n).padStart(2, '0');
  const expectLocalDt = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const realSupport = providerSupport({ endpoints: { openai: 'https://example.test/v1' }, types: ['codex'] });
  const claudeSup = realSupport.find((s) => s.type === 'claude');
  const agySup = realSupport.find((s) => s.type === 'agy');
  const provShow = formatProviderShow({
    id: 'opencode-go',
    name: 'opencode-go',
    keyHint: '…umG5',
    endpoints: { openai: 'https://example.test/v1' },
    models: ['deepseek-v4.1-flash'],
    contexts: { 'deepseek-v4.1-flash': 1_000_000 },
    support: realSupport,
    updatedAt: sampleIso,
  });
  check(
    'R2-2: providerSupport emits structured reasonCode + Chinese reasons and formatProviderShow renders them with local updatedAt',
    claudeSup?.reasonCode === 'missing_endpoint' &&
      claudeSup?.missingProtocol === 'anthropic' &&
      agySup?.reasonCode === 'no_provider_support' &&
      provShow.includes('不支持 (该工具不支持第三方渠道)') &&
      provShow.includes('不支持 (缺少 anthropic 协议端点)') &&
      !provShow.includes('no way to take another provider') &&
      !provShow.includes('needs an anthropic endpoint') &&
      provShow.includes(`更新时间: ${expectLocalDt}`),
    JSON.stringify({ claudeSup, agySup, provShow }),
  );

  // R2-3 & R2-4: Running + queued visibility across formatPs, formatList, formatThreadDetail, formatRunResult (async & soft-wait), and formatFanoutResult
  const busyQueuedThread = {
    key: 'ws-j~web-stats-ui',
    id: 'web-stats-ui',
    topic: 'web-stats-ui',
    workspaceRoot: '/repo/journal',
    cwd: '/wt/web-stats-ui',
    dir: 'web',
    type: 'claude',
    model: 'deepseek-v4.1-flash',
    provider: { id: 'opencode-go', model: 'deepseek-v4.1-flash' },
    busy: true,
    alive: true,
    waiting: 2,
    activity: { phase: 'tool', elapsedMs: 15_000, idleMs: 200, tool: 'edit' },
    isolation: { mode: 'worktree', state: 'active', ports: { start: 19100, end: 19109 }, slotPath: '/wt/web-stats-ui' },
  };
  const psQueued = formatPs({ workspaces: [{ id: 'ws-j', label: 'journal', threads: [busyQueuedThread] }] });
  const listQueued = formatList({ clis: ['claude'], workspaces: [{ id: 'ws-j', label: 'journal', threads: [busyQueuedThread] }] });
  const detailQueued = formatThreadDetail(busyQueuedThread);
  const runQueuedText = formatRunResult({
    async: true,
    queued: true,
    ahead: 2,
    cli: 'claude',
    model: 'deepseek-v4.1-flash',
    topic: 'web-stats-ui',
    workspaceRoot: '/repo/journal',
    jobId: 'ws-j~web-stats-ui-abc-1234',
    thread: 'ws-j~web-stats-ui',
  }, { invokeCwd: '/repo/journal' });
  const runSoftWaitQueued = formatRunResult({
    timedOut: true,
    state: 'queued',
    queued: true,
    ahead: 1,
    tail: null,
    cli: 'claude',
    topic: 'web-stats-ui',
    workspaceRoot: '/repo/journal',
    jobId: 'ws-j~web-stats-ui-def-5678',
    thread: 'ws-j~web-stats-ui',
  }, { invokeCwd: '/repo/journal' });
  const runSoftWaitStarted = formatRunResult({
    timedOut: true,
    state: 'running',
    queued: false,
    ahead: 0,
    tail: { phase: 'tool', elapsedMs: 2_000, toolCalls: 1 },
    cli: 'claude',
    topic: 'web-stats-ui',
    workspaceRoot: '/repo/journal',
    jobId: 'ws-j~web-stats-ui-ghi-9012',
    thread: 'ws-j~web-stats-ui',
  }, { invokeCwd: '/repo/journal' });
  const fanoutQueuedText = formatFanoutResult({
    totalMs: 120,
    succeeded: 0,
    running: 2,
    failed: 0,
    results: [
      {
        ok: true,
        async: true,
        queued: true,
        ahead: 2,
        cli: 'claude',
        topic: 'web-stats-ui',
        workspaceRoot: '/repo/journal',
        jobId: 'ws-j~web-stats-ui-abc-1234',
        thread: 'ws-j~web-stats-ui',
      },
      {
        ok: true,
        async: true,
        queued: false,
        ahead: 0,
        cli: 'kimi',
        topic: 'backend-export',
        workspaceRoot: '/repo/journal',
        jobId: 'ws-j~backend-export-abc-5678',
        thread: 'ws-j~backend-export',
      },
    ],
  }, { invokeCwd: '/repo/journal' });
  check(
    'R2-3/R2-4: ps, list, detail, run (async + soft-wait), and fanout all surface queued vs running accurately',
    psQueued.includes('RUN(+2)') &&
      listQueued.includes('[running(tool) +2排队]') &&
      detailQueued.includes('状态: 运行中 (tool) · 排队 2 条') &&
      runQueuedText.includes('任务已加入排队队列（前方还有 2 个任务等待完成）') &&
      runQueuedText.includes('查看队列: hbus thread queue list web-stats-ui') &&
      runQueuedText.includes('取消排队: hbus cancel ws-j~web-stats-ui-abc-1234') &&
      runSoftWaitQueued.includes('任务仍在排队队列中（前方还有 1 个任务等待完成）') &&
      runSoftWaitQueued.includes('查看队列: hbus thread queue list web-stats-ui') &&
      runSoftWaitStarted.includes('任务仍在后台继续运行') &&
      runSoftWaitStarted.includes('hbus tail ws-j~web-stats-ui-ghi-9012') &&
      fanoutQueuedText.includes('已加入排队队列 (前方 2 个, job=ws-j~web-stats-ui-abc-1234)') &&
      fanoutQueuedText.includes('查看队列: hbus thread queue list web-stats-ui') &&
      fanoutQueuedText.includes('仍在后台运行 (job=ws-j~backend-export-abc-5678)'),
    JSON.stringify({ psQueued, listQueued, detailQueued, runQueuedText, runSoftWaitQueued, runSoftWaitStarted, fanoutQueuedText }),
  );

  // R2-7: Empty-diff worktree completion footer suggests only discard cleanup
  const emptyIsoLine = formatIsoTurnLine(
    { mode: 'worktree', state: 'pending_review', diff: { hasChanges: false, changedFiles: 0, addedLines: 0, deletedLines: 0 } },
    'base-test',
  );
  const dirtyIsoLine = formatIsoTurnLine(
    {
      mode: 'worktree',
      state: 'pending_review',
      diff: {
        hasChanges: true,
        changedFiles: 2,
        addedLines: 10,
        deletedLines: 1,
        files: [
          { status: 'M', path: 'src/export.mjs', added: 8, deleted: 1 },
          { status: 'R', oldPath: 'src/old.mjs', path: 'src/new.mjs', added: 2, deleted: 0 },
        ],
      },
    },
    'backend-export',
  );
  const manyFilesIsoLine = formatIsoTurnLine(
    {
      mode: 'worktree',
      state: 'pending_review',
      diff: {
        hasChanges: true,
        changedFiles: 10,
        addedLines: 20,
        deletedLines: 0,
        files: Array.from({ length: 10 }, (_, idx) => ({ status: 'A', path: `src/f${idx + 1}.mjs`, added: 2, deleted: 0 })),
      },
    },
    'bulk-gen',
  );
  check(
    'R2-7: empty-diff isolation turn line prints compact discard hint without diff/absorb noise, while dirty line surfaces auto-absorb cue and file preview',
    emptyIsoLine.includes('拆除空闲房间: hbus thread discard base-test') &&
      !emptyIsoLine.includes('hbus thread absorb') &&
      dirtyIsoLine.includes('待主控验收后自动收编') &&
      dirtyIsoLine.includes('hbus thread diff backend-export') &&
      dirtyIsoLine.includes('hbus thread absorb backend-export') &&
      dirtyIsoLine.includes('M src/export.mjs (+8/-1)') &&
      dirtyIsoLine.includes('R src/old.mjs->src/new.mjs (+2/-0)') &&
      manyFilesIsoLine.includes('等共 10 个') &&
      !manyFilesIsoLine.includes('src/f9.mjs'),
    JSON.stringify({ emptyIsoLine, dirtyIsoLine, manyFilesIsoLine }),
  );

  // R2-6: Monorepo subpackage get/set/resetWorkspaceIsolationConfig operates directly on single repo-root config
  resetThreadsForTest();
  const monoRepo = join(tmp, 'mono-repo');
  const subWeb = join(monoRepo, 'web');
  mkdirSync(subWeb, { recursive: true });
  git(monoRepo, 'init', '-b', 'main');
  writeFileSync(join(monoRepo, 'README.md'), '# mono\n', 'utf8');
  git(monoRepo, 'add', '.');
  git(monoRepo, 'commit', '-m', 'init');

  const rootSet = await setWorkspaceIsolationConfig({ cwd: monoRepo, symlinkDirs: ['web/node_modules'], setup: 'echo hi' });
  const subCfg = await getWorkspaceIsolationConfig({ cwd: subWeb });
  const subCfgText = formatIsolationConfig(subCfg);
  const subWriteRes = await setWorkspaceIsolationConfig({ cwd: subWeb, symlinkDirs: ['web/node_modules', 'node_modules'] });
  const rootAfterSubWrite = await getWorkspaceIsolationConfig({ cwd: monoRepo });
  const subResetRes = await setWorkspaceIsolationConfig({ cwd: subWeb, reset: true });
  const rootAfterSubReset = await getWorkspaceIsolationConfig({ cwd: monoRepo });
  check(
    'R2-6: subpackage isolation show/set/reset directly share the single repo-root config with fromSubDir note',
    subCfg.fromSubDir === true &&
      subCfg.workspaceId === rootSet.workspaceId &&
      subCfg.config.symlinkDirs.join(',') === 'web/node_modules' &&
      subCfg.config.setup === 'echo hi' &&
      subCfgText.includes('已自动定位至所属 Git 仓库根目录') &&
      subWriteRes.fromSubDir === true &&
      rootAfterSubWrite.config.symlinkDirs.join(',') === 'web/node_modules,node_modules' &&
      rootAfterSubWrite.config.setup === 'echo hi' &&
      subResetRes.reset === true &&
      subResetRes.fromSubDir === true &&
      rootAfterSubReset.config.symlinkDirs.length === 0 &&
      rootAfterSubReset.config.setup === null,
    JSON.stringify({ subCfg, subWriteRes, rootAfterSubWrite, subResetRes }),
  );

  // R2-8: Kimi-style unclosed pending tool calls are retired on next thought/text chunk (gated by implicitToolCompletion),
  // re-activation clears endedAt, newest open tool is displayed, and wait() stall detection only triggers on genuine idleMs >= stallWarnMs
  const logStore = new RunLog({ name: 'ws-r2~kimi', ephemeral: true, probe: true });
  const rKimi = logStore.begin('job-kimi-1', { sessionId: 'S-KIMI', model: 'deepseek-v4.1-flash' });
  const progressEvents = [];
  const tracker = new RunTracker({ name: 'ws-r2~kimi', getRun: () => rKimi, implicitToolCompletion: true });
  tracker.sink = (_jobId, payload) => progressEvents.push(payload);
  tracker.begin();
  // Simulate Kimi emitting 2 pending Reads that never receive completed updates
  tracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'k-read-1', title: 'Read', status: 'pending' });
  tracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'k-read-2', title: 'Grep', status: 'pending' });
  const snapDuringReads = logStore.tail('job-kimi-1', () => ({}), { openTools: tracker.openTools, preferLatest: true });
  // Make k-read-1 appear 3 minutes old, also simulate an active upstream retry warning before thought chunk arrives
  rKimi.tools.get('k-read-1').startedAt = Date.now() - 180_000;
  tracker.upstreamRetries = 1;
  rKimi.upstreamRetry = { count: 1, at: Date.now(), message: 'retrying', willRetry: true };
  const eventsBeforeThought = progressEvents.length;
  tracker.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Analyzing files now...' } });
  const eventsOnThought = progressEvents.slice(eventsBeforeThought);
  const snapDuringThought = logStore.tail('job-kimi-1', () => ({}), { openTools: tracker.openTools, preferLatest: true });
  // Re-activating the retired tool 'k-read-2' via explicit in_progress update clears endedAt properly
  tracker.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'k-read-2', status: 'in_progress' });
  const reactivatedEndedAt = rKimi.tools.get('k-read-2').endedAt;
  const snapReactivated = logStore.tail('job-kimi-1', () => ({}), { openTools: tracker.openTools, preferLatest: true });
  // Immediately retiring on text chunk without hadRetry still forces a progress push (not throttled for 500ms)
  const eventsBeforeText = progressEvents.length;
  tracker.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Done.' } });
  const eventsOnText = progressEvents.slice(eventsBeforeText);
  check(
    'R2-8a: RunTracker retires orphaned tools before progress flush, pushes forced progress, and re-activates endedAt on explicit in_progress',
    snapDuringReads.openTools === 2 &&
      snapDuringReads.openToolSummary === 'Grep' &&
      eventsOnThought.length >= 1 &&
      eventsOnThought.every((e) => e.openTools === 0) &&
      snapDuringThought.openTools === 0 &&
      snapDuringThought.openToolMs === 0 &&
      snapDuringThought.phase === 'thought' &&
      reactivatedEndedAt === null &&
      snapReactivated.openTools === 1 &&
      snapReactivated.openToolSummary === 'Grep' &&
      snapReactivated.phase === 'tool' &&
      eventsOnText.length >= 1 &&
      eventsOnText[eventsOnText.length - 1].openTools === 0,
    JSON.stringify({
      reads: { open: snapDuringReads.openTools, sum: snapDuringReads.openToolSummary },
      eventsOnThought,
      thought: { open: snapDuringThought.openTools, ms: snapDuringThought.openToolMs, phase: snapDuringThought.phase },
      reactivated: {
        endedAt: reactivatedEndedAt,
        open: snapReactivated.openTools,
        sum: snapReactivated.openToolSummary,
      },
      eventsOnText,
    }),
  );

  // Verify wait() does NOT false-stall when the 2s poll interval actually fires with old openToolMs (300s) and fresh idleMs (< 10s)
  const thWait = await resolveThread({ cwd: monoRepo, topic: 'kimi-wait', cli: 'kimi' });
  const agWait = pool.get(thWait.key);
  const activeJobId = `${thWait.key}-${Date.now().toString(36)}-test`;
  const fakeRun = agWait.runs.begin(activeJobId, { sessionId: 'S-W', model: 'deepseek-v4.1-flash' });
  agWait.tracker.begin();
  agWait.tracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'old-t', title: 'Read', status: 'in_progress' });
  fakeRun.tools.get('old-t').startedAt = Date.now() - 300_000; // 5 minutes old open tool!
  fakeRun.lastSignalAt = Date.now(); // actively receiving signals right now!
  const instRow = listInstances().find((x) => x.id === thWait.key);
  const rOps = runOps({});
  // timeoutMs=2400 > 2000ms poll interval so the stall check ACTUALLY executes with openToolMs ~302s >= 10s and idleMs ~2s < 10s!
  const waitActiveRes = await rOps.wait({ jobIds: [activeJobId], timeoutMs: 2_400, stallWarnMs: 10_000 });
  // Now simulate genuine silence (idleMs = 15s >= stallWarnMs = 10s) -> wait must trigger 'stall'!
  fakeRun.lastSignalAt = Date.now() - 15_000;
  const waitStalledRes = await rOps.wait({ jobIds: [activeJobId], timeoutMs: 3_000, stallWarnMs: 10_000 });
  agWait.runs.finish(fakeRun, () => ({ outcome: 'done' }));
  check(
    'R2-8b: wait() never false-stalls when 2s poll checks old openToolMs while idleMs is fresh, and triggers stall when genuinely quiet',
    instRow?.activity?.openToolSummary === 'Read' &&
      waitActiveRes.reason === 'timeout' &&
      waitStalledRes.reason === 'stall',
    JSON.stringify({ waitActive: waitActiveRes.reason, waitStalled: waitStalledRes.reason }),
  );

  // R2-5a: Warm IDLE AcpClient (sessionId != null, run === null) returns cancelled: false without writing session/cancel
  let wroteCancelOnIdle = false;
  const origWrite = agWait._write;
  agWait.sessionId = 'S-WARM-IDLE';
  agWait._write = (msg) => {
    if (msg?.method === 'session/cancel') wroteCancelOnIdle = true;
  };
  const warmIdleCancel = agWait.cancel();
  agWait._write = origWrite;
  agWait.sessionId = null;
  check(
    'R2-5a: AcpClient.cancel() on warm IDLE thread (sessionId set, run null) refuses cleanly without sending session/cancel',
    warmIdleCancel.cancelled === false && warmIdleCancel.reason === 'no active run' && !wroteCancelOnIdle,
    JSON.stringify({ warmIdleCancel, wroteCancelOnIdle }),
  );

  // R2-5b: Real recent finished jobId cancels honestly as not_running, while CLI `hbus cancel` handles idle threads, colliding topics, and unindexed/typo keys without regex guessing
  const tOps = threadOps({});
  const cancelRecentFinished = tOps['thread.cancel']({ target: activeJobId });
  const thCollide = await resolveThread({ cwd: monoRepo, topic: 'kimi-wait-refactor-v2', cli: 'kimi' });
  try {
    const cancelIdle = runHbus(['cancel', 'kimi-wait', '-C', monoRepo]);
    const cancelIdleJson = parseJson(runHbus(['cancel', 'kimi-wait', '-C', monoRepo, '--json']).stdout);
    const cancelCollide = runHbus(['cancel', thCollide.key]);
    const ts36 = Date.now().toString(36);
    const fabricatedJobId = `ws-gone-12345678~old-${ts36}-k2g2`;
    const cancelFabricated = runHbus(['cancel', fabricatedJobId]);
    const cancelTypoThread = runHbus(['cancel', 'ws-demo-12345678~fix-auth-flow']);
    check(
      'R2-5b: cancel reports structured reasonCode on recent finished jobs and idle threads, and rejects unindexed/fabricated keys without regex guessing',
      cancelRecentFinished.cancelled === false &&
        cancelRecentFinished.reasonCode === 'not_running' &&
        cancelRecentFinished.jobId === activeJobId &&
        cancelIdle.status === 1 &&
        cancelIdle.stdout.includes('未取消任务: kimi-wait') &&
        cancelIdle.stdout.includes('当前会话空闲') &&
        cancelIdleJson?.cancelled === false &&
        cancelIdleJson?.reasonCode === 'no_active_run' &&
        cancelCollide.status === 1 &&
        cancelCollide.stdout.includes('当前会话空闲') &&
        !cancelCollide.stdout.includes('该任务已结束') &&
        cancelFabricated.status === 1 &&
        /unknown thread/i.test(cancelFabricated.stderr) &&
        cancelTypoThread.status === 1 &&
        /unknown thread/i.test(cancelTypoThread.stderr) &&
        !cancelTypoThread.stderr.includes('已结束'),
      JSON.stringify({
        cancelRecentFinished,
        idleStatus: cancelIdle.status,
        idleOut: cancelIdle.stdout,
        idleJson: cancelIdleJson,
        collideOut: cancelCollide.stdout,
        fabricatedErr: cancelFabricated.stderr,
        typoErr: cancelTypoThread.stderr,
      }),
    );
  } finally {
    runHbus(['stop']);
  }
} finally {
  resetThreadsForTest();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}

console.log(process.exitCode ? '\n=> ✗ DOGFOOD ROUND 2 TEST FAILED' : '\n=> ✓ DOGFOOD ROUND 2 TEST OK');
process.exit(process.exitCode ?? 0);
