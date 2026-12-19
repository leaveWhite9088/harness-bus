import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBAL_DIR, projectIdOf, workspaceDir, workspaceIdsOnDisk } from '../base/index.mjs';

const fileOf = (project) => join(workspaceDir(project), 'receipts.jsonl');
const auditFile = () => join(GLOBAL_DIR, 'audit.jsonl');
const log = (...a) => process.stderr.write(`[agentd] ${a.join(' ')}\n`);

const receiptCache = new Map();
let auditCache = null;

export function appendReceipt(agent, result, prompt, eventId = null, task = {}) {
  const m = result?.metrics ?? {};
  const status = m.outcome ?? (m.error ? 'failed' : m.stopReason === 'cancelled' ? 'cancelled' : 'done');
  const stopReason =
    m.stopReason ??
    (status === 'cancelled'
      ? 'cancelled'
      : status === 'timeout'
        ? 'timeout'
        : m.error
          ? m.failureSource === 'cli'
            ? 'upstream_error'
            : 'error'
          : 'end_turn');
  const receipt = {
    ts: new Date().toISOString(),
    eventId,
    jobId: m.jobId ?? null,
    taskId: task.taskId ?? null,
    attempt: task.attempt ?? null,
    retryOf: task.retryOf ?? null,
    caller: task.caller ?? 'user',
    agent,
    ...(task.cli ? { cli: String(task.cli) } : {}),
    ...(task.topic ? { topic: String(task.topic) } : {}),
    ...(task.title ? { title: String(task.title) } : {}),
    sessionId: result?.sessionId ?? null,
    status,
    forced: Boolean(m.forced),
    failureSource: m.failureSource ?? null,
    stopReason,
    toolCalls: m.toolCalls ?? 0,
    durationMs: m.durationMs ?? null,
    health: m.health ?? 'ok',
    attention: m.attention ?? [],
    model: task.receiptModel ?? m.modelName ?? task.model ?? m.model ?? null,
    tokens: m.tokens ?? null,
    context: m.context ?? null,
    chars: m.chars ?? 0,
    prompt: typeof prompt === 'string' ? prompt.slice(0, 160) : null,
  };
  try {
    const project = projectIdOf(agent);
    mkdirSync(workspaceDir(project), { recursive: true });
    const f = fileOf(project);
    appendFileSync(f, JSON.stringify(receipt) + '\n', 'utf8');
    const cached = receiptCache.get(project);
    if (cached) {
      try {
        const st = statSync(f);
        cached.rows.push(receipt);
        cached.size = st.size;
        cached.mtimeMs = st.mtimeMs;
      } catch {
        receiptCache.delete(project);
      }
    }
  } catch (err) {
    log('could not write receipt:', err.message);
  }
  return receipt;
}

function readJsonlRows(file) {
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

function readProjectReceipts(project) {
  try {
    const f = fileOf(project);
    const st = statSync(f);
    let entry = receiptCache.get(project);
    if (!entry || entry.size !== st.size || entry.mtimeMs !== st.mtimeMs) {
      entry = { size: st.size, mtimeMs: st.mtimeMs, rows: readJsonlRows(f) };
      receiptCache.set(project, entry);
    }
    return entry.rows;
  } catch {
    receiptCache.delete(project);
    return [];
  }
}

export function readReceipts(limit = 50, project = null, agent = null) {
  const safeLimit = Math.max(1, Math.floor(Number(limit)) || 50);
  const filterAgent = (rows) => (agent ? rows.filter((r) => r.agent === agent) : rows);
  const tail = (p) => filterAgent(readProjectReceipts(p)).slice(-safeLimit);
  if (project) return tail(project);
  return workspaceIdsOnDisk()
    .flatMap(tail)
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
    .slice(-safeLimit);
}

export function readAllReceipts(project = null, maxPerProject = 5000) {
  const take = (p) => {
    const rows = readProjectReceipts(p);
    return maxPerProject > 0 && rows.length > maxPerProject ? rows.slice(-maxPerProject) : rows;
  };
  if (project) return take(project);
  return workspaceIdsOnDisk()
    .flatMap(take)
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
}

export function appendAudit({ actor = 'unknown', project = null, op = '', target = null, status = 'denied', detail = '' } = {}) {
  const rec = {
    ts: new Date().toISOString(),
    actor: String(actor).slice(0, 64),
    project: project ? String(project).slice(0, 64) : null,
    op: String(op).slice(0, 64),
    target: target ? String(target).slice(0, 128) : null,
    status: String(status).slice(0, 32),
    detail: String(detail).slice(0, 200),
  };
  try {
    mkdirSync(GLOBAL_DIR, { recursive: true });
    const af = auditFile();
    appendFileSync(af, JSON.stringify(rec) + '\n', 'utf8');
    if (auditCache) {
      try {
        const st = statSync(af);
        auditCache.rows.push(rec);
        auditCache.size = st.size;
        auditCache.mtimeMs = st.mtimeMs;
      } catch {
        auditCache = null;
      }
    }
  } catch (err) {
    log('could not write audit:', err.message);
  }
  return rec;
}

export function readAudits(limit = 50, project = null) {
  const safeLimit = Math.max(1, Math.floor(Number(limit)) || 50);
  try {
    const af = auditFile();
    const st = statSync(af);
    if (!auditCache || auditCache.size !== st.size || auditCache.mtimeMs !== st.mtimeMs) {
      auditCache = { size: st.size, mtimeMs: st.mtimeMs, rows: readJsonlRows(af) };
    }
    const filtered = project ? auditCache.rows.filter((r) => r.project === project) : auditCache.rows;
    return filtered.slice(-safeLimit);
  } catch {
    auditCache = null;
    return [];
  }
}

export function forgetReceipts(project) {
  receiptCache.delete(project);
}
