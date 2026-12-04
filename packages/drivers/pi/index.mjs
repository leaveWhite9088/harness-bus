import { NO_RULES, RULES_IN_PROMPT, packageDir } from '../shared/index.mjs';
import { modelProfileFor } from './catalog.mjs';

const PKG = '@earendil-works/pi-coding-agent';

export function piMcpServers(list = []) {
  const toObj = (arr) => Object.fromEntries((arr ?? []).map((p) => [p.name, p.value]));
  return Object.fromEntries(
    list.map((s) => [
      s.name,
      s.type === 'http' ? { url: s.url, headers: toObj(s.headers) } : { command: s.command, args: s.args ?? [], env: toObj(s.env) },
    ]),
  );
}

export default {
  type: 'pi',
  label: 'Pi',
  description:
    'A separate pi instance, exposed through an ACP adapter over pi RPC mode. ' +
    'Runs with --no-mcp so it cannot call back into this server.',
  authHint: '运行 "hbus ui" 配置第三方兼容渠道，或在 ~/.pi/agent 中配置凭证',

  packages: [{ name: PKG, version: '1.5.2' }],
  verified: { on: '2026-11-18', note: 'rpc mode, -e builtin:mcp with registerMcpServer, rules, /compact and project dispatcher checked on 1.5.2 (earlier 1.3.0)' },
  capabilities: { compact: '/compact', rules: 'env', mcp: 'env', mcpStart: 'eager' },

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

  mcpServers: piMcpServers,

  paths(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return { cli: `${dir}/dist/bundle/cli.js`, missing };
  },

  instanceEnv({ sessionsDir }) {
    return { PI_SESSION_DIR: sessionsDir };
  },

  spawnEnv({ cwd, mcpServers = [] }) {
    const servers = piMcpServers(mcpServers);
    return {
      ...(cwd ? { AGENTD_BASE_CWD: cwd } : {}),
      AGENTD_MCP_SERVERS: Object.keys(servers).length ? JSON.stringify(servers) : '',
    };
  },

  provider: {
    protocol: 'openai',
    scope: 'process',
    apply({ provider, endpoint, model, dir, env = {} }) {
      const models = (provider.models?.length ? provider.models : [model]).filter(Boolean).map((id) => ({ id, ...(provider.contexts?.[id] ? { contextWindow: provider.contexts[id] } : {}), ...modelProfileFor(id, env.PI_CLI, provider.id) }));
      const modelsJson = { providers: { [provider.id]: { baseUrl: endpoint, api: 'openai-completions', apiKey: '$SCAFFOLD_PROVIDER_KEY', models } } };
      const exact = model ? models.find((m) => m.id === model)?.id : null;
      if (model && !exact) throw new Error(`model "${model}" is not one of provider "${provider.id}"'s models: ${models.map((m) => m.id).join(', ')}`);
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
