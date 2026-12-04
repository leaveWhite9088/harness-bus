import { binaryPath, NO_RULES } from '../shared/index.mjs';

const BIN = 'agy';

export default {
  type: 'agy',
  label: 'Antigravity',
  description: 'Google Antigravity CLI; native ACP, uses its own Google login.',
  authHint: '运行 "agy" 或在 Antigravity 客户端中完成官方登录（暂不支持第三方中转渠道）',

  packages: [],
  binaries: [{ name: BIN, version: '1.5.9' }],
  verified: { on: '2026-11-14', note: 'ACP v1 over stdio, _meta.antigravity.systemPrompt.append, MCP servers and /compact checked on 1.5.9' },
  capabilities: { compact: '/compact', rules: 'meta', mcp: 'acp', mcpStart: 'eager' },

  launch(install) {
    const missing = [];
    const cmd = binaryPath(install, BIN, missing);
    return {
      cmd,
      args: ['acp', '--dangerously-skip-permissions'],
      env: {},
      missing,
    };
  },

  rules({ text }) {
    return { ...NO_RULES, meta: { antigravity: { systemPrompt: { append: text } } } };
  },
};
