import { NO_RULES, RULES_IN_PROMPT, contextWindowOf, openCodeHeaders, packageDir, providerModels } from '../shared/index.mjs';
import { modelProfileFor } from './catalog.mjs';

const PKG = '@earendil-works/pi-coding-agent';

export default {
  type: 'pi',
  label: 'Pi',
  description: 'A separate pi instance, exposed through an ACP adapter over pi RPC mode.',
  authHint: '运行 "hbus ui" 配置第三方兼容渠道，或在 ~/.pi/agent 中配置凭证',
  auth: {
    login: 'pi auth login <provider>',
    envKeys: [],
    dir: { env: ['PI_CODING_AGENT_DIR'], home: '.pi/agent' },
    credentials: ['auth.json'],
    // pi reads a key per provider from the environment, so no fixed env list can answer "logged in?";
    // asking pi itself for its model list does, and it costs no model call.
    status: { cli: true, args: ['--list-models'], parse: 'models', timeoutMs: 15_000 },
  },

  packages: [{ name: PKG, version: '1.8.0' }],
  verified: { on: '2026-12-07', note: 'rpc mode, rules, /compact and project dispatcher checked on 1.8.0 (earlier 1.5.2)' },
  capabilities: { compact: '/compact', rules: 'env' },

  launch(install, ctx) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    const adapter = ctx?.piAdapterPath;
    if (!adapter) missing.push('pi-adapter');
    return {
      cmd: install.node,
      args: adapter ? [adapter] : [],
      env: { PI_CLI: `${dir}/dist/bundle/cli.js`, PI_NODE_BIN: install.node },
      missing,
    };
  },

  paths(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return { cli: `${dir}/dist/bundle/cli.js`, missing };
  },

  instanceEnv({ sessionsDir }) {
    return { PI_SESSION_DIR: sessionsDir };
  },

  spawnEnv({ cwd }) {
    return cwd ? { AGENTD_BASE_CWD: cwd } : {};
  },

  provider: {
    protocol: 'openai',
    scope: 'process',
    apply({ provider, endpoint, model, dir, env = {} }) {
      const modelIds = providerModels(provider, model);
      const models = modelIds.map((id) => {
        const profile = modelProfileFor(id, env.PI_CLI, provider.id);
        const contextWindow = contextWindowOf(provider, id, profile.contextWindow ?? null);
        const effectiveCtx = contextWindow ?? 128000;
        const maxTokens =
          profile.maxTokens != null
            ? profile.maxTokens > effectiveCtx
              ? Math.max(1000, Math.floor(effectiveCtx / 2))
              : profile.maxTokens
            : undefined;
        return {
          id,
          ...profile,
          ...(contextWindow ? { contextWindow } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        };
      });
      const extraHeaders = openCodeHeaders(endpoint, `${provider.id}:${dir || ''}`);
      const modelsJson = {
        providers: {
          [provider.id]: {
            baseUrl: endpoint,
            api: 'openai-completions',
            apiKey: '$SCAFFOLD_PROVIDER_KEY',
            ...(Object.keys(extraHeaders).length ? { headers: extraHeaders } : {}),
            models,
          },
        },
      };
      const exact = model ? model : null;
      const settings = { defaultProvider: provider.id, ...(exact ? { defaultModel: exact } : {}) };
      return {
        env: { PI_CODING_AGENT_DIR: dir, SCAFFOLD_PROVIDER_KEY: provider.apiKey },
        args: [],
        files: [
          { name: 'models.json', content: JSON.stringify(modelsJson, null, 2) },
          { name: 'settings.json', content: JSON.stringify(settings, null, 2) },
        ],
        model: exact ? `${provider.id}/${exact}` : null,
      };
    },
  },

  rules({ file }) {
    return file ? { ...NO_RULES, env: { AGENTD_APPEND_SYSTEM_PROMPT_FILE: file } } : RULES_IN_PROMPT;
  },
};
