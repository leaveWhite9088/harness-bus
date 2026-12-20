import { took } from './format.ts';
import type { DailyStatsRow, WorkspaceGroup, WorkspaceStatsRow } from './types';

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

export function shouldShowDailyLabel(idx: number, count: number): boolean {
  if (count <= 14) return true;
  if (idx === 0 || idx === count - 1) return true;
  const step = Math.ceil(count / 10);
  if (idx % step !== 0) return false;
  return count - 1 - idx >= Math.max(2, Math.ceil(step / 2));
}

export function mergeStatsWorkspaceOptions(
  liveWorkspaces: readonly Pick<WorkspaceGroup, 'id' | 'label'>[] = [],
  statsWorkspaces: readonly Pick<WorkspaceStatsRow, 'workspaceId' | 'label'>[] = [],
  extraStatsWorkspaces: readonly Pick<WorkspaceStatsRow, 'workspaceId' | 'label'>[] = [],
  selectedWorkspace = '',
): { value: string; label: string }[] {
  const seen = new Map<string, string>();
  for (const w of liveWorkspaces) {
    if (w.id) seen.set(w.id, w.label || w.id);
  }
  for (const w of statsWorkspaces) {
    if (w.workspaceId && !seen.has(w.workspaceId)) seen.set(w.workspaceId, w.label || w.workspaceId);
  }
  for (const w of extraStatsWorkspaces) {
    if (w.workspaceId && !seen.has(w.workspaceId)) seen.set(w.workspaceId, w.label || w.workspaceId);
  }
  if (selectedWorkspace && !seen.has(selectedWorkspace)) {
    seen.set(selectedWorkspace, selectedWorkspace);
  }
  return [
    { value: '', label: '全部工作区' },
    ...[...seen.entries()].map(([value, label]) => ({ value, label })),
  ];
}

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
