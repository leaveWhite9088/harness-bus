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

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function canonOrResolved(p) {
  if (!p) return null;
  try {
    return realAnchor(resolve(p));
  } catch {
    return resolve(p);
  }
}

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
    const canonCommon = canonOrResolved(commonDir);
    const repoRoot = basename(canonCommon).toLowerCase() === '.git' ? dirname(canonCommon) : canonCommon;
    return { repoRoot: canonOrResolved(repoRoot), commonDir: canonCommon, gitDir };
  } catch {
    return { repoRoot: null, commonDir: null, gitDir: null };
  }
}

export function scanOrphanWorktrees({ registeredSlotPaths = new Set(), isSlotRegistered = null } = {}) {
  const registered = new Set([...registeredSlotPaths].map((p) => normCmp(p)));
  const isReg = (p) => (typeof isSlotRegistered === 'function' ? isSlotRegistered(p) : registered.has(normCmp(p)));
  const orphans = [];
  let scannedWorkspaces = 0;

  if (!existsSync(WORKSPACES_DIR)) {
    return { orphans, scannedWorkspaces };
  }

  for (const wsId of readdirSync(WORKSPACES_DIR)) {
    const wsPath = join(WORKSPACES_DIR, wsId);
    const wsStat = lstatOrNull(wsPath);
    if (!wsStat || !wsStat.isDirectory()) continue;
    const wtRoot = join(wsPath, 'worktrees');
    const wtStat = lstatOrNull(wtRoot);
    if (!wtStat || !wtStat.isDirectory()) continue;
    scannedWorkspaces += 1;
    for (const dirName of readdirSync(wtRoot)) {
      const slotPath = join(wtRoot, dirName);
      const slotStat = lstatOrNull(slotPath);
      if (!slotStat || !slotStat.isDirectory()) continue;
      if (isReg(slotPath)) continue;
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

export async function pruneOrphanWorktrees({ registeredSlotPaths = new Set(), isSlotRegistered = null, dryRun = false } = {}) {
  const registered = new Set([...registeredSlotPaths].map((p) => normCmp(p)));
  const isReg = (p) => (typeof isSlotRegistered === 'function' ? isSlotRegistered(p) : registered.has(normCmp(p)));
  const { orphans, scannedWorkspaces } = scanOrphanWorktrees({ registeredSlotPaths, isSlotRegistered: isReg });
  if (dryRun || orphans.length === 0) {
    return { orphans, pruned: [], errors: [], scannedWorkspaces, dryRun };
  }

  const pruned = [];
  const errors = [];
  for (const item of orphans) {
    try {
      const wsCfg = readWorkspaceIsolationConfig(item.workspaceId);
      const runCleanup = async () => {
        if (isReg(item.slotPath)) return 'skipped';
        if (!lstatOrNull(item.slotPath)) return 'pruned';
        // FATAL RED LINE: Unlink all junctions/symlinks strictly inside lock before touching worktree removal.
        unlinkSafeJunctions(item.slotPath, wsCfg.symlinkDirs, { scanNested: true });
        if (item.repoRoot && item.repoExists) {
          const rem = await gitExec(['worktree', 'remove', '--force', item.slotPath], {
            cwd: item.repoRoot,
            allowFail: true,
          });
          if (rem.code !== 0 || lstatOrNull(item.slotPath)) {
            unlinkSafeJunctions(item.slotPath, wsCfg.symlinkDirs, { scanNested: true });
            safeRmDir(item.slotPath);
            await gitExec(['worktree', 'prune'], { cwd: item.repoRoot, allowFail: true });
          }
          const refSeg = sanitizeRefSegment(`${item.workspaceId}-${item.dirName}`);
          await deleteInternalRef(item.repoRoot, `refs/harness-bus/base/${refSeg}`);
          await deleteInternalRef(item.repoRoot, `refs/harness-bus/rollback/${refSeg}`);
        } else {
          safeRmDir(item.slotPath);
        }
        if (lstatOrNull(item.slotPath)) {
          throw new Error('孤儿工作树目录仍被占用，未能彻底移除');
        }
        const parent = dirname(item.slotPath);
        try {
          if (existsSync(parent) && readdirSync(parent).length === 0) {
            rmdirSync(parent);
          }
        } catch {
        }
        return 'pruned';
      };

      const outcome =
        item.repoRoot && item.repoExists
          ? await withRepoLock(item.commonDir || item.repoRoot, runCleanup)
          : await runCleanup();
      if (outcome === 'pruned') {
        pruned.push(item);
      }
    } catch (err) {
      errors.push({ slotPath: item.slotPath, error: err?.message ?? String(err) });
    }
  }

  return { orphans, pruned, errors, scannedWorkspaces, dryRun };
}
