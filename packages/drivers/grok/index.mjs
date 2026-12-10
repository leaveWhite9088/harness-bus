import { binaryPath, contextWindowOf, normalizeAnthropicBase, openCodeHeaders, providerModels, RULES_IN_PROMPT } from '../shared/index.mjs';

const BIN = 'grok';

export default {
  type: 'grok',
  label: 'Grok Build',
  description: 'xAI Grok Build CLI; native ACP, supports custom OpenAI and Anthropic providers.',
  authHint: '运行 "grok login" 登录、设置 XAI_API_KEY，或运行 "hbus ui" 配置第三方兼容渠道',
  auth: {
    login: 'grok login',
    envKeys: ['XAI_API_KEY', 'GROK_CODE_XAI_API_KEY'],
    dir: { env: ['GROK_HOME'], home: '.grok' },
    credentials: ['auth.json', 'credentials.json'],
    status: { bin: 'grok', args: ['models'], parse: 'grok', timeoutMs: 8_000 },
    deviceLogin: {
      bin: 'grok',
      args: ['login', '--device-auth'],
      env: { NO_BROWSER: '1', GROK_DISABLE_AUTOUPDATER: '1' },
      requiresCode: true,
    },
  },

  packages: [],
  binaries: [{ name: BIN, version: '1.0.50' }],
  install: { note: '按 xAI Grok Build 官方安装指引获取独立二进制（可用 GROK_BIN 指定路径）' },
  verified: {
    on: '2026-12-04',
    note: 'ACP v1 over stdio, --always-approve, --no-leader, /compact, MCP servers, session/resume and GROK_HOME custom provider checked on 1.0.50',
  },
  capabilities: { compact: '/compact', rules: 'prompt' },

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
    protocol: 'openai',
    protocols: ['openai', 'anthropic'],
    scope: 'process',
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
};
