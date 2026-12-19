import type { DailyStatsRow, ModelCatalog, ThreadIsolation, ThreadItem, WorkspaceGroup } from './types';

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

/**
 * Splits a long identifier into [head, tail] for responsive CSS middle-ellipsis:
 * head truncates with `…` while tail stays pinned on the right so both ends remain readable.
 * Snaps cleanly to nearby delimiter boundaries so date/model suffixes are not sliced mid-token.
 * Returns null for short labels that do not benefit from splitting.
 */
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

  // Avoid starting the pinned tail with a stray separator or 1-2 orphan chars adjacent to a separator.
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

/** Plain-string middle truncation for non-DOM contexts such as input placeholders. */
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

export interface ChartScale {
  max: number;
  step: number;
  ticks: number[];
}

export interface DailyTrendBar {
  date: string;
  shortDate: string;
  total: number;
  done: number;
  failed: number;
  other: number;
  durationMs: number;
  durationText: string;
  heightPct: number;
  doneHeightPct: number;
  donePct: number;
  failedPct: number;
  otherPct: number;
  xPct: number;
  totalYPct: number;
  doneYPct: number;
  tooltip: string;
}

export interface DailyTrendChart {
  scale: ChartScale;
  bars: DailyTrendBar[];
  hasOther: boolean;
  hasFailed: boolean;
  hasGap: boolean;
  totalLinePath: string;
  totalAreaPath: string;
  doneLinePath: string;
}

export interface ChartPoint {
  x: number;
  y: number;
}

interface CubicSegment {
  cp1x: number;
  cp1y: number;
  cp2x: number;
  cp2y: number;
  x: number;
  y: number;
}

function computeMonotoneSegments(points: readonly ChartPoint[], minY = 0, maxY = 100): CubicSegment[] {
  const n = points.length;
  if (n < 2) return [];
  const clampY = (v: number) => Math.max(minY, Math.min(maxY, v));
  if (n === 2) {
    const p0 = points[0];
    const p1 = points[1];
    const step = p1.x - p0.x;
    const dy = p1.y - p0.y;
    return [
      {
        cp1x: p0.x + step / 3,
        cp1y: clampY(p0.y + dy / 3),
        cp2x: p1.x - step / 3,
        cp2y: clampY(p1.y - dy / 3),
        x: p1.x,
        y: clampY(p1.y),
      },
    ];
  }

  const dx = Array.from({ length: n - 1 }, () => 0);
  const d = Array.from({ length: n - 1 }, () => 0);
  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = points[i + 1].x - points[i].x;
    d[i] = dx[i] !== 0 ? (points[i + 1].y - points[i].y) / dx[i] : 0;
  }

  const m = Array.from({ length: n }, () => 0);
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  }

  for (let i = 0; i < n - 1; i += 1) {
    if (d[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const h = Math.hypot(a, b);
    if (h > 3) {
      const t = 3 / h;
      m[i] = t * a * d[i];
      m[i + 1] = t * b * d[i];
    }
  }

  const segs: CubicSegment[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const step = dx[i];
    segs.push({
      cp1x: p0.x + step / 3,
      cp1y: clampY(p0.y + (m[i] * step) / 3),
      cp2x: p1.x - step / 3,
      cp2y: clampY(p1.y - (m[i + 1] * step) / 3),
      x: p1.x,
      y: clampY(p1.y),
    });
  }
  return segs;
}

function segmentsToPath(first: ChartPoint, segs: readonly CubicSegment[], minY = 0, maxY = 100): string {
  const fmt = (v: number) => +v.toFixed(2);
  const clampY = (v: number) => Math.max(minY, Math.min(maxY, v));
  const parts = [`M ${fmt(first.x)} ${fmt(clampY(first.y))}`];
  for (const s of segs) {
    parts.push(`C ${fmt(s.cp1x)} ${fmt(s.cp1y)}, ${fmt(s.cp2x)} ${fmt(s.cp2y)}, ${fmt(s.x)} ${fmt(s.y)}`);
  }
  return parts.join(' ');
}

/** Builds a Fritsch-Carlson monotone cubic SVG path that never overshoots data bounds. */
export function buildMonotoneLinePath(points: readonly ChartPoint[], minY = 0, maxY = 100): string {
  const n = points.length;
  if (n === 0) return '';
  const fmt = (v: number) => +v.toFixed(2);
  const clampY = (v: number) => Math.max(minY, Math.min(maxY, v));
  if (n === 1) return `M ${fmt(points[0].x)} ${fmt(clampY(points[0].y))}`;
  if (n === 2) {
    return `M ${fmt(points[0].x)} ${fmt(clampY(points[0].y))} L ${fmt(points[1].x)} ${fmt(clampY(points[1].y))}`;
  }
  return segmentsToPath(points[0], computeMonotoneSegments(points, minY, maxY), minY, maxY);
}

/** Builds a monotone path constrained below (y >=) an upper-envelope series so a subset curve never crosses above total. */
function buildBoundedSubLinePath(
  points: readonly ChartPoint[],
  upperPoints: readonly ChartPoint[],
  minY = 0,
  maxY = 100,
): string {
  if (points.length < 3 || points.length !== upperPoints.length) {
    return buildMonotoneLinePath(points, minY, maxY);
  }
  const upperSegs = computeMonotoneSegments(upperPoints, minY, maxY);
  const subSegs = computeMonotoneSegments(points, minY, maxY).map((s, idx) => ({
    ...s,
    cp1y: Math.max(s.cp1y, upperSegs[idx].cp1y),
    cp2y: Math.max(s.cp2y, upperSegs[idx].cp2y),
    y: Math.max(s.y, upperSegs[idx].y),
  }));
  return segmentsToPath(points[0], subSegs, minY, maxY);
}

export function buildMonotoneAreaPath(points: readonly ChartPoint[], baseY = 100, minY = 0, maxY = 100): string {
  if (points.length < 2) return '';
  const fmt = (v: number) => +v.toFixed(2);
  const line = buildMonotoneLinePath(points, minY, maxY);
  const first = points[0];
  const last = points[points.length - 1];
  return `${line} L ${fmt(last.x)} ${fmt(baseY)} L ${fmt(first.x)} ${fmt(baseY)} Z`;
}

const NICE_STEP_BASES = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

/** Computes a clean integer Y-axis scale (top-to-zero ticks) for discrete count bar charts. */
export function niceChartScale(maxValue: number, intervals = 2): ChartScale {
  const safeIntervals = Math.max(1, Math.floor(Number.isFinite(intervals) ? intervals : 2));
  const peak = Number.isFinite(maxValue) && maxValue > 0 ? Math.ceil(maxValue) : 0;
  if (peak === 0) {
    const step = 1;
    const ticks = Array.from({ length: safeIntervals + 1 }, (_, i) => (safeIntervals - i) * step);
    return { max: safeIntervals * step, step, ticks };
  }
  const rawStep = Math.max(1, peak / safeIntervals);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  let step = 10 * mag;
  for (const base of NICE_STEP_BASES) {
    const candidate = base * mag;
    if (!Number.isInteger(candidate)) continue;
    if (candidate >= rawStep - 1e-9) {
      step = candidate;
      break;
    }
  }
  const max = step * safeIntervals;
  const ticks = Array.from({ length: safeIntervals + 1 }, (_, i) => (safeIntervals - i) * step);
  return { max, step, ticks };
}

/** Normalizes daily stats into area/line trend geometry and hover breakdown copy. */
export function buildDailyTrendChart(daily: readonly DailyStatsRow[], intervals = 2): DailyTrendChart {
  const peak = daily.reduce((m, d) => {
    const n = Number(d.total);
    return Number.isFinite(n) && n > m ? n : m;
  }, 0);
  const scale = niceChartScale(peak, intervals);
  const count = daily.length;
  const bars: DailyTrendBar[] = daily.map((d, idx) => {
    const rawTotal = Number(d.total);
    const total = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.round(rawTotal) : 0;
    const rawDone = Number(d.done);
    const done = Number.isFinite(rawDone) && rawDone > 0 ? Math.min(total, Math.round(rawDone)) : 0;
    const rawFailed = Number(d.failed);
    const failed = Number.isFinite(rawFailed) && rawFailed > 0 ? Math.min(total - done, Math.round(rawFailed)) : 0;
    const other = Math.max(0, total - done - failed);
    const rawDuration = Number(d.durationMs);
    const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : 0;
    const durationText = durationMs > 0 ? took(durationMs) : '—';
    const heightPct = total > 0 ? +Math.min(100, (total / scale.max) * 100).toFixed(2) : 0;
    const doneHeightPct = done > 0 ? +Math.min(100, (done / scale.max) * 100).toFixed(2) : 0;
    const donePct = total > 0 ? +((done / total) * 100).toFixed(2) : 0;
    const failedPct = total > 0 ? +((failed / total) * 100).toFixed(2) : 0;
    const otherPct = total > 0 ? +((other / total) * 100).toFixed(2) : 0;
    const xPct = count > 0 ? +(((idx + 0.5) / count) * 100).toFixed(2) : 50;
    const totalYPct = +(100 - heightPct).toFixed(2);
    const doneYPct = +(100 - doneHeightPct).toFixed(2);
    const shortDate = /^\d{4}-\d{2}-\d{2}$/.test(d.date) ? d.date.slice(5) : d.date;
    const breakdown = other > 0 ? `成功 ${done} · 失败/超时 ${failed} · 取消/中断 ${other}` : `成功 ${done} · 失败/超时 ${failed}`;
    const tooltip = `${d.date}：共 ${total} 次（${breakdown}）· 当日总耗时 ${durationText}`;
    return {
      date: d.date,
      shortDate,
      total,
      done,
      failed,
      other,
      durationMs,
      durationText,
      heightPct,
      doneHeightPct,
      donePct,
      failedPct,
      otherPct,
      xPct,
      totalYPct,
      doneYPct,
      tooltip,
    };
  });
  const totalPoints = bars.map((b) => ({ x: b.xPct, y: b.totalYPct }));
  const donePoints = bars.map((b) => ({ x: b.xPct, y: b.doneYPct }));
  return {
    scale,
    bars,
    hasOther: bars.some((b) => b.other > 0),
    hasFailed: bars.some((b) => b.failed > 0),
    hasGap: bars.some((b) => b.done < b.total),
    totalLinePath: buildMonotoneLinePath(totalPoints),
    totalAreaPath: buildMonotoneAreaPath(totalPoints, 100),
    doneLinePath: buildBoundedSubLinePath(donePoints, totalPoints),
  };
}

export type IsolationTone = 'accent' | 'warn' | 'danger' | 'muted';

export const ISOLATION_TONE_CLASSES: Record<IsolationTone, string> = {
  accent: 'border-accent-line bg-accent-soft text-accent',
  warn: 'border-warn-line bg-warn-bg text-warn',
  danger: 'border-bad-line bg-bad-bg text-danger',
  muted: 'border-line-2/90 bg-bg/80 text-muted',
};

export interface IsolationBadgeInfo {
  tone: IsolationTone;
  shortLabel: string;
  label: string;
  portText: string | null;
  diffText: string | null;
  title: string;
  hasActiveRoom: boolean;
}

function activeRoom(iso: ThreadIsolation | null | undefined) {
  return Boolean(iso?.mode === 'worktree' && iso.baseCommit && iso.state !== 'removed');
}

function normalizeRelPath(raw: string | null | undefined): string {
  return String(raw ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
}

function normalizeDir(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const clean = normalizeRelPath(trimmed);
  return clean || '.';
}

function diffFilePaths(thread: ThreadItem): Set<string> {
  const out = new Set<string>();
  for (const file of thread.isolation?.lastDiff?.files ?? []) {
    const p = normalizeRelPath(file.path);
    if (p) out.add(p);
    const old = normalizeRelPath(file.oldPath);
    if (old) out.add(old);
  }
  return out;
}

function parentDirsOf(paths: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const p of paths) {
    const slash = p.lastIndexOf('/');
    if (slash > 0) out.add(p.slice(0, slash));
  }
  return out;
}

function overlapCount(a: Set<string>, b: Set<string>): number {
  let count = 0;
  for (const item of a) {
    if (b.has(item)) count += 1;
  }
  return count;
}

export function comparisonPeers(current: ThreadItem, threads: ThreadItem[]) {
  if (!activeRoom(current.isolation)) return [];
  const candidates = threads.filter((t) => t.key !== current.key && t.workspaceId === current.workspaceId &&
    t.isolation?.repoRoot === current.isolation?.repoRoot && activeRoom(t.isolation));
  if (candidates.length <= 1) return candidates;
  const currentFiles = diffFilePaths(current);
  const currentParents = parentDirsOf(currentFiles);
  const currentDir = normalizeDir(current.dir);
  return candidates
    .map((thread, index) => {
      const files = diffFilePaths(thread);
      const fileOverlap = overlapCount(currentFiles, files);
      const dirOverlap = overlapCount(currentParents, parentDirsOf(files));
      const peerDir = normalizeDir(thread.dir);
      const sameDir = currentDir !== null && peerDir !== null && currentDir === peerDir ? 1 : 0;
      return { thread, index, fileOverlap, dirOverlap, sameDir };
    })
    .sort((a, b) =>
      b.fileOverlap - a.fileOverlap ||
      b.dirOverlap - a.dirOverlap ||
      b.sameDir - a.sameDir ||
      a.index - b.index,
    )
    .map((entry) => entry.thread);
}

export function sameRoom(a: ThreadItem, b: ThreadItem | undefined) {
  return a.key === b?.key && activeRoom(b.isolation) && a.isolation?.baseCommit === b.isolation?.baseCommit &&
    a.isolation?.createdAt === b.isolation?.createdAt;
}

export function formatFileBytes(bytes: number | null | undefined): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${Math.round(n)} B`;
}

export function formatIsolationBadge(iso: ThreadIsolation | null | undefined): IsolationBadgeInfo | null {
  if (!iso || iso.mode !== 'worktree') return null;
  const hasActiveRoom = activeRoom(iso);
  const portText = iso.ports ? `:${iso.ports.start}-${iso.ports.end}` : null;
  const lastDiff = iso.lastDiff ?? null;
  const skippedCount = lastDiff?.skippedLargeFiles?.length ?? 0;
  const diffText = lastDiff
    ? lastDiff.hasChanges
      ? `${lastDiff.changedFiles} 文件 (+${lastDiff.addedLines}/-${lastDiff.deletedLines})${skippedCount > 0 ? ` · 含 ${skippedCount} 大文件` : ''}`
      : skippedCount > 0
        ? `${skippedCount} 个大文件未入快照`
        : '无净改动'
    : null;

  let tone: IsolationTone = 'muted';
  let shortLabel = '隔离';
  let label = '隔离 · 已拆待重铺';
  if (iso.state === 'conflicted') {
    tone = 'danger';
    shortLabel = '冲突';
    label = iso.conflicts?.length ? `隔离 · 冲突 (${iso.conflicts.length})` : '隔离 · 冲突';
  } else if (iso.state === 'pending_review') {
    if (lastDiff?.hasChanges) {
      tone = 'warn';
      shortLabel = '待收编';
      label = skippedCount > 0
        ? `隔离 · 待收编 (${lastDiff.changedFiles} 文件 + ${skippedCount} 大文件)`
        : `隔离 · 待收编 (${lastDiff.changedFiles} 文件)`;
    } else if (skippedCount > 0) {
      tone = 'warn';
      shortLabel = '大文件';
      label = `隔离 · 含大文件 (${skippedCount})`;
    } else {
      tone = 'muted';
      shortLabel = '隔离';
      label = '隔离 · 待验收';
    }
  } else if (iso.state === 'active') {
    tone = 'accent';
    shortLabel = '隔离';
    label = '隔离 · 施工中';
  } else if (hasActiveRoom) {
    tone = 'accent';
    shortLabel = '隔离';
    label = '隔离 · 运行中';
  }

  const parts = [label];
  if (diffText) parts.push(`净改动 ${diffText}`);
  if (portText) parts.push(`端口 ${portText}`);
  if (iso.linkedDirs?.length) parts.push(`共享链接 ${iso.linkedDirs.length} 项`);
  if (iso.slotPath) parts.push(iso.slotPath);

  return {
    tone,
    shortLabel,
    label,
    portText,
    diffText,
    title: parts.join(' · '),
    hasActiveRoom,
  };
}

export type WorkspaceFilterMode = 'all' | 'active';

export interface WorkspaceFilterOptions {
  hideFinishedEphemeral?: boolean;
  selectedKey?: string | null;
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

export function isFinishedEphemeral(t: ThreadItem): boolean {
  return Boolean(t.ephemeral) && !t.busy && !(t.waiting > 0) && !activeRoom(t.isolation);
}

export function filterWorkspaceGroups(
  workspaces: WorkspaceGroup[],
  query: string,
  filter: WorkspaceFilterMode = 'all',
  options?: WorkspaceFilterOptions,
): WorkspaceGroup[] {
  const q = query.trim().toLowerCase();
  const hideEphemeral = Boolean(options?.hideFinishedEphemeral) && filter === 'all' && !q;
  const selectedKey = options?.selectedKey || null;
  if (!q && filter === 'all' && !hideEphemeral) return workspaces;
  return workspaces
    .map((ws) => {
      const wsHit = Boolean(q) && (ws.label.toLowerCase().includes(q) || ws.root.toLowerCase().includes(q));
      const threads = ws.threads.filter((t) => {
        if (filter === 'active' && !t.busy && !(t.waiting > 0)) return false;
        if (hideEphemeral && isFinishedEphemeral(t) && t.key !== selectedKey) return false;
        if (!q || wsHit) return true;
        const isoBadge = formatIsolationBadge(t.isolation);
        return [
          t.title,
          t.topic,
          t.id,
          t.type,
          t.role,
          t.model,
          t.preferModel,
          t.activeEffort,
          t.effort,
          t.provider?.id,
          t.provider?.model,
          t.providerDetached?.providerId,
          isoBadge?.label,
          t.isolation?.mode,
        ].some((v) => String(v ?? '').toLowerCase().includes(q));
      });
      return { ...ws, threads };
    })
    .filter((ws) => ws.threads.length > 0);
}

export interface WorkspaceExpandedOptions {
  saved?: Record<string, boolean>;
  selectedKey?: string | null;
  forceExpandAll?: boolean;
}

export function resolveWorkspaceExpandedMap(
  workspaces: WorkspaceGroup[],
  options: WorkspaceExpandedOptions = {},
): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (workspaces.length === 0) return result;
  if (options.forceExpandAll) {
    for (const ws of workspaces) result[ws.id] = true;
    return result;
  }

  const saved = options.saved ?? {};
  const selectedKey = options.selectedKey || null;
  let hasExplicitExpanded = false;
  let hasSmartHit = false;

  for (const ws of workspaces) {
    const hasSelected = Boolean(selectedKey) && ws.threads.some((t) => t.key === selectedKey);
    const hasActive = ws.threads.some((t) => t.busy || t.waiting > 0);
    if (hasSelected || hasActive) hasSmartHit = true;

    if (Object.hasOwn(saved, ws.id)) {
      const expanded = Boolean(saved[ws.id]);
      result[ws.id] = expanded;
      if (expanded) hasExplicitExpanded = true;
    } else {
      result[ws.id] = hasSelected || hasActive;
    }
  }

  if (!hasExplicitExpanded && !hasSmartHit && !Object.hasOwn(saved, workspaces[0].id)) {
    result[workspaces[0].id] = true;
  }

  return result;
}
