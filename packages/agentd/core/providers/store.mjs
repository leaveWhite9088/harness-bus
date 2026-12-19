import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyProvider,
  checkEndpoint,
  discoverModels,
  drivers,
  getDriver,
  providerProtocolOf,
  scrub,
  testProvider,
} from '@harness-bus/drivers';
import { GLOBAL_DIR, atomicWriteJson, instanceIdOf, workspacePath } from '../base/index.mjs';
import { PI_ADAPTER_PATH, currentInstall } from '../env/index.mjs';

export { checkEndpoint };

export const PROVIDERS_FILE = process.env.AGENTD_PROVIDERS_FILE || join(GLOBAL_DIR, 'providers.json');
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PROTOCOLS = ['anthropic', 'openai'];

function load({ strict = false } = {}) {
  if (!existsSync(PROVIDERS_FILE)) return { schema: 1, providers: {} };
  try {
    const data = JSON.parse(readFileSync(PROVIDERS_FILE, 'utf8'));
    if (data && typeof data === 'object' && data.providers) return data;
    if (strict) throw new Error(`providers file "${PROVIDERS_FILE}" has invalid schema`);
    return { schema: 1, providers: {} };
  } catch (err) {
    if (strict) throw new Error(`providers file "${PROVIDERS_FILE}" is unreadable (${err.message}); refusing to overwrite`);
    process.stderr.write(`[providers] failed to read ${PROVIDERS_FILE}: ${err.message}\n`);
    return { schema: 1, providers: {} };
  }
}

function persist(data) {
  atomicWriteJson(PROVIDERS_FILE, data, { mode: 0o600 });
}

function view(p) {
  return {
    id: p.id,
    name: p.name,
    keyHint: p.apiKey ? `…${p.apiKey.slice(-4)}` : '',
    endpoints: p.endpoints,
    models: p.models,
    contexts: p.contexts ?? {},
    maxOutputs: p.maxOutputs ?? {},
    types: p.types,
    updatedAt: p.updatedAt,
  };
}

export const providerClis = () =>
  Object.values(drivers)
    .filter((d) => d.provider)
    .map((d) => ({
      type: d.type,
      label: d.label,
      protocol: d.provider.protocol,
      protocols: Array.isArray(d.provider.protocols) && d.provider.protocols.length ? [...d.provider.protocols] : [d.provider.protocol],
      scope: d.provider.scope,
    }));

const defaultTypes = () => providerClis().map((c) => c.type);

const withTypes = (p) => ({ ...p, types: Array.isArray(p.types) ? p.types : defaultTypes() });

export const listProviders = () => Object.values(load().providers).map((p) => view(withTypes(p)));

export function channelsForCli(cli) {
  if (!cli) return [];
  try {
    return listProviders()
      .filter((p) => Array.isArray(p.types) && p.types.includes(cli))
      .map((p) => p.id);
  } catch {
    return [];
  }
}

export function getProvider(id) {
  const providers = load().providers;
  const p = Object.hasOwn(providers, id) ? providers[id] : null;
  if (!p) throw new Error(`unknown provider "${id}"`);
  return withTypes(p);
}

const cleanUrl = (v, what) => {
  const s = String(v ?? '').trim().replace(/\/+$/, '');
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${what} is not a URL: ${s.slice(0, 80)}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${what} must start with http:// or https://`);
  return s;
};

function assertReusedKeyOrigins(old, eps, opLabel) {
  const allowedOrigins = new Set(
    Object.values(old?.endpoints ?? {})
      .map((u) => {
        try {
          return new URL(u).origin;
        } catch {
          return null;
        }
      })
      .filter(Boolean),
  );
  for (const [proto, url] of Object.entries(eps)) {
    const nextOrigin = new URL(url).origin;
    if (!allowedOrigins.has(nextOrigin)) {
      throw new Error(
        `cannot send stored API key to a different ${proto} endpoint origin "${nextOrigin}" (${opLabel}); provide the API key explicitly or remove and recreate the provider`,
      );
    }
  }
}

function parseValidatedEndpoints(endpoints, old, explicitKey, opLabel, emptyErr) {
  const eps = {};
  for (const proto of PROTOCOLS) {
    const raw = opLabel === 'discover' ? (endpoints?.[proto] ?? old?.endpoints?.[proto]) : endpoints?.[proto];
    const url = cleanUrl(raw, `${proto} endpoint`);
    if (url) eps[proto] = url;
  }
  if (!Object.keys(eps).length) throw new Error(emptyErr);
  if (!explicitKey && old?.apiKey) assertReusedKeyOrigins(old, eps, opLabel);
  return eps;
}

export function saveProvider({ id, name, apiKey, endpoints = {}, models = [], contexts, maxOutputs, types }) {
  if (!ID_RE.test(String(id ?? ''))) throw new Error('provider id: lowercase letters, digits and "-", at most 32, starting with a letter or digit');
  const data = load({ strict: true });
  const old = Object.hasOwn(data.providers, id) ? data.providers[id] : null;
  const explicitKey = String(apiKey ?? '').trim();
  const key = explicitKey || old?.apiKey;
  if (!key) throw new Error('an API key is required');
  if (key.startsWith('!')) throw new Error('an API key must not start with "!"');
  const eps = parseValidatedEndpoints(endpoints, old, explicitKey, 'save', 'give at least one endpoint (anthropic or openai)');
  const list = [...new Set((Array.isArray(models) ? models : String(models).split(/[,\s]+/)).map((m) => String(m).trim()).filter(Boolean))];
  if (!list.length) throw new Error('give at least one model id');
  const known = providerClis().map((c) => c.type);
  const allowed = types === undefined ? (old ? withTypes(old).types : defaultTypes()) : [...new Set(Array.isArray(types) ? types.map(String) : [])];
  const bad = allowed.find((t) => !known.includes(t));
  if (bad) throw new Error(`"${bad}" cannot take a provider; choose from: ${known.join(', ')}`);
  // The context length of a model, where a person or the endpoint gave one: a CLI otherwise assumes a small default (pi: 128K).
  const given = contexts === undefined ? (old?.contexts ?? {}) : contexts && typeof contexts === 'object' ? contexts : {};
  const ctx = Object.fromEntries(list.filter((m) => Number(given[m]) >= 1000 && Number(given[m]) <= 1e8).map((m) => [m, Math.round(Number(given[m]))]));
  const givenOut = maxOutputs === undefined ? (old?.maxOutputs ?? {}) : maxOutputs && typeof maxOutputs === 'object' ? maxOutputs : {};
  const maxOut = Object.fromEntries(
    list
      .filter((m) => Number.isFinite(Number(givenOut[m])) && Number(givenOut[m]) >= 256 && Number(givenOut[m]) <= 1e7)
      .map((m) => [m, Math.round(Number(givenOut[m]))]),
  );
  const record = { id, name: String(name || id).slice(0, 80), apiKey: key, endpoints: eps, models: list, contexts: ctx, maxOutputs: maxOut, types: allowed, updatedAt: new Date().toISOString() };
  data.providers[id] = record;
  persist(data);
  return view(record);
}

export function removeProvider(id) {
  const data = load({ strict: true });
  if (!Object.hasOwn(data.providers, id)) throw new Error(`unknown provider "${id}"`);
  delete data.providers[id];
  persist(data);
  return { id, removed: true };
}

export async function discoverProviderModels({ id, endpoints, apiKey }) {
  const providers = id ? load().providers : null;
  const old = providers && Object.hasOwn(providers, id) ? providers[id] : null;
  const explicitKey = String(apiKey ?? '').trim();
  const key = explicitKey || old?.apiKey;
  if (!key) throw new Error('an API key is needed to list the models');
  const eps = parseValidatedEndpoints(endpoints, old, explicitKey, 'discover', 'give an endpoint first');
  return discoverModels({ endpoints: eps, apiKey: key });
}

export function providerSupport(p) {
  return Object.values(drivers).map((d) => {
    const cap = d.provider;
    if (!cap) {
      return {
        type: d.type,
        label: d.label,
        supported: false,
        reasonCode: 'no_provider_support',
        reason: '该工具不支持第三方渠道',
      };
    }
    const proto = providerProtocolOf(d, p.endpoints);
    const has = Boolean(proto && p.endpoints?.[proto]);
    const needed = Array.isArray(cap.protocols) && cap.protocols.length > 1 ? cap.protocols.join(' / ') : cap.protocol;
    return {
      type: d.type,
      label: d.label,
      supported: has,
      enabled: (p.types ?? []).includes(d.type),
      protocol: proto || cap.protocol,
      scope: cap.scope,
      ...(has ? { reasonCode: null, reason: null } : { reasonCode: 'missing_endpoint', missingProtocol: needed, reason: `缺少 ${needed} 协议端点` }),
    };
  });
}

export function cleanInstanceProvider(value, type) {
  if (value == null || value === '' || value.id === '' || value.id == null) return null;
  const driver = getDriver(type);
  if (!driver?.provider) throw new Error(`${type} cannot use another provider`);
  const p = getProvider(String(value.id));
  if (!p.types.includes(type)) throw new Error(`provider "${p.id}" is not enabled for ${type}: tick it in the provider's settings first`);
  const proto = providerProtocolOf(driver, p.endpoints);
  if (!proto || !p.endpoints[proto]) {
    const needed = Array.isArray(driver.provider.protocols) && driver.provider.protocols.length > 1 ? driver.provider.protocols.join(' or ') : driver.provider.protocol;
    throw new Error(`provider "${p.id}" has no ${needed} endpoint, which ${type} needs`);
  }
  const model = String(value.model || p.models[0]);
  return { id: p.id, model: model.slice(0, 200) };
}

const safeInstOf = (name) => String(instanceIdOf(name)).replace(/[^a-zA-Z0-9._~-]/g, '_');

export function providerForSpawn({ driver, name, choice, effort = null, env, probe = false, ephemeral = false }) {
  const p = getProvider(choice.id);
  const extraEnv = driver.providerEnv?.(currentInstall(), env);
  if (extraEnv && Object.keys(extraEnv).length) env = { ...env, ...extraEnv };
  const safeInst = safeInstOf(name);
  const dir = probe || ephemeral ? join(GLOBAL_DIR, 'probe', 'provider-config', safeInst) : workspacePath(name, 'provider-config', safeInst);
  const r = applyProvider({ driver, provider: p, model: choice.model, effort, dir, env });
  if (!r.ok) throw new Error(`provider "${p.id}" cannot be used by ${driver.type}: ${r.skipped}`);
  return { env: r.env, args: r.args, model: r.model };
}

export function cleanupInstanceProvider(name) {
  if (!name) return;
  try { rmSync(workspacePath(name, 'provider-config', safeInstOf(name)), { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }); } catch {}
}

export async function cleanupTempDir(dir, { rmImpl = rm, maxRetries = 8, retryDelay = 100 } = {}) {
  if (!dir) return false;
  try {
    await rmImpl(dir, { recursive: true, force: true, maxRetries, retryDelay });
    return true;
  } catch {
    return false;
  }
}

export async function testProviderAll(id, { model, types } = {}) {
  const p = getProvider(id);
  const secrets = [p.apiKey];
  const testModel = model || p.models[0];
  const endpoints = {};
  await Promise.all(
    Object.entries(p.endpoints).map(async ([protocol, endpoint]) => {
      endpoints[protocol] = await checkEndpoint({ protocol, endpoint, apiKey: p.apiKey, model: testModel });
    }),
  );
  const install = currentInstall();
  const wanted = Object.values(drivers).filter((d) => p.types.includes(d.type) && (!types || types.includes(d.type)));
  const results = await Promise.all(
    wanted.map(async (d) => {
      const proto = providerProtocolOf(d, p.endpoints);
      const ep = proto ? endpoints[proto] : null;
      if (!d.provider) return { type: d.type, ok: false, reasonCode: 'no_provider_support', skipped: '该工具不支持第三方渠道', detail: '该工具不支持第三方渠道', ms: 0 };
      if (!ep) return { type: d.type, ok: false, reasonCode: 'missing_endpoint', missingProtocol: proto, skipped: `缺少 ${proto} 协议端点`, detail: `缺少 ${proto} 协议端点`, ms: 0 };
      if (!ep.ok && ep.status === null) {
        return { type: d.type, ok: false, reasonCode: 'endpoint_unreachable', skipped: '端点无法连通', detail: `${proto} 协议端点无法连通: ${ep.detail}`, ms: 0 };
      }
      const workRoot = mkdtempSync(join(tmpdir(), `provider-test-${d.type}-`));
      try {
        return await testProvider({ driver: d, install, piAdapterPath: PI_ADAPTER_PATH, provider: p, model: testModel, workRoot, timeoutMs: 120_000 });
      } finally {
        await cleanupTempDir(workRoot);
      }
    }),
  );
  return { id, model: testModel, at: new Date().toISOString(), endpoints, results: results.map((r) => ({ ...r, detail: scrub(r.detail, secrets) })) };
}
