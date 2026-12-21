import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { detectModelFamily, getCliSpec, resolveDirSpec } from '@harness-bus/catalog';

export { detectModelFamily, resolveDirSpec };

export function defineDriver(type, hooks = {}) {
  const spec = getCliSpec(type);
  if (!spec) throw new Error(`unknown CLI spec "${type}" in @harness-bus/catalog`);
  const { auth: hookAuth, provider: hookProvider, ...restHooks } = hooks;
  const auth = spec.auth
    ? {
        ...spec.auth,
        ...(hookAuth ?? {}),
        ...(spec.auth.status || hookAuth?.status ? { status: { ...(spec.auth.status ?? {}), ...(hookAuth?.status ?? {}) } } : {}),
      }
    : hookAuth;
  if (auth?.status && auth.status.parse !== undefined && auth.status.parse !== 'json' && typeof auth.status.parse !== 'function') {
    throw new Error(`driver "${type}" declares auth.status.parse="${auth.status.parse}" without providing a parser function`);
  }
  const provider = spec.provider ? { ...spec.provider, ...(hookProvider ?? {}) } : hookProvider;
  return {
    type: spec.type,
    label: spec.label,
    description: spec.description,
    authHint: spec.authHint,
    ...(auth ? { auth } : {}),
    packages: spec.packages.map((p) => ({ ...p })),
    ...(spec.binaries.length ? { binaries: spec.binaries.map((b) => ({ ...b })) } : {}),
    ...(spec.binaryMatch ? { binaryMatch: spec.binaryMatch } : {}),
    ...(spec.install ? { install: { ...spec.install } } : {}),
    verified: { ...spec.verified },
    capabilities: { ...spec.capabilities },
    ...(provider ? { provider } : {}),
    ...restHooks,
  };
}

export const slash = (p) => String(p).replace(/\\/g, '/');

// Only a slot explicitly activated for this tool may override a shared install.
export function managedRoot(prefix, type) {
  const slot = join(prefix, type);
  try {
    if (lstatSync(slot, { throwIfNoEntry: false })?.isDirectory() &&
        readFileSync(join(slot, '.hbus-managed'), 'utf8') === type) return join(slot, 'node_modules');
  } catch {}
  return null;
}

export function isFileSafe(p) {
  if (!p) return false;
  try { return statSync(p).isFile(); } catch { return false; }
}

export function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

export function packageBin(dir, binName, fallbackRel = null, platform = process.platform) {
  const root = String(dir ?? '');
  const pkg = readJsonSafe(join(root, 'package.json'));
  const raw = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.[binName];
  if (raw) return slash(join(root, raw));
  const defaultRel =
    platform === 'win32'
      ? fallbackRel || `bin/${binName}.exe`
      : fallbackRel && !/\.exe$/i.test(fallbackRel)
        ? fallbackRel
        : `bin/${binName}`;
  const candidates =
    platform === 'win32'
      ? [`bin/${binName}.exe`, `bin/${binName}.cmd`, `bin/${binName}`, defaultRel]
      : [`bin/${binName}`, defaultRel, fallbackRel];
  for (const rel of new Set(candidates.filter(Boolean))) {
    const candidate = join(root, rel);
    if (existsSync(candidate)) return slash(candidate);
  }
  return slash(join(root, defaultRel));
}

export const normalizeAnthropicBase = (base) => String(base ?? '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');

const ZAI_NO_EFFORT_RE = /(?:^|[/_:-])(?:glm-4(?:\.\d+)?|glm-5-turbo)(?:$|[/_:-])/i;

export function openaiCompatFor(modelId, { supportsStore = null, defaultMaxTokensField = null, zaiToolStream = false } = {}) {
  const base = {
    ...(supportsStore === false ? { supportsStore: false } : {}),
    supportsDeveloperRole: false,
  };
  const family = detectModelFamily(modelId);
  if (family === 'deepseek') {
    return { ...base, maxTokensField: 'max_tokens', thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true };
  }
  if (family === 'zai') {
    const noEffort = ZAI_NO_EFFORT_RE.test(String(modelId ?? ''));
    return {
      ...base,
      maxTokensField: 'max_tokens',
      thinkingFormat: 'zai',
      supportsReasoningEffort: !noEffort,
      ...(zaiToolStream ? { zaiToolStream: true } : {}),
    };
  }
  if (family === 'qwen') {
    return { ...base, maxTokensField: 'max_tokens', thinkingFormat: 'qwen' };
  }
  return {
    ...base,
    ...(defaultMaxTokensField ? { maxTokensField: defaultMaxTokensField } : {}),
  };
}

export const NO_RULES = Object.freeze({ args: [], env: {}, meta: null, prefix: false });

export const RULES_IN_PROMPT = Object.freeze({ ...NO_RULES, prefix: true });

export function packageDir(install, name, missing) {
  const dir = install.dir(name);
  if (dir) return slash(dir);
  missing.push(name);
  return `<${name}: not installed>`;
}

export function binaryPath(install, name, missing) {
  const file = install.bin?.(name) ?? null;
  if (file) return slash(file);
  missing.push(name);
  return `<${name}: not installed>`;
}

export const providerModels = (provider, model) =>
  [...new Set([...(provider.models?.length ? provider.models : []), ...(model ? [model] : [])].filter(Boolean))];

export const DEFAULT_MAX_OUTPUT_TOKENS = 65536;

export function contextWindowOf(provider, model, fallback = 200000) {
  const ctx = model ? Number(provider.contexts?.[model]) : NaN;
  return Number.isFinite(ctx) && ctx >= 1000 ? Math.round(ctx) : fallback;
}

export function maxOutputTokensOf(provider, model, { contextWindow = null, catalogMaxTokens = null, fallback = null } = {}) {
  const ctxNum = contextWindow == null ? NaN : Number(contextWindow);
  const validCtx = Number.isFinite(ctxNum) && ctxNum >= 1000 ? Math.round(ctxNum) : null;
  const explicit = model && provider?.maxOutputs?.[model] != null ? Number(provider.maxOutputs[model]) : NaN;
  const catalog = catalogMaxTokens == null ? NaN : Number(catalogMaxTokens);
  const fb = fallback == null ? NaN : Number(fallback);

  let chosen;
  if (Number.isFinite(explicit) && explicit >= 256) {
    chosen = Math.round(explicit);
  } else if (Number.isFinite(catalog) && catalog >= 256) {
    chosen = Math.round(catalog);
  } else if (Number.isFinite(fb) && fb >= 256) {
    chosen = Math.round(fb);
  } else {
    chosen = validCtx ? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, Math.floor(validCtx / 2)) : DEFAULT_MAX_OUTPUT_TOKENS;
  }

  if (validCtx && chosen > validCtx) {
    return Math.max(1000, Math.floor(validCtx / 2));
  }
  return chosen;
}

function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) i += 1;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

export function unquoteToml(raw) {
  const s = String(raw ?? '').trim();
  return (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1).trim() : s;
}

export function parseToml(file) {
  if (!existsSync(file)) return null;
  try {
    let section = '';
    const root = {};
    const sections = new Map();
    for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = stripTomlComment(rawLine).trim();
      if (!line) continue;
      if (/^\[\[[^\]]+\]\]$/.test(line)) {
        section = null;
        continue;
      }
      const sec = /^\[([^\]]+)\]$/.exec(line);
      if (sec) {
        section = sec[1].trim();
        if (!sections.has(section)) sections.set(section, {});
        continue;
      }
      if (section === null) continue;
      const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
      if (!kv) continue;
      const target = section ? sections.get(section) : root;
      target[kv[1]] = unquoteToml(kv[2]);
    }
    return { root, sections };
  } catch {
    return null;
  }
}

export function openCodeHeaders(endpoint, seed = 'default') {
  try {
    if (!/(?:^|\.)opencode\.ai$/i.test(new URL(String(endpoint)).hostname)) return {};
  } catch {
    return {};
  }
  return { 'x-opencode-session': `ses_${createHash('sha256').update(String(seed)).digest('hex').slice(0, 24)}` };
}
