import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NO_RULES, packageDir } from '../shared/index.mjs';

const PKG = '@agentclientprotocol/codex-acp';
const FULL_ACCESS_MODE = 'agent-full-access';
const OFFICIAL_OPENAI_RE = /^https?:\/\/api\.openai\.com(?:\/|$)/i;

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

function readCodexEndpointInfo(opts = {}) {
  const file = opts.file || join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
  if (!existsSync(file)) return { mode: 'official' };
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    let section = '';
    const root = {};
    const providerUrls = {};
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
        const pm = /^model_providers\.(.+)$/.exec(section);
        if (pm && key === 'base_url') {
          providerUrls[unquoteToml(pm[1])] = val;
        }
      }
    }
    const activeProvider = root.model_provider || null;
    const baseUrl = (activeProvider ? providerUrls[activeProvider] : null) || root.openai_base_url || null;
    const model = root.model || null;
    const isCustomProvider = Boolean(activeProvider && !/^(?:openai|chatgpt)$/i.test(activeProvider));
    const isCustomUrl = Boolean(baseUrl && !OFFICIAL_OPENAI_RE.test(baseUrl));
    if (!isCustomProvider && !isCustomUrl) return { mode: 'official' };
    return { mode: 'custom', ...(baseUrl ? { baseUrl } : {}), ...(model ? { models: { default: model } } : {}) };
  } catch {
    return { mode: 'official' };
  }
}

function resolvePlaywrightBrowsersPath(env = process.env) {
  const explicit = String(env.PLAYWRIGHT_BROWSERS_PATH ?? '').trim();
  if (explicit) return explicit;
  const candidate =
    process.platform === 'win32'
      ? join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ms-playwright')
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
        : join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright');
  return existsSync(candidate) ? candidate : null;
}

function headlessModeOf(env = process.env) {
  return String(env.INITIAL_AGENT_MODE ?? '').trim() || FULL_ACCESS_MODE;
}

function baseCodexConfig(env = process.env) {
  const mode = headlessModeOf(env);
  const pwPath = resolvePlaywrightBrowsersPath(env);
  return {
    ...(mode === FULL_ACCESS_MODE
      ? { sandbox_mode: 'danger-full-access', approval_policy: 'never', approvals_reviewer: 'user' }
      : {}),
    // Keep Playwright browser cache visible even when ~/.codex/config.toml sets shell_environment_policy.inherit = "core".
    ...(pwPath ? { 'shell_environment_policy.set.PLAYWRIGHT_BROWSERS_PATH': pwPath } : {}),
  };
}

function parsePriorCodexConfig(env) {
  if (!env?.CODEX_CONFIG) return null;
  try {
    const parsed = JSON.parse(env.CODEX_CONFIG);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export default {
  type: 'codex',
  label: 'Codex',
  description: 'OpenAI Codex through the ACP adapter. Uses the ChatGPT login of the Codex app.',
  authHint: '运行 "codex login" 完成登录，或运行 "hbus ui" 配置第三方兼容渠道',

  packages: [{ name: PKG, version: '2.13.0' }],
  verified: { on: '2026-12-07', note: 'rules, MCP servers, /compact, CODEX_CONFIG and full-access headless mode checked on 2.13.0 (earlier 2.12.1)' },
  capabilities: { compact: '/compact', rules: 'meta' },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    const mode = headlessModeOf();
    const pwPath = resolvePlaywrightBrowsersPath();
    const prior = parsePriorCodexConfig(process.env) ?? {};
    const config = { ...prior, ...baseCodexConfig() };
    return {
      cmd: install.node,
      args: [`${dir}/dist/index.js`],
      // Align with headless agy/dsh: disable workspace-write sandbox & Guardian Review; workspace bounds stay in agentd.
      env: {
        INITIAL_AGENT_MODE: mode,
        ...(pwPath ? { PLAYWRIGHT_BROWSERS_PATH: pwPath } : {}),
        ...(Object.keys(config).length ? { CODEX_CONFIG: JSON.stringify(config) } : {}),
      },
      missing,
    };
  },

  spawnEnv({ model } = {}) {
    if (!model) return {};
    const prior = parsePriorCodexConfig(process.env) ?? {};
    return { CODEX_CONFIG: JSON.stringify({ ...prior, ...baseCodexConfig(), model }) };
  },

  endpointInfo: readCodexEndpointInfo,

  provider: {
    protocol: 'openai',
    scope: 'process',
    apply({ provider, endpoint, model, env = {} }) {
      const ctx = model ? Number(provider.contexts?.[model]) : NaN;
      const prior = parsePriorCodexConfig(env) ?? {};
      const base = { ...prior, ...baseCodexConfig(env) };
      const config = {
        ...base,
        ...(model ? { model } : {}),
        ...(Number.isFinite(ctx) && ctx >= 1000 ? { model_context_window: Math.round(ctx) } : {}),
        model_providers: {
          ...(prior.model_providers && typeof prior.model_providers === 'object' ? prior.model_providers : {}),
          [provider.id]: { name: provider.id, base_url: endpoint, env_key: 'SCAFFOLD_PROVIDER_KEY', wire_api: 'responses' },
        },
      };
      return { env: { MODEL_PROVIDER: provider.id, SCAFFOLD_PROVIDER_KEY: provider.apiKey, CODEX_CONFIG: JSON.stringify(config) }, args: [], files: [], model: null };
    },
  },

  rules({ text }) {
    return { ...NO_RULES, meta: { jetbrains: { air: { customInstructions: text } } } };
  },
};
