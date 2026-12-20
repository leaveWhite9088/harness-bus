import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  HEAVY_GIT_TIMEOUT_MS,
  SNAPSHOT_ENV,
  deleteInternalRef,
  gitExec,
  isGitTransportFailure,
  pinInternalRef,
  roomRollbackRefName,
  safeRmDir,
  summarizeGitError,
} from './git-exec.mjs';
import {
  PATHSPEC_BATCH_SIZE,
  collectOutOfConePaths,
  computeNetDiff,
  isPathInCone,
  lstatOrNull,
  normConeKey,
  normalizeScopeDirs,
  parseNameStatusZ,
  snapshotDirToCommit,
} from './git-snapshot.mjs';
import { canonicalDir, pathCompareKey, resolveInside } from './paths.mjs';

const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const DEFAULT_CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

function parseMergeTreeOutput(raw, exitCode) {
  const tokens = String(raw ?? '').split('\0');
  const treeHash = (tokens[0] ?? '').trim();
  if (exitCode === 0) {
    return { treeHash, conflicts: [], messages: [] };
  }
  const conflicts = [];
  const messages = [];
  let idx = 1;
  while (idx < tokens.length && tokens[idx] !== '') {
    conflicts.push(tokens[idx]);
    idx++;
  }
  idx++;
  while (idx < tokens.length) {
    const countRaw = tokens[idx];
    if (!countRaw) {
      idx++;
      continue;
    }
    const pathCount = Number(countRaw);
    if (Number.isInteger(pathCount) && pathCount >= 0 && idx + 2 + pathCount < tokens.length) {
      const msg = String(tokens[idx + 2 + pathCount] ?? '').trim();
      if (msg) messages.push(msg);
      idx += 3 + pathCount;
    } else {
      const m = countRaw.trim();
      if (m) messages.push(m);
      idx++;
    }
  }
  return { treeHash, conflicts: [...new Set(conflicts)], messages };
}

function validateRelativePath(relPath) {
  const raw = String(relPath ?? '');
  const clean = process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw;
  if (!clean || clean.startsWith('/') || clean.split('/').some((seg) => seg === '..' || seg === '')) {
    throw new Error(`非法相对路径: "${relPath}"`);
  }
  return clean;
}

function resolveLeafNoFollow(repoRoot, relPath) {
  const clean = validateRelativePath(relPath);
  const parentRel = dirname(clean);
  const safeParent = parentRel === '.' ? canonicalDir(repoRoot) : resolveInside(repoRoot, parentRel);
  return join(safeParent, basename(clean));
}

function isDeletedPath(relPath, deleteSet, deleteSetLower, caseInsensitive) {
  return deleteSet.has(relPath) || (caseInsensitive && deleteSetLower.has(relPath.toLowerCase()));
}

function findDeletedAncestor(relPath, deleteSet, deleteSetLower, caseInsensitive) {
  const parts = relPath.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const ancRel = parts.slice(0, i).join('/');
    if (isDeletedPath(ancRel, deleteSet, deleteSetLower, caseInsensitive)) return ancRel;
  }
  return null;
}

function isDirectoryFullyClearedByDeletes(repoRoot, dirRel, deleteSet, deleteSetLower, caseInsensitive) {
  const prefix = `${dirRel}/`;
  const prefixLower = prefix.toLowerCase();
  const hasDeletedChild = caseInsensitive
    ? [...deleteSetLower].some((p) => p.startsWith(prefixLower))
    : [...deleteSet].some((p) => p.startsWith(prefix));
  if (!hasDeletedChild) return false;

  const walk = (curRel) => {
    const curAbs = resolveLeafNoFollow(repoRoot, curRel);
    let entries;
    try {
      entries = readdirSync(curAbs, { withFileTypes: true });
    } catch {
      return false;
    }
    if (entries.length === 0) return false;
    for (const ent of entries) {
      if (ent.name === '.git') return false;
      const childRel = `${curRel}/${ent.name}`;
      const st = lstatOrNull(join(curAbs, ent.name));
      if (!st) continue;
      if (st.isDirectory()) {
        if (!walk(childRel)) return false;
      } else if (!isDeletedPath(childRel, deleteSet, deleteSetLower, caseInsensitive)) {
        return false;
      }
    }
    return true;
  };
  return walk(dirRel);
}

function removeEmptyParentDirs(repoRoot, filePath) {
  const canonRoot = canonicalDir(repoRoot);
  const rootCmp = pathCompareKey(canonRoot);
  const sep = process.platform === 'win32' ? '\\' : '/';
  let cur = dirname(filePath);
  while (cur) {
    const curCmp = pathCompareKey(cur);
    if (curCmp === rootCmp || !curCmp.startsWith(`${rootCmp}${sep}`)) break;
    try {
      const items = readdirSync(cur);
      if (items.length > 0) break;
      rmdirSync(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

async function checkoutPathsFromTree(repoRoot, treeOid, relPaths) {
  if (!relPaths.length) return;
  const tmp = mkdtempSync(join(tmpdir(), 'hbus-git-chk-'));
  const tempIndex = join(tmp, 'index');
  const env = { ...SNAPSHOT_ENV, GIT_INDEX_FILE: tempIndex };
  try {
    await gitExec(['-c', 'core.safecrlf=false', '--no-optional-locks', 'read-tree', treeOid], {
      cwd: repoRoot,
      env,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });
    await gitExec(
      ['-c', 'core.safecrlf=false', '--no-optional-locks', '--work-tree', repoRoot, 'checkout-index', '--force', '--stdin', '-z'],
      { cwd: repoRoot, env, input: `${relPaths.join('\0')}\0`, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
    );
  } finally {
    safeRmDir(tmp);
  }
}

export async function applyTreeDelta(
  repoRoot,
  fromCommit,
  toTree,
  { beforeWriteHook = null, changes: precomputedChanges = null, caseInsensitive = DEFAULT_CASE_INSENSITIVE } = {},
) {
  const changes = Array.isArray(precomputedChanges)
    ? precomputedChanges
    : parseNameStatusZ(
        (
          await gitExec(['--no-optional-locks', 'diff-tree', '-r', '--name-status', '-z', fromCommit, toTree], {
            cwd: repoRoot,
            timeoutMs: HEAVY_GIT_TIMEOUT_MS,
          })
        ).stdout,
      );
  if (!changes.length) return [];

  const toDelete = [];
  const toCheckout = [];
  const rollbackCheckout = [];
  const createdByAbsorb = [];
  const deleteSet = new Set(changes.filter((c) => c.status === 'D').map((c) => validateRelativePath(c.path)));
  const deleteSetLower = new Set([...deleteSet].map((p) => p.toLowerCase()));

  for (const ch of changes) {
    const cleanPath = validateRelativePath(ch.path);
    if (ch.status === 'D') {
      resolveLeafNoFollow(repoRoot, cleanPath);
      toDelete.push(cleanPath);
      rollbackCheckout.push(cleanPath);
    } else if (ch.status === 'A') {
      const deletedAnc = findDeletedAncestor(cleanPath, deleteSet, deleteSetLower, caseInsensitive);
      if (deletedAnc) {
        resolveLeafNoFollow(repoRoot, deletedAnc);
      } else {
        const leaf = resolveLeafNoFollow(repoRoot, cleanPath);
        const existing = lstatOrNull(leaf);
        const allowedExisting =
          !existing ||
          isDeletedPath(cleanPath, deleteSet, deleteSetLower, caseInsensitive) ||
          (existing.isDirectory() && isDirectoryFullyClearedByDeletes(repoRoot, cleanPath, deleteSet, deleteSetLower, caseInsensitive));
        if (!allowedExisting) {
          throw new Error(
            `收编中止：主目录中已存在未被起点快照追踪的本地文件或目录 "${cleanPath}"，为避免静默覆盖已取消收编`,
          );
        }
      }
      toCheckout.push(cleanPath);
      createdByAbsorb.push(cleanPath);
    } else {
      const leaf = resolveLeafNoFollow(repoRoot, cleanPath);
      const existing = lstatOrNull(leaf);
      if (existing && existing.isDirectory()) {
        throw new Error(
          `收编中止：主目录中的 "${cleanPath}" 已变为目录，为避免覆盖目录内容已取消收编`,
        );
      }
      toCheckout.push(cleanPath);
      rollbackCheckout.push(cleanPath);
    }
  }

  const checkedAncestors = new Set();
  for (const rel of toCheckout) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const ancRel = parts.slice(0, i).join('/');
      if (isDeletedPath(ancRel, deleteSet, deleteSetLower, caseInsensitive)) break;
      const ancKey = caseInsensitive ? ancRel.toLowerCase() : ancRel;
      if (checkedAncestors.has(ancKey)) continue;
      checkedAncestors.add(ancKey);
      const ancSt = lstatOrNull(resolveLeafNoFollow(repoRoot, ancRel));
      if (ancSt && !ancSt.isDirectory()) {
        throw new Error(
          `收编中止：主目录中已存在未被起点快照追踪的本地文件或目录 "${ancRel}"，为避免静默覆盖已取消收编`,
        );
      }
    }
  }

  if (toDelete.length > 0) {
    const sparseCfg = await gitExec(['--no-optional-locks', 'config', '--bool', '--get', 'core.sparseCheckout'], {
      cwd: repoRoot,
      allowFail: true,
    });
    if (sparseCfg.code === 0 && sparseCfg.stdout.trim() === 'true') {
      const litEnv = { ...SNAPSHOT_ENV, GIT_LITERAL_PATHSPECS: '1' };
      for (let i = 0; i < toDelete.length; i += PATHSPEC_BATCH_SIZE) {
        const batch = toDelete.slice(i, i + PATHSPEC_BATCH_SIZE);
        const lsRes = await gitExec(['--no-optional-locks', 'ls-files', '-t', '-z', '--', ...batch], {
          cwd: repoRoot,
          env: litEnv,
          timeoutMs: HEAVY_GIT_TIMEOUT_MS,
        });
        for (const rec of lsRes.stdout.split('\0')) {
          if (!rec || rec.length < 3 || rec[0] !== 'S' || rec[1] !== ' ') continue;
          const rel = rec.slice(2);
          if (!lstatOrNull(resolveLeafNoFollow(repoRoot, rel))) {
            throw new Error(
              `收编中止：主目录开启了稀疏检出且删除目标 "${rel}" 未检出到主目录磁盘，无法在不改动主仓暂存区的前提下落地删除；请先在主目录检出对应路径后再收编`,
            );
          }
        }
      }
    }
  }

  try {
    if (typeof beforeWriteHook === 'function') await beforeWriteHook({ toDelete, toCheckout });
    for (const rel of toDelete) {
      const leaf = resolveLeafNoFollow(repoRoot, rel);
      const st = lstatOrNull(leaf);
      if (st && !st.isDirectory()) {
        unlinkSync(leaf);
        removeEmptyParentDirs(repoRoot, leaf);
      }
    }
    if (toCheckout.length > 0) {
      await checkoutPathsFromTree(repoRoot, toTree, toCheckout);
    }
    return changes;
  } catch (err) {
    const rollbackErrors = [];
    for (const rel of createdByAbsorb) {
      try {
        const deletedAnc = findDeletedAncestor(rel, deleteSet, deleteSetLower, caseInsensitive);
        if (deletedAnc) {
          const ancSt = lstatOrNull(resolveLeafNoFollow(repoRoot, deletedAnc));
          if (!ancSt || !ancSt.isDirectory()) continue;
        }
        const leaf = resolveLeafNoFollow(repoRoot, rel);
        const st = lstatOrNull(leaf);
        if (st && !st.isDirectory()) {
          unlinkSync(leaf);
          removeEmptyParentDirs(repoRoot, leaf);
        }
      } catch (rbErr) {
        rollbackErrors.push(`${rel}: ${rbErr?.message ?? rbErr}`);
      }
    }
    if (rollbackCheckout.length > 0) {
      try {
        await checkoutPathsFromTree(repoRoot, fromCommit, rollbackCheckout);
      } catch (rbErr) {
        rollbackErrors.push(`checkout-index: ${rbErr?.message ?? rbErr}`);
      }
    }
    if (rollbackErrors.length > 0) {
      err.rollbackFailed = true;
      err.rollbackCommit = fromCommit;
      err.rollbackErrors = rollbackErrors;
    }
    throw err;
  }
}

function labelConflictMarkers(repoRoot, conflictPaths, { mainCommit, baseCommit, roomCommit, roomLabel }) {
  if (!HEX_OID_RE.test(String(mainCommit ?? '')) || !HEX_OID_RE.test(String(roomCommit ?? ''))) return;
  const hasBaseOid = HEX_OID_RE.test(String(baseCommit ?? ''));
  const cleanLabel = String(roomLabel || 'worktree').replace(/[\r\n]+/g, ' ').trim() || 'worktree';
  const oursRe = new RegExp(`^(<{7,}) ${mainCommit}(?::([^\\r\\n]+))?(?=\\r?$)`, 'gm');
  const baseRe = hasBaseOid ? new RegExp(`^(\\|{7,}) ${baseCommit}(?::([^\\r\\n]+))?(?=\\r?$)`, 'gm') : null;
  const theirsRe = new RegExp(`^(>{7,}) ${roomCommit}(?::([^\\r\\n]+))?(?=\\r?$)`, 'gm');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (const rel of conflictPaths ?? []) {
    let leaf;
    try {
      leaf = resolveLeafNoFollow(repoRoot, rel);
    } catch {
      continue;
    }
    const st = lstatOrNull(leaf);
    if (!st || !st.isFile()) continue;
    try {
      const buf = readFileSync(leaf);
      if (buf.includes(0)) continue;
      let text;
      try {
        text = decoder.decode(buf);
      } catch {
        continue;
      }
      if (!text.includes(mainCommit) && !text.includes(roomCommit) && (!hasBaseOid || !text.includes(baseCommit))) continue;
      let updated = text
        .replace(oursRe, (_, m, p) => `${m} 主目录 (current)${p ? `:${p}` : ''}`)
        .replace(theirsRe, (_, m, p) => `${m} 隔离房间 (${cleanLabel})${p ? `:${p}` : ''}`);
      if (baseRe) updated = updated.replace(baseRe, (_, m, p) => `${m} 起点快照 (base)${p ? `:${p}` : ''}`);
      if (updated !== text) writeFileSync(leaf, updated, 'utf8');
    } catch {
    }
  }
}

async function collectCrossScopeRenameTargets(repoRoot, baseCommit, headCommit, effectiveScope, seedExtraPaths, extraEnv) {
  if (!effectiveScope || !baseCommit || !headCommit || baseCommit === headCommit) return [];
  const res = await gitExec(
    ['--no-optional-locks', 'diff-tree', '-r', '--name-status', '--find-renames', '--diff-filter=RC', '-z', baseCommit, headCommit],
    { cwd: repoRoot, env: extraEnv, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
  );
  const seedKeys = new Set(seedExtraPaths.map((p) => normConeKey(p)));
  const related = (p) => Boolean(p && (isPathInCone(p, effectiveScope) || seedKeys.has(normConeKey(p))));
  const extra = [];
  for (const ent of parseNameStatusZ(res.stdout)) {
    if (!related(ent.oldPath) && !related(ent.path)) continue;
    if (ent.oldPath && !isPathInCone(ent.oldPath, effectiveScope)) extra.push(ent.oldPath);
    if (ent.path && !isPathInCone(ent.path, effectiveScope)) extra.push(ent.path);
  }
  return extra;
}

async function computeScopedMainMerge({
  repoRoot,
  baseCommit,
  headCommit,
  roomCommit,
  diffFiles,
  excludePaths,
  effectiveScope,
  extraEnv = null,
  label,
  errorPrefix,
}) {
  const extraScopePaths = [];
  const extraKeySet = new Set();
  const addExtra = (p) => {
    if (!p || !effectiveScope || isPathInCone(p, effectiveScope)) return;
    const key = normConeKey(p);
    if (extraKeySet.has(key)) return;
    extraKeySet.add(key);
    extraScopePaths.push(p);
  };

  if (effectiveScope) {
    for (const p of collectOutOfConePaths(diffFiles, effectiveScope)) addExtra(p);
    const renamed = await collectCrossScopeRenameTargets(repoRoot, baseCommit, headCommit, effectiveScope, extraScopePaths, extraEnv);
    for (const p of renamed) addExtra(p);
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const mainSnap = await snapshotDirToCommit(repoRoot, headCommit, {
      label,
      excludePaths,
      extraEnv,
      scopeDirs: effectiveScope,
      extraScopePaths,
      includeOutOfScopeFiles: false,
    });
    const mergeRes = await gitExec(
      ['--no-optional-locks', 'merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${baseCommit}`, mainSnap.commitHash, roomCommit],
      { cwd: repoRoot, env: extraEnv, allowFail: true, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
    );
    if (isGitTransportFailure(mergeRes) || (mergeRes.code !== 0 && mergeRes.code !== 1)) {
      throw new Error(
        `${errorPrefix} (${mergeRes.code}): ${summarizeGitError(mergeRes.stderr, mergeRes.stdout, mergeRes.error?.message)}`,
      );
    }
    const parsed = parseMergeTreeOutput(mergeRes.stdout, mergeRes.code);
    if (!parsed.treeHash) {
      throw new Error(`${errorPrefix}: no merged tree returned (${summarizeGitError(mergeRes.stderr, mergeRes.stdout)})`);
    }
    const deltaRes = await gitExec(
      ['--no-optional-locks', 'diff-tree', '-r', '--name-status', '-z', mainSnap.commitHash, parsed.treeHash],
      { cwd: repoRoot, env: extraEnv, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
    );
    const delta = parseNameStatusZ(deltaRes.stdout);

    if (effectiveScope) {
      const uncovered = [];
      for (const ch of delta) {
        if (ch.path && !isPathInCone(ch.path, effectiveScope) && !extraKeySet.has(normConeKey(ch.path))) {
          uncovered.push(ch.path);
        }
      }
      for (const cp of parsed.conflicts) {
        if (cp && !isPathInCone(cp, effectiveScope) && !extraKeySet.has(normConeKey(cp))) {
          uncovered.push(cp);
        }
      }
      if (uncovered.length > 0) {
        if (attempt === 0) {
          for (const p of uncovered) addExtra(p);
          continue;
        }
        throw new Error(
          `收编中止：合并结果涉及未被主仓快照覆盖的范围外路径 (${[...new Set(uncovered)].slice(0, 5).join(', ')})，为避免覆盖主目录本地改动已取消`,
        );
      }
    }

    return { mainSnap, mergeRes, parsed, delta };
  }
}

export async function absorbWorktreeToMain({
  repoRoot,
  worktreeRoot,
  baseCommit,
  wsId = '',
  threadId = '',
  roomLabel = null,
  excludePaths = [],
  scopeDirs = null,
  extraScopePaths = [],
  beforeWriteHook = null,
}) {
  const cleanScope = normalizeScopeDirs(scopeDirs);
  const effectiveScope = cleanScope.length > 0 ? cleanScope : null;
  const diff = await computeNetDiff(worktreeRoot, baseCommit, {
    includePatch: false,
    excludePaths,
    scopeDirs: effectiveScope,
    extraScopePaths,
    hostRepoRoot: repoRoot,
  });
  if (!diff.hasChanges) {
    return {
      absorbed: true,
      changed: false,
      conflicted: false,
      conflicts: [],
      conflictMessages: [],
      diff,
    };
  }

  const headRes = await gitExec(['--no-optional-locks', 'rev-parse', 'HEAD'], { cwd: repoRoot });
  const headCommit = headRes.stdout.trim();
  const { mainSnap, mergeRes, parsed, delta } = await computeScopedMainMerge({
    repoRoot,
    baseCommit,
    headCommit,
    roomCommit: diff.roomCommit,
    diffFiles: diff.files,
    excludePaths,
    effectiveScope,
    label: 'harness-bus absorb-rollback',
    errorPrefix: 'git merge-tree failed',
  });

  const rollbackRef = roomRollbackRefName(wsId, threadId);
  await pinInternalRef(repoRoot, rollbackRef, mainSnap.commitHash);
  let preserveRollbackRef = false;
  try {
    await applyTreeDelta(repoRoot, mainSnap.commitHash, parsed.treeHash, { beforeWriteHook, changes: delta });
    if (mergeRes.code === 1 && parsed.conflicts.length > 0) {
      labelConflictMarkers(repoRoot, parsed.conflicts, {
        mainCommit: mainSnap.commitHash,
        baseCommit,
        roomCommit: diff.roomCommit,
        roomLabel: roomLabel || threadId,
      });
    }

    return {
      absorbed: mergeRes.code === 0,
      changed: true,
      conflicted: mergeRes.code === 1,
      conflicts: parsed.conflicts,
      conflictMessages: parsed.messages,
      diff,
    };
  } catch (err) {
    if (err?.rollbackFailed) {
      preserveRollbackRef = true;
      err.rollbackRef = rollbackRef;
      err.rollbackCommit = err.rollbackCommit || mainSnap.commitHash;
      const detail = Array.isArray(err.rollbackErrors) ? err.rollbackErrors.slice(0, 3).join('; ') : '';
      err.message = `${err.message}（自动回滚未完全成功${detail ? `: ${detail}` : ''}；已保留收编前主目录快照引用 ${rollbackRef} -> ${err.rollbackCommit}，可通过 git checkout ${err.rollbackCommit} -- <path> 手动恢复）`;
    }
    throw err;
  } finally {
    if (!preserveRollbackRef) {
      await deleteInternalRef(repoRoot, rollbackRef);
    }
  }
}

export async function probeReadOnlyMergeConflict({
  repoRoot,
  commonDir = null,
  worktreeRoot,
  baseCommit,
  excludePaths = [],
  scopeDirs = null,
  extraScopePaths = [],
}) {
  const cleanScope = normalizeScopeDirs(scopeDirs);
  const effectiveScope = cleanScope.length > 0 ? cleanScope : null;
  const gitCommon = commonDir || join(repoRoot, '.git');
  const tmpObjDir = mkdtempSync(join(tmpdir(), 'hbus-git-obj-'));
  const roEnv = {
    GIT_OBJECT_DIRECTORY: tmpObjDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitCommon, 'objects'),
  };
  try {
    const diff = await computeNetDiff(worktreeRoot, baseCommit, {
      includePatch: false,
      excludePaths,
      extraEnv: roEnv,
      scopeDirs: effectiveScope,
      extraScopePaths,
      hostRepoRoot: repoRoot,
    });
    if (!diff.hasChanges) {
      return {
        hasChanges: false,
        conflicted: false,
        conflicts: [],
        changedFiles: 0,
        skippedLargeFiles: diff.skippedLargeFiles ?? [],
      };
    }
    const headRes = await gitExec(['--no-optional-locks', 'rev-parse', 'HEAD'], { cwd: repoRoot, env: roEnv });
    const headCommit = headRes.stdout.trim();
    const { mergeRes, parsed } = await computeScopedMainMerge({
      repoRoot,
      baseCommit,
      headCommit,
      roomCommit: diff.roomCommit,
      diffFiles: diff.files,
      excludePaths,
      effectiveScope,
      extraEnv: roEnv,
      label: 'harness-bus drift-probe',
      errorPrefix: 'git merge-tree probe failed',
    });
    return {
      hasChanges: true,
      conflicted: mergeRes.code === 1,
      conflicts: parsed.conflicts,
      changedFiles: diff.changedFiles,
      skippedLargeFiles: diff.skippedLargeFiles ?? [],
    };
  } finally {
    safeRmDir(tmpObjDir);
  }
}
