import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunLog } from '../../core/pool/acp/runs.mjs';
import { RunTracker } from '../../core/pool/acp/run-tracker.mjs';
import { listInstances, pool } from '../../core/pool/index.mjs';
import {
  getWorkspaceIsolationConfig,
  resetThreadsForTest,
  resolveThread,
  setWorkspaceIsolationConfig,
} from '../../core/threads/index.mjs';
import { runOps } from '../../daemon/ops/run.mjs';
import {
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
  // R2-1: formatDuration never produces "60s" or "60.0s" and formats >= 1h cleanly as XhYm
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
  check(
    'R2-1: formatDuration carries seconds/minutes properly without ever emitting 60s or 60.0s',
    durStats.includes('平均 1m0s') &&
      durStats.includes('P50 2m0s') &&
      durStats.includes('P95 1h') &&
      durStats.includes('累计 25h2m') &&
      !durStats.includes('60s') &&
      !durStats.includes('60.0s'),
    durStats,
  );

  // R2-2: formatProviderShow localizes unsupported reason and renders updatedAt in local timezone
  const sampleIso = '2026-11-22T11:56:51.718Z';
  const d = new Date(sampleIso);
  const pad2 = (n) => String(n).padStart(2, '0');
  const expectLocalDt = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const provShow = formatProviderShow({
    id: 'opencode-go',
    name: 'opencode-go',
    keyHint: '…umG5',
    endpoints: { openai: 'https://example.test/v1' },
    models: ['deepseek-v4.1-flash'],
    contexts: { 'deepseek-v4.1-flash': 1_000_000 },
    support: [
      { type: 'codex', label: 'Codex', supported: true, enabled: true, protocol: 'openai' },
      { type: 'agy', label: 'Antigravity', supported: false, enabled: false, reason: 'no way to take another provider' },
    ],
    updatedAt: sampleIso,
  });
  check(
    'R2-2: formatProviderShow renders Chinese unsupported reason and local timezone updatedAt',
    provShow.includes('不支持 (该工具不支持第三方渠道)') &&
      !provShow.includes('no way to take another provider') &&
      provShow.includes(`更新时间: ${expectLocalDt}`),
    provShow,
  );

  // R2-3 & R2-4: Running + queued visibility across formatPs, formatList, formatThreadDetail, and formatRunResult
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
  check(
    'R2-3/R2-4: ps, list, detail, and async run all surface queued count when submitting to a busy thread',
    psQueued.includes('RUN(+2)') &&
      listQueued.includes('[running(tool) +2排队]') &&
      detailQueued.includes('状态: 运行中 (tool) · 排队 2 条') &&
      runQueuedText.includes('任务已加入排队队列（前方还有 2 个任务等待完成）') &&
      runQueuedText.includes('查看队列: hbus thread queue list web-stats-ui') &&
      runQueuedText.includes('取消排队: hbus cancel ws-j~web-stats-ui-abc-1234'),
    JSON.stringify({ psQueued, listQueued, detailQueued, runQueuedText }),
  );

  // R2-7: Empty-diff worktree completion footer suggests only discard cleanup
  const emptyIsoLine = formatIsoTurnLine(
    { mode: 'worktree', state: 'pending_review', diff: { hasChanges: false, changedFiles: 0, addedLines: 0, deletedLines: 0 } },
    'base-test',
  );
  const dirtyIsoLine = formatIsoTurnLine(
    { mode: 'worktree', state: 'pending_review', diff: { hasChanges: true, changedFiles: 2, addedLines: 10, deletedLines: 1 } },
    'backend-export',
  );
  check(
    'R2-7: empty-diff isolation turn line prints compact discard hint without diff/absorb noise',
    emptyIsoLine.includes('拆除空闲房间: hbus thread discard base-test') &&
      !emptyIsoLine.includes('hbus thread absorb') &&
      dirtyIsoLine.includes('hbus thread diff backend-export') &&
      dirtyIsoLine.includes('hbus thread absorb backend-export'),
    JSON.stringify({ emptyIsoLine, dirtyIsoLine }),
  );

  // R2-6: Monorepo subpackage getWorkspaceIsolationConfig & formatIsolationConfig surface inherited repo-root config
  resetThreadsForTest();
  const monoRepo = join(tmp, 'mono-repo');
  const subWeb = join(monoRepo, 'web');
  mkdirSync(subWeb, { recursive: true });
  git(monoRepo, 'init', '-b', 'main');
  writeFileSync(join(monoRepo, 'README.md'), '# mono\n', 'utf8');
  git(monoRepo, 'add', '.');
  git(monoRepo, 'commit', '-m', 'init');

  setWorkspaceIsolationConfig({ cwd: monoRepo, symlinkDirs: ['web/node_modules'], setup: 'echo hi' });
  const subCfg = getWorkspaceIsolationConfig({ cwd: subWeb });
  const subCfgText = formatIsolationConfig(subCfg);
  setWorkspaceIsolationConfig({ cwd: subWeb, symlinkDirs: ['node_modules'] });
  const subOwnCfg = getWorkspaceIsolationConfig({ cwd: subWeb });
  check(
    'R2-6: subpackage getWorkspaceIsolationConfig inherits repo-root config with inheritedFrom metadata until overridden',
    subCfg.inheritedFrom?.workspaceRoot &&
      subCfg.config.symlinkDirs.join(',') === 'web/node_modules' &&
      subCfg.config.setup === 'echo hi' &&
      subCfgText.includes('配置来源: 继承自仓库根目录') &&
      subOwnCfg.inheritedFrom === null &&
      subOwnCfg.config.symlinkDirs.join(',') === 'node_modules',
    JSON.stringify({ subCfg, subOwnCfg }),
  );

  // R2-8: Kimi-style unclosed pending tool calls are retired on next thought/text chunk, newest open tool is displayed,
  // and wait() stall detection only triggers on genuine idleMs >= stallWarnMs (never while actively streaming!)
  const logStore = new RunLog({ name: 'ws-r2~kimi', ephemeral: true, probe: true });
  const rKimi = logStore.begin('job-kimi-1', { sessionId: 'S-KIMI', model: 'deepseek-v4.1-flash' });
  const tracker = new RunTracker({ name: 'ws-r2~kimi', getRun: () => rKimi });
  tracker.begin();
  // Simulate Kimi emitting 2 pending Reads that never receive completed updates
  tracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'k-read-1', title: 'Read', status: 'pending' });
  tracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'k-read-2', title: 'Grep', status: 'pending' });
  const snapDuringReads = logStore.tail('job-kimi-1', () => ({}));
  // Make k-read-1 appear 3 minutes old, then emit active thinking (new LLM turn)
  rKimi.tools.get('k-read-1').startedAt = Date.now() - 180_000;
  tracker.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Analyzing files now...' } });
  const snapDuringThought = logStore.tail('job-kimi-1', () => ({}));
  // Re-activating an earlier tool via explicit in_progress update clears endedAt properly
  tracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'k-write-1', title: 'Write', status: 'in_progress' });
  const snapDuringWrite = logStore.tail('job-kimi-1', () => ({}));
  check(
    'R2-8a: RunTracker retires orphaned pending tools on next thought/text turn and surfaces newest active tool cleanly',
    snapDuringReads.openTools === 2 &&
      snapDuringReads.openToolSummary === 'Grep' &&
      snapDuringThought.openTools === 0 &&
      snapDuringThought.openToolMs === 0 &&
      snapDuringThought.phase === 'thought' &&
      snapDuringWrite.openTools === 1 &&
      snapDuringWrite.openToolSummary === 'Write' &&
      snapDuringWrite.phase === 'tool',
    JSON.stringify({
      reads: { open: snapDuringReads.openTools, sum: snapDuringReads.openToolSummary },
      thought: { open: snapDuringThought.openTools, ms: snapDuringThought.openToolMs, phase: snapDuringThought.phase },
      write: { open: snapDuringWrite.openTools, sum: snapDuringWrite.openToolSummary, phase: snapDuringWrite.phase },
    }),
  );

  // Verify wait() does NOT false-stall when an open tool is old (> warnLimit) while idleMs is near 0 (active signals)
  const thWait = await resolveThread({ cwd: monoRepo, topic: 'kimi-wait', cli: 'kimi' });
  const agWait = pool.get(thWait.key);
  const activeJobId = `${thWait.key}-mxh-test`;
  const fakeRun = agWait.runs.begin(activeJobId, { sessionId: 'S-W', model: 'deepseek-v4.1-flash' });
  agWait.tracker.begin();
  agWait.tracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'old-t', title: 'Read', status: 'in_progress' });
  fakeRun.tools.get('old-t').startedAt = Date.now() - 300_000; // 5 minutes old open tool!
  fakeRun.lastSignalAt = Date.now(); // actively receiving signals right now!
  const instRow = listInstances().find((x) => x.id === thWait.key);
  const rOps = runOps({});
  // wait with short timeoutMs (250ms) and even shorter stallWarnMs (50ms) -> must return 'timeout', NOT false 'stall'!
  const waitActiveRes = await rOps.wait({ jobIds: [activeJobId], timeoutMs: 250, stallWarnMs: 50 });
  // Now simulate genuine silence (idleMs = 5000ms > stallWarnMs = 50ms) -> wait must trigger 'stall'!
  fakeRun.lastSignalAt = Date.now() - 5000;
  const waitStalledRes = await rOps.wait({ jobIds: [activeJobId], timeoutMs: 2500, stallWarnMs: 50 });
  agWait.runs.finish(fakeRun, () => ({ outcome: 'done' }));
  check(
    'R2-8b: wait() never false-stalls on old openToolMs while idleMs is active, and still triggers stall when genuinely quiet',
    instRow?.activity?.openToolSummary === 'Read' &&
      waitActiveRes.reason === 'timeout' &&
      waitStalledRes.reason === 'stall',
    JSON.stringify({ waitActive: waitActiveRes.reason, waitStalled: waitStalledRes.reason }),
  );

  // R2-5: Real CLI `hbus cancel` returns exit 1 with clear message on idle thread and finished jobId
  try {
    const cancelIdle = runHbus(['cancel', 'kimi-wait', '-C', monoRepo]);
    const cancelIdleJson = parseJson(runHbus(['cancel', 'kimi-wait', '-C', monoRepo, '--json']).stdout);
    const cancelGoneJob = runHbus(['cancel', `${thWait.key}-mxh000-abcd`]);
    check(
      'R2-5: hbus cancel exits 1 with honest message on idle thread and explains finished jobId clearly instead of unknown thread',
      cancelIdle.status === 1 &&
        cancelIdle.stdout.includes('未取消任务: kimi-wait') &&
        cancelIdle.stdout.includes('当前会话空闲') &&
        cancelIdleJson?.cancelled === false &&
        cancelGoneJob.status === 1 &&
        cancelGoneJob.stderr.includes('已结束或不在运行/排队中') &&
        !cancelGoneJob.stderr.includes('unknown thread'),
      JSON.stringify({
        idleStatus: cancelIdle.status,
        idleOut: cancelIdle.stdout,
        idleJson: cancelIdleJson,
        goneStatus: cancelGoneJob.status,
        goneErr: cancelGoneJob.stderr,
      }),
    );
  } finally {
    runHbus(['stop']);
  }
} finally {
  resetThreadsForTest();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ DOGFOOD ROUND 2 TEST FAILED' : '\n=> ✓ DOGFOOD ROUND 2 TEST OK');
process.exit(process.exitCode ?? 0);
