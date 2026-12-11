import { NO_RULES, RULES_IN_PROMPT, contextWindowOf, defineDriver, openCodeHeaders, packageDir, providerModels } from '../shared/index.mjs';
import { findPiAiCatalogDir, modelProfileFor } from './catalog.mjs';

const PKG = '@earendil-works/pi-coding-agent';
const isPathLine = (l) => /^[/\\]/.test(l) || /^[A-Za-z]:[\\/]/.test(l);

const ANSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const stripAnsi = (s) => String(s ?? '').replace(ANSI_RE, '');

function parsePiModelsStatus(stdout, stderr, text = `${stdout}\n${stderr}`) {
  const combined = stripAnsi(text);
  if (/no models available/i.test(combined)) return { state: 'unauthenticated', detail: '该 CLI 报告没有可用模型（未登录）' };
  const lines = stripAnsi(stdout).split(/\r?\n/).map((l) => l.trim());
  const headerIdx = lines.findIndex((l) => /^provider\s+model\b/i.test(l));
  if (headerIdx < 0) return { state: 'unknown', detail: '该 CLI 没有给出可判读的模型列表' };
  const rows = lines
    .slice(headerIdx + 1)
    .filter((l) => l && !/^warning\b/i.test(l) && !/^no models available/i.test(l) && !isPathLine(l))
    .filter((l) => l.split(/\s+/).length >= 3);
  if (rows.length) return { state: 'authenticated', detail: `该 CLI 列出了 ${rows.length} 个可用模型` };
  return { state: 'unknown', detail: '该 CLI 没有给出可判读的模型列表' };
}

export default defineDriver('pi', {
  auth: {
    // pi reads a key per provider from the environment, so no fixed env list can answer "logged in?";
    // asking pi itself for its model list does, and it costs no model call.
    status: { parse: parsePiModelsStatus },
  },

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

  auditEntries(install) {
    const cli = this.paths(install).cli;
    return findPiAiCatalogDir(cli) ? [] : ['internal @earendil-works/pi-ai/dist/providers/data catalog not found'];
  },

  providerEnv(install, env = {}) {
    return env?.PI_CLI ? {} : { PI_CLI: this.paths(install).cli };
  },

  instanceEnv({ sessionsDir }) {
    return { PI_SESSION_DIR: sessionsDir };
  },

  spawnEnv({ cwd }) {
    return cwd ? { AGENTD_BASE_CWD: cwd } : {};
  },

  provider: {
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
});
