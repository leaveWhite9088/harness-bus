import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NO_RULES, packageDir } from '../shared/index.mjs';

const PKG = '@agentclientprotocol/codex-acp';
const FULL_ACCESS_MODE = 'agent-full-access';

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

  packages: [{ name: PKG, version: '2.12.1' }],
  verified: { on: '2026-12-01', note: 'rules, MCP servers, /compact, CODEX_CONFIG and full-access headless mode checked on 2.12.1 (codex 0.172.0)' },
  capabilities: { compact: '/compact', rules: 'meta', mcp: 'acp', mcpStart: 'eager' },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    const mode = headlessModeOf();
    const pwPath = resolvePlaywrightBrowsersPath();
    const config = baseCodexConfig();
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
    return { CODEX_CONFIG: JSON.stringify({ ...baseCodexConfig(), model }) };
  },

  provider: {
    protocol: 'openai',
    scope: 'process',
    apply({ provider, endpoint, model, env = {} }) {
      const ctx = model ? Number(provider.contexts?.[model]) : NaN;
      const base = parsePriorCodexConfig(env) ?? baseCodexConfig();
      const config = {
        ...base,
        ...(model ? { model } : {}),
        ...(Number.isFinite(ctx) && ctx >= 1000 ? { model_context_window: Math.round(ctx) } : {}),
        model_providers: { [provider.id]: { name: provider.id, base_url: endpoint, env_key: 'SCAFFOLD_PROVIDER_KEY', wire_api: 'responses' } },
      };
      return { env: { MODEL_PROVIDER: provider.id, SCAFFOLD_PROVIDER_KEY: provider.apiKey, CODEX_CONFIG: JSON.stringify(config) }, args: [], files: [], model: null };
    },
  },

  rules({ text }) {
    return { ...NO_RULES, meta: { jetbrains: { air: { customInstructions: text } } } };
  },
};
