import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NO_RULES, RULES_IN_PROMPT, contextWindowOf, detectModelFamily, normalizeAnthropicBase, packageDir, providerModels } from '../shared/index.mjs';

const PKG = '@minimax-ai/code';
const OFFICIAL_MINIMAX_RE = /^https?:\/\/api\.minimax(?:i)?\.(?:chat|com|io)(?:\/|$)/i;

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYaml(raw) {
  const s = String(raw ?? '').trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s).trim();
    } catch {
      return s.slice(1, -1).trim();
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'").trim();
  }
  return s;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function mcodeConfigFile(opts = {}) {
  return opts.file || join(process.env.MINIMAX_DATA_DIR || process.env.MINIMAX_CONFIG_DIR || join(homedir(), '.minimax'), 'config.yaml');
}

function mcodeCompatFor(model) {
  const family = detectModelFamily(model);
  if (family === 'deepseek') {
    return { supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true };
  }
  if (family === 'zai') {
    return { supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'zai', supportsReasoningEffort: true };
  }
  return { supportsDeveloperRole: false, maxTokensField: 'max_tokens' };
}

function buildMcodeConfigYaml({ id, endpoint, apiFormat, models, chosen, contexts }) {
  const baseUrl = apiFormat === 'anthropic-messages' ? normalizeAnthropicBase(endpoint) : String(endpoint ?? '').trim().replace(/\/+$/, '');
  const lines = [
    ...(chosen ? [`defaultModel: ${JSON.stringify(`custom_provider:${id}/${chosen}`)}`] : []),
    'custom_provider:',
    `  ${JSON.stringify(String(id))}:`,
    `    name: ${JSON.stringify(id)}`,
    '    kind: custom',
    '    enabled: true',
    `    api: ${apiFormat}`,
    '    options:',
    `      baseURL: ${JSON.stringify(baseUrl)}`,
    '      apiKey: "${SCAFFOLD_PROVIDER_KEY}"',
    '      authMode: api-key',
    '    models:',
  ];
  for (const m of models) {
    const ctx = contextWindowOf({ contexts }, m, 262144);
    const output = Math.min(65536, Math.floor(ctx / 2));
    lines.push(`      ${JSON.stringify(m)}:`, '        limit:', `          context: ${ctx}`, `          output: ${output}`);
    if (apiFormat === 'openai-completions') {
      lines.push(
        '        compat:',
        ...Object.entries(mcodeCompatFor(m)).map(([k, v]) => `          ${k}: ${v}`),
      );
    }
    lines.push('        reasoning: true', '        thinking_config:', '          mode: switchable', '          default_value: "true"');
  }
  lines.push('');
  return lines.join('\n');
}

function readMcodeEndpointInfo(opts = {}) {
  const file = mcodeConfigFile(opts);
  if (!existsSync(file)) return { mode: 'official' };
  try {
    const lines = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
    let topBaseUrl = null;
    let defaultModel = null;
    let legacyModel = null;
    let inCustomProviders = false;
    let providerIndent = null;
    let currentProvider = null;
    let childIndent = null;
    let currentChildKey = null;
    const providerUrls = {};

    for (const rawLine of lines) {
      const stripped = stripYamlComment(rawLine);
      if (!stripped.trim()) continue;
      const indent = stripped.length - stripped.trimStart().length;
      const trimmed = stripped.trim();

      if (indent === 0) {
        const kv = /^([A-Za-z0-9_.-]+):[ \t]*(.*)$/.exec(trimmed);
        if (!kv) {
          inCustomProviders = false;
          currentProvider = null;
          continue;
        }
        const key = kv[1];
        const val = unquoteYaml(kv[2]);
        inCustomProviders = key === 'custom_provider' || key === 'custom_providers' || key === 'providers';
        providerIndent = null;
        currentProvider = null;
        childIndent = null;
        currentChildKey = null;
        if ((key === 'base_url' || key === 'baseUrl' || key === 'baseURL') && val) topBaseUrl = val;
        if (key === 'defaultModel' && val) defaultModel = val;
        if ((key === 'default_model' || key === 'model') && val) legacyModel = val;
        continue;
      }

      if (!inCustomProviders) continue;

      if (providerIndent === null) providerIndent = indent;
      if (indent === providerIndent) {
        const pm = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+):[ \t]*$/.exec(trimmed);
        currentProvider = pm ? unquoteYaml(pm[1]) : null;
        childIndent = null;
        currentChildKey = null;
        continue;
      }

      if (!currentProvider || indent < providerIndent) continue;

      if (childIndent === null) childIndent = indent;
      if (indent === childIndent) {
        const kv = /^([A-Za-z0-9_.-]+):[ \t]*(.*)$/.exec(trimmed);
        if (!kv) {
          currentChildKey = null;
          continue;
        }
        currentChildKey = kv[1];
        const val = unquoteYaml(kv[2]);
        if ((currentChildKey === 'base_url' || currentChildKey === 'baseUrl' || currentChildKey === 'baseURL') && val) {
          providerUrls[currentProvider] = val;
        }
        continue;
      }

      if (indent > childIndent && currentChildKey === 'options') {
        const urlMatch = /^(?:base_url|baseUrl|baseURL):[ \t]*(.+)$/.exec(trimmed);
        if (urlMatch) {
          const val = unquoteYaml(urlMatch[1]);
          if (val) providerUrls[currentProvider] = val;
        }
      }
    }

    const activeModel = defaultModel || legacyModel;
    let customProviderId = null;
    let modelName = activeModel;
    if (activeModel) {
      const norm = activeModel.trim().replace(/^(m:)?custom_provider%3A/i, '$1custom_provider:');
      const slashMatch = /^custom_provider:([A-Za-z0-9_.-]+)\/(.+)$/.exec(norm);
      if (slashMatch) {
        customProviderId = slashMatch[1];
        modelName = slashMatch[2];
      } else {
        const colonMatch = /^(?:m:)?custom_provider:([A-Za-z0-9_.-]+)(?::(.+))?$/.exec(norm);
        if (colonMatch) {
          customProviderId = colonMatch[1];
          const rest = colonMatch[2]?.replace(/(?::v:[^:\s]+|:u)$/, '');
          modelName = rest ? safeDecode(rest) : activeModel;
        }
      }
    }

    const baseUrl = (customProviderId ? providerUrls[customProviderId] : null) || topBaseUrl || null;
    const isCustomUrl = Boolean(baseUrl && !OFFICIAL_MINIMAX_RE.test(baseUrl));
    if (!customProviderId && !isCustomUrl) return { mode: 'official' };
    return { mode: 'custom', ...(baseUrl ? { baseUrl } : {}), ...(modelName ? { models: { default: modelName } } : {}) };
  } catch {
    return { mode: 'official' };
  }
}

export default {
  type: 'mcode',
  label: 'MiniMax Code',
  description: 'MiniMax Code agent. Slower to start, strong at multi-step coding.',
  authHint: '运行 "mcode" 登录 MiniMax 账号，或运行 "hbus ui" 配置第三方兼容渠道',
  auth: {
    login: 'mcode login',
    envKeys: ['MINIMAX_API_KEY'],
    dir: { env: ['MINIMAX_DATA_DIR', 'MINIMAX_CONFIG_DIR'], home: '.minimax' },
    // 0.8.5 writes <dataDir>/auth/<buildEnv>/<region>/<clientId>/auth.json; clientId is dynamic, so match
    // it by segment. Only auth.json is matched on purpose: auth.lock exists before any login and
    // auth-state.json is metadata, so neither may be read as a credential.
    credentials: [
      'auth/*/*/*/auth.json',
      'auth/credentials.enc',
      'local-runtime.auth.json',
    ],
    deviceLogin: {
      pkg: PKG,
      entry: 'cli.js',
      args: ['login', '--no-browser'],
      requiresCode: true,
      regions: ['cn', 'global'],
      regionFlag: '--region',
    },
  },

  packages: [{ name: PKG, version: '0.8.7' }],
  verified: {
    on: '2026-12-09',
    note: 'rules channel, MINIMAX_DATA_DIR config.yaml, MCP servers and the auth/<buildEnv>/<region>/<clientId>/auth.json login layout checked on 0.8.7 (earlier verified on 0.7.7)',
  },
  capabilities: { compact: '/compact', rules: 'arg' },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return { cmd: install.node, args: [`${dir}/cli.js`, 'acp'], env: {}, missing };
  },

  endpointInfo: readMcodeEndpointInfo,

  provider: {
    protocol: 'anthropic',
    protocols: ['openai', 'anthropic'],
    scope: 'process',
    apply({ provider, endpoint, model, dir, protocol = 'anthropic' }) {
      const models = providerModels(provider, model);
      const chosen = model || models[0] || null;
      const apiFormat = protocol === 'openai' ? 'openai-completions' : 'anthropic-messages';
      const content = buildMcodeConfigYaml({
        id: provider.id,
        endpoint,
        apiFormat,
        models,
        chosen,
        contexts: provider.contexts ?? {},
      });
      return {
        env: { MINIMAX_DATA_DIR: dir, SCAFFOLD_PROVIDER_KEY: provider.apiKey },
        args: [],
        files: [{ name: 'config.yaml', content }],
        model: chosen ? `m:custom_provider%3A${encodeURIComponent(provider.id)}:${encodeURIComponent(chosen)}:v:thinking` : null,
      };
    },
  },

  rules({ file }) {
    return file ? { ...NO_RULES, args: ['--append-system-prompt-file', file] } : RULES_IN_PROMPT;
  },
};
