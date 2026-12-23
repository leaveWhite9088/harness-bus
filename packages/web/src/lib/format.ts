import type { CliAvailability, ModelCatalog, ThreadItem } from './types';

export function shortAgo(iso?: string | null, busy = false, now = Date.now()): string {
  if (busy) return 'now';
  if (!iso) return '';
  const diff = Math.max(0, now - Date.parse(iso));
  if (!Number.isFinite(diff)) return '';
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export function clock(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return `${hm}:${pad(d.getSeconds())}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export function took(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 10) return `${s.toFixed(1)} 秒`;
  const total = Math.round(s);
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  return `${m} 分 ${total % 60} 秒`;
}

export function parseSize(text: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(text);
  if (!m) return 0;
  return Math.round(Number(m[1]) * (m[2] ? (m[2].toLowerCase() === 'm' ? 1_000_000 : 1000) : 1));
}

export function sizeText(n: number): string {
  if (n >= 1_000_000 && n % 100_000 === 0) return `${n / 1_000_000}M`;
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}K`;
  return String(n);
}

export function parseModelIds(text: string): string[] {
  return [...new Set(String(text ?? '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean))];
}

export function validateModelContext(raw: string): string | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const n = parseSize(text);
  if (n < 1000 || n > 1e8) return '上下文须在 1K–100M 之间（如 200K、1M）';
  return null;
}

export function validateModelMaxOutput(raw: string): string | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const n = parseSize(text);
  if (n < 256 || n > 1e7) return '最大输出须在 256–10M 之间（如 32K、64K）';
  return null;
}

export function buildSelectedModelLimits(
  modelsText: string,
  contexts: Record<string, string>,
  maxOutputs: Record<string, string>,
): { contexts: Record<string, number>; maxOutputs: Record<string, number>; errors: Record<string, { context?: string; maxOutput?: string }> } {
  const selected = parseModelIds(modelsText);
  const outContexts: Record<string, number> = {};
  const outMaxOutputs: Record<string, number> = {};
  const errors: Record<string, { context?: string; maxOutput?: string }> = {};
  for (const m of selected) {
    const rawCtx = contexts[m] ?? '';
    const ctxErr = validateModelContext(rawCtx);
    if (ctxErr) errors[m] = { ...errors[m], context: ctxErr };
    else if (rawCtx.trim()) outContexts[m] = parseSize(rawCtx);

    const rawOut = maxOutputs[m] ?? '';
    const outErr = validateModelMaxOutput(rawOut);
    if (outErr) errors[m] = { ...errors[m], maxOutput: outErr };
    else if (rawOut.trim()) outMaxOutputs[m] = parseSize(rawOut);
  }
  return { contexts: outContexts, maxOutputs: outMaxOutputs, errors };
}

export const slug = (name: string, taken: string[] = [], fallback = 'item') => {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || fallback;
  let id = base;
  for (let n = 2; taken.includes(id); n += 1) id = `${base}-${n}`;
  return id;
};

export const oneLine = (t: string, n: number) => {
  const x = t.split(/\s+/).join(' ').trim();
  return x.length > n ? `${x.slice(0, n)}…` : x;
};

function charDisplayUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x2e7f ? 2 : 1;
}

const TAIL_SEPARATORS = new Set(['-', '_', '/', '.', ' ']);

export function splitMiddleText(text: string, minUnits = 14, maxTailUnits = 9): [string, string] | null {
  const chars = Array.from(String(text ?? ''));
  if (chars.length <= 6) return null;
  let totalUnits = 0;
  for (const ch of chars) totalUnits += charDisplayUnits(ch);
  if (totalUnits <= minUnits) return null;

  const tailRatio = maxTailUnits >= 10 ? 0.44 : 0.38;
  const tailBudget = Math.min(maxTailUnits, Math.floor(totalUnits * tailRatio));
  if (tailBudget < 3) return null;

  let tailUnits = 0;
  let splitIdx = chars.length;
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const u = charDisplayUnits(chars[i]);
    if (tailUnits + u > tailBudget) break;
    tailUnits += u;
    splitIdx = i;
  }
  if (splitIdx <= 1 || splitIdx >= chars.length) return null;

  if (TAIL_SEPARATORS.has(chars[splitIdx]) && splitIdx + 1 < chars.length && chars.length - (splitIdx + 1) >= 4) {
    splitIdx += 1;
  } else if (!TAIL_SEPARATORS.has(chars[splitIdx - 1])) {
    let snapped = false;
    for (let offset = 1; offset <= 2; offset += 1) {
      const idx = splitIdx + offset;
      if (idx + 1 < chars.length && TAIL_SEPARATORS.has(chars[idx]) && chars.length - (idx + 1) >= 4) {
        splitIdx = idx + 1;
        snapped = true;
        break;
      }
    }
    if (!snapped) {
      let extraUnits = 0;
      for (let offset = 1; offset <= 2; offset += 1) {
        const prev = splitIdx - offset;
        if (prev < 2) break;
        extraUnits += charDisplayUnits(chars[prev]);
        if (tailUnits + extraUnits > maxTailUnits) break;
        if (TAIL_SEPARATORS.has(chars[prev - 1]) && totalUnits - (tailUnits + extraUnits) >= 4) {
          splitIdx = prev;
          break;
        }
      }
    }
  }
  if (splitIdx <= 1 || splitIdx >= chars.length) return null;
  return [chars.slice(0, splitIdx).join(''), chars.slice(splitIdx).join('')];
}

export function middleEllipsis(text: string, maxUnits = 30, maxTailUnits = 9): string {
  const raw = String(text ?? '');
  const chars = Array.from(raw);
  let totalUnits = 0;
  for (const ch of chars) totalUnits += charDisplayUnits(ch);
  if (totalUnits <= maxUnits) return raw;

  const tailBudget = Math.min(maxTailUnits, Math.max(3, Math.floor((maxUnits - 1) * 0.38)));
  let tailUnits = 0;
  let tailStart = chars.length;
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const u = charDisplayUnits(chars[i]);
    if (tailUnits + u > tailBudget) break;
    tailUnits += u;
    tailStart = i;
  }

  const headBudget = Math.max(2, maxUnits - 1 - tailUnits);
  let headUnits = 0;
  let headEnd = 0;
  for (let i = 0; i < tailStart; i += 1) {
    const u = charDisplayUnits(chars[i]);
    if (headUnits + u > headBudget) break;
    headUnits += u;
    headEnd = i + 1;
  }
  if (headEnd <= 0 || tailStart >= chars.length || headEnd >= tailStart) return raw;
  return `${chars.slice(0, headEnd).join('')}…${chars.slice(tailStart).join('')}`;
}

export function cliOption(type: string, clis?: CliAvailability[]) {
  const cli = clis?.find((c) => c.type === type);
  if (!cli?.service) return { value: type, label: type, modelType: type };
  const status = cli.serviceStatus;
  const state = status ? { unconfigured: '未配置', online: '在线', offline: '离线' }[status.state] : cli.installed ? '已配置，未探测' : '未配置';
  const service = { state, version: status?.version, detail: status?.detail ?? (cli.installed ? null : cli.authHint) };
  return { value: type, label: `${cli.label} Core · 只读 · ${state}`, service, modelType: undefined };
}

export function modelLabel(value: string, name?: string | null): string {
  const label = name || value;
  const slash = value.indexOf('/');
  if (slash <= 0 || label.includes('/')) return label;
  return `${value.slice(0, slash)} · ${label}`;
}

export function modelName(catalog: ModelCatalog | undefined, value: string | null | undefined): string | null {
  if (!value) return null;
  const found = catalog?.models.find((m) => m.value === value);
  return found ? modelLabel(found.value, found.name) : (value.split(':')[2] ?? value);
}

export function threadEffort(t: Pick<ThreadItem, 'activeEffort' | 'effort'>): string | null {
  const raw = String(t.activeEffort ?? t.effort ?? '').trim();
  return raw && raw.toLowerCase() !== 'default' ? raw : null;
}

export function formatModelWithEffort(model: string | null | undefined, effort: string | null | undefined): string {
  const m = String(model ?? '').trim();
  const rawE = String(effort ?? '').trim();
  const e = rawE && rawE.toLowerCase() !== 'default' ? rawE : '';
  if (m && e) return `${m} (${e})`;
  if (m) return m;
  return e ? `(${e})` : '';
}

export function threadLlm(t: ThreadItem, catalog?: ModelCatalog, providerName?: (id: string) => string) {
  if (t.provider) return { text: `${providerName?.(t.provider.id) ?? t.provider.id} · ${t.provider.model}`, faint: false };
  const value = t.model ?? t.preferModel ?? catalog?.default ?? null;
  return { text: modelName(catalog, value), faint: !t.model };
}

export function effortOptions(levels: { value: string; name: string }[] | undefined | null, current: string | null | undefined, saved = ''): { value: string; label: string }[] {
  const out = [{ value: '', label: current ? `默认（${current}）` : '默认' }, ...(levels ?? []).filter((l) => l.value !== 'default').map((l) => ({ value: l.value, label: l.name || l.value }))];
  if (saved && !out.some((o) => o.value === saved)) out.push({ value: saved, label: saved });
  return out;
}

export function compactNumber(n: number | null | undefined): string {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(v));
}

export function formatPercent(rate: number | null | undefined): string {
  const v = Number(rate);
  if (!Number.isFinite(v)) return '0.0%';
  return `${(Math.max(0, Math.min(1, v)) * 100).toFixed(1)}%`;
}

export function formatFileBytes(bytes: number | null | undefined): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${Math.round(n)} B`;
}

export function threadIdLabel(t: Pick<ThreadItem, 'topic' | 'id'>): string {
  return t.topic || t.id;
}

export function threadDisplayName(t: Pick<ThreadItem, 'title' | 'topic' | 'id'>): string {
  return t.title?.trim() || t.topic || t.id;
}

export function threadHasCustomTitle(t: Pick<ThreadItem, 'title' | 'topic' | 'id'>): boolean {
  const title = t.title?.trim();
  return Boolean(title && title !== (t.topic || t.id));
}
