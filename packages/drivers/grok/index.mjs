import { binaryPath, openCodeHeaders, RULES_IN_PROMPT } from '../shared/index.mjs';

const BIN = 'grok';

function normalizeAnthropicBaseUrl(endpoint) {
  const clean = String(endpoint ?? '').trim().replace(/\/+$/, '');
  return /\/v1$/i.test(clean) ? clean : `${clean}/v1`;
}

export default {
  type: 'grok',
  label: 'Grok Build',
  description: 'xAI Grok Build CLI; native ACP, supports custom OpenAI and Anthropic providers.',
  authHint: '运行 "grok login" 登录、设置 XAI_API_KEY，或运行 "hbus ui" 配置第三方兼容渠道',

  packages: [],
  binaries: [{ name: BIN, version: '1.0.50' }],
  verified: {
    on: '2026-12-04',
    note: 'ACP v1 over stdio, --always-approve, --no-leader, /compact, MCP servers, session/resume and GROK_HOME custom provider checked on 1.0.50',
  },
  capabilities: { compact: '/compact', rules: 'prompt', mcp: 'acp', mcpStart: 'eager' },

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
        GROK_CLAUDE_MCPS_ENABLED: '0',
        GROK_CURSOR_MCPS_ENABLED: '0',
      },
      missing,
    };
  },

  provider: {
    protocol: 'openai',
    protocols: ['openai', 'anthropic'],
    scope: 'process',
    apply({ provider, endpoint, model, dir, protocol = 'openai' }) {
      const models = [...new Set([...(provider.models?.length ? provider.models : []), ...(model ? [model] : [])].filter(Boolean))];
      const chosen = model || models[0] || null;
      const isAnthropic = protocol === 'anthropic';
      const baseUrl = isAnthropic ? normalizeAnthropicBaseUrl(endpoint) : String(endpoint ?? '').trim().replace(/\/+$/, '');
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
        ...models.flatMap((m) => {
          const ctx = Number(provider.contexts?.[m]);
          return [
            `[model.${q(m)}]`,
            `model = ${q(m)}`,
            `base_url = ${q(baseUrl)}`,
            'env_key = "SCAFFOLD_PROVIDER_KEY"',
            `api_backend = ${q(isAnthropic ? 'messages' : 'chat_completions')}`,
            `context_window = ${Number.isFinite(ctx) && ctx >= 1000 ? Math.round(ctx) : 200000}`,
            ...(extraHeaders.length
              ? [`extra_headers = { ${extraHeaders.map(([k, v]) => `${q(k)} = ${q(v)}`).join(', ')} }`]
              : []),
            '',
          ];
        }),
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
