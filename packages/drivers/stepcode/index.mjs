import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { RULES_IN_PROMPT, binaryPath, contextWindowOf, detectModelFamily, normalizeAnthropicBase, openCodeHeaders, parseToml, providerModels, readJsonSafe } from '../shared/index.mjs';

const BIN = 'step';
const OFFICIAL_STEP_RE = /^https?:\/\/api\.stepfun\.(?:com|ai)(?:\/|$)/i;

function stepConfigRoot(env = process.env) {
  const override = String(env?.STEP_CODING_AGENT_DIR ?? '').trim();
  if (!override) return join(homedir(), '.stepcode');
  const agentDir = resolve(override);
  const parent = dirname(agentDir);
  return parent === agentDir ? agentDir : parent;
}

function readStepEndpointInfo(opts = {}) {
  const env = opts.env ?? process.env;
  const envBase = String(env.STEP_BASE_URL ?? '').trim();
  const root = opts.root || stepConfigRoot(env);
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

function stepCompatFor(modelId) {
  const family = detectModelFamily(modelId);
  if (family === 'deepseek') {
    return { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true };
  }
  if (family === 'zai') {
    const noEffort = /(?:^|[/_:-])(?:glm-4(?:\.\d+)?|glm-5-turbo)(?:$|[/_:-])/i.test(String(modelId ?? ''));
    return { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'zai', supportsReasoningEffort: !noEffort };
  }
  if (family === 'qwen') {
    return { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'qwen' };
  }
  return { supportsStore: false, supportsDeveloperRole: false };
}

export default {
  type: 'stepcode',
  label: 'Step Code',
  description: 'StepFun Step Code CLI; Pi-compatible RPC mode via ACP adapter, supports custom OpenAI and Anthropic providers.',
  authHint: '运行 "step login" 完成阶跃账号登录、设置 STEP_API_KEY，或运行 "hbus ui" 配置第三方兼容渠道',
  auth: {
    login: 'step login',
    envKeys: ['STEP_API_KEY'],
    // STEP_CODING_AGENT_DIR points at <root>/agent while the credentials sit in <root>.
    dir: { env: ['STEP_CODING_AGENT_DIR'], home: '.stepcode', fromEnv: 'parent' },
    credentials: ['auth.json', 'step-login.json'],
    // step answers for itself, without a model call and without a terminal.
    status: { bin: 'step', args: ['login', 'status', '--json'], parse: 'json', timeoutMs: 10_000 },
  },

  packages: [],
  binaries: [{ name: BIN, version: '0.1.9' }],
  install: { note: '按阶跃星辰 Step Code 官方安装指引获取独立二进制 step（可用 STEP_BIN 指定路径，注意避开同名 smallstep）' },
  binaryMatch: {
    preferDirs: ['.stepcode/bin'],
    rejectVersionRe: /\bsmallstep\b/i,
  },
  verified: {
    on: '2026-12-07',
    note: 'RPC mode via ACP adapter, --include-live-events, full-access approval bypass, rules in first prompt, /compact, session/resume and STEP_CODING_AGENT_DIR custom provider checked on 0.1.9',
  },
  capabilities: { compact: '/compact', rules: 'prompt' },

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
    protocol: 'openai',
    protocols: ['openai', 'anthropic'],
    scope: 'process',
    apply({ provider, endpoint, model, dir, protocol = 'openai' }) {
      const modelIds = providerModels(provider, model);
      const chosen = model || modelIds[0] || null;
      const isAnthropic = protocol === 'anthropic';
      const baseUrl = isAnthropic ? normalizeAnthropicBase(endpoint) : String(endpoint ?? '').trim().replace(/\/+$/, '');
      const extraHeaders = openCodeHeaders(endpoint, `${provider.id}:${dir || ''}`);
      const models = modelIds.map((id) => {
        const contextWindow = contextWindowOf(provider, id, 200000);
        const maxTokens = Math.min(65536, Math.floor(contextWindow / 2));
        const compat = isAnthropic ? null : stepCompatFor(id);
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
          STEP_PROVIDER: provider.id,
          ...(chosen ? { STEP_MODEL: `${provider.id}/${chosen}` } : {}),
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
};
