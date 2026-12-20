import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NO_RULES, contextWindowOf, defineDriver, maxOutputTokensOf, normalizeAnthropicBase, packageBin, packageDir, resolveDirSpec, slash } from '../shared/index.mjs';

const ADAPTER = '@agentclientprotocol/claude-agent-acp';
const CLI = '@anthropic-ai/claude-code';

function settingsEnv() {
  try {
    const file = join(resolveDirSpec(driver.auth.dir, process.env, homedir()), 'settings.json');
    const env = JSON.parse(readFileSync(file, 'utf8'))?.env;
    if (!env || typeof env !== 'object' || Array.isArray(env)) return {};
    return Object.fromEntries(Object.entries(env).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
  } catch {
    return {};
  }
}

function readEndpointInfo() {
  const env = settingsEnv();
  const baseUrl = String(env.ANTHROPIC_BASE_URL ?? '').trim() || null;
  const models = {};
  const map = [
    ['default', env.ANTHROPIC_MODEL],
    ['opus', env.ANTHROPIC_DEFAULT_OPUS_MODEL],
    ['sonnet', env.ANTHROPIC_DEFAULT_SONNET_MODEL],
    ['haiku', env.ANTHROPIC_DEFAULT_HAIKU_MODEL],
  ];
  for (const [alias, target] of map) {
    const clean = String(target ?? '').trim();
    if (clean) models[alias] = clean;
  }
  const hasModels = Object.keys(models).length > 0;
  if (!baseUrl && !hasModels) return { mode: 'official' };
  return { mode: 'custom', ...(baseUrl ? { baseUrl } : {}), ...(hasModels ? { models } : {}) };
}

const driver = defineDriver('claude', {
  launch(install) {
    const missing = [];
    const adapter = packageDir(install, ADAPTER, missing);
    const cliDir = install.dir(CLI);
    const nativeBin = !cliDir ? (install.bin?.('claude') ?? null) : null;
    const executable = cliDir
      ? packageBin(cliDir, 'claude', 'bin/claude.exe')
      : nativeBin
        ? slash(nativeBin)
        : packageBin(packageDir(install, CLI, missing), 'claude', 'bin/claude.exe');
    return {
      cmd: install.node,
      args: [`${adapter}/dist/index.js`],
      env: { CLAUDE_CODE_EXECUTABLE: executable },
      missing,
    };
  },

  envFn: settingsEnv,

  endpointInfo: readEndpointInfo,

  provider: {
    apply({ provider, endpoint, model, dir }) {
      const explicitOut = model && provider?.maxOutputs?.[model] != null ? Number(provider.maxOutputs[model]) : NaN;
      const maxOutput =
        Number.isFinite(explicitOut) && explicitOut >= 256
          ? maxOutputTokensOf(provider, model, { contextWindow: contextWindowOf(provider, model, null) })
          : null;
      const env = {
        ...(dir ? { CLAUDE_CONFIG_DIR: dir } : {}),
        ANTHROPIC_BASE_URL: normalizeAnthropicBase(endpoint),
        ANTHROPIC_AUTH_TOKEN: provider.apiKey,
        ANTHROPIC_API_KEY: null,
        CLAUDE_CODE_OAUTH_TOKEN: null,
        CLAUDE_CODE_USE_BEDROCK: null,
        CLAUDE_CODE_USE_VERTEX: null,
        CLAUDE_CODE_USE_FOUNDRY: null,
        ANTHROPIC_CUSTOM_HEADERS: null,
        ANTHROPIC_SMALL_FAST_MODEL: null,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: maxOutput ? String(maxOutput) : null,
        ANTHROPIC_MODEL: model || null,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model || null,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model || null,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model || null,
      };
      return { env, args: [], files: dir ? [{ name: 'settings.json', content: '{}\n' }] : [], model: null };
    },
  },

  rules({ text }) {
    return { ...NO_RULES, meta: { systemPrompt: { append: text } } };
  },
});

export default driver;
