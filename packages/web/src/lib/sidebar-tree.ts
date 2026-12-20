import type { ThreadItem, WorkspaceGroup } from './types';
import { formatIsolationBadge, hasActiveWorktreeRoom } from './worktree-ui.ts';

export type WorkspaceFilterMode = 'all' | 'active';

export interface WorkspaceFilterOptions {
  hideFinishedEphemeral?: boolean;
  selectedKey?: string | null;
}

export function isFinishedEphemeral(t: ThreadItem): boolean {
  return Boolean(t.ephemeral) && !t.busy && !(t.waiting > 0) && !hasActiveWorktreeRoom(t.isolation);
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
