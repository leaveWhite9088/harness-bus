import type { ThreadIsolation, ThreadItem } from './types';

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

export function hasActiveWorktreeRoom(iso: ThreadIsolation | null | undefined): boolean {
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
  if (!hasActiveWorktreeRoom(current.isolation)) return [];
  const candidates = threads.filter((t) => t.key !== current.key && t.workspaceId === current.workspaceId &&
    t.isolation?.repoRoot === current.isolation?.repoRoot && hasActiveWorktreeRoom(t.isolation));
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
  return a.key === b?.key && hasActiveWorktreeRoom(b.isolation) && a.isolation?.baseCommit === b.isolation?.baseCommit &&
    a.isolation?.createdAt === b.isolation?.createdAt;
}

export function formatIsolationBadge(iso: ThreadIsolation | null | undefined): IsolationBadgeInfo | null {
  if (!iso || iso.mode !== 'worktree') return null;
  const hasActiveRoom = hasActiveWorktreeRoom(iso);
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
