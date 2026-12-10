import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBAL_DIR, atomicWriteJson, projectIdOf } from '../base/index.mjs';

export const HOOK_EVENTS = Object.freeze(['job.done', 'job.failed', 'job.interrupted']);
const HOOK_EVENT_SET = new Set(HOOK_EVENTS);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_EVENTS = ['job.done', 'job.failed'];
const DEFAULT_TIMEOUT_MS = 5_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 15_000;
const defaultLog = (...a) => process.stderr.write(`[hooks] ${a.join(' ')}\n`);

function hooksFile() {
  return process.env.AGENTD_HOOKS_FILE || join(GLOBAL_DIR, 'hooks.json');
}

function load({ strict = false } = {}) {
  const file = hooksFile();
  if (!existsSync(file)) return { schema: 1, hooks: {} };
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && data.hooks && typeof data.hooks === 'object' && !Array.isArray(data.hooks)) {
      return data;
    }
    if (strict) throw new Error(`hooks file "${file}" has invalid schema`);
    return { schema: 1, hooks: {} };
  } catch (err) {
    if (strict) throw new Error(`hooks file "${file}" is unreadable (${err.message}); refusing to overwrite`);
    defaultLog(`failed to read ${file}: ${err.message}`);
    return { schema: 1, hooks: {} };
  }
}

function persist(data) {
  atomicWriteJson(hooksFile(), data, { mode: 0o600 });
}

function view(h) {
  return {
    id: h.id,
    name: h.name,
    url: h.url,
    hasSecret: Boolean(h.secret),
    secretHint: h.secret ? `…${h.secret.slice(-4)}` : '',
    events: Array.isArray(h.events) ? [...h.events] : [...DEFAULT_EVENTS],
    workspaces: Array.isArray(h.workspaces) && h.workspaces.length ? [...h.workspaces] : null,
    enabled: h.enabled !== false,
    timeoutMs: Number.isFinite(h.timeoutMs) ? h.timeoutMs : DEFAULT_TIMEOUT_MS,
    updatedAt: h.updatedAt ?? null,
  };
}

function cleanWebhookUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw new Error('webhook url is required');
  if (s.length > 2048 || /[\r\n\0]/.test(s) || s.startsWith('!')) {
    throw new Error('webhook url contains invalid characters');
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(`webhook url is not valid: ${s.slice(0, 80)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('webhook url must start with http:// or https://');
  }
  return parsed.toString();
}

function cleanSecret(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/[\r\n\0]/.test(s) || s.startsWith('!')) {
    throw new Error('webhook secret contains invalid characters');
  }
  return s;
}

function parseEvents(raw) {
  if (raw === undefined || raw === null) return [...DEFAULT_EVENTS];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[,\s]+/);
  const cleaned = [...new Set(arr.map((s) => String(s ?? '').trim()).filter(Boolean))];
  if (!cleaned.length) throw new Error(`at least one hook event is required (${HOOK_EVENTS.join(', ')})`);
  const invalid = cleaned.filter((e) => !HOOK_EVENT_SET.has(e));
  if (invalid.length) throw new Error(`unsupported hook event(s): ${invalid.join(', ')} (allowed: ${HOOK_EVENTS.join(', ')})`);
  return cleaned;
}

function parseWorkspaces(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[,\s]+/);
  const cleaned = [...new Set(arr.map((s) => String(s ?? '').trim()).filter(Boolean))];
  return cleaned.length ? cleaned : null;
}

function clampTimeout(raw, fallback = DEFAULT_TIMEOUT_MS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error('timeoutMs must be a positive number');
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(n)));
}

export function listHooks() {
  return Object.values(load().hooks).map(view);
}

export function saveHook({ id, name, url, secret, clearSecret = false, events, workspaces, enabled, timeoutMs } = {}) {
  const cleanId = String(id ?? '').trim().toLowerCase();
  if (!ID_RE.test(cleanId)) {
    throw new Error('hook id must be 1-32 lowercase letters, digits, or hyphens');
  }
  const data = load({ strict: true });
  const prev = data.hooks[cleanId] ?? null;
  const nextUrl = url !== undefined ? cleanWebhookUrl(url) : prev?.url ? cleanWebhookUrl(prev.url) : cleanWebhookUrl('');
  const explicitSecret = secret !== undefined ? cleanSecret(secret) : '';

  let nextSecret;
  if (clearSecret) {
    nextSecret = '';
  } else if (explicitSecret) {
    nextSecret = explicitSecret;
  } else if (prev?.secret) {
    const prevOrigin = new URL(prev.url).origin;
    const nextOrigin = new URL(nextUrl).origin;
    if (prevOrigin !== nextOrigin) {
      throw new Error(`cannot reuse stored webhook secret on a different origin "${nextOrigin}"; provide a new secret or set clearSecret`);
    }
    nextSecret = prev.secret;
  } else {
    nextSecret = '';
  }

  const nextEvents = events !== undefined ? parseEvents(events) : prev?.events ? [...prev.events] : [...DEFAULT_EVENTS];
  const nextWorkspaces = workspaces !== undefined ? parseWorkspaces(workspaces) : (prev?.workspaces ?? null);
  const nextEnabled = enabled !== undefined ? Boolean(enabled) : prev ? prev.enabled !== false : true;
  const nextTimeout = timeoutMs !== undefined ? clampTimeout(timeoutMs) : (prev?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const nextName = String(name ?? prev?.name ?? cleanId).trim() || cleanId;

  const rec = {
    id: cleanId,
    name: nextName.slice(0, 64),
    url: nextUrl,
    secret: nextSecret,
    events: nextEvents,
    workspaces: nextWorkspaces,
    enabled: nextEnabled,
    timeoutMs: nextTimeout,
    updatedAt: new Date().toISOString(),
  };
  data.hooks[cleanId] = rec;
  persist(data);
  return view(rec);
}

export function removeHook(id) {
  const cleanId = String(id ?? '').trim().toLowerCase();
  const data = load({ strict: true });
  if (!data.hooks[cleanId]) throw new Error(`unknown hook "${id}"`);
  delete data.hooks[cleanId];
  persist(data);
  return { removed: cleanId };
}

function resolveHookEventName(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.event === 'job.interrupted') return 'job.interrupted';
  if (ev.event === 'job.done') {
    const st = ev.receipt?.status ?? ev.metrics?.outcome ?? null;
    if (ev.error || st === 'failed' || st === 'timeout') return 'job.failed';
    return 'job.done';
  }
  return null;
}

function buildHookPayload(eventName, ev) {
  const rec = ev.receipt ?? {};
  const m = ev.metrics ?? ev.result?.metrics ?? {};
  const agent = String(ev.agent ?? rec.agent ?? '');
  const workspaceId = agent ? projectIdOf(agent) : null;
  const sepAt = agent.indexOf('~');
  const topic = sepAt >= 0 ? agent.slice(sepAt + 1) : agent || null;
  return {
    jobId: ev.jobId ?? rec.jobId ?? m.jobId ?? null,
    taskId: ev.taskId ?? rec.taskId ?? null,
    agent: agent || null,
    workspaceId,
    topic,
    status: rec.status ?? m.outcome ?? (eventName === 'job.interrupted' ? 'interrupted' : eventName === 'job.failed' ? 'failed' : 'done'),
    model: rec.model ?? m.modelName ?? m.model ?? null,
    durationMs: rec.durationMs ?? m.durationMs ?? null,
    toolCalls: rec.toolCalls ?? m.toolCalls ?? 0,
    tokens: rec.tokens ?? m.tokens ?? null,
    caller: ev.caller ?? rec.caller ?? 'user',
    prompt: typeof rec.prompt === 'string' ? rec.prompt : typeof ev.prompt === 'string' ? ev.prompt.slice(0, 160) : null,
    ...(ev.error ? { error: String(ev.error).slice(0, 300) } : {}),
  };
}

async function deliverWebhook(hook, eventName, data, { fetchImpl = globalThis.fetch } = {}) {
  const deliveryId = randomUUID();
  const body = JSON.stringify({
    event: eventName,
    ts: new Date().toISOString(),
    deliveryId,
    source: 'harness-bus',
    data,
  });
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'user-agent': 'harness-bus-hook',
    'x-harness-bus-event': eventName,
    'x-harness-bus-delivery': deliveryId,
  };
  if (hook.secret) {
    const sig = createHmac('sha256', hook.secret).update(body, 'utf8').digest('hex');
    headers['x-harness-bus-signature'] = `sha256=${sig}`;
  }
  const t0 = Date.now();
  try {
    const res = await fetchImpl(hook.url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(hook.timeoutMs || DEFAULT_TIMEOUT_MS),
    });
    const ms = Date.now() - t0;
    return {
      id: hook.id,
      name: hook.name,
      url: hook.url,
      ok: res.ok,
      status: res.status,
      ms,
      detail: res.ok ? `HTTP ${res.status}` : `HTTP ${res.status} ${res.statusText || ''}`.trim(),
    };
  } catch (err) {
    return {
      id: hook.id,
      name: hook.name,
      url: hook.url,
      ok: false,
      status: null,
      ms: Date.now() - t0,
      detail: err?.message ?? String(err),
    };
  }
}

export async function dispatchEventHooks(ev, { fetchImpl = globalThis.fetch, log = defaultLog } = {}) {
  const eventName = resolveHookEventName(ev);
  if (!eventName) return [];
  const all = Object.values(load().hooks);
  if (!all.length) return [];
  const payload = buildHookPayload(eventName, ev);
  const matched = all.filter((h) => {
    if (h.enabled === false) return false;
    const evList = Array.isArray(h.events) ? h.events : DEFAULT_EVENTS;
    if (!evList.includes(eventName)) return false;
    if (Array.isArray(h.workspaces) && h.workspaces.length > 0) {
      if (!payload.workspaceId || !h.workspaces.includes(payload.workspaceId)) return false;
    }
    return true;
  });
  if (!matched.length) return [];
  const results = await Promise.all(matched.map((h) => deliverWebhook(h, eventName, payload, { fetchImpl })));
  for (const r of results) {
    if (!r.ok) log(`hook "${r.id}" delivery failed for ${eventName}: ${r.detail}`);
  }
  return results;
}

export async function testHook(id, { fetchImpl = globalThis.fetch } = {}) {
  const cleanId = String(id ?? '').trim().toLowerCase();
  const hook = load().hooks[cleanId];
  if (!hook) throw new Error(`unknown hook "${id}"`);
  return deliverWebhook(
    hook,
    'hook.test',
    { message: 'Harness Bus webhook connectivity check', hookId: hook.id, hookName: hook.name },
    { fetchImpl },
  );
}
