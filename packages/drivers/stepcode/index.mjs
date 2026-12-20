import { homedir } from 'node:os';
import { join } from 'node:path';
import { RULES_IN_PROMPT, binaryPath, contextWindowOf, defineDriver, maxOutputTokensOf, normalizeAnthropicBase, openaiCompatFor, openCodeHeaders, parseToml, providerModels, readJsonSafe, resolveDirSpec } from '../shared/index.mjs';

const BIN = 'step';
const OFFICIAL_STEP_RE = /^https?:\/\/api\.stepfun\.(?:com|ai)(?:\/|$)/i;

function readStepEndpointInfo(opts = {}) {
  const env = opts.env ?? process.env;
  const envBase = String(env.STEP_BASE_URL ?? '').trim();
  const root = opts.root || resolveDirSpec(driver.auth.dir, env, homedir());
  const cfgFile = opts.file || join(root, 'config.toml');
  const modelsFile = opts.modelsFile || join(root, 'models.json');

  let defaultProvider = String(env.STEP_PROVIDER ?? '').trim() || null;
  let defaultModel = String(env.STEP_MODEL ?? '').trim() || null;
  if (!defaultProvider && defaultModel && defaultModel.includes('/')) {
    defaultProvider = defaultModel.slice(0, defaultModel.indexOf('/')).trim() || null;
  }

  const parsedToml = parseToml(cfgFile);
  if (parsedToml) {
    if (!defaultProvider && parsedToml.root.defaultProvider) defaultProvider = parsedToml.root.defaultProvider;
    if (!defaultModel && parsedToml.root.defaultModel) defaultModel = parsedToml.root.defaultModel;
  }

  const url = defaultProvider ? readJsonSafe(modelsFile)?.providers?.[defaultProvider]?.baseUrl : null;
  const providerBase = typeof url === 'string' && url.trim() ? url.trim() : null;
  const baseUrl = providerBase || envBase || null;
  const isCustomProvider = Boolean(defaultProvider && !/^step$/i.test(defaultProvider));
  const isCustomUrl = Boolean(baseUrl && !OFFICIAL_STEP_RE.test(baseUrl));
  if (!isCustomProvider && !isCustomUrl) return { mode: 'official' };
  const prefix = defaultProvider ? `${defaultProvider}/` : '';
  const modelName = defaultModel && prefix && defaultModel.startsWith(prefix) ? defaultModel.slice(prefix.length) : defaultModel;
  return {
    mode: 'custom',
    ...(baseUrl ? { baseUrl } : {}),
    ...(modelName ? { models: { default: modelName } } : {}),
  };
}

const driver = defineDriver('stepcode', {
  launch(install, ctx) {
    const missing = [];
    const bin = binaryPath(install, BIN, missing);
    const adapter = ctx?.piAdapterPath;
    if (!adapter) missing.push('pi-adapter');
    return {
      cmd: install.node,
      args: adapter ? [adapter] : [],
      env: {
        PI_RPC_BIN: bin,
        PI_RPC_ARGS: JSON.stringify([
          '--include-live-events',
          '--approval-mode',
          'auto',
          '--non-interactive-approval',
          'allow',
          '--no-approve',
          '--no-update-check',
        ]),
        PI_RPC_AUTO_APPROVE_UI: '1',
        PI_ADAPTER_NAME: 'stepcode',
        PI_ADAPTER_TITLE: 'Step Code (RPC adapter)',
        STEP_PERMISSION_PRESET: 'full-access',
        STEPCODE_DISABLE_TELEMETRY: '1',
        STEPCODE_DISABLE_UPDATE_CHECK: '1',
        STEP_DISABLE_CRON: '1',
        STEP_DISABLE_SCHEDULE: '1',
      },
      missing,
    };
  },

  instanceEnv({ sessionsDir }) {
    return { PI_SESSION_DIR: sessionsDir, STEP_CODING_AGENT_SESSION_DIR: sessionsDir };
  },

  spawnEnv({ cwd }) {
    return cwd ? { AGENTD_BASE_CWD: cwd } : {};
  },

  endpointInfo: readStepEndpointInfo,

  provider: {
    apply({ provider, endpoint, model, dir, protocol = 'openai' }) {
      const modelIds = providerModels(provider, model);
      const chosen = model || modelIds[0] || null;
      const isAnthropic = protocol === 'anthropic';
      const baseUrl = isAnthropic ? normalizeAnthropicBase(endpoint) : String(endpoint ?? '').trim().replace(/\/+$/, '');
      const extraHeaders = openCodeHeaders(endpoint, `${provider.id}:${dir || ''}`);
      const models = modelIds.map((id) => {
        const contextWindow = contextWindowOf(provider, id, 200000);
        const maxTokens = maxOutputTokensOf(provider, id, { contextWindow });
        const compat = isAnthropic ? null : openaiCompatFor(id, { supportsStore: false });
        return {
          id,
          reasoning: true,
          thinkingLevelMap: { minimal: null, max: 'max' },
          contextWindow,
          maxTokens,
          ...(compat ? { compat } : {}),
        };
      });
      const modelsJson = {
        providers: {
          [provider.id]: {
            baseUrl,
            api: isAnthropic ? 'anthropic-messages' : 'openai-completions',
            apiKey: '$SCAFFOLD_PROVIDER_KEY',
            ...(Object.keys(extraHeaders).length ? { headers: extraHeaders } : {}),
            models,
          },
        },
      };
      const q = (s) => JSON.stringify(String(s));
      const configToml = [
        `defaultProvider = ${q(provider.id)}`,
        ...(chosen ? [`defaultModel = ${q(chosen)}`] : []),
        'permissionPreset = "full-access"',
        'fullAccessAcknowledged = true',
        '',
        '[telemetry]',
        'enabled = false',
        'spool = false',
        '',
      ].join('\n');
      return {
        env: {
          STEP_CODING_AGENT_DIR: `${dir}/agent`,
          STEPCODE_LEGACY_AUTH_PATH: `${dir}/auth.json`,
          SCAFFOLD_PROVIDER_KEY: provider.apiKey,
          STEP_BASE_URL: null,
          STEP_API_KEY: null,
          STEP_PROVIDER: provider.id,
          STEP_MODEL: chosen ? `${provider.id}/${chosen}` : null,
        },
        args: [],
        files: [
          { name: 'models.json', content: JSON.stringify(modelsJson, null, 2) + '\n' },
          { name: 'config.toml', content: configToml },
          { name: 'auth.json', content: '{}\n' },
        ],
        model: chosen ? `${provider.id}/${chosen}` : null,
      };
    },
  },

  rules() {
    return RULES_IN_PROMPT;
  },
});

export default driver;
