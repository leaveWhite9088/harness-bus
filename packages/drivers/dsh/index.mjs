import { RULES_IN_PROMPT, packageDir } from '../shared/index.mjs';

const PKG = '@deepseek-ai/dsh';

const REASONING_EFFORTS = ['            reasoningEfforts:', '              off:', '              low: low', '              medium: medium', '              high: high', '              max: max'];

function dshCompatLinesFor(model) {
  const s = String(model ?? '');
  const lines = ['            compat:', '              supportsDeveloperRole: false'];
  if (/deepseek/i.test(s)) {
    lines.push('              maxTokensField: max_tokens');
    lines.push('              thinkingFormat: deepseek');
    lines.push('              requiresReasoningContentOnAssistantMessages: true');
  } else if (/(?:^|[/_:-])glm[-_.\d]|zai|zhipu/i.test(s)) {
    lines.push('              maxTokensField: max_tokens');
    lines.push('              thinkingFormat: zai');
    lines.push('              supportsReasoningEffort: true');
  } else if (/qwen|qwq/i.test(s)) {
    lines.push('              maxTokensField: max_tokens');
    lines.push('              thinkingFormat: qwen');
  }
  return lines;
}

export default {
  type: 'dsh',
  label: 'DeepSeek Harness',
  description: 'DeepSeek Harness agent. Fast startup and short answers.',
  authHint: '运行 "dsh" 完成登录授权，或运行 "hbus ui" 配置第三方兼容渠道',
  auth: {
    login: 'dsh',
    envKeys: ['DEEPSEEK_API_KEY'],
    dir: { env: ['DSH_HOME'], home: '.dsh' },
    credentials: ['.credentials.yaml'],
  },

  packages: [{ name: PKG, version: '0.2.2-rc.5' }],
  verified: { on: '2026-12-07', note: 'rules and ACP runtime checked on 0.2.2-rc.5 (earlier 0.2.2-rc.1)' },
  capabilities: { compact: null, rules: 'prompt' },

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
    protocol: 'openai',
    scope: 'process',
    apply({ provider, endpoint, model, dir }) {
      const models = [...new Set([...(provider.models?.length ? provider.models : []), ...(model ? [model] : [])].filter(Boolean))];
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
          const ctx = Number(provider.contexts?.[m]) >= 1000 ? Math.round(Number(provider.contexts[m])) : 200000;
          return [`          - id: ${JSON.stringify(m)}`, `            name: ${JSON.stringify(m)}`, `            contextWindow: ${ctx}`, ...dshCompatLinesFor(m), ...REASONING_EFFORTS];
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

  rules() {
    return RULES_IN_PROMPT;
  },
};
