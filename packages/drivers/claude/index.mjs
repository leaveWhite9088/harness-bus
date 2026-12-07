import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NO_RULES, normalizeAnthropicBase, packageBin, packageDir } from '../shared/index.mjs';

const ADAPTER = '@agentclientprotocol/claude-agent-acp';
const CLI = '@anthropic-ai/claude-code';

function settingsEnv() {
  try {
    const file = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
    const env = JSON.parse(readFileSync(file, 'utf8'))?.env ?? {};
    return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)]));
  } catch {
    return {};
  }
}

function readEndpointInfo() {
  const env = settingsEnv();
  const baseUrl = String(env.ANTHROPIC_BASE_URL ?? '').trim() || null;
  const models = {};
  const map = [
    ['default', env.ANTHROPIC_MODEL],
    ['opus', env.ANTHROPIC_DEFAULT_OPUS_MODEL],
    ['sonnet', env.ANTHROPIC_DEFAULT_SONNET_MODEL],
    ['haiku', env.ANTHROPIC_DEFAULT_HAIKU_MODEL],
  ];
  for (const [alias, target] of map) {
    const clean = String(target ?? '').trim();
    if (clean) models[alias] = clean;
  }
  const hasModels = Object.keys(models).length > 0;
  if (!baseUrl && !hasModels) return { mode: 'official' };
  return { mode: 'custom', ...(baseUrl ? { baseUrl } : {}), ...(hasModels ? { models } : {}) };
}

export default {
  type: 'claude',
  label: 'Claude Code',
  description: 'Claude Code through the ACP adapter. Uses the endpoint and login configured in ~/.claude/settings.json.',
  authHint: '运行 "claude" 完成官方登录，或运行 "hbus ui" 配置第三方兼容渠道',

  packages: [
    { name: ADAPTER, version: '0.115.0' },
    { name: CLI, version: '2.1.337' },
  ],
  verified: { on: '2026-12-07', note: 'rules, MCP servers and /compact checked on adapter 0.115.0 with Claude Code 2.1.337 (earlier 0.108.0 + 2.1.327)' },
  capabilities: { compact: '/compact', rules: 'meta' },

  launch(install) {
    const missing = [];
    const adapter = packageDir(install, ADAPTER, missing);
    const cli = packageDir(install, CLI, missing);
    return {
      cmd: install.node,
      args: [`${adapter}/dist/index.js`],
      env: { CLAUDE_CODE_EXECUTABLE: packageBin(cli, 'claude', 'bin/claude.exe') },
      missing,
    };
  },

  envFn: settingsEnv,

  endpointInfo: readEndpointInfo,

  provider: {
    protocol: 'anthropic',
    scope: 'process',
    apply({ provider, endpoint, model, dir }) {
      const env = {
        ...(dir ? { CLAUDE_CONFIG_DIR: dir } : {}),
        ANTHROPIC_BASE_URL: normalizeAnthropicBase(endpoint),
        ANTHROPIC_AUTH_TOKEN: provider.apiKey,
        ANTHROPIC_API_KEY: null,
        ANTHROPIC_MODEL: model || null,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model || null,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model || null,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model || null,
      };
      return { env, args: [], files: dir ? [{ name: 'settings.json', content: '{}\n' }] : [], model: null };
    },
  },

  rules({ text }) {
    return { ...NO_RULES, meta: { systemPrompt: { append: text } } };
  },
};
