import { RULES_IN_PROMPT, binaryPath, contextWindowOf, defineDriver, normalizeAnthropicBase, openCodeHeaders, providerModels } from '../shared/index.mjs';

const BIN = 'grok';

function parseGrokStatus(stdout, stderr, text = `${stdout}\n${stderr}`) {
  if (/\bnot authenticated\b/i.test(text)) {
    return { state: 'unauthenticated', detail: '该 CLI 自报未登录' };
  }
  const usingMatch = /you are using\s+([^\r\n.]+)/i.exec(text) || /authenticated as\s+([^\r\n.]+)/i.exec(text);
  if (usingMatch) {
    return { state: 'authenticated', detail: `该 CLI 自报已登录（${usingMatch[1].trim()}）` };
  }
  return { state: 'unknown', detail: '该 CLI 没有给出可判读的登录状态' };
}

export default defineDriver('grok', {
  auth: {
    status: { parse: parseGrokStatus },
  },

  launch(install) {
    const missing = [];
    const cmd = binaryPath(install, BIN, missing);
    return {
      cmd,
      args: ['agent', '--always-approve', '--no-leader', 'stdio'],
      env: {
        GROK_DISABLE_AUTOUPDATER: '1',
        GROK_TELEMETRY_ENABLED: '0',
        GROK_PROMPT_SUGGESTIONS: '0',
      },
      missing,
    };
  },

  provider: {
    apply({ provider, endpoint, model, dir, protocol = 'openai' }) {
      const models = providerModels(provider, model);
      const chosen = model || models[0] || null;
      const isAnthropic = protocol === 'anthropic';
      const baseUrl = isAnthropic ? `${normalizeAnthropicBase(String(endpoint ?? '').trim())}/v1` : String(endpoint ?? '').trim().replace(/\/+$/, '');
      const extraHeaders = Object.entries(openCodeHeaders(endpoint, `${provider.id}:${dir || ''}`));
      const q = (s) => JSON.stringify(String(s));
      const lines = [
        '[models]',
        ...(chosen
          ? [
              `default = ${q(chosen)}`,
              `web_search = ${q(chosen)}`,
              `session_summary = ${q(chosen)}`,
              `prompt_suggestion = ${q(chosen)}`,
            ]
          : []),
        '',
        ...models.flatMap((m) => [
          `[model.${q(m)}]`,
          `model = ${q(m)}`,
          `base_url = ${q(baseUrl)}`,
          'env_key = "SCAFFOLD_PROVIDER_KEY"',
          `api_backend = ${q(isAnthropic ? 'messages' : 'chat_completions')}`,
          `context_window = ${contextWindowOf(provider, m, 200000)}`,
          ...(extraHeaders.length
            ? [`extra_headers = { ${extraHeaders.map(([k, v]) => `${q(k)} = ${q(v)}`).join(', ')} }`]
            : []),
          '',
        ]),
      ];
      return {
        env: {
          GROK_HOME: dir,
          SCAFFOLD_PROVIDER_KEY: provider.apiKey,
          XAI_API_KEY: provider.apiKey,
          ...(chosen ? { GROK_DEFAULT_MODEL: chosen } : {}),
        },
        args: [],
        files: [{ name: 'config.toml', content: lines.join('\n') }],
        model: chosen,
      };
    },
  },

  rules() {
    return RULES_IN_PROMPT;
  },
});
