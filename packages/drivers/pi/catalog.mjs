import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const DEFAULT_REASONING = { reasoning: true, thinkingLevelMap: { minimal: null, max: 'max' } };

const catalogs = new Map();

function preferredProvidersFor(id) {
  const s = String(id ?? '');
  if (/deepseek/i.test(s)) return ['deepseek'];
  if (/(?:^|[/_:-])glm[-_.\d]|zai|zhipu/i.test(s)) return ['zai', 'zhipu'];
  if (/qwen|qwq/i.test(s)) return ['qwen-token-plan', 'qwen-token-plan-cn', 'qwen', 'dashscope', 'alibaba'];
  if (/claude/i.test(s)) return ['anthropic'];
  if (/gemini/i.test(s)) return ['google', 'google-gemini-cli'];
  if (/^gpt-|^o[134](?:[-.]|$)|codex/i.test(s.split('/').pop() ?? s)) return ['openai'];
  if (/kimi/i.test(s)) return ['moonshotai', 'moonshotai-cn', 'kimi-coding', 'moonshot', 'kimi'];
  if (/minimax/i.test(s)) return ['minimax'];
  if (/grok/i.test(s)) return ['xai', 'grok'];
  if (/xiaomi|mimo/i.test(s)) return ['xiaomi'];
  return [];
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

function inferPiCompat(id) {
  const s = String(id ?? '');
  if (/(?:^|[/_:-])glm[-_.\d]|zai|zhipu/i.test(s)) {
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
  const hit = pickMatch(list, id, providerId);
  const inferred = inferPiCompat(id);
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
