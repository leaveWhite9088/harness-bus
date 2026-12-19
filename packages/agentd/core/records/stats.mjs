import { CLI_TYPES } from '@harness-bus/catalog';
import { projectIdOf } from '../base/index.mjs';
import { readAllReceipts } from './receipts.mjs';

const DAY_MS = 86_400_000;
const KNOWN_CLI_SET = new Set(CLI_TYPES);

function inferCliFromTopic(topic) {
  const m = /^run-([a-z0-9-]+)-[0-9a-f]{6}$/i.exec(String(topic ?? ''));
  if (!m) return null;
  const candidate = m[1].toLowerCase();
  return KNOWN_CLI_SET.has(candidate) ? candidate : null;
}

function nonNegNum(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeTokens(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = nonNegNum(raw.input ?? raw.inputTokens ?? raw.input_tokens ?? raw.prompt ?? raw.promptTokens);
  const output = nonNegNum(raw.output ?? raw.outputTokens ?? raw.output_tokens ?? raw.completion ?? raw.completionTokens);
  const cached = nonNegNum(raw.cached ?? raw.cachedRead ?? raw.cacheRead ?? raw.cache_read_input_tokens ?? raw.cachedInput);
  const explicitTotal = nonNegNum(raw.total ?? raw.totalTokens ?? raw.total_tokens);
  if (input === null && output === null && cached === null && explicitTotal === null) return null;
  const inp = input ?? 0;
  const out = output ?? 0;
  const cac = cached ?? 0;
  const total = explicitTotal ?? inp + out + cac;
  return { input: inp, output: out, cached: cac, total };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return Math.round(sorted[idx]);
}

function makeBucket() {
  return {
    total: 0,
    done: 0,
    failed: 0,
    cancelled: 0,
    timeout: 0,
    interrupted: 0,
    toolCalls: 0,
    durations: [],
    totalDurationMs: 0,
    tokens: { input: 0, output: 0, cached: 0, total: 0, measuredRuns: 0 },
  };
}

function addToBucket(bucket, status, durationMs, toolCalls, tokens) {
  bucket.total += 1;
  if (status === 'done') bucket.done += 1;
  else if (status === 'failed') bucket.failed += 1;
  else if (status === 'cancelled') bucket.cancelled += 1;
  else if (status === 'timeout') bucket.timeout += 1;
  else if (status === 'interrupted') bucket.interrupted += 1;
  if (Number.isFinite(durationMs) && durationMs >= 0) {
    bucket.durations.push(durationMs);
    bucket.totalDurationMs += durationMs;
  }
  if (Number.isFinite(toolCalls) && toolCalls > 0) bucket.toolCalls += toolCalls;
  if (tokens) {
    bucket.tokens.input += tokens.input;
    bucket.tokens.output += tokens.output;
    bucket.tokens.cached += tokens.cached;
    bucket.tokens.total += tokens.total;
    bucket.tokens.measuredRuns += 1;
  }
}

function finalizeBucket(b) {
  const sorted = [...b.durations].sort((a, c) => a - c);
  const avgDurationMs = sorted.length ? Math.round(b.totalDurationMs / sorted.length) : 0;
  const completed = b.done + b.failed + b.timeout;
  const successRate = completed > 0 ? +(b.done / completed).toFixed(4) : b.total > 0 ? +(b.done / b.total).toFixed(4) : 0;
  return {
    total: b.total,
    done: b.done,
    failed: b.failed,
    cancelled: b.cancelled,
    timeout: b.timeout,
    interrupted: b.interrupted,
    successRate,
    avgDurationMs,
    p50DurationMs: percentile(sorted, 0.5),
    p95DurationMs: percentile(sorted, 0.95),
    totalDurationMs: Math.round(b.totalDurationMs),
    toolCalls: b.toolCalls,
    tokens: { ...b.tokens },
  };
}

function dayKey(tsMs) {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function computeStats({
  days = null,
  workspace = null,
  agent: targetAgent = null,
  limit = 20,
  threadsByKey = new Map(),
  workspacesById = new Map(),
  now = Date.now(),
} = {}) {
  const winDays = days !== null && days !== undefined && Number(days) > 0 ? Math.min(365, Math.floor(Number(days))) : null;
  const cutoff = winDays ? now - winDays * DAY_MS : null;
  const recentLimit = Math.max(1, Math.min(Number(limit) || 20, 100));

  const rawRows = workspace === '__none__' ? [] : readAllReceipts(workspace || null);
  const cliByAgent = new Map();
  const modelByAgent = new Map();
  const titleByAgent = new Map();
  const filtered = [];
  for (const r of rawRows) {
    const agentKey = String(r.agent || '');
    if (agentKey) {
      if (r.cli && String(r.cli) !== 'unknown') cliByAgent.set(agentKey, String(r.cli));
      if (r.model) modelByAgent.set(agentKey, String(r.model));
      if (r.title) titleByAgent.set(agentKey, String(r.title));
    }
    if (targetAgent && r.agent !== targetAgent) continue;
    const tsMs = Date.parse(r.ts || '');
    if (cutoff !== null && (!Number.isFinite(tsMs) || tsMs < cutoff)) continue;
    filtered.push({ r, tsMs });
  }

  const totalBucket = makeBucket();
  const cliMap = new Map();
  const modelMap = new Map();
  const wsMap = new Map();
  const dayMap = new Map();
  const enriched = [];

  for (const { r, tsMs } of filtered) {
    const agent = String(r.agent || 'unknown');
    const workspaceId = projectIdOf(agent);
    const wsInfo = workspacesById.get(workspaceId) ?? null;
    const workspaceLabel = wsInfo?.label || workspaceId;
    const thMeta = threadsByKey.get(agent) ?? null;
    const sepAt = agent.indexOf('~');
    const topic = r.topic ?? thMeta?.topic ?? (sepAt >= 0 ? agent.slice(sepAt + 1) : agent);
    const title = thMeta ? (thMeta.title ?? null) : (r.title || titleByAgent.get(agent) || null);
    const rawCli = r.cli && String(r.cli) !== 'unknown' ? String(r.cli) : null;
    const cli = String(rawCli || thMeta?.type || cliByAgent.get(agent) || inferCliFromTopic(topic) || 'unknown');
    const model = r.model || thMeta?.model || thMeta?.provider?.model || modelByAgent.get(agent) || null;
    const status = String(r.status || 'done');
    const durationMs = nonNegNum(r.durationMs);
    const toolCalls = nonNegNum(r.toolCalls) ?? 0;
    const tokens = normalizeTokens(r.tokens);

    addToBucket(totalBucket, status, durationMs, toolCalls, tokens);

    if (!cliMap.has(cli)) cliMap.set(cli, makeBucket());
    addToBucket(cliMap.get(cli), status, durationMs, toolCalls, tokens);

    const modelKey = `${model || '(未记录)'}::${cli}`;
    if (!modelMap.has(modelKey)) modelMap.set(modelKey, { model: model || '(未记录)', cli, bucket: makeBucket() });
    addToBucket(modelMap.get(modelKey).bucket, status, durationMs, toolCalls, tokens);

    if (!wsMap.has(workspaceId)) wsMap.set(workspaceId, { workspaceId, label: workspaceLabel, bucket: makeBucket() });
    addToBucket(wsMap.get(workspaceId).bucket, status, durationMs, toolCalls, tokens);

    if (Number.isFinite(tsMs)) {
      const dk = dayKey(tsMs);
      if (!dayMap.has(dk)) dayMap.set(dk, { date: dk, total: 0, done: 0, failed: 0, durationMs: 0, tokens: 0 });
      const db = dayMap.get(dk);
      db.total += 1;
      if (status === 'done') db.done += 1;
      else if (status === 'failed' || status === 'timeout') db.failed += 1;
      if (durationMs !== null) db.durationMs += Math.round(durationMs);
      if (tokens) db.tokens += tokens.total;
    }

    enriched.push({
      ts: r.ts || null,
      jobId: r.jobId ?? null,
      workspaceId,
      workspaceLabel,
      agent,
      topic,
      title,
      cli,
      model,
      status,
      durationMs: durationMs !== null ? Math.round(durationMs) : null,
      toolCalls,
      tokens,
      caller: r.caller ?? 'user',
      prompt: r.prompt ?? null,
    });
  }

  const byCli = [...cliMap.entries()]
    .map(([cli, bucket]) => ({ cli, ...finalizeBucket(bucket) }))
    .sort((a, b) => {
      const aUnk = a.cli === 'unknown' ? 1 : 0;
      const bUnk = b.cli === 'unknown' ? 1 : 0;
      if (aUnk !== bUnk) return aUnk - bUnk;
      return b.total - a.total || b.tokens.total - a.tokens.total || a.cli.localeCompare(b.cli);
    });

  const byModel = [...modelMap.values()]
    .map(({ model, cli, bucket }) => ({ model, cli, ...finalizeBucket(bucket) }))
    .sort((a, b) => {
      const aEmpty = a.model === '(未记录)' ? 1 : 0;
      const bEmpty = b.model === '(未记录)' ? 1 : 0;
      if (aEmpty !== bEmpty) return aEmpty - bEmpty;
      return b.total - a.total || b.tokens.total - a.tokens.total || a.model.localeCompare(b.model);
    })
    .slice(0, 20);

  const byWorkspace = [...wsMap.values()]
    .map(({ workspaceId, label, bucket }) => ({ workspaceId, label, ...finalizeBucket(bucket) }))
    .sort((a, b) => b.total - a.total || b.tokens.total - a.tokens.total || a.label.localeCompare(b.label));

  const daily = [...dayMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-14);

  const recent = enriched.slice(-recentLimit).reverse();

  return {
    window: {
      days: winDays,
      workspace: workspace === '__none__' ? null : (workspace || null),
      generatedAt: new Date(now).toISOString(),
    },
    summary: finalizeBucket(totalBucket),
    byCli,
    byModel,
    byWorkspace,
    daily,
    recent,
  };
}
