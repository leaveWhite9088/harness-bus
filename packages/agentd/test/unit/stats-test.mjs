import '../lib/isolate.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceDir } from '../../core/base/index.mjs';
import { issueManagedToken, revokeManagedTokens } from '../../core/pool/index.mjs';
import { appendEntry, appendReceipt, computeStats, journalStart, recordInterruptedJobs } from '../../core/records/index.mjs';
import { listWorkspaces, resetThreadsForTest, resolveThread } from '../../core/threads/index.mjs';
import { scopeArgs } from '../../daemon/guard.mjs';
import { systemOps } from '../../daemon/ops/system.mjs';
import { formatStats } from '../../cli/format.mjs';
import { runCli } from '../../cli/index.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== receipt stats & dashboard aggregation ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-stats-test-'));
const wsA = join(tmp, 'repo-alpha');
const wsB = join(tmp, 'repo-beta');
mkdirSync(wsA, { recursive: true });
mkdirSync(wsB, { recursive: true });

try {
  resetThreadsForTest();
  const thCodex = await resolveThread({ cwd: wsA, topic: 'api-fix', cli: 'codex', model: 'gpt-5' });
  const thClaude = await resolveThread({ cwd: wsA, topic: 'arch', cli: 'claude', model: 'claude-opus-4' });
  const thBeta = await resolveThread({ cwd: wsB, topic: 'review', cli: 'dsh', model: 'deepseek-r1' });

  const now = Date.now();
  const daysAgoIso = (d) => new Date(now - d * 86_400_000).toISOString();

  appendReceipt(
    thCodex.key,
    { sessionId: 's1', metrics: { jobId: 'j1', outcome: 'done', durationMs: 1200, toolCalls: 3, model: 'gpt-5', tokens: { input: 1000, output: 400, cached: 200 } } },
    'fix api auth',
    'ev-1',
    { taskId: 't1', attempt: 1, caller: 'user' },
  );
  appendReceipt(
    thCodex.key,
    { sessionId: 's1', metrics: { jobId: 'j2', outcome: 'failed', durationMs: 3600, toolCalls: 1, model: 'gpt-5', error: 'upstream 500', tokens: { inputTokens: 800, outputTokens: 100 } } },
    'retry api auth',
    'ev-2',
    { taskId: 't2', attempt: 2, caller: 'user' },
  );
  appendReceipt(
    thClaude.key,
    { sessionId: 's2', metrics: { jobId: 'j3', outcome: 'done', durationMs: 2400, toolCalls: 5, model: 'claude-opus-4', tokens: { input: 2000, output: 900, cacheRead: 500 } } },
    'review design doc',
    'ev-3',
    { taskId: 't3', attempt: 1, caller: 'user' },
  );
  appendReceipt(
    thBeta.key,
    { sessionId: 's3', metrics: { jobId: 'j4', outcome: 'done', durationMs: 600, toolCalls: 0, model: 'deepseek-r1' } },
    'quick scan beta',
    'ev-4',
    { taskId: 't4', attempt: 1, caller: 'user' },
  );

  const oldReceipt = {
    ts: daysAgoIso(45),
    eventId: 'ev-old',
    jobId: 'j-old',
    caller: 'user',
    agent: thBeta.key,
    status: 'done',
    durationMs: 9000,
    toolCalls: 2,
    model: 'deepseek-r1',
    tokens: { input: 500, output: 500 },
    prompt: 'old task outside 30d window',
  };
  const betaWsId = thBeta.key.slice(0, thBeta.key.indexOf('~'));
  const alphaWsId = thCodex.key.slice(0, thCodex.key.indexOf('~'));
  const betaFile = join(workspaceDir(betaWsId), 'receipts.jsonl');
  writeFileSync(betaFile, `${JSON.stringify(oldReceipt)}\n`, { flag: 'a', encoding: 'utf8' });

  const allWs = listWorkspaces();
  const workspacesById = new Map();
  const threadsByKey = new Map();
  for (const ws of allWs) {
    workspacesById.set(ws.id, ws);
    for (const th of ws.threads) threadsByKey.set(th.key, th);
  }

  const full = computeStats({ threadsByKey, workspacesById, now });
  check(
    'computeStats aggregates totals, success rate, durations, and multi-shape tokens across workspaces',
    full.summary.total === 5 &&
      full.summary.done === 4 &&
      full.summary.failed === 1 &&
      full.summary.successRate === 0.8 &&
      full.summary.toolCalls === 11 &&
      full.summary.tokens.measuredRuns === 4 &&
      full.summary.tokens.input === 4300 &&
      full.summary.tokens.output === 1900 &&
      full.summary.tokens.cached === 700 &&
      full.summary.tokens.total === 6900 &&
      full.summary.p95DurationMs === 9000,
    JSON.stringify(full.summary),
  );

  const last7 = computeStats({ days: 7, threadsByKey, workspacesById, now });
  check(
    'computeStats days window filters out older receipts cleanly',
    last7.summary.total === 4 && last7.summary.tokens.total === 5900 && last7.window.days === 7,
    JSON.stringify({ summary: last7.summary, window: last7.window }),
  );

  check(
    'computeStats groups accurately by CLI, model, and workspace with thread metadata enrichment',
    last7.byCli.length === 3 &&
      last7.byCli.find((x) => x.cli === 'codex')?.total === 2 &&
      last7.byCli.find((x) => x.cli === 'claude')?.tokens.cached === 500 &&
      last7.byModel.some((x) => x.model === 'gpt-5' && x.cli === 'codex') &&
      last7.byWorkspace.length === 2,
    JSON.stringify({ byCli: last7.byCli, byModel: last7.byModel }),
  );

  const ops = systemOps({ protocol: 3, startedAt: new Date(now).toISOString() });
  const alphaStats = ops.stats({ cwd: wsA, days: 30 });
  const missingCwdStats = ops.stats({ cwd: join(tmp, 'untracked-dir') });
  check(
    'systemOps stats filters by cwd and returns empty stats for untracked directories',
    alphaStats.summary.total === 3 &&
      alphaStats.byWorkspace.length === 1 &&
      alphaStats.byWorkspace[0].workspaceId === alphaWsId &&
      missingCwdStats.summary.total === 0,
    JSON.stringify({ alphaTotal: alphaStats.summary.total, missingTotal: missingCwdStats.summary.total }),
  );

  const tokA = issueManagedToken(thCodex.key).token;
  try {
    const scoped = scopeArgs('stats', { callerAgent: thCodex.key, callerToken: tokA, days: 30 });
    const scopedRes = ops.stats(scoped);
    let crossBlocked = false;
    try {
      scopeArgs('stats', { callerAgent: thCodex.key, callerToken: tokA, workspace: betaWsId });
    } catch {
      crossBlocked = true;
    }
    check(
      'managed child agent stats call is strictly scoped to its own workspace and rejects cross-workspace requests',
      scoped.workspace === alphaWsId && scopedRes.summary.total === 3 && crossBlocked,
      JSON.stringify({ scopedWs: scoped.workspace, count: scopedRes.summary.total, crossBlocked }),
    );
  } finally {
    revokeManagedTokens(thCodex.key);
  }

  const formatted = formatStats(last7);
  check(
    'formatStats renders Chinese summary, CLI table, model table, and recent receipts',
    formatted.includes('Harness Bus 运行统计') &&
      formatted.includes('按 CLI 统计:') &&
      formatted.includes('codex') &&
      formatted.includes('gpt-5') &&
      formatted.includes('最近回执'),
    formatted.slice(0, 260),
  );

  const errLines = [];
  const badDays = await runCli(['stats', '--days', '0'], { out: () => {}, err: (s) => errLines.push(s) });
  check(
    'hbus stats rejects non-positive --days with exit code 2',
    badDays === 2 && errLines.some((l) => l.includes('无效天数')),
    JSON.stringify({ badDays, errLines }),
  );

  // Test recordInterruptedJobs recovering model + sessionId from transcript when journal had no model
  const crashAgent = `${alphaWsId}~crash-recover-thread`;
  const crashJobId = 'j-crash-model-1';
  appendEntry(crashAgent, 'sess-crash-1', { role: 'user', jobId: crashJobId, model: 'recovered-from-transcript', text: 'do work' });
  journalStart({ jobId: crashJobId, agent: crashAgent, project: alphaWsId, prompt: 'do work', cli: 'opencode', topic: 'crash-recover-thread' });
  recordInterruptedJobs();

  // Legacy unknown CLI sorting & sibling-receipt cli/model propagation (appended raw like pre-upgrade receipts.jsonl)
  const legacyAgent = `${alphaWsId}~legacy-removed-thread`;
  const siblingAgent = `${alphaWsId}~sibling-thread`;
  const alphaFile = join(workspaceDir(alphaWsId), 'receipts.jsonl');
  const legacyRows = [
    ...Array.from({ length: 6 }, (_, i) => ({
      ts: daysAgoIso(2),
      eventId: `ev-leg-${i}`,
      jobId: `j-leg-${i}`,
      caller: 'user',
      agent: legacyAgent,
      status: 'done',
      durationMs: 1000,
      toolCalls: 1,
      model: 'Legacy-Model',
      prompt: 'legacy task',
    })),
    {
      ts: daysAgoIso(1),
      eventId: 'ev-sib-1',
      jobId: 'j-sib-1',
      caller: 'user',
      agent: siblingAgent,
      cli: 'pi',
      status: 'done',
      durationMs: 1000,
      toolCalls: 1,
      model: 'sensenova-6.9-flash',
      prompt: 'sibling ok',
    },
    {
      ts: daysAgoIso(1),
      eventId: 'ev-sib-2',
      jobId: 'j-sib-2',
      caller: 'user',
      agent: siblingAgent,
      status: 'interrupted',
      durationMs: null,
      toolCalls: 0,
      model: null,
      prompt: 'sibling interrupted',
    },
  ];
  writeFileSync(alphaFile, `${legacyRows.map((r) => JSON.stringify(r)).join('\n')}\n`, { flag: 'a', encoding: 'utf8' });

  const statsAfterLegacy = computeStats({ days: 7, threadsByKey, workspacesById, now });
  const cliOrder = statsAfterLegacy.byCli.map((x) => x.cli);
  const piRow = statsAfterLegacy.byCli.find((x) => x.cli === 'pi');
  const legacyFmt = formatStats(statsAfterLegacy);
  check(
    'computeStats propagates sibling cli/model, excludes null durations from averages, pushes legacy unknown to bottom of byCli, recovers transcript model on crash, and renders Chinese label',
    cliOrder[cliOrder.length - 1] === 'unknown' &&
      cliOrder[0] !== 'unknown' &&
      piRow?.total === 2 &&
      piRow?.avgDurationMs === 1000 &&
      piRow?.p50DurationMs === 1000 &&
      statsAfterLegacy.byModel.some((x) => x.model === 'sensenova-6.9-flash' && x.cli === 'pi' && x.total === 2) &&
      statsAfterLegacy.byModel.some((x) => x.model === 'recovered-from-transcript' && x.cli === 'opencode' && x.total === 1) &&
      legacyFmt.includes('历史未记录') &&
      !legacyFmt.includes('unknown'),
    JSON.stringify({ cliOrder, piRow, byModel: statsAfterLegacy.byModel, hasUnknownText: legacyFmt.includes('unknown') }),
  );

  // Recent receipts surface live thread title over receipt title and fall back to receipt title when thread is gone
  appendReceipt(
    'ws-alpha~auth-fix',
    { sessionId: 's-title-1', metrics: { jobId: 'j-title-1', outcome: 'done', durationMs: 800, toolCalls: 1 } },
    'fix auth',
    null,
    { cli: 'codex', topic: 'auth-fix', title: '旧标题', model: 'gpt-5' },
  );
  appendReceipt(
    'ws-alpha~gone-topic',
    { sessionId: 's-title-2', metrics: { jobId: 'j-title-2', outcome: 'done', durationMs: 600, toolCalls: 0 } },
    'gone run',
    null,
    { cli: 'dsh', topic: 'gone-topic', title: '已归档任务标题', model: 'deepseek-chat' },
  );
  threadsByKey.set('ws-alpha~auth-fix', { key: 'ws-alpha~auth-fix', topic: 'auth-fix', title: '实时重命名标题', type: 'codex', model: 'gpt-5' });
  const statsWithTitles = computeStats({ days: 7, threadsByKey, workspacesById, now });
  const liveItem = statsWithTitles.recent.find((r) => r.jobId === 'j-title-1');
  const goneItem = statsWithTitles.recent.find((r) => r.jobId === 'j-title-2');
  const titleFmt = formatStats(statsWithTitles);
  check(
    'computeStats prefers live thread title, preserves receipt title for evicted threads, and formats title alongside topic',
    liveItem?.title === '实时重命名标题' &&
      liveItem?.topic === 'auth-fix' &&
      goneItem?.title === '已归档任务标题' &&
      titleFmt.includes('实时重命名标题 (auth-fix)') &&
      titleFmt.includes('已归档任务标题 (gone-topic)'),
    JSON.stringify({ liveItem: { title: liveItem?.title, topic: liveItem?.topic }, goneItem: { title: goneItem?.title, topic: goneItem?.topic } }),
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ STATS TEST FAILED' : '\n=> ✓ STATS TEST OK');
process.exit(process.exitCode ?? 0);
