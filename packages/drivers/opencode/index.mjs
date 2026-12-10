import { NO_RULES, RULES_IN_PROMPT, contextWindowOf, packageBin, packageDir, providerModels } from '../shared/index.mjs';

const PKG = 'opencode-ai';

function parseOpencodeConfig(env) {
  try { return JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}'); } catch { return {}; }
}

export default {
  type: 'opencode',
  label: 'OpenCode',
  description: 'OpenCode. Speaks ACP natively; many providers.',
  authHint: '运行 "opencode" 完成模型登录授权，或运行 "hbus ui" 配置第三方兼容渠道',
  auth: {
    login: 'opencode auth login',
    envKeys: [],
    dir: { env: ['XDG_DATA_HOME'], home: '.local/share/opencode', subdir: 'opencode' },
    credentials: ['auth.json'],
    status: { pkg: PKG, bin: 'opencode', fallback: 'bin/opencode.exe', args: ['auth', 'list'], parse: 'opencode', timeoutMs: 10_000 },
    deviceLogin: {
      pkg: PKG,
      bin: 'opencode',
      fallback: 'bin/opencode.exe',
      args: ['auth', 'login'],
      env: { NO_BROWSER: '1' },
      requiresCode: true,
      providerFlag: '-p',
      methodFlag: '-m',
      presets: {
        openai: { provider: 'openai', method: 'ChatGPT Pro/Plus (headless)' },
      },
      defaultPreset: 'openai',
    },
  },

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
      const base = parseOpencodeConfig(env);
      const models = Object.fromEntries(
        providerModels(provider, model).map((m) => {
          const roundedCtx = contextWindowOf(provider, m, null);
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
    const base = parseOpencodeConfig(env);
    const instructions = [...(Array.isArray(base.instructions) ? base.instructions : []), file];
    return { ...NO_RULES, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base, instructions }) } };
  },
};
