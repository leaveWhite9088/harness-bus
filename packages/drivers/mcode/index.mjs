import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NO_RULES, RULES_IN_PROMPT, packageDir } from '../shared/index.mjs';

const PKG = '@minimax-ai/code';
const OFFICIAL_MINIMAX_RE = /^https?:\/\/api\.minimax(?:i)?\.(?:chat|com|io)(?:\/|$)/i;

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unquoteYaml(raw) {
  const s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function mcodeConfigFile(opts = {}) {
  return opts.file || join(process.env.MINIMAX_CONFIG_DIR || join(homedir(), '.minimax'), 'config.yaml');
}

export function patchMcodeProviderYaml({ name, models, contexts = {}, apiFormat, file }) {
  const targetFile = file || mcodeConfigFile();
  if (!existsSync(targetFile)) return false;
  const raw = readFileSync(targetFile, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  let text = raw.replace(/\r\n/g, '\n');
  const startMatch = new RegExp(`^  ${escapeRe(name)}:[ \\t]*\\n`, 'm').exec(text);
  if (!startMatch) return false;
  const start = startMatch.index;
  const afterStart = start + startMatch[0].length;
  const rest = text.slice(afterStart);
  const nextMatch = /\n  [A-Za-z0-9_.-]+:[ \t]*\n|\n[A-Za-z0-9_.-]+:[ \t]*\n/.exec(rest);
  const blockEnd = nextMatch ? afterStart + nextMatch.index : text.length;
  const block = text.slice(start, blockEnd);
  const modelsMatch = /\n    models:[ \t]*(?:\n|$)/.exec(block);
  if (!modelsMatch) return false;
  const head = block.slice(0, modelsMatch.index);
  const modelLines = ['    models:'];
  for (const m of models) {
    const ctx = Number(contexts?.[m]) >= 1000 ? Math.round(Number(contexts[m])) : 262144;
    modelLines.push(`      ${JSON.stringify(m)}:`);
    modelLines.push('        limit:');
    modelLines.push(`          context: ${ctx}`);
    modelLines.push('          output: 65536');
    if (apiFormat === 'openai-completions') {
      modelLines.push('        compat:');
      modelLines.push('          supportsDeveloperRole: false');
      modelLines.push('          maxTokensField: max_tokens');
      if (/deepseek/i.test(m)) {
        modelLines.push('          thinkingFormat: deepseek');
        modelLines.push('          requiresReasoningContentOnAssistantMessages: true');
      } else if (/(?:^|[\/_:-])glm[-_.\d]|zai|zhipu/i.test(m)) {
        modelLines.push('          thinkingFormat: zai');
        modelLines.push('          supportsReasoningEffort: true');
      }
    }
    modelLines.push('        reasoning: true');
    modelLines.push('        thinking_config:');
    modelLines.push('          mode: switchable');
    modelLines.push('          default_value: "true"');
  }
  const updated = `${head}\n${modelLines.join('\n')}\n`;
  text = text.slice(0, start) + updated + text.slice(blockEnd);
  const finalOut = eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
  const tmp = `${targetFile}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, finalOut, 'utf8');
    renameSync(tmp, targetFile);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
    }
    throw err;
  }
  return true;
}

function readMcodeEndpointInfo(opts = {}) {
  const file = mcodeConfigFile(opts);
  if (!existsSync(file)) return { mode: 'official' };
  try {
    const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    let topBaseUrl = null;
    let activeModel = null;
    let inCustomProviders = false;
    let currentProvider = null;
    const providerUrls = {};

    for (const rawLine of lines) {
      const stripped = rawLine.replace(/#.*$/, '');
      if (!stripped.trim()) continue;
      if (/^[A-Za-z0-9_.-]+:[ \t]*/.test(stripped)) {
        const kv = /^([A-Za-z0-9_.-]+):[ \t]*(.*)$/.exec(stripped);
        const key = kv[1];
        const val = unquoteYaml(kv[2]);
        inCustomProviders = key === 'custom_providers' || key === 'providers';
        currentProvider = null;
        if ((key === 'base_url' || key === 'baseUrl') && val) topBaseUrl = val;
        if ((key === 'default_model' || key === 'model') && val) activeModel = val;
        continue;
      }
      if (inCustomProviders) {
        const pm = /^  ([A-Za-z0-9_.-]+):[ \t]*$/.exec(stripped);
        if (pm) {
          currentProvider = pm[1];
          continue;
        }
        if (currentProvider) {
          const urlMatch = /^    (?:base_url|baseUrl|baseURL):[ \t]*(.+)$/.exec(stripped);
          if (urlMatch) providerUrls[currentProvider] = unquoteYaml(urlMatch[1]);
        }
      }
    }

    let customProviderId = null;
    let modelName = activeModel;
    if (activeModel) {
      const decoded = activeModel.replace(/%3A/gi, ':');
      const cm = /custom_provider:([A-Za-z0-9_.-]+)(?::([^:\s]+))?/.exec(decoded);
      if (cm) {
        customProviderId = cm[1];
        modelName = cm[2] || activeModel;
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

  packages: [{ name: PKG, version: '0.7.7' }],
  verified: {
    on: '2026-11-18',
    note: 'rules channel and MCP servers checked on 0.7.7 (earlier verified on 0.7.6 and 0.6.12)',
  },
  capabilities: { compact: '/compact', rules: 'arg', mcp: 'acp', mcpStart: 'lazy' },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return { cmd: install.node, args: [`${dir}/cli.js`, 'acp'], env: {}, tool: { cmd: install.node, args: [`${dir}/cli.js`] }, missing };
  },

  endpointInfo: readMcodeEndpointInfo,

  provider: {
    protocol: 'anthropic',
    protocols: ['openai', 'anthropic'],
    scope: 'global',
    apply({ provider, endpoint, model, protocol = 'anthropic' }) {
      const name = `speclock-${provider.id}`;
      const models = [...new Set([...(provider.models?.length ? provider.models : []), ...(model ? [model] : [])].filter(Boolean))];
      const chosen = model || models[0] || null;
      const apiFormat = protocol === 'openai' ? 'openai-completions' : 'anthropic-messages';
      return {
        env: { SCAFFOLD_PROVIDER_KEY: provider.apiKey },
        args: [],
        files: [],
        model: chosen ? `m:custom_provider%3A${name}:${chosen}:v:thinking` : null,
        global: {
          name,
          contexts: provider.contexts ?? {},
          add: [
            'provider',
            'add',
            '--name',
            name,
            '--base-url',
            endpoint,
            '--api-format',
            apiFormat,
            ...models.flatMap((m) => ['--model', m]),
            '--api-key-env',
            'SCAFFOLD_PROVIDER_KEY',
          ],
          remove: ['provider', 'remove', `custom_provider:${name}`, '--yes'],
          test: ['provider', 'test', `custom_provider:${name}`],
          isRegistered: () => {
            const f = mcodeConfigFile();
            return existsSync(f) && new RegExp(`^  ${escapeRe(name)}:[ \\t]*$`, 'm').test(readFileSync(f, 'utf8'));
          },
          afterAdd: () => patchMcodeProviderYaml({ name, models, contexts: provider.contexts, apiFormat }),
        },
      };
    },
  },

  rules({ file }) {
    return file ? { ...NO_RULES, args: ['--append-system-prompt-file', file] } : RULES_IN_PROMPT;
  },
};
