import { RULES_IN_PROMPT, contextWindowOf, defineDriver, maxOutputTokensOf, openaiCompatFor, packageDir, providerModels } from '../shared/index.mjs';

const PKG = '@deepseek-ai/dsh';

const REASONING_EFFORTS = ['            reasoningEfforts:', '              off:', '              low: low', '              medium: medium', '              high: high', '              max: max'];

const dshCompatLinesFor = (model) => [
  '            compat:',
  ...Object.entries(openaiCompatFor(model)).map(([k, v]) => `              ${k}: ${v}`),
];

export default defineDriver('dsh', {
  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return {
      cmd: install.node,
      args: [`${dir}/lib/bin.js`, '--profile', 'acp'],
      // Headless executors enforce directory boundaries in agentd (`projects.resolveInside`); dsh's default
      // `workspace-write` spawns a Windows Low-Integrity AppContainer that blocks piped stdio and Python tempfile dirs.
      env: { DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE || 'danger-full-access' },
      missing,
    };
  },

  provider: {
    apply({ provider, endpoint, model, dir }) {
      const models = providerModels(provider, model);
      const yaml = [
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        `      ${JSON.stringify(String(provider.id))}:`,
        `        displayName: ${JSON.stringify(String(provider.id))}`,
        '        apiKeyEnv: SCAFFOLD_PROVIDER_KEY',
        '        api: openai-completions',
        `        baseURL: ${JSON.stringify(endpoint)}`,
        '        compat:',
        '          supportsDeveloperRole: false',
        '        models:',
        ...models.flatMap((m) => {
          const ctx = contextWindowOf(provider, m, 200000);
          const maxTokens = maxOutputTokensOf(provider, m, { contextWindow: ctx });
          return [
            `          - id: ${JSON.stringify(m)}`,
            `            name: ${JSON.stringify(m)}`,
            `            contextWindow: ${ctx}`,
            `            maxTokens: ${maxTokens}`,
            ...dshCompatLinesFor(m),
            ...REASONING_EFFORTS,
          ];
        }),
        '',
      ].join('\n');
      return {
        env: { SCAFFOLD_PROVIDER_KEY: provider.apiKey },
        args: ['--patch', `${dir}/dsh-patch.yml`],
        files: [{ name: 'dsh-patch.yml', content: yaml }],
        model: model ? JSON.stringify([provider.id, model]) : null,
      };
    },
  },

  // dsh encodes custom provider models as JSON 2-tuples `["providerId","modelId"]`.
  formatModelLabel(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    if (s.startsWith('[') && s.endsWith(']')) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[1] === 'string' && parsed[1].trim()) {
          return parsed[1].trim();
        }
      } catch {}
    }
    return s;
  },

  rules() {
    return RULES_IN_PROMPT;
  },
});
