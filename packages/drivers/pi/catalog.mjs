import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export const DEFAULT_REASONING = { reasoning: true, thinkingLevelMap: { minimal: null, max: 'max' } };

const catalogs = new Map();

function catalogOf(cli) {
  const pkg = String(cli ?? '').replace(/[\\/]dist[\\/]bundle[\\/]cli\.js$/, '');
  if (!cli || pkg === cli) return null;
  if (catalogs.has(pkg)) return catalogs.get(pkg);
  let list = null;
  try {
    const dir = join(pkg, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data');
    list = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      const data = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      for (const group of Object.values(data)) {
        for (const m of Object.values(group)) {
          if (m?.id && m.reasoning !== undefined) {
            list.push({
              provider: file.slice(0, -5),
              id: m.id,
              reasoning: Boolean(m.reasoning),
              map: m.thinkingLevelMap ?? null,
              compat: m.compat && typeof m.compat === 'object' ? m.compat : null,
              maxTokens: Number.isFinite(m.maxTokens) && m.maxTokens > 0 ? m.maxTokens : null,
            });
          }
        }
      }
    }
  } catch {
    list = null;
  }
  catalogs.set(pkg, list);
  return list;
}

const levelsOf = ({ reasoning, map }) => (reasoning ? LEVELS.filter((l) => map?.[l] !== null && (l === 'xhigh' || l === 'max' ? map?.[l] !== undefined : true)) : []);

function matches(list, id) {
  const lower = String(id).toLowerCase();
  const tail = lower.split('/').pop();
  for (const same of [(m) => m.id === id, (m) => m.id.toLowerCase() === lower, (m) => m.id.toLowerCase().split('/').pop() === tail]) {
    const hit = list.filter(same);
    if (hit.length) return hit;
  }
  return [];
}

export function reasoningFor(id, cli, providerId) {
  const list = catalogOf(cli);
  if (!list) return DEFAULT_REASONING;
  const found = matches(list, id);
  const hit = found.find((m) => m.provider === providerId) ?? found[0];
  if (!hit) return DEFAULT_REASONING;
  const levels = levelsOf(hit);
  if (!levels.length) return { reasoning: false };
  const map = {};
  for (const l of LEVELS) {
    if (!levels.includes(l)) map[l] = null;
    else if (l === 'xhigh' || l === 'max') map[l] = l;
  }
  return { reasoning: true, thinkingLevelMap: map };
}

export function inferPiCompat(id) {
  const s = String(id ?? '');
  if (/(?:^|[\/_:-])glm[-_.\d]|zai|zhipu/i.test(s)) {
    return {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      maxTokensField: 'max_tokens',
      thinkingFormat: 'zai',
      zaiToolStream: true,
    };
  }
  if (/deepseek/i.test(s)) {
    return {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: 'max_tokens',
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: 'deepseek',
    };
  }
  if (/qwen|qwq/i.test(s)) {
    return {
      supportsDeveloperRole: false,
      maxTokensField: 'max_tokens',
      thinkingFormat: 'qwen',
    };
  }
  return { supportsDeveloperRole: false };
}

export function modelProfileFor(id, cli, providerId) {
  const reasoning = reasoningFor(id, cli, providerId);
  const list = catalogOf(cli);
  const found = list ? matches(list, id) : [];
  const hit = found.find((m) => m.provider === providerId) ?? found[0] ?? null;
  const compat = {
    ...inferPiCompat(id),
    ...(hit?.compat ?? {}),
    supportsDeveloperRole: false,
  };
  return {
    ...reasoning,
    ...(hit?.maxTokens ? { maxTokens: hit.maxTokens } : {}),
    compat,
  };
}
