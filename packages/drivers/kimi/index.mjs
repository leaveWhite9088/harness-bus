import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openCodeHeaders, RULES_IN_PROMPT, packageDir } from '../shared/index.mjs';

const PKG = '@moonshot-ai/kimi-code';
const OFFICIAL_KIMI_RE = /^https?:\/\/(?:api\.moonshot\.(?:cn|ai)|api\.kimi\.com)(?:\/|$)/i;

function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) i += 1;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteToml(raw) {
  const s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function readKimiEndpointInfo(opts = {}) {
  const file = opts.file || join(process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code'), 'config.toml');
  if (!existsSync(file)) return { mode: 'official' };
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    let section = '';
    const root = {};
    const providerUrls = {};
    const modelMeta = {};
    for (const rawLine of lines) {
      const line = stripTomlComment(rawLine).trim();
      if (!line) continue;
      const sec = /^\[([^\]]+)\]$/.exec(line);
      if (sec) {
        section = sec[1].trim();
        continue;
      }
      const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
      if (!kv) continue;
      const key = kv[1];
      const val = unquoteToml(kv[2]);
      if (!section) {
        root[key] = val;
      } else {
        const pm = /^providers\.(.+)$/.exec(section);
        if (pm && key === 'base_url') {
          providerUrls[unquoteToml(pm[1])] = val;
        }
        const mm = /^models\.(.+)$/.exec(section);
        if (mm && (key === 'provider' || key === 'model')) {
          const mid = unquoteToml(mm[1]);
          modelMeta[mid] = { ...(modelMeta[mid] ?? {}), [key]: val };
        }
      }
    }
    const defaultModel = root.default_model || null;
    const activeProvider = root.default_provider || (defaultModel ? modelMeta[defaultModel]?.provider : null) || null;
    const baseUrl = activeProvider ? (providerUrls[activeProvider] || null) : null;
    if (!baseUrl || OFFICIAL_KIMI_RE.test(baseUrl)) return { mode: 'official' };
    const resolvedModel = (defaultModel && modelMeta[defaultModel]?.model) || defaultModel;
    return { mode: 'custom', baseUrl, ...(resolvedModel ? { models: { default: resolvedModel } } : {}) };
  } catch {
    return { mode: 'official' };
  }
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
  } catch {
    return null;
  }
  return null;
}

function readMaxContextSize(home) {
  try {
    const cfg = join(home, 'config.toml');
    if (!existsSync(cfg)) return 262144;
    const lines = readFileSync(cfg, 'utf8').split(/\r?\n/);
    let section = '';
    let defaultModel = null;
    let topMax = null;
    let firstModelMax = null;
    const modelMaxBySection = {};
    const sectionModelId = {};
    const parseSize = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 1000 ? n : null;
    };
    for (const rawLine of lines) {
      const line = stripTomlComment(rawLine).trim();
      if (!line) continue;
      const sec = /^\[([^\]]+)\]$/.exec(line);
      if (sec) {
        section = sec[1].trim();
        continue;
      }
      const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
      if (!kv) continue;
      const key = kv[1];
      const val = unquoteToml(kv[2]);
      if (!section) {
        if (key === 'default_model' && val) defaultModel = val;
        if (key === 'max_context_size') {
          const n = parseSize(val);
          if (n !== null) topMax = n;
        }
      } else {
        const mm = /^models\.(.+)$/.exec(section);
        if (mm) {
          const secKey = unquoteToml(mm[1]);
          if (key === 'model' && val) sectionModelId[secKey] = val;
          if (key === 'max_context_size') {
            const n = parseSize(val);
            if (n !== null) {
              modelMaxBySection[secKey] = n;
              if (firstModelMax === null) firstModelMax = n;
            }
          }
        }
      }
    }
    if (defaultModel) {
      if (modelMaxBySection[defaultModel] != null) return modelMaxBySection[defaultModel];
      for (const [secKey, modelId] of Object.entries(sectionModelId)) {
        if (modelId === defaultModel && modelMaxBySection[secKey] != null) return modelMaxBySection[secKey];
      }
    }
    return topMax ?? firstModelMax ?? 262144;
  } catch {
    return 262144;
  }
}

export default {
  type: 'kimi',
  label: 'Kimi Code',
  description: 'Moonshot AI coding agent; native ACP.',
  authHint: '运行 "kimi" 登录 Kimi 账号，或运行 "hbus ui" 配置第三方兼容渠道',

  packages: [{ name: PKG, version: '2.9.0' }],
  verified: { on: '2026-12-07', note: 'ACP v1 over stdio, rules in first prompt, MCP servers, /compact and custom provider checked on 2.9.0 (earlier 2.6.3)' },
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
      const models = [...new Set([...(provider.models?.length ? provider.models : []), ...(model ? [model] : [])].filter(Boolean))];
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
    try {
      const lines = readFileSync(found.wire, 'utf8').trim().split('\n');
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
    } catch {
      return null;
    }
    return null;
  },

  sessionUsage({ sessionId, env = {} }) {
    const found = findWireFile(sessionId, env);
    if (!found) return null;
    try {
      const lines = readFileSync(found.wire, 'utf8').trim().split('\n');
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
      if (!used) return null;
      return { used, size: readMaxContextSize(found.home), compactions };
    } catch {
      return null;
    }
  },

  rules() {
    return RULES_IN_PROMPT;
  },
};
