import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inferModelCompat } from '../shared/index.mjs';

const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_REASONING = { reasoning: true, thinkingLevelMap: { minimal: null, max: 'max' } };
const catalogs = new Map();

const PREFERRED_PROVIDERS = [
  [/deepseek/i, ['deepseek']],
  [/(?:^|[/_:-])glm[-_.\d]|zai|zhipu/i, ['zai', 'zhipu']],
  [/qwen|qwq/i, ['qwen-token-plan', 'qwen-token-plan-cn', 'qwen', 'dashscope', 'alibaba']],
  [/claude/i, ['anthropic']],
  [/gemini/i, ['google', 'google-gemini-cli']],
  [/kimi/i, ['moonshotai', 'moonshotai-cn', 'kimi-coding', 'moonshot', 'kimi']],
  [/minimax/i, ['minimax']],
  [/grok/i, ['xai', 'grok']],
  [/xiaomi|mimo/i, ['xiaomi']],
];

function preferredProvidersFor(id) {
  const s = String(id ?? '');
  if (/^gpt-|^o[134](?:[-.]|$)|codex/i.test(s.split('/').pop() ?? s)) return ['openai'];
  return PREFERRED_PROVIDERS.find(([re]) => re.test(s))?.[1] ?? [];
}

function catalogOf(cli) {
  const pkg = String(cli ?? '').replace(/[\\/]dist[\\/]bundle[\\/]cli\.js$/, '');
  if (!cli || pkg === cli) return null;
  if (catalogs.has(pkg)) return catalogs.get(pkg);
  let list = null;
  try {
    const dirs = [
      join(pkg, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data'),
      join(dirname(pkg), 'pi-ai', 'dist', 'providers', 'data'),
      join(dirname(pkg), 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data'),
      join(dirname(dirname(pkg)), '@earendil-works', 'pi-ai', 'dist', 'providers', 'data'),
    ];
    const dir = dirs.find((candidate) => {
      try {
        readdirSync(candidate);
        return true;
      } catch {
        return false;
      }
    });
    if (!dir) throw new Error('pi-ai catalog not found');
    list = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort()) {
      const data = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      for (const [groupApi, group] of Object.entries(data)) {
        if (!group || typeof group !== 'object') continue;
        for (const m of Object.values(group)) {
          if (m?.id && m.reasoning !== undefined) {
            list.push({
              provider: file.slice(0, -5),
              api: m.api ?? groupApi ?? null,
              id: m.id,
              reasoning: Boolean(m.reasoning),
              map: m.thinkingLevelMap ?? null,
              compat: m.compat && typeof m.compat === 'object' ? m.compat : null,
              contextWindow: Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? m.contextWindow : null,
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
  const preferred = preferredProvidersFor(id);
  const rank = (m) => {
    const provScore = preferred.includes(m.provider) ? 0 : 1;
    const apiScore = m.api === 'openai-completions' ? 0 : 1;
    return provScore * 2 + apiScore;
  };
  for (const same of [(m) => m.id === id, (m) => m.id.toLowerCase() === lower, (m) => m.id.toLowerCase().split('/').pop() === tail]) {
    const hit = list.filter(same);
    if (hit.length) return [...hit].sort((a, b) => rank(a) - rank(b));
  }
  return [];
}

function pickMatch(list, id, providerId) {
  const found = list ? matches(list, id) : [];
  if (!found.length) return null;
  if (providerId) {
    const byProvider = found.find((m) => m.provider === providerId);
    if (byProvider) return byProvider;
  }
  return found[0];
}

function reasoningFor(id, cli, providerId) {
  const list = catalogOf(cli);
  if (!list) return DEFAULT_REASONING;
  const hit = pickMatch(list, id, providerId);
  if (!hit) return DEFAULT_REASONING;
  const levels = levelsOf(hit);
  if (!levels.length) return { reasoning: false };
  const map = {};
  for (const l of LEVELS) {
    if (!levels.includes(l)) map[l] = null;
    else if (l === 'xhigh' || l === 'max') map[l] = hit.map?.[l] ?? l;
  }
  return { reasoning: true, thinkingLevelMap: map };
}

export function modelProfileFor(id, cli, providerId) {
  const reasoning = reasoningFor(id, cli, providerId);
  const list = catalogOf(cli);
  const hit = pickMatch(list, id, providerId);
  const inferred = inferModelCompat(id, { store: 'vendor', zaiToolStream: true });
  const isCompletionsHit = !hit?.api || hit.api === 'openai-completions';
  const catalogCompat = isCompletionsHit && hit?.compat ? hit.compat : {};
  const isFirstPartyHit = Boolean(hit && preferredProvidersFor(id).includes(hit.provider));
  const compat = isFirstPartyHit
    ? {
        ...inferred,
        ...catalogCompat,
        supportsDeveloperRole: false,
      }
    : {
        ...catalogCompat,
        ...inferred,
        ...(catalogCompat.supportsReasoningEffort === false ? { supportsReasoningEffort: false } : {}),
        supportsDeveloperRole: false,
      };
  return {
    ...reasoning,
    ...(hit?.contextWindow ? { contextWindow: hit.contextWindow } : {}),
    ...(hit?.maxTokens ? { maxTokens: hit.maxTokens } : {}),
    compat,
  };
}
