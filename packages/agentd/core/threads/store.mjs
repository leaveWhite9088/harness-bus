import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PROJECT_SEP, WORKSPACES_DIR, atomicWriteJson, ensureDir } from '../base/index.mjs';
import { samePath } from './paths.mjs';

export const SEP = PROJECT_SEP;
export const keyOf = (workspaceId, threadId) => `${workspaceId}${SEP}${threadId}`;
const NAMED_KEEP_MAX = 15;
const EPHEMERAL_KEEP_MAX = 20;
export const EPHEMERAL_KEEP_MS = 24 * 3600 * 1000;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function checkId(kind, id) {
  if (!ID_RE.test(String(id ?? ''))) {
    throw new Error(`${kind} id must be 1-64 safe characters starting with a letter or digit`);
  }
}

const workspaceFile = (workspaceId) => join(WORKSPACES_DIR, workspaceId, 'threads.json');

const workspaces = new Map();

export function allWorkspaces() {
  return [...workspaces.values()];
}

export function getWorkspace(id) {
  return workspaces.get(id) ?? null;
}

export function findWorkspaceByRoot(root) {
  for (const ws of workspaces.values()) {
    if (samePath(ws.root, root)) return ws;
  }
  return null;
}

function sortByRecency(entries, busyIds) {
  entries.sort((a, b) => {
    const busyDiff = Number(Boolean(busyIds?.has(b.item.id))) - Number(Boolean(busyIds?.has(a.item.id)));
    if (busyDiff !== 0) return busyDiff;
    const timeDiff = String(b.item.lastActiveAt || b.item.createdAt || '').localeCompare(String(a.item.lastActiveAt || a.item.createdAt || ''));
    if (timeDiff !== 0) return timeDiff;
    return a.idx - b.idx;
  });
}

function pruneThreadList(
  list,
  { now = Date.now(), namedKeepMax = NAMED_KEEP_MAX, keepMax = EPHEMERAL_KEEP_MAX, keepMs = EPHEMERAL_KEEP_MS, busyIds = null } = {},
) {
  const named = [];
  const ephemeral = [];
  (list ?? []).forEach((item, idx) => {
    if (!item.ephemeral) {
      named.push({ item, idx });
      return;
    }
    const ts = Date.parse(item.lastActiveAt || item.createdAt || '') || now;
    if (busyIds?.has(item.id) || now - ts <= keepMs) ephemeral.push({ item, idx });
  });
  sortByRecency(named, busyIds);
  sortByRecency(ephemeral, busyIds);
  const busyNamed = busyIds ? named.filter((e) => busyIds.has(e.item.id)).length : 0;
  const busyEphemeral = busyIds ? ephemeral.filter((e) => busyIds.has(e.item.id)).length : 0;
  return [
    ...named.slice(0, Math.max(namedKeepMax, busyNamed)).map((e) => e.item),
    ...ephemeral.slice(0, Math.max(keepMax, busyEphemeral)).map((e) => e.item),
  ];
}

export function saveWorkspace(ws, { busyIds = null, namedKeepMax = NAMED_KEEP_MAX } = {}) {
  const before = Array.isArray(ws.threads) ? ws.threads : [];
  const trimmed = pruneThreadList(before, { busyIds, namedKeepMax });
  const keptIds = new Set(trimmed.map((t) => t.id));
  const dropped = before.filter((t) => !keptIds.has(t.id));
  ws.threads = trimmed;
  const payload = {
    id: ws.id,
    root: ws.root,
    label: ws.label || basename(ws.root) || ws.id,
    updatedAt: ws.updatedAt || new Date().toISOString(),
    threads: trimmed,
  };
  ensureDir(join(WORKSPACES_DIR, ws.id));
  atomicWriteJson(workspaceFile(ws.id), payload);
  return { dropped };
}

export function upsertWorkspace({ id, root, label }) {
  let ws = workspaces.get(id);
  if (!ws) {
    ws = {
      id,
      root,
      label: label || basename(root) || id,
      updatedAt: new Date().toISOString(),
      threads: [],
    };
    workspaces.set(id, ws);
    saveWorkspace(ws);
  }
  return ws;
}

export function deleteWorkspace(id) {
  workspaces.delete(id);
  const dir = join(WORKSPACES_DIR, id);
  try {
    rmSync(workspaceFile(id), { force: true });
    if (existsSync(dir) && readdirSync(dir).length === 0) {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
  }
}

export function resetIsolationToRemoved(iso, { warnings } = {}) {
  if (!iso || typeof iso !== 'object') return iso;
  iso.state = 'removed';
  iso.baseCommit = null;
  iso.baseRef = null;
  iso.baseRefName = null;
  iso.ports = null;
  iso.linkedDirs = [];
  iso.sparseDirs = null;
  iso.trackedExtraPaths = [];
  iso.lastDiff = null;
  iso.conflicts = [];
  if (warnings !== undefined) iso.warnings = warnings;
  delete iso.idleNotice;
  return iso;
}

export function loadWorkspacesFromDisk() {
  workspaces.clear();
  if (!existsSync(WORKSPACES_DIR)) return [];
  for (const name of readdirSync(WORKSPACES_DIR)) {
    const dir = join(WORKSPACES_DIR, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
      const file = workspaceFile(name);
      if (!existsSync(file)) continue;
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object' || !raw.root) continue;
      let cleanedStaleIso = false;
      const staleBaseRefs = [];
      const loaded = Array.isArray(raw.threads)
        ? raw.threads.map((t) => {
            const copy = { ...t, ephemeral: Boolean(t.ephemeral) };
            if (copy.isolation?.mode === 'worktree') {
              const aliveOnDisk = Boolean(copy.isolation.baseCommit && existsSync(copy.isolation.slotPath));
              if (
                !aliveOnDisk &&
                (copy.isolation.state !== 'removed' ||
                  copy.isolation.baseCommit ||
                  copy.isolation.ports ||
                  copy.isolation.baseRefName ||
                  copy.isolation.sparseDirs ||
                  copy.isolation.trackedExtraPaths?.length)
              ) {
                cleanedStaleIso = true;
                if (copy.isolation.repoRoot && copy.isolation.baseRefName) {
                  staleBaseRefs.push({
                    repoRoot: copy.isolation.repoRoot,
                    commonDir: copy.isolation.commonDir || copy.isolation.repoRoot,
                    refName: copy.isolation.baseRefName,
                  });
                }
                copy.isolation = resetIsolationToRemoved({ ...copy.isolation });
              } else if (aliveOnDisk && copy.isolation.state === 'active') {
                cleanedStaleIso = true;
                copy.isolation = { ...copy.isolation, state: 'pending_review' };
              }
            }
            return copy;
          })
        : [];
      const protectedIds = new Set(
        loaded
          .filter((t) => t.isolation?.mode === 'worktree' && t.isolation.baseCommit && existsSync(t.isolation.slotPath))
          .map((t) => t.id),
      );
      const ws = {
        id: String(raw.id || name),
        root: String(raw.root),
        label: String(raw.label || basename(String(raw.root)) || name),
        updatedAt: raw.updatedAt || new Date().toISOString(),
        threads: pruneThreadList(loaded, { busyIds: protectedIds }),
      };
      if (cleanedStaleIso) ws._needsPersist = true;
      if (staleBaseRefs.length > 0) ws._staleBaseRefs = staleBaseRefs;
      workspaces.set(ws.id, ws);
    } catch (err) {
      process.stderr.write(`[threads] 读取工作区 ${name} 失败: ${err?.message ?? err}\n`);
    }
  }
  return [...workspaces.values()];
}

export function clearMemoryStore() {
  workspaces.clear();
}
