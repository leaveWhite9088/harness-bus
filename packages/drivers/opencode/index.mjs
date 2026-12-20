import { NO_RULES, RULES_IN_PROMPT, contextWindowOf, defineDriver, maxOutputTokensOf, packageBin, packageDir, providerModels } from '../shared/index.mjs';

const PKG = 'opencode-ai';

function parseOpencodeConfig(env) {
  try {
    const parsed = JSON.parse(env?.OPENCODE_CONFIG_CONTENT || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseOpencodeStatus(stdout, stderr, text = `${stdout}\n${stderr}`) {
  const m = /(\d+)\s+credentials?\b/i.exec(text);
  if (m) {
    const n = Number(m[1]);
    if (n > 0) return { state: 'authenticated', detail: `该 CLI 已配置 ${n} 项凭证` };
    return { state: 'unauthenticated', detail: '该 CLI 报告 0 项凭证（未登录）' };
  }
  return { state: 'unknown', detail: '该 CLI 没有给出可判读的凭证列表' };
}

export default defineDriver('opencode', {
  auth: {
    status: { parse: parseOpencodeStatus },
  },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    const target = packageBin(dir, 'opencode', 'bin/opencode.exe');
    if (/\.(?:m?js|cjs)$/i.test(target)) {
      return { cmd: install.node, args: [target, 'acp'], env: {}, missing };
    }
    return { cmd: target, args: ['acp'], env: {}, missing };
  },

  provider: {
    apply({ provider, endpoint, model, env = {} }) {
      const base = parseOpencodeConfig(env);
      const models = Object.fromEntries(
        providerModels(provider, model).map((m) => {
          const ctx = contextWindowOf(provider, m, 128000);
          const output = maxOutputTokensOf(provider, m, { contextWindow: ctx });
          return [m, { name: m, limit: { context: ctx, output } }];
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
});
