import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { exe, NO_RULES, packageDir } from '../shared/index.mjs';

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

export default {
  type: 'claude',
  label: 'Claude Code',
  description: 'Claude Code through the ACP adapter. Uses the endpoint and login configured in ~/.claude/settings.json.',

  packages: [
    { name: ADAPTER, version: '0.108.0' },
    { name: CLI, version: '2.1.327' },
  ],
  verified: { on: '2026-11-18', note: 'rules, MCP servers and /compact checked on adapter 0.108.0 with Claude Code 2.1.327 (earlier 0.94.0 + 2.1.295)' },
  capabilities: { compact: '/compact', rules: 'meta', mcp: 'acp', mcpStart: 'eager' },

  launch(install) {
    const missing = [];
    const adapter = packageDir(install, ADAPTER, missing);
    const cli = packageDir(install, CLI, missing);
    return {
      cmd: install.node,
      args: [`${adapter}/dist/index.js`],
      env: { CLAUDE_CODE_EXECUTABLE: `${cli}/bin/${exe('claude')}` },
      missing,
    };
  },

  envFn: settingsEnv,

  provider: {
    protocol: 'anthropic',
    scope: 'process',
    apply({ provider, endpoint, model }) {
      const env = { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: provider.apiKey };
      if (model) {
        for (const k of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL']) env[k] = model;
      }
      return { env, args: [], files: [], model: null };
    },
  },

  rules({ text }) {
    return { ...NO_RULES, meta: { systemPrompt: { append: text } } };
  },
};
