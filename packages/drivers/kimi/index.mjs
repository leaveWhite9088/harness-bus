import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RULES_IN_PROMPT, openCodeHeaders, packageDir, parseToml, providerModels, unquoteToml } from '../shared/index.mjs';

const PKG = '@moonshot-ai/kimi-code';
const OFFICIAL_KIMI_RE = /^https?:\/\/(?:api\.moonshot\.(?:cn|ai)|api\.kimi\.(?:com|ai))(?:\/|$)/i;

function readKimiEndpointInfo(opts = {}) {
  const file = opts.file || join(process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code'), 'config.toml');
  const parsed = parseToml(file);
  if (!parsed) return { mode: 'official' };
  const providerUrls = {};
  const modelMeta = {};
  for (const [sec, kv] of parsed.sections) {
    const pm = /^providers\.(.+)$/.exec(sec);
    if (pm && kv.base_url) providerUrls[unquoteToml(pm[1])] = kv.base_url;
    const mm = /^models\.(.+)$/.exec(sec);
    if (mm) modelMeta[unquoteToml(mm[1])] = kv;
  }
  const defaultModel = parsed.root.default_model || null;
  const activeProvider = parsed.root.default_provider || (defaultModel ? modelMeta[defaultModel]?.provider : null) || null;
  const baseUrl = activeProvider ? (providerUrls[activeProvider] || null) : null;
  if (!baseUrl || OFFICIAL_KIMI_RE.test(baseUrl)) return { mode: 'official' };
  const resolvedModel = (defaultModel && modelMeta[defaultModel]?.model) || defaultModel;
  return { mode: 'custom', baseUrl, ...(resolvedModel ? { models: { default: resolvedModel } } : {}) };
}

function findWireFile(sessionId, env = {}) {
  if (!sessionId) return null;
  const home = env.KIMI_CODE_HOME || process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code');
  const sessionsRoot = join(home, 'sessions');
  if (!existsSync(sessionsRoot)) return null;
  try {
    for (const wd of readdirSync(sessionsRoot)) {
      const wire = join(sessionsRoot, wd, sessionId, 'agents', 'main', 'wire.jsonl');
      if (existsSync(wire)) return { home, wire };
    }
  } catch {}
  return null;
}

function readWireLines(file) {
  try {
    return readFileSync(file, 'utf8').trim().split('\n');
  } catch {
    return null;
  }
}

function readMaxContextSize(home) {
  const parsed = parseToml(join(home, 'config.toml'));
  if (!parsed) return 262144;
  const parseSize = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 1000 ? n : null;
  };
  const defaultModel = parsed.root.default_model || null;
  const topMax = parseSize(parsed.root.max_context_size);
  let firstModelMax = null;
  const modelMaxBySection = {};
  const sectionModelId = {};
  for (const [sec, kv] of parsed.sections) {
    const mm = /^models\.(.+)$/.exec(sec);
    if (!mm) continue;
    const secKey = unquoteToml(mm[1]);
    if (kv.model) sectionModelId[secKey] = kv.model;
    const n = parseSize(kv.max_context_size);
    if (n !== null) {
      modelMaxBySection[secKey] = n;
      if (firstModelMax === null) firstModelMax = n;
    }
  }
  if (defaultModel) {
    if (modelMaxBySection[defaultModel] != null) return modelMaxBySection[defaultModel];
    for (const [secKey, modelId] of Object.entries(sectionModelId)) {
      if (modelId === defaultModel && modelMaxBySection[secKey] != null) return modelMaxBySection[secKey];
    }
  }
  return topMax ?? firstModelMax ?? 262144;
}

export default {
  type: 'kimi',
  label: 'Kimi Code',
  description: 'Moonshot AI coding agent; native ACP.',
  authHint: '运行 "kimi" 登录 Kimi 账号，或运行 "hbus ui" 配置第三方兼容渠道',
  auth: {
    login: 'kimi login',
    envKeys: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
    dir: { env: ['KIMI_CODE_HOME'], home: '.kimi-code' },
    credentials: ['credentials/kimi-code.json'],
    status: { pkg: PKG, bin: 'kimi', fallback: 'dist/main.mjs', args: ['provider', 'list'], parse: 'kimi', envFallback: true, timeoutMs: 10_000 },
    deviceLogin: {
      pkg: PKG,
      entry: 'dist/main.mjs',
      args: ['login'],
      env: { KIMI_CODE_NO_AUTO_UPDATE: '1' },
      suppressBrowserPath: true,
      requiresCode: true,
      regions: ['mainland-cn', 'global'],
      regionFlag: '--region',
    },
  },

  packages: [{ name: PKG, version: '2.9.1' }],
  verified: { on: '2026-12-08', note: 'ACP v1 over stdio, rules in first prompt, MCP servers, /compact and custom provider checked on 2.9.1 (earlier 2.6.3)' },
  capabilities: { compact: '/compact', rules: 'prompt' },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return {
      cmd: install.node,
      args: [`${dir}/dist/main.mjs`, 'acp'],
      env: { KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_CODE_TRUST_WORKSPACE: '1' },
      missing,
    };
  },

  endpointInfo: readKimiEndpointInfo,

  provider: {
    protocol: 'openai',
    scope: 'process',
    apply({ provider, endpoint, model, dir }) {
      const models = providerModels(provider, model);
      const exact = model || models[0] || null;
      const q = (s) => JSON.stringify(String(s));
      const extraHeaders = Object.entries(openCodeHeaders(endpoint, `${provider.id}:${dir || ''}`));
      const lines = [
        `default_provider = ${q(provider.id)}`,
        ...(exact ? [`default_model = ${q(exact)}`] : []),
        '',
        '[model_catalog]',
        'refresh_on_start = false',
        '',
        `[providers.${q(provider.id)}]`,
        'type = "openai"',
        `base_url = ${q(endpoint)}`,
        'api_key_env = "SCAFFOLD_PROVIDER_KEY"',
        ...(extraHeaders.length
          ? [`custom_headers = { ${extraHeaders.map(([k, v]) => `${q(k)} = ${q(v)}`).join(', ')} }`]
          : []),
        '',
        ...models.flatMap((m) => [
          `[models.${q(m)}]`,
          `provider = ${q(provider.id)}`,
          `model = ${q(m)}`,
          `max_context_size = ${provider.contexts?.[m] || 262144}`,
          'capabilities = ["image_in", "thinking"]',
          '',
        ]),
      ];
      return {
        env: { KIMI_CODE_HOME: dir, SCAFFOLD_PROVIDER_KEY: provider.apiKey },
        args: [],
        files: [{ name: 'config.toml', content: lines.join('\n') }],
        model: exact ?? null,
      };
    },
  },

  turnError({ sessionId, env = {}, sinceMs = 0 }) {
    const found = findWireFile(sessionId, env);
    if (!found) return null;
    const lines = readWireLines(found.wire);
    if (!lines) return null;
    // Scan backwards so long sessions only JSON.parse the tail lines until the latest turn.ended.
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i]) continue;
      let rec;
      try {
        rec = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (rec?.type !== 'turn.ended') continue;
      if (sinceMs && rec.time && rec.time < sinceMs - 1000) return null;
      if (rec.reason === 'failed' && rec.error?.message) {
        const secret = env.SCAFFOLD_PROVIDER_KEY;
        const msg = String(rec.error.message);
        return secret && String(secret).length > 6 ? msg.split(String(secret)).join('***') : msg;
      }
      return null;
    }
    return null;
  },

  sessionUsage({ sessionId, env = {} }) {
    const found = findWireFile(sessionId, env);
    if (!found) return null;
    const lines = readWireLines(found.wire);
    if (!lines) return null;
    let used = null;
    let compactions = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i]) continue;
      let rec;
      try {
        rec = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if ((rec?.type === 'token_counting.measured' || rec?.type === 'token_counting.turn_recorded') && Number(rec.tokens) > 0) {
        used = Number(rec.tokens);
      } else if (rec?.type === 'compaction.completed' || rec?.type === 'compaction.succeeded' || rec?.type === 'compaction.done') {
        compactions += 1;
      }
    }
    return used ? { used, size: readMaxContextSize(found.home), compactions } : null;
  },

  rules() {
    return RULES_IN_PROMPT;
  },
};
