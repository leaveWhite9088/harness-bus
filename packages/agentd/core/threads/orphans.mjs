import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { WORKSPACES_DIR } from '../base/index.mjs';
import { deleteInternalRef, gitExec, safeRmDir, sanitizeRefSegment, withRepoLock } from './git.mjs';
import { realAnchor } from './paths.mjs';
import { unlinkSafeJunctions } from './worktree.mjs';
import { readWorkspaceIsolationConfig } from './workspace-config.mjs';

const normCmp = (p) => {
  let s = resolve(String(p));
  try {
    s = realAnchor(s);
  } catch {
  }
  s = s.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

function inferRepoRootFromWorktree(slotPath) {
  const dotGit = join(slotPath, '.git');
  try {
    const st = lstatSync(dotGit);
    if (!st.isFile()) return { repoRoot: null, commonDir: null, gitDir: null };
    const text = readFileSync(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/im.exec(text);
    if (!m) return { repoRoot: null, commonDir: null, gitDir: null };
    const gitDir = resolve(slotPath, m[1].trim());
    let commonDir = null;
    const commonFile = join(gitDir, 'commondir');
    if (existsSync(commonFile)) {
      const relCommon = readFileSync(commonFile, 'utf8').trim();
      if (relCommon) commonDir = resolve(gitDir, relCommon);
    }
    if (!commonDir) {
      const normalized = gitDir.replace(/\\/g, '/');
      const idx = normalized.lastIndexOf('/worktrees/');
      if (idx > 0) commonDir = resolve(normalized.slice(0, idx));
    }
    if (!commonDir) return { repoRoot: null, commonDir: null, gitDir };
    const repoRoot = basename(commonDir).toLowerCase() === '.git' ? dirname(commonDir) : commonDir;
    return { repoRoot, commonDir, gitDir };
  } catch {
    return { repoRoot: null, commonDir: null, gitDir: null };
  }
}

export function scanOrphanWorktrees({ registeredSlotPaths = new Set() } = {}) {
  const registered = new Set([...registeredSlotPaths].map((p) => normCmp(p)));
  const orphans = [];
  let scannedWorkspaces = 0;

  if (!existsSync(WORKSPACES_DIR)) {
    return { orphans, scannedWorkspaces };
  }

  for (const wsId of readdirSync(WORKSPACES_DIR)) {
    const wtRoot = join(WORKSPACES_DIR, wsId, 'worktrees');
    if (!existsSync(wtRoot)) continue;
    try {
      if (!lstatSync(wtRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    scannedWorkspaces += 1;
    for (const dirName of readdirSync(wtRoot)) {
      const slotPath = join(wtRoot, dirName);
      try {
        if (!lstatSync(slotPath).isDirectory()) continue;
      } catch {
        continue;
      }
      if (registered.has(normCmp(slotPath))) continue;
      const inferred = inferRepoRootFromWorktree(slotPath);
      const repoExists = Boolean(inferred.repoRoot && existsSync(inferred.repoRoot));
      orphans.push({
        workspaceId: wsId,
        dirName,
        slotPath,
        repoRoot: inferred.repoRoot,
        commonDir: inferred.commonDir,
        repoExists,
      });
    }
  }

  return { orphans, scannedWorkspaces };
}

export async function pruneOrphanWorktrees({ registeredSlotPaths = new Set(), dryRun = false } = {}) {
  const { orphans, scannedWorkspaces } = scanOrphanWorktrees({ registeredSlotPaths });
  if (dryRun || orphans.length === 0) {
    return { orphans, pruned: [], errors: [], scannedWorkspaces, dryRun };
  }

  const pruned = [];
  const errors = [];
  for (const item of orphans) {
    try {
      const wsCfg = readWorkspaceIsolationConfig(item.workspaceId);
      // Unlink any junctions/symlinks inside orphan before removing directory (never follow links)
      unlinkSafeJunctions(item.slotPath, wsCfg.symlinkDirs, { scanNested: true });
      if (item.repoRoot && item.repoExists) {
        await withRepoLock(item.commonDir || item.repoRoot, async () => {
          const rem = await gitExec(['worktree', 'remove', '--force', item.slotPath], {
            cwd: item.repoRoot,
            allowFail: true,
          });
          if (rem.code !== 0 || existsSync(item.slotPath)) {
            unlinkSafeJunctions(item.slotPath, wsCfg.symlinkDirs, { scanNested: true });
            safeRmDir(item.slotPath);
            await gitExec(['worktree', 'prune'], { cwd: item.repoRoot, allowFail: true });
          }
          const refSeg = sanitizeRefSegment(`${item.workspaceId}-${item.dirName}`);
          await deleteInternalRef(item.repoRoot, `refs/harness-bus/base/${refSeg}`);
          await deleteInternalRef(item.repoRoot, `refs/harness-bus/rollback/${refSeg}`);
        });
      } else {
        safeRmDir(item.slotPath);
      }
      const parent = dirname(item.slotPath);
      try {
        if (existsSync(parent) && readdirSync(parent).length === 0) {
          rmdirSync(parent);
        }
      } catch {
      }
      pruned.push(item);
    } catch (err) {
      errors.push({ slotPath: item.slotPath, error: err?.message ?? String(err) });
    }
  }

  return { orphans, pruned, errors, scannedWorkspaces, dryRun };
}
