import { NO_RULES, RULES_IN_PROMPT, contextWindowOf, defineDriver, maxOutputTokensOf, packageDir, providerModels } from '../shared/index.mjs';

const PKG = '@tencent-ai/codebuddy-code';

function buildModelsJson({ id, endpoint, models, contexts, maxOutputs }) {
  const base = String(endpoint ?? '').trim().replace(/\/+$/, '');
  const url = `${base}/chat/completions`;
  const entries = models.map((m) => {
    const ctx = contextWindowOf({ contexts }, m, 200000);
    const maxOut = maxOutputTokensOf({ maxOutputs }, m, { contextWindow: ctx });
    return {
      id: m,
      name: m,
      vendor: id,
      url,
      apiKey: '${SCAFFOLD_PROVIDER_KEY}',
      maxInputTokens: ctx,
      maxOutputTokens: maxOut,
      supportsToolCall: true,
      supportsReasoning: true,
    };
  });
  return `${JSON.stringify({ models: entries, availableModels: models }, null, 2)}\n`;
}

export default defineDriver('codebuddy', {
  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return {
      cmd: install.node,
      args: [`${dir}/bin/codebuddy`, '--acp', '--permission-mode', 'bypassPermissions'],
      env: { DISABLE_AUTOUPDATER: '1' },
      missing,
    };
  },

  provider: {
    apply({ provider, endpoint, model, dir }) {
      const models = providerModels(provider, model);
      const chosen = model || models[0] || null;
      const content = buildModelsJson({
        id: provider.id,
        endpoint,
        models,
        contexts: provider.contexts ?? {},
        maxOutputs: provider.maxOutputs ?? {},
      });
      return {
        env: {
          CODEBUDDY_CONFIG_DIR: dir,
          CODEBUDDY_API_KEY: provider.apiKey,
          SCAFFOLD_PROVIDER_KEY: provider.apiKey,
        },
        args: [],
        files: [{ name: 'models.json', content }],
        model: chosen ? `custom-local:${chosen}` : null,
      };
    },
  },

  rules({ text }) {
    return text ? { ...NO_RULES, args: ['--append-system-prompt', text] } : RULES_IN_PROMPT;
  },
});
