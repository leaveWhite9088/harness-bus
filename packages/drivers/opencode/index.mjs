import { NO_RULES, RULES_IN_PROMPT, packageBin, packageDir } from '../shared/index.mjs';

const PKG = 'opencode-ai';

export default {
  type: 'opencode',
  label: 'OpenCode',
  description: 'OpenCode. Speaks ACP natively; many providers.',
  authHint: '运行 "opencode" 完成模型登录授权，或运行 "hbus ui" 配置第三方兼容渠道',

  packages: [{ name: PKG, version: '1.19.6' }],
  verified: { on: '2026-11-18', note: 'rules, MCP servers and /compact checked on 1.19.6 (earlier 1.19.1)' },
  capabilities: { compact: '/compact', rules: 'env' },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return { cmd: packageBin(dir, 'opencode', 'bin/opencode.exe'), args: ['acp'], env: {}, missing };
  },

  provider: {
    protocol: 'openai',
    scope: 'process',
    apply({ provider, endpoint, model, env = {} }) {
      let base = {};
      try {
        base = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}');
      } catch {
      }
      const modelIds = [...new Set([...(provider.models?.length ? provider.models : []), ...(model ? [model] : [])].filter(Boolean))];
      const models = Object.fromEntries(
        modelIds.map((m) => {
          const ctx = Number(provider.contexts?.[m]);
          const roundedCtx = Number.isFinite(ctx) && ctx >= 1000 ? Math.round(ctx) : null;
          const limit = roundedCtx ? { limit: { context: roundedCtx, output: Math.min(65536, Math.floor(roundedCtx / 2)) } } : {};
          return [m, { name: m, ...limit }];
        }),
      );
      const config = {
        ...base,
        ...(model ? { model: `${provider.id}/${model}` } : {}),
        provider: { ...(base.provider ?? {}), [provider.id]: { npm: '@ai-sdk/openai-compatible', name: provider.id, options: { baseURL: endpoint, apiKey: provider.apiKey }, models } },
      };
      return { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }, args: [], files: [], model: null };
    },
  },

  rules({ file, env = {} }) {
    if (!file) return RULES_IN_PROMPT;
    let base = {};
    try {
      base = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}');
    } catch {
    }
    const instructions = [...(Array.isArray(base.instructions) ? base.instructions : []), file];
    return { ...NO_RULES, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base, instructions }) } };
  },
};
