import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliCapabilityGroups } from '@harness-bus/catalog';
import { normalizeAnthropicBase, openCodeHeaders, slash } from '../shared/index.mjs';
import { AcpProcess } from './acp.mjs';

const clip = (s, n = 240) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

const extractErrorMessage = (text) => {
  try {
    const j = JSON.parse(text);
    if (typeof j?.error === 'string' && j.error.trim()) return j.error;
    return j?.error?.message ?? j?.message ?? text;
  } catch {
    return text;
  }
};

const hasJsonError = (obj) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const err = obj.error;
  if (!err) return false;
  if (typeof err === 'string') return err.trim().length > 0;
  if (typeof err === 'object') return Object.keys(err).length > 0;
  return true;
};

const RESPONSES_ONLY_RE =
  /\/responses\b|\bresponses\s+api\b|chat[/_]completions|use\s+(?:the\s+)?['"`]?\/?responses['"`]?|only\s+supported\s+in\s+(?:the\s+)?['"`]?(?:v1\/)?responses/i;

function validateEndpointResponse(res, rawText, apiKey, okDetail = 'answered') {
  const message = extractErrorMessage(rawText);
  if (!res.ok) {
    return { ok: false, status: res.status, detail: scrub(clip(message), [apiKey]), rawMessage: message };
  }
  const trimmed = String(rawText ?? '').trim();
  const contentType = typeof res.headers?.get === 'function' ? String(res.headers.get('content-type') ?? '') : '';
  if (/^<(?:!doctype|html)\b/i.test(trimmed) || /\btext\/html\b/i.test(contentType)) {
    return { ok: false, status: res.status, detail: 'unexpected HTML response (check endpoint URL)', rawMessage: trimmed };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (hasJsonError(parsed)) {
      return { ok: false, status: res.status, detail: scrub(clip(message), [apiKey]), rawMessage: message };
    }
  } catch {
  }
  return { ok: true, status: res.status, detail: okDetail, rawMessage: message };
}

export function buildProbeEnv(driver, launch, workRoot, cwd, idPrefix, { includeDriverEnv = false } = {}) {
  return {
    ...process.env,
    ...launch.env,
    ...(driver.instanceEnv?.({ id: `${idPrefix}-${driver.type}`, sessionsDir: join(workRoot, 'conv') }) ?? {}),
    ...(includeDriverEnv ? (driver.envFn?.() ?? {}) : {}),
    ...(driver.spawnEnv?.({ cwd }) ?? {}),
  };
}

export const scrub = (text, secrets) =>
  [...secrets].filter((s) => s && String(s).length > 6).reduce((t, s) => t.split(String(s)).join('***'), String(text ?? ''));

export async function checkEndpoint({ protocol, endpoint, apiKey, model, timeoutMs = 30_000, fetchImpl = fetch }) {
  const t0 = Date.now();
  const base = String(endpoint).replace(/\/+$/, '');
  const anthropic = protocol === 'anthropic';
  const url = anthropic ? `${normalizeAnthropicBase(base)}/v1/messages` : `${base}/chat/completions`;
  const extra = openCodeHeaders(endpoint, `probe:${protocol}:${model}`);
  const headers = anthropic
    ? { 'content-type': 'application/json', 'user-agent': 'harness-bus/1.0', 'x-api-key': apiKey, authorization: `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01', ...extra }
    : { 'content-type': 'application/json', 'user-agent': 'harness-bus/1.0', authorization: `Bearer ${apiKey}`, ...extra };
  try {
    const request = (body) => fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let res = await request({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the word OK.' }] });
    let checked = validateEndpointResponse(res, await res.text(), apiKey);
    if (!anthropic && res.status === 400 && /max_completion_tokens/i.test(checked.rawMessage)) {
      res = await request({ model, max_completion_tokens: 16, messages: [{ role: 'user', content: 'Reply with the word OK.' }] });
      checked = validateEndpointResponse(res, await res.text(), apiKey);
      return { ok: checked.ok, status: checked.status, detail: checked.detail, ms: Date.now() - t0 };
    }
    const shouldTryResponses =
      !anthropic &&
      (res.status === 404 ||
        (res.status === 400 && RESPONSES_ONLY_RE.test(checked.rawMessage)) ||
        ((res.status === 405 || res.status === 501) &&
          (RESPONSES_ONLY_RE.test(checked.rawMessage) || /\b(?:not\s+implemented|method\s+not\s+allowed|unsupported)\b/i.test(checked.rawMessage))));
    if (shouldTryResponses) {
      try {
        const respRes = await fetchImpl(`${base}/responses`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model, input: 'Reply with the word OK.', max_output_tokens: 16 }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const respChecked = validateEndpointResponse(respRes, await respRes.text(), apiKey, 'answered (responses)');
        if (respChecked.ok) return { ok: true, status: respChecked.status, detail: respChecked.detail, ms: Date.now() - t0 };
        if (![404, 405, 501].includes(respRes.status)) {
          return { ok: false, status: respChecked.status, detail: respChecked.detail, ms: Date.now() - t0 };
        }
      } catch {}
    }
    return { ok: checked.ok, status: checked.status, detail: checked.detail, ms: Date.now() - t0 };
  } catch (e) {
    const why = e.name === 'TimeoutError' ? `no answer within ${Math.round(timeoutMs / 1000)}s` : e.message;
    return { ok: false, status: null, detail: scrub(`${why}${e.cause?.code ? ` (${e.cause.code})` : ''}`, [apiKey]), ms: Date.now() - t0 };
  }
}

const contextOf = (m) => {
  for (const k of ['context_length', 'context_window', 'max_model_len', 'max_input_tokens', 'contextWindow', 'input_token_limit', 'context_size']) {
    const v = Number(m?.[k]);
    if (Number.isFinite(v) && v >= 1000) return Math.round(v);
  }
  return null;
};

const maxOutputOf = (m) => {
  const candidates = [
    m?.max_output_tokens,
    m?.max_completion_tokens,
    m?.maxOutputTokens,
    m?.maxTokens,
    m?.output_token_limit,
    m?.max_tokens,
    m?.top_provider?.max_completion_tokens,
    m?.limit?.output,
    m?.limits?.output,
  ];
  for (const raw of candidates) {
    if (raw == null || raw === '') continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 256 && v <= 1e7) return Math.round(v);
  }
  return null;
};

export async function discoverModels({ endpoints, apiKey, timeoutMs = 20_000, fetchImpl = fetch }) {
  const found = new Set();
  const contexts = {};
  const maxOutputs = {};
  const errors = {};
  await Promise.all(
    Object.entries(endpoints ?? {})
      .filter(([, url]) => url)
      .map(async ([protocol, endpoint]) => {
        const base = String(endpoint).replace(/\/+$/, '');
        const anthropic = protocol === 'anthropic';
        const url = anthropic ? `${normalizeAnthropicBase(base)}/v1/models?limit=1000` : `${base}/models`;
        const extra = openCodeHeaders(endpoint, `discover:${protocol}`);
        const headers = anthropic
          ? { 'user-agent': 'harness-bus/1.0', 'x-api-key': apiKey, authorization: `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01', ...extra }
          : { 'user-agent': 'harness-bus/1.0', authorization: `Bearer ${apiKey}`, ...extra };
        try {
          const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
          const text = await res.text();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
          }
          if (!res.ok) {
            errors[protocol] = scrub(clip(json?.error?.message ?? json?.message ?? `HTTP ${res.status}`), [apiKey]);
            return;
          }
          const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : null;
          if (!rows) {
            errors[protocol] = 'the answer is not a list of models';
            return;
          }
          for (const m of rows) {
            const id = typeof m === 'string' ? m : (m?.id ?? m?.name);
            if (id) found.add(String(id));
            const ctx = typeof m === 'object' && m ? contextOf(m) : null;
            if (id && ctx) contexts[String(id)] = Math.max(contexts[String(id)] ?? 0, ctx);
            const maxOut = typeof m === 'object' && m ? maxOutputOf(m) : null;
            if (id && maxOut) maxOutputs[String(id)] = Math.max(maxOutputs[String(id)] ?? 0, maxOut);
          }
        } catch (e) {
          errors[protocol] = scrub(e.name === 'TimeoutError' ? `no answer within ${Math.round(timeoutMs / 1000)}s` : e.message, [apiKey]);
        }
      }),
  );
  return { models: [...found].sort((a, b) => a.localeCompare(b)), contexts, maxOutputs, errors };
}

export function providerProtocolOf(driver, endpoints = {}) {
  const cap = driver?.provider;
  if (!cap) return null;
  const list = Array.isArray(cap.protocols) && cap.protocols.length ? cap.protocols : [cap.protocol];
  return list.find((p) => Boolean(endpoints?.[p])) ?? cap.protocol;
}

export function applyProvider({ driver, provider, model, effort = null, dir, env = {} }) {
  const cap = driver.provider;
  if (!cap) return { ok: false, skipped: 'this CLI has no way to take another provider' };
  if (cap.scope !== 'process') {
    return { ok: false, skipped: `provider scope "${cap.scope ?? 'unknown'}" is not allowed; only process-level isolation is supported` };
  }
  const protocol = providerProtocolOf(driver, provider.endpoints);
  const endpoint = protocol ? provider.endpoints?.[protocol] : null;
  if (!endpoint) {
    const needed = Array.isArray(cap.protocols) && cap.protocols.length > 1 ? cap.protocols.join(' or ') : cap.protocol;
    return { ok: false, skipped: `needs an ${needed} endpoint, and this provider has none` };
  }
  const applied = cap.apply({ provider, endpoint, model, effort, dir: slash(dir), env, protocol });
  if (applied?.global) {
    return { ok: false, skipped: 'global provider hooks are not allowed; only process-level isolation is supported' };
  }
  mkdirSync(dir, { recursive: true });
  for (const f of applied.files ?? []) writeFileSync(join(dir, f.name), f.content, 'utf8');
  return { ok: true, env: applied.env ?? {}, args: applied.args ?? [], model: applied.model ?? null, applied };
}

const MAX_TOKENS_PARAM_RE = /\b(?:max_tokens|max_completion_tokens|max_output_tokens)\b/i;
const MAX_TOKENS_EXCEED_RE =
  /exceed|must be|at most|less than|greater than|<=|too (?:large|big|high)|maximum|valid range|\brange\b|out of range|\blimit\b|upper bound|between \d|\[1\s*,|invalid(?:\s+value)?\s+(?:for\s+)?['"`]?(?:max_tokens|max_completion_tokens|max_output_tokens)|(?:max_tokens|max_completion_tokens|max_output_tokens)[^.\n]{0,40}invalid|上限|超出|超过|范围|过大/i;

export async function testProvider({ driver, install, piAdapterPath, provider, model, workRoot, timeoutMs = 90_000 }) {
  const type = driver.type;
  const t0 = Date.now();
  const targetModel = model || provider.models?.[0] || null;
  const out = (ok, detail, extra = {}) => {
    let text = scrub(detail, [provider.apiKey]);
    if (!ok && !extra.skipped && driver.provider?.wireApi === 'responses' && /\b404\b|not found|\/responses|unsupported|wire_api/i.test(text)) {
      const alts = cliCapabilityGroups().openaiChatTypes.join('/');
      text = `${text}（提示：${driver.label || type} 仅支持 OpenAI Responses API /responses；若该中转站仅兼容 /chat/completions，请改用 ${alts}）`;
    }
    if (
      !ok &&
      !extra.skipped &&
      driver.provider?.supportsMaxOutputs === true &&
      MAX_TOKENS_PARAM_RE.test(text) &&
      MAX_TOKENS_EXCEED_RE.test(text) &&
      !/use\s+['"]?max_completion_tokens['"]?\s+instead/i.test(text)
    ) {
      text = `${text}（提示：该接口拒绝了当前输出词元上限，可运行 "hbus provider update ${provider.id} --max-outputs ${targetModel || '<model>'}=<上限>" 调小该模型的单次输出上限，例如 16K 或 32K）`;
    }
    return { type, ok, detail: text, ms: Date.now() - t0, ...extra };
  };
  const skip = (why) => out(false, why, { skipped: why });

  const launch = driver.launch(install, { piAdapterPath });
  if (launch.missing?.length) return skip(`not installed: ${launch.missing.join(', ')}`);

  const cwd = join(workRoot, 'work');
  mkdirSync(cwd, { recursive: true });
  const base = buildProbeEnv(driver, launch, workRoot, cwd, 'provider-test');
  let ap;
  try {
    ap = applyProvider({ driver, provider, model: targetModel, dir: join(workRoot, 'config'), env: base });
  } catch (err) {
    return out(false, err?.message ?? String(err));
  }
  if (!ap.ok) return skip(ap.skipped);

  const env = { ...base };
  for (const [k, v] of Object.entries(ap.env ?? {})) {
    if (v === undefined || v === null) delete env[k];
    else env[k] = v;
  }
  let proc = null;
  try {
    proc = AcpProcess.start({ cmd: launch.cmd, args: [...launch.args, ...ap.args], env, cwd });
    const init = await proc.request(
      'initialize',
      { protocolVersion: 1, clientInfo: { name: 'harness-bus', version: '1.0.0' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, ...driver.clientCapabilities } },
      90_000,
    );
    if (init.error) return out(false, `did not start: ${init.error.message}${proc.stderr.length ? ` | ${proc.stderr.slice(-2).join(' | ')}` : ''}`);
    const sess = await proc.request('session/new', { cwd, mcpServers: [] }, 90_000);
    const sid = sess.result?.sessionId;
    if (!sid) return out(false, `no session: ${sess.error?.message ?? 'no session id'}`);
    if (ap.model) {
      const set = await proc.request('session/set_config_option', { sessionId: sid, configId: 'model', value: ap.model }, 30_000);
      if (set.error) return out(false, `the CLI does not offer the model: ${set.error.message}`);
      const active = set.result?.configOptions?.find((o) => o.id === 'model')?.currentValue;
      if (active && active !== ap.model) return out(false, `the CLI kept model "${active}" instead of "${ap.model}"`);
    }
    const r = await proc.prompt(sid, 'Reply with exactly the word PONG and nothing else.', timeoutMs);
    if (r.error) return out(false, r.error);
    const promptErr = driver.promptError?.(r.rawResult);
    if (promptErr) return out(false, promptErr);
    if (!/PONG/i.test(r.text)) {
      const cliErr = !r.text ? driver.turnError?.({ sessionId: sid, env }) : null;
      if (cliErr) return out(false, cliErr);
      return out(false, r.text ? `unexpected answer: ${clip(r.text, 120)}` : 'the CLI ended the turn with no text (the provider refused it, or answered nothing)');
    }
    return out(true, 'answered through the provider');
  } catch (e) {
    return out(false, e.message);
  } finally {
    await proc?.stop().catch(() => {});
  }
}
