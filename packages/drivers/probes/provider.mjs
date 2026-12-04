import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openCodeHeaders, slash, spawnCommandSpec } from '../shared/index.mjs';
import { AcpProcess } from './acp.mjs';

const clip = (s, n = 240) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const normalizeAnthropicBase = (base) => base.replace(/\/v1$/i, '');

function runToolSync(cmd, args, opts) {
  const spec = spawnCommandSpec(cmd, args);
  return spawnSync(spec.cmd, spec.args, {
    ...opts,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
}

function runToolAsync(cmd, args, { env, timeout = 60_000 } = {}) {
  const spec = spawnCommandSpec(cmd, args);
  return new Promise((resolve) => {
    const child = spawn(spec.cmd, spec.args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
      }
      stderr += `\ntimed out after ${Math.round(timeout / 1000)}s`;
      finish(1);
    }, timeout);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d) => {
      stdout += d;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d) => {
      stderr += d;
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(1);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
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
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the word OK.' }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let message = text;
    try {
      const j = JSON.parse(text);
      message = j?.error?.message ?? j?.message ?? text;
    } catch {
    }
    return { ok: res.ok, status: res.status, detail: res.ok ? 'answered' : scrub(clip(message), [apiKey]), ms: Date.now() - t0 };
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

export async function discoverModels({ endpoints, apiKey, timeoutMs = 20_000, fetchImpl = fetch }) {
  const found = new Set();
  const contexts = {};
  const errors = {};
  await Promise.all(
    Object.entries(endpoints ?? {})
      .filter(([, url]) => url)
      .map(async ([protocol, endpoint]) => {
        const base = String(endpoint).replace(/\/+$/, '');
        const anthropic = protocol === 'anthropic';
        const url = anthropic ? `${normalizeAnthropicBase(base)}/v1/models?limit=1000` : `${base}/models`;
        const headers = anthropic ? { 'x-api-key': apiKey, authorization: `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${apiKey}` };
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
            const ctx = typeof m === 'object' ? contextOf(m) : null;
            if (id && ctx) contexts[String(id)] = Math.max(contexts[String(id)] ?? 0, ctx);
          }
        } catch (e) {
          errors[protocol] = scrub(e.name === 'TimeoutError' ? `no answer within ${Math.round(timeoutMs / 1000)}s` : e.message, [apiKey]);
        }
      }),
  );
  return { models: [...found].sort((a, b) => a.localeCompare(b)), contexts, errors };
}

export function providerProtocolOf(driver, endpoints = {}) {
  const cap = driver?.provider;
  if (!cap) return null;
  const list = Array.isArray(cap.protocols) && cap.protocols.length ? cap.protocols : [cap.protocol];
  return list.find((p) => Boolean(endpoints?.[p])) ?? cap.protocol;
}

export function applyProvider({ driver, provider, model, dir, env = {} }) {
  const cap = driver.provider;
  if (!cap) return { ok: false, skipped: 'this CLI has no way to take another provider' };
  const protocol = providerProtocolOf(driver, provider.endpoints);
  const endpoint = protocol ? provider.endpoints?.[protocol] : null;
  if (!endpoint) {
    const needed = Array.isArray(cap.protocols) && cap.protocols.length > 1 ? cap.protocols.join(' or ') : cap.protocol;
    return { ok: false, skipped: `needs an ${needed} endpoint, and this provider has none` };
  }
  const applied = cap.apply({ provider, endpoint, model, dir: slash(dir), env, protocol });
  mkdirSync(dir, { recursive: true });
  for (const f of applied.files ?? []) writeFileSync(join(dir, f.name), f.content, 'utf8');
  return { ok: true, env: applied.env ?? {}, args: applied.args ?? [], model: applied.model ?? null, applied };
}

export function syncGlobalProvider({ driver, install, piAdapterPath, applied, dir, env = {} }) {
  const g = applied?.global;
  if (!g) return;
  const launch = driver.launch(install, { piAdapterPath });
  if (launch.missing?.length || !launch.tool) {
    throw new Error(`${driver.type} cannot register provider: ${launch.missing?.join(', ') || 'missing CLI tool'}`);
  }
  const stampFile = dir ? join(dir, 'global-provider.sha') : null;
  const stamp = createHash('sha256').update(JSON.stringify({ add: g.add, contexts: g.contexts ?? null })).digest('hex');
  if (stampFile && existsSync(stampFile) && readFileSync(stampFile, 'utf8').trim() === stamp && g.isRegistered?.()) {
    return;
  }
  const runTool = (args) =>
    runToolSync(launch.tool.cmd, [...launch.tool.args, ...args], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (g.remove) runTool(g.remove);
  const r = runTool(g.add);
  if (r.status !== 0) {
    throw new Error(`registering provider in ${driver.type} failed: ${clip(r.stderr || r.stdout)}`);
  }
  g.afterAdd?.();
  if (stampFile) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(stampFile, `${stamp}\n`, 'utf8');
  }
}

export function removeGlobalProvider({ driver, install, piAdapterPath, providerId }) {
  const cap = driver?.provider;
  if (!cap || cap.scope !== 'global') return;
  const applied = cap.apply({ provider: { id: providerId, apiKey: 'placeholder', models: ['m'] }, endpoint: 'https://example.invalid', model: 'm' });
  if (!applied?.global?.remove) return;
  if (typeof applied.global.isRegistered === 'function' && !applied.global.isRegistered()) return;
  const launch = driver.launch(install, { piAdapterPath });
  if (launch.missing?.length || !launch.tool) return;
  runToolSync(launch.tool.cmd, [...launch.tool.args, ...applied.global.remove], {
    env: { ...process.env, ...applied.env },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  });
}

export async function testProvider({ driver, install, piAdapterPath, provider, model, workRoot, timeoutMs = 90_000 }) {
  const type = driver.type;
  const t0 = Date.now();
  const out = (ok, detail, extra = {}) => ({ type, ok, detail: scrub(detail, [provider.apiKey]), ms: Date.now() - t0, ...extra });
  const skip = (why) => out(false, why, { skipped: why });

  const launch = driver.launch(install, { piAdapterPath });
  if (launch.missing?.length) return skip(`not installed: ${launch.missing.join(', ')}`);

  const cwd = join(workRoot, 'work');
  mkdirSync(cwd, { recursive: true });
  const base = {
    ...process.env,
    ...launch.env,
    ...(driver.instanceEnv?.({ id: `provider-test-${type}`, sessionsDir: join(workRoot, 'conv'), conversationsDir: join(workRoot, 'conv') }) ?? {}),
    ...(driver.envFn?.() ?? {}),
    ...(driver.spawnEnv?.({ cwd, mcpServers: [] }) ?? {}),
  };
  // Use an isolated temporary id for global-scope CLIs (mcode) so cleanup never deletes a live provider entry.
  const testTarget =
    driver.provider?.scope === 'global'
      ? { ...provider, id: `probe-${provider.id}-${Date.now().toString(36)}` }
      : provider;
  const ap = applyProvider({ driver, provider: testTarget, model, dir: join(workRoot, 'config'), env: base });
  if (!ap.ok) return skip(ap.skipped);

  const env = { ...base, ...ap.env };
  const g = ap.applied.global;
  const tool = (args) => runToolAsync(launch.tool.cmd, [...launch.tool.args, ...args], { env, timeout: 60_000 });
  let proc = null;
  let added = false;
  try {
    if (g) {
      if (!launch.tool) return skip('this CLI cannot be driven from the command line here');
      if (g.remove) await tool(g.remove);
      const r = await tool(g.add);
      added = r.status === 0;
      if (!added) return out(false, `adding the provider to the CLI failed: ${clip(r.stderr || r.stdout)}`);
      g.afterAdd?.();
    }
    proc = AcpProcess.start({ cmd: launch.cmd, args: [...launch.args, ...ap.args], env, cwd });
    const init = await proc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } }, 90_000);
    if (init.error) return out(false, `did not start: ${init.error.message}${proc.stderr.length ? ` | ${proc.stderr.slice(-2).join(' | ')}` : ''}`);
    const sess = await proc.request('session/new', { cwd, mcpServers: [] }, 90_000);
    const sid = sess.result?.sessionId;
    if (!sid) return out(false, `no session: ${sess.error?.message ?? 'no session id'}`);
    if (ap.model) {
      const set = await proc.request('session/set_config_option', { sessionId: sid, configId: 'model', value: ap.model }, 30_000);
      if (set.error) return out(false, `the CLI does not offer the model: ${set.error.message}`);
    }
    const r = await proc.prompt(sid, 'Reply with exactly the word PONG and nothing else.', timeoutMs);
    if (r.error) return out(false, r.error);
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
    if (g && added) await tool(g.remove);
  }
}
