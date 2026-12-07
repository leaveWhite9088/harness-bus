import type { ModelCatalog, ThreadItem } from './types';

export function relDir(value: string | null | undefined, root?: string): string {
  const fwd = (x: string) => x.trim().split(String.fromCharCode(92)).join('/');
  const r = fwd(root ?? '').replace(/\/+$/, '');
  let d = fwd(value ?? '');
  if (r && d.toLowerCase() === r.toLowerCase()) d = '.';
  else if (r && d.toLowerCase().startsWith(r.toLowerCase() + '/')) d = d.slice(r.length + 1);
  while (d.startsWith('./')) d = d.slice(2);
  d = d.replace(/\/+$/, '');
  if (d === '' || d === '.') return './';
  return d.startsWith('..') || /^([a-z]:|\/)/i.test(d) ? d : './' + d;
}

export function shortAgo(iso?: string | null, busy = false): string {
  if (busy) return 'now';
  if (!iso) return '';
  const diff = Math.max(0, Date.now() - Date.parse(iso));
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
  const s = ms / 1000;
  if (s < 1) return `${s.toFixed(1)} 秒`;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} 秒`;
  const m = Math.floor(s / 60);
  return `${m} 分 ${Math.round(s - m * 60)} 秒`;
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
