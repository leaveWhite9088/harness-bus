import { existsSync, mkdirSync, readdirSync, rmdirSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { WORKSPACES_DIR } from '../base/index.mjs';
import { isDefaultIsolateRole } from '../prompts/index.mjs';
import { copyIgnoredConfigs } from './copy-ignored.mjs';
import {
  DEFAULT_MAX_DIFF_CHARS,
  HEAVY_GIT_TIMEOUT_MS,
  absorbWorktreeToMain,
  computeNetDiff,
  deleteInternalRef,
  detectGitRepo,
  gitExec,
  isPathInCone,
  lstatOrNull,
  normConeKey,
  normalizeScopeDirs,
  pinInternalRef,
  probeReadOnlyMergeConflict,
  resolveBaseRef,
  roomBaseRefName,
  roomKeyOf,
  safeRmDir,
  snapshotDirToCommit,
  withRepoLock,
  worktreeSlotDirName,
} from './git.mjs';
import { runIsolationHook } from './hooks.mjs';
import { canonicalDir, pathCompareKey, realAnchor, relativeInside, resolveInside, workspaceIdOf } from './paths.mjs';
import { allocatePortBlock, releasePortBlock } from './ports.mjs';
import { findWorkspaceByRoot, resetIsolationToRemoved } from './store.mjs';
import { readWorkspaceIsolationConfig } from './workspace-config.mjs';

const COMMON_DEP_DIRS = ['node_modules', '.venv'];
const CASE_INSENSITIVE_PLATFORM = process.platform === 'win32' || process.platform === 'darwin';

export function isWriteRole(role, roleDef = null) {
  return isDefaultIsolateRole(role, roleDef);
}

function worktreeSlotPath(wsId, threadId) {
  return join(WORKSPACES_DIR, wsId, 'worktrees', worktreeSlotDirName(threadId));
}

export function isWorktreeThread(th) {
  return th?.isolation?.mode === 'worktree';
}

export function hasActiveWorktree(th) {
  return Boolean(isWorktreeThread(th) && th.isolation.baseCommit && existsSync(th.isolation.slotPath));
}

export function worktreeWorkCwd(isolation, dir = '.', { caseInsensitive = CASE_INSENSITIVE_PLATFORM } = {}) {
  if (!isolation || isolation.mode !== 'worktree') return null;
  const anchor = isolation.repoAnchorDir && isolation.repoAnchorDir !== '.' ? isolation.repoAnchorDir : null;
  if (anchor) {
    const cleanDir = String(dir ?? '.').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || '.';
    const dirCmp = caseInsensitive ? cleanDir.toLowerCase() : cleanDir;
    const ancCmp = caseInsensitive ? anchor.toLowerCase() : anchor;
    let inner = '.';
    if (dirCmp === ancCmp) inner = '.';
    else if (dirCmp.startsWith(`${ancCmp}/`)) inner = cleanDir.slice(anchor.length + 1);
    return resolve(isolation.slotPath, inner);
  }
  const sub = isolation.repoSubDir && isolation.repoSubDir !== '.' ? isolation.repoSubDir : '.';
  return resolve(isolation.slotPath, sub, dir || '.');
}

function missingSubDirLabel(iso, th, cwd) {
  const rel = relative(iso.slotPath, cwd).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (rel && rel !== '.' && !rel.startsWith('..')) return rel;
  if (iso.repoSubDir && iso.repoSubDir !== '.') return iso.repoSubDir;
  return th.dir || '.';
}

export function viewIsolation(isolation) {
  if (!isolation || isolation.mode !== 'worktree') return null;
  return {
    mode: 'worktree',
    state: isolation.state ?? 'removed',
    repoRoot: isolation.repoRoot,
    repoSubDir: isolation.repoSubDir ?? '.',
    slotPath: isolation.slotPath,
    baseCommit: isolation.baseCommit ?? null,
    baseRef: isolation.baseRef ?? null,
    createdAt: isolation.createdAt ?? null,
    ports: isolation.ports ? { start: isolation.ports.start, end: isolation.ports.end } : null,
    linkedDirs: Array.isArray(isolation.linkedDirs) ? [...isolation.linkedDirs] : [],
    sparseDirs: Array.isArray(isolation.sparseDirs) && isolation.sparseDirs.length > 0 ? [...isolation.sparseDirs] : null,
    lastDiff: isolation.lastDiff ?? null,
    conflicts: Array.isArray(isolation.conflicts) ? [...isolation.conflicts] : [],
    warnings: Array.isArray(isolation.warnings) ? [...isolation.warnings] : [],
  };
}

export function compactDiffSummary(diff) {
  if (!diff) return null;
  const skippedLargeFiles = Array.isArray(diff.skippedLargeFiles)
    ? diff.skippedLargeFiles.slice(0, 30).map((f) => ({ path: f.path, bytes: Number(f.bytes ?? 0) }))
    : [];
  return {
    hasChanges: Boolean(diff.hasChanges),
    changedFiles: Number(diff.changedFiles ?? 0),
    addedLines: Number(diff.addedLines ?? 0),
    deletedLines: Number(diff.deletedLines ?? 0),
    hasUntracked: Boolean(diff.hasUntracked),
    dependencyManifests: Array.isArray(diff.dependencyManifests) ? [...diff.dependencyManifests] : [],
    files: Array.isArray(diff.files) ? diff.files.slice(0, 30) : [],
    ...(skippedLargeFiles.length ? { skippedLargeFiles } : {}),
  };
}

export function isolationRulesFor(th) {
  if (!isWorktreeThread(th)) return null;
  const lines = [
    '## 隔离工作树执行边界',
    '- 当前工作目录是 Harness Bus 为本次任务创建的独立 Git 隔离工作树房间，改动不会直接污染主目录。',
    '- 严禁在房间内执行 `git worktree` 创建嵌套工作树，严禁切换/删除仓库分支，严禁执行 `git push` 或改动远端配置。',
    '- 请专注在当前工作目录内完成代码修改并执行必要验证；修改的收编或放弃由主代理在验收后统一决定。',
  ];
  const linked = th.isolation?.linkedDirs;
  if (Array.isArray(linked) && linked.length > 0) {
    lines.push(
      `- 共享依赖目录（${linked.join(', ')}）通过快捷链接挂载自宿主主目录，为严格只读：严禁在房间内直接安装、升级或删除包覆盖共享目录；如需新增或调整依赖，仅修改依赖清单文件，由主代理收编回主目录后统一安装。`,
    );
  }
  const sparse = th.isolation?.sparseDirs;
  if (Array.isArray(sparse) && sparse.length > 0) {
    lines.push(
      `- 当前隔离房间已启用稀疏检出，仅检出目标子目录（${sparse.join(', ')}）及根目录共享文件，其他兄弟目录未检出属正常现象；请勿将其误判为文件丢失，也不要随意执行 \`git sparse-checkout disable\`。`,
    );
  }
  return lines.join('\n');
}

export function isolationEnvFor(ws, th) {
  if (!isWorktreeThread(th)) return {};
  const iso = th.isolation;
  return {
    HARNESS_BUS_WORKTREE: iso.slotPath,
    HARNESS_BUS_REPO_ROOT: iso.repoRoot,
    HARNESS_BUS_THREAD_ID: th.id,
    HARNESS_BUS_WORKSPACE_ID: ws.id,
    ...(iso.baseCommit ? { HARNESS_BUS_BASE_COMMIT: iso.baseCommit } : {}),
    ...(iso.ports ? { HARNESS_BUS_PORT: String(iso.ports.start), HARNESS_BUS_PORT_END: String(iso.ports.end) } : {}),
  };
}

export function hydrateRoomPorts(ws, th) {
  if (!hasActiveWorktree(th)) return false;
  const roomKey = roomKeyOf(ws.id, th.id);
  const prevStart = th.isolation.ports?.start ?? null;
  const block = allocatePortBlock(roomKey, prevStart);
  const changed = !th.isolation.ports || th.isolation.ports.start !== block.start || th.isolation.ports.end !== block.end;
  th.isolation.ports = { start: block.start, end: block.end };
  return changed;
}

export function isolationConfigForRepo(repoRoot, fallbackWsId = null) {
  const wsId = repoRoot ? (findWorkspaceByRoot(repoRoot)?.id ?? workspaceIdOf(repoRoot)) : fallbackWsId;
  return readWorkspaceIsolationConfig(wsId);
}

export async function decideIsolationMode({ isolate = null, baseRef = null, role = null, roleDef = null, cwd }) {
  const cleanBase = baseRef != null && String(baseRef).trim() ? String(baseRef).trim() : null;
  if (isolate === false && cleanBase) {
    throw new Error('不能同时指定直通模式（--no-worktree）与隔离基线（--base）');
  }
  const explicitWorktree = isolate === true || Boolean(cleanBase);
  if (isolate === false) {
    return { mode: 'direct', repo: null, baseRef: null };
  }
  const shouldTryWorktree = explicitWorktree || isWriteRole(role, roleDef);
  if (!shouldTryWorktree) {
    return { mode: 'direct', repo: null, baseRef: null };
  }
  const repo = await detectGitRepo(cwd);
  if (!repo.isGit) {
    if (explicitWorktree) {
      throw new Error('目标目录不是 Git 仓库，无法开启工作树隔离（绝不静默降级回主目录）');
    }
    return { mode: 'direct', repo: null, baseRef: null };
  }
  if (!repo.gitSupportsMergeTree) {
    const verLabel = repo.gitVersion ? `当前 Git ${repo.gitVersion}` : '当前 Git 版本过旧';
    if (explicitWorktree) {
      throw new Error(
        `${verLabel} 低于 2.40，不支持工作树三方无痕收编（git merge-tree --merge-base），请升级 Git 至 2.40 及以上版本或改用直通模式（--no-worktree）`,
      );
    }
    return {
      mode: 'direct',
      repo: null,
      baseRef: null,
      directWriteNotice: `提示: ${verLabel} 低于 2.40，暂不支持自动工作树隔离与三方收编，已自动回退直通模式直接修改主目录；建议升级 Git 至 2.40 及以上版本。`,
    };
  }
  if (!repo.hasHead) {
    if (explicitWorktree) {
      throw new Error('目标 Git 仓库尚无任何提交记录，无法创建隔离工作树；请先提交一次基线代码或改用直通模式');
    }
    return { mode: 'direct', repo: null, baseRef: null };
  }
  if (cleanBase) {
    await resolveBaseRef(repo.repoRoot, cleanBase);
  }
  return { mode: 'worktree', repo, baseRef: cleanBase };
}

export function createInitialIsolation({ wsId, wsRoot, threadId, repo, baseRef = null }) {
  let repoSubDir = '.';
  let repoAnchorDir = '.';
  try {
    repoSubDir = relativeInside(repo.repoRoot, wsRoot);
  } catch {
    repoAnchorDir = relativeInside(wsRoot, repo.repoRoot);
  }
  return {
    mode: 'worktree',
    repoRoot: repo.repoRoot,
    commonDir: repo.commonDir ?? repo.repoRoot,
    repoSubDir,
    ...(repoAnchorDir !== '.' ? { repoAnchorDir } : {}),
    slotPath: worktreeSlotPath(wsId, threadId),
    state: 'removed',
    baseCommit: null,
    baseRef: baseRef || null,
    baseRefName: null,
    createdAt: null,
    ports: null,
    linkedDirs: [],
    sparseDirs: null,
    trackedExtraPaths: [],
    lastDiff: null,
    conflicts: [],
    warnings: [],
  };
}

function resolveSparseDirs(iso, dir) {
  const rel = relativeInside(iso.slotPath, worktreeWorkCwd(iso, dir));
  if (!rel || rel === '.') return null;
  let resolved = rel;
  try {
    const candidate = resolveInside(iso.repoRoot, rel);
    if (existsSync(candidate)) {
      const canonRel = relativeInside(iso.repoRoot, canonicalDir(candidate));
      if (canonRel && canonRel !== '.') resolved = canonRel;
    }
  } catch {
  }
  const clean = normalizeScopeDirs([resolved]);
  return clean.length > 0 ? clean : null;
}

function repoLockTarget(iso) {
  return iso.commonDir || iso.repoRoot;
}

function removeSingleLinkNode(linkPath) {
  const st = lstatOrNull(linkPath);
  if (!st || !st.isSymbolicLink()) return false;
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      unlinkSync(linkPath);
    } catch (err) {
      lastErr = err;
      try {
        rmdirSync(linkPath);
      } catch (err2) {
        lastErr = err2;
      }
    }
    if (!lstatOrNull(linkPath)) return true;
  }
  throw new Error(`安全中断拆房：无法解绑快捷链接 "${linkPath}" (${lastErr?.message ?? 'still exists'})`);
}

const MAX_SYMLINK_SCAN_DEPTH = 64;

function unlinkSymlinksBounded(dir, depthLeft, currentDepth = 0) {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    const full = join(dir, ent.name);
    const st = lstatOrNull(full);
    if (!st) continue;
    // Check symlink/junction BEFORE skipping .git so a spoofed .git link is never left behind.
    if (st.isSymbolicLink()) {
      removeSingleLinkNode(full);
      continue;
    }
    if (ent.name === '.git') continue;
    if (st.isDirectory()) {
      if (depthLeft <= 0) {
        throw new Error(`安全中断拆房：目录层级超过安全扫描上限 (${currentDepth})，拒绝在不确认无链接时删除 "${full}"`);
      }
      unlinkSymlinksBounded(full, depthLeft - 1, currentDepth + 1);
    }
  }
}

// FATAL RED LINE: Always unlink junctions/symlinks as link nodes BEFORE removing worktree
// so neither git worktree remove nor rmSync can ever recurse into host dependency directories.
export function unlinkSafeJunctions(slotPath, linkedDirs = [], { scanNested = true } = {}) {
  if (!slotPath) return;
  const rootSt = lstatOrNull(slotPath);
  if (!rootSt) return;
  if (rootSt.isSymbolicLink()) {
    removeSingleLinkNode(slotPath);
    return;
  }
  if (!rootSt.isDirectory()) return;

  for (const rel of linkedDirs ?? []) {
    const clean = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean || clean.split('/').some((seg) => seg === '..' || !seg)) continue;
    const parentRel = dirname(clean);
    let safeParent;
    try {
      safeParent = parentRel === '.' ? slotPath : resolveInside(slotPath, parentRel);
    } catch {
      continue;
    }
    const candidate = join(safeParent, basename(clean));
    removeSingleLinkNode(candidate);
  }
  // Full acyclic directory walk (never descends into link targets); throws if any link cannot be unlinked.
  unlinkSymlinksBounded(slotPath, scanNested ? MAX_SYMLINK_SCAN_DEPTH : 0, 0);
}

function createSafeJunctions(repoRoot, slotPath, symlinkDirs = []) {
  const linked = [];
  const warnings = [];
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const canonRoot = pathCompareKey(realAnchor(repoRoot));
  for (const rel of symlinkDirs ?? []) {
    try {
      const safeSrc = resolveInside(repoRoot, rel);
      if (pathCompareKey(realAnchor(safeSrc)) === canonRoot) {
        warnings.push(`跳过快捷链接 ${rel}：禁止将主仓根目录本身挂载为快捷链接`);
        continue;
      }
      if (!existsSync(safeSrc) || !statSync(safeSrc).isDirectory()) {
        warnings.push(`跳过快捷链接 ${rel}：主目录中不存在该目录`);
        continue;
      }
      const parentRel = dirname(rel);
      const safeDestParent = parentRel === '.' ? slotPath : resolveInside(slotPath, parentRel);
      const destLeaf = join(safeDestParent, basename(rel));
      if (lstatOrNull(destLeaf)) {
        warnings.push(`跳过快捷链接 ${rel}：隔离房间中已存在同名路径`);
        continue;
      }
      mkdirSync(safeDestParent, { recursive: true });
      symlinkSync(safeSrc, destLeaf, linkType);
      linked.push(rel);
    } catch (err) {
      warnings.push(`创建快捷链接 ${rel} 失败: ${err?.message ?? String(err)}`);
    }
  }
  return { linked, warnings };
}

function pruneEmptyWorktreesDir(slotPath) {
  const parent = dirname(slotPath);
  try {
    if (existsSync(parent) && readdirSync(parent).length === 0) {
      rmdirSync(parent);
    }
  } catch {
  }
}

async function runCleanupHookIfConfigured(ws, iso, { hookEnv = null, hookCwd = null } = {}) {
  const warnings = [];
  const slotPath = iso.slotPath;
  if (!ws || !slotPath) return warnings;
  const st = lstatOrNull(slotPath);
  if (!st || !st.isDirectory()) return warnings;
  const cfg = isolationConfigForRepo(iso.repoRoot, ws.id);
  if (!cfg.cleanup) return warnings;
  const resolvedCwd = hookCwd && existsSync(hookCwd) ? hookCwd : slotPath;
  const hookRes = await runIsolationHook(cfg.cleanup, {
    cwd: resolvedCwd,
    env: hookEnv ?? {
      HARNESS_BUS_WORKTREE: slotPath,
      HARNESS_BUS_REPO_ROOT: iso.repoRoot,
      ...(iso.baseCommit ? { HARNESS_BUS_BASE_COMMIT: iso.baseCommit } : {}),
      ...(iso.ports ? { HARNESS_BUS_PORT: String(iso.ports.start), HARNESS_BUS_PORT_END: String(iso.ports.end) } : {}),
    },
    timeoutMs: cfg.hookTimeoutSec * 1000,
    label: 'cleanup',
  });
  if (!hookRes.ok) {
    warnings.push(`cleanup 钩子告警: ${hookRes.output}`);
  }
  return warnings;
}

async function teardownUnlocked(iso, { roomKey = null, removeMetadata = false, extraWarnings = [] } = {}) {
  const slotPath = iso.slotPath;
  const repoRoot = iso.repoRoot;
  const warnings = [...extraWarnings];
  let tornDown = false;

  try {
    if (lstatOrNull(slotPath)) {
      unlinkSafeJunctions(slotPath, iso.linkedDirs ?? [], { scanNested: true });
      if (lstatOrNull(slotPath)) {
        const rem = await gitExec(['worktree', 'remove', '--force', slotPath], {
          cwd: repoRoot,
          allowFail: true,
          timeoutMs: HEAVY_GIT_TIMEOUT_MS,
        });
        if (rem.code !== 0 || lstatOrNull(slotPath)) {
          unlinkSafeJunctions(slotPath, iso.linkedDirs ?? [], { scanNested: true });
          safeRmDir(slotPath);
          await gitExec(['worktree', 'prune'], { cwd: repoRoot, allowFail: true });
        }
      }
      if (lstatOrNull(slotPath)) {
        warnings.push(`隔离工作树目录仍被占用，未能彻底移除: ${slotPath}`);
      }
    } else {
      await gitExec(['worktree', 'prune'], { cwd: repoRoot, allowFail: true });
    }
  } finally {
    tornDown = !existsSync(slotPath) && !lstatOrNull(slotPath);
    await deleteInternalRef(repoRoot, iso.baseRefName).catch(() => {});
    if (tornDown && roomKey) releasePortBlock(roomKey);
    if (tornDown) pruneEmptyWorktreesDir(slotPath);
  }

  if (!removeMetadata) {
    const keptPorts = !tornDown ? iso.ports : null;
    resetIsolationToRemoved(iso, { warnings });
    if (keptPorts) iso.ports = keptPorts;
  }
  return { tornDown, warnings };
}

export async function ensureRoomReady(ws, th, { baseRef = null, stopAgent = async () => {}, persist = () => {} } = {}) {
  if (!isWorktreeThread(th)) {
    return { rebuilt: false, created: false, cwd: resolve(ws.root, th.dir || '.'), isolation: null };
  }
  const iso = th.isolation;
  const roomKey = roomKeyOf(ws.id, th.id);
  const cleanBase = baseRef != null && String(baseRef).trim() ? String(baseRef).trim() : null;

  const activeOnDisk = Boolean(iso.baseCommit && existsSync(iso.slotPath));
  if (activeOnDisk) {
    if (cleanBase && cleanBase !== iso.baseRef) {
      await resolveBaseRef(iso.repoRoot, cleanBase);
      const diff = await computeNetDiff(iso.slotPath, iso.baseCommit, {
        includePatch: false,
        excludePaths: iso.linkedDirs ?? [],
        scopeDirs: iso.sparseDirs ?? null,
        extraScopePaths: iso.trackedExtraPaths ?? [],
        hostRepoRoot: iso.repoRoot,
      });
      if (diff.hasChanges || (diff.skippedLargeFiles?.length ?? 0) > 0) {
        const detail = diff.hasChanges
          ? `未收编的净改动（${diff.changedFiles} 个文件）`
          : `未纳入快照的大文件（${diff.skippedLargeFiles.length} 个）`;
        throw new Error(
          `当前隔离房间仍有${detail}，请先处理（absorb / 取出大文件）或放弃（discard）后再开启新基线`,
        );
      }
      await stopAgent();
      const cleanupWarnings = await runCleanupHookIfConfigured(ws, iso, {
        hookEnv: isolationEnvFor(ws, th),
        hookCwd: worktreeWorkCwd(iso, th.dir),
      });
      await withRepoLock(repoLockTarget(iso), () =>
        teardownUnlocked(iso, { roomKey, extraWarnings: cleanupWarnings }),
      );
      persist();
    } else {
      const cwd = worktreeWorkCwd(iso, th.dir);
      resolveInside(iso.slotPath, cwd);
      if (!existsSync(cwd)) {
        throw new Error(`工作树基线中不存在目标子目录 "${missingSubDirLabel(iso, th, cwd)}"`);
      }
      if (!iso.ports) {
        const block = allocatePortBlock(roomKey);
        iso.ports = { start: block.start, end: block.end };
      }
      iso.state = 'active';
      iso.conflicts = [];
      if (iso.idleNotice) {
        iso.warnings = (iso.warnings ?? []).filter((w) => w !== iso.idleNotice);
        delete iso.idleNotice;
      }
      persist();
      return { rebuilt: false, created: false, cwd, isolation: viewIsolation(iso) };
    }
  }

  const rebuiltAfterTeardown = Boolean(th.sessionId);
  const effectiveRef = cleanBase ?? iso.baseRef ?? null;
  const wsCfg = isolationConfigForRepo(iso.repoRoot, ws.id);
  const effectiveSymlinkDirs = wsCfg.symlinkDirs ?? [];
  const sparseDirs = resolveSparseDirs(iso, th.dir);

  const built = await withRepoLock(repoLockTarget(iso), async () => {
    let baseCommit;
    const warnings = [];
    if (effectiveRef) {
      baseCommit = await resolveBaseRef(iso.repoRoot, effectiveRef);
    } else {
      const headRes = await gitExec(['--no-optional-locks', 'rev-parse', 'HEAD'], { cwd: iso.repoRoot });
      const headCommit = headRes.stdout.trim();
      const snap = await snapshotDirToCommit(iso.repoRoot, headCommit, {
        label: `harness-bus base ${roomKey}`,
        excludePaths: effectiveSymlinkDirs,
        scopeDirs: sparseDirs,
      });
      baseCommit = snap.commitHash;
      for (const skipped of snap.skippedLargeFiles) {
        warnings.push(`起点快照跳过超大未忽略文件 ${skipped.path} (${Math.round(skipped.bytes / 1024)} KB)`);
      }
      if (snap.warnings?.length) warnings.push(...snap.warnings);
    }

    const baseRefName = roomBaseRefName(ws.id, th.id);
    const portBlock = allocatePortBlock(roomKey);
    const ports = { start: portBlock.start, end: portBlock.end };

    try {
      await pinInternalRef(iso.repoRoot, baseRefName, baseCommit);
      mkdirSync(dirname(iso.slotPath), { recursive: true });
      if (lstatOrNull(iso.slotPath)) {
        unlinkSafeJunctions(iso.slotPath, iso.linkedDirs ?? [], { scanNested: true });
        if (lstatOrNull(iso.slotPath)) safeRmDir(iso.slotPath);
      }
      await gitExec(['worktree', 'prune'], { cwd: iso.repoRoot, allowFail: true });
      await gitExec(['worktree', 'add', '--no-checkout', '--detach', iso.slotPath, baseCommit], {
        cwd: iso.repoRoot,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
      if (sparseDirs?.length > 0) {
        const needsSkipChecks = sparseDirs.some((d) => /^!|[*?[\]\\]/.test(d));
        const sparseArgs = [
          'sparse-checkout',
          'set',
          '--cone',
          ...(needsSkipChecks ? ['--skip-checks'] : []),
          '--',
          ...sparseDirs,
        ];
        await gitExec(sparseArgs, { cwd: iso.slotPath, timeoutMs: HEAVY_GIT_TIMEOUT_MS });
      }
      return { baseCommit, baseRefName, ports, warnings };
    } catch (err) {
      await teardownUnlocked(
        { ...iso, baseRefName, linkedDirs: [], ports },
        { roomKey, removeMetadata: true },
      ).catch(() => {});
      iso.sparseDirs = null;
      iso.trackedExtraPaths = [];
      throw err;
    }
  });

  let linkedDirs = [];
  let copiedConfigs = [];
  let cwd;
  const warnings = [...built.warnings];
  try {
    await gitExec(['-c', 'core.safecrlf=false', 'checkout', '--quiet', built.baseCommit], {
      cwd: iso.slotPath,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });

    const copiedRes = await copyIgnoredConfigs(iso.repoRoot, iso.slotPath, {
      scopeDirs: sparseDirs,
      excludeDirs: effectiveSymlinkDirs,
    });
    copiedConfigs = copiedRes.copied;
    warnings.push(...copiedRes.warnings);

    if (effectiveSymlinkDirs.length > 0) {
      const linkRes = createSafeJunctions(iso.repoRoot, iso.slotPath, effectiveSymlinkDirs);
      linkedDirs = linkRes.linked;
      warnings.push(...linkRes.warnings);
    } else if (!wsCfg.setup) {
      const presentDeps = COMMON_DEP_DIRS.filter((d) => {
        const st = lstatOrNull(join(iso.repoRoot, d));
        return Boolean(st && st.isDirectory());
      });
      if (presentDeps.length > 0) {
        const quotedRepo = /\s/.test(iso.repoRoot) ? `"${iso.repoRoot}"` : iso.repoRoot;
        warnings.push(
          `主仓存在 ${presentDeps.join(' / ')}，隔离房间默认不共享依赖；若跑测缺依赖可配置: hbus thread isolation set -C ${quotedRepo} --symlink-dirs ${presentDeps.join(',')}`,
        );
      }
    }

    cwd = worktreeWorkCwd(iso, th.dir);
    resolveInside(iso.slotPath, cwd);
    if (!existsSync(cwd)) {
      throw new Error(`工作树基线中不存在目标子目录 "${missingSubDirLabel(iso, th, cwd)}"`);
    }

    if (wsCfg.setup) {
      const hookEnv = {
        HARNESS_BUS_WORKTREE: iso.slotPath,
        HARNESS_BUS_REPO_ROOT: iso.repoRoot,
        HARNESS_BUS_THREAD_ID: th.id,
        HARNESS_BUS_WORKSPACE_ID: ws.id,
        HARNESS_BUS_BASE_COMMIT: built.baseCommit,
        HARNESS_BUS_PORT: String(built.ports.start),
        HARNESS_BUS_PORT_END: String(built.ports.end),
      };
      const setupRes = await runIsolationHook(wsCfg.setup, {
        cwd,
        env: hookEnv,
        timeoutMs: wsCfg.hookTimeoutSec * 1000,
        label: 'setup',
      });
      if (!setupRes.ok) {
        throw new Error(`工作区私有 setup 钩子执行失败 (exit=${setupRes.code}): ${setupRes.output || 'unknown error'}`);
      }
    }
  } catch (err) {
    await withRepoLock(repoLockTarget(iso), () =>
      teardownUnlocked(
        { ...iso, baseRefName: built.baseRefName, linkedDirs, ports: built.ports },
        { roomKey, removeMetadata: true },
      ),
    ).catch(() => {});
    iso.sparseDirs = null;
    iso.trackedExtraPaths = [];
    throw err;
  }

  iso.state = 'active';
  iso.baseCommit = built.baseCommit;
  iso.baseRef = effectiveRef;
  iso.baseRefName = built.baseRefName;
  iso.createdAt = new Date().toISOString();
  iso.ports = built.ports;
  iso.linkedDirs = linkedDirs;
  iso.sparseDirs = sparseDirs;
  iso.trackedExtraPaths = [];
  iso.lastDiff = null;
  iso.conflicts = [];
  iso.warnings = warnings;
  persist();

  return {
    rebuilt: rebuiltAfterTeardown,
    created: true,
    cwd,
    ports: built.ports,
    linkedDirs,
    copiedConfigs,
    warnings,
    isolation: viewIsolation(iso),
  };
}

export async function diffRoom(ws, th, { maxDiffChars = DEFAULT_MAX_DIFF_CHARS, includePatch = true, persist = null } = {}) {
  if (!isWorktreeThread(th)) {
    throw new Error(`会话 "${th.topic || th.id}" 不是隔离工作树模式`);
  }
  const iso = th.isolation;
  if (!iso.baseCommit || !existsSync(iso.slotPath)) {
    return {
      active: false,
      state: iso.state ?? 'removed',
      slotPath: iso.slotPath,
      repoRoot: iso.repoRoot,
      baseCommit: null,
      hasChanges: false,
      changedFiles: 0,
      addedLines: 0,
      deletedLines: 0,
      hasUntracked: false,
      dependencyManifests: [],
      files: [],
      patch: '',
      patchTruncated: false,
      patchOmittedChars: 0,
      skippedLargeFiles: [],
    };
  }
  const snapBase = iso.baseCommit;
  const diff = await computeNetDiff(iso.slotPath, snapBase, {
    maxDiffChars,
    includePatch,
    excludePaths: iso.linkedDirs ?? [],
    scopeDirs: iso.sparseDirs ?? null,
    extraScopePaths: iso.trackedExtraPaths ?? [],
    hostRepoRoot: iso.repoRoot,
  });
  if (iso.baseCommit === snapBase && iso.state !== 'removed') {
    iso.lastDiff = compactDiffSummary(diff);
    persist?.();
  }
  return {
    active: true,
    state: iso.state,
    slotPath: iso.slotPath,
    repoRoot: iso.repoRoot,
    baseCommit: snapBase,
    baseRef: iso.baseRef,
    ports: iso.ports ? { start: iso.ports.start, end: iso.ports.end } : null,
    linkedDirs: Array.isArray(iso.linkedDirs) ? [...iso.linkedDirs] : [],
    ...diff,
  };
}

export async function probeRoomDrift(ws, th) {
  if (!hasActiveWorktree(th)) return { active: false, hasChanges: false, conflicted: false, conflicts: [] };
  const iso = th.isolation;
  return withRepoLock(repoLockTarget(iso), async () => {
    if (!iso.baseCommit || !existsSync(iso.slotPath)) {
      return { active: false, hasChanges: false, conflicted: false, conflicts: [] };
    }
    const res = await probeReadOnlyMergeConflict({
      repoRoot: iso.repoRoot,
      commonDir: iso.commonDir,
      worktreeRoot: iso.slotPath,
      baseCommit: iso.baseCommit,
      excludePaths: iso.linkedDirs ?? [],
      scopeDirs: iso.sparseDirs ?? null,
      extraScopePaths: iso.trackedExtraPaths ?? [],
    });
    return { active: true, ...res };
  });
}

export async function teardownRoom(ws, th, { stopAgent = async () => {}, persist = () => {}, removeMetadata = false } = {}) {
  if (!isWorktreeThread(th)) return { tornDown: false };
  const iso = th.isolation;
  const roomKey = roomKeyOf(ws.id, th.id);
  const hookEnv = isolationEnvFor(ws, th);
  await stopAgent();
  const cleanupWarnings = await runCleanupHookIfConfigured(ws, iso, {
    hookEnv,
    hookCwd: worktreeWorkCwd(iso, th.dir),
  });
  const res = await withRepoLock(repoLockTarget(iso), async () => {
    return teardownUnlocked(iso, {
      roomKey,
      removeMetadata,
      extraWarnings: cleanupWarnings,
    });
  });
  persist();
  return { tornDown: res.tornDown, slotPath: iso.slotPath, warnings: res.warnings };
}

export async function absorbRoom(ws, th, { stopAgent = async () => {}, persist = () => {}, onTouch = null, beforeWriteHook = null } = {}) {
  if (!isWorktreeThread(th)) {
    throw new Error(`会话 "${th.topic || th.id}" 不是隔离工作树模式，无需收编`);
  }
  const iso = th.isolation;
  const roomKey = roomKeyOf(ws.id, th.id);
  const hookEnv = isolationEnvFor(ws, th);

  const merged = await withRepoLock(repoLockTarget(iso), async () => {
    if (iso.state === 'conflicted') {
      throw new Error(
        `会话 "${th.topic || th.id}" 当前处于冲突待解决状态，请先在主目录解决冲突并放弃清理该房间，或回到房间继续修改后再收编`,
      );
    }
    if (!iso.baseCommit || !existsSync(iso.slotPath)) {
      throw new Error(`会话 "${th.topic || th.id}" 当前没有活跃的隔离房间可收编`);
    }
    const res = await absorbWorktreeToMain({
      repoRoot: iso.repoRoot,
      worktreeRoot: iso.slotPath,
      baseCommit: iso.baseCommit,
      wsId: ws.id,
      threadId: th.id,
      roomLabel: th.topic || th.id,
      excludePaths: iso.linkedDirs ?? [],
      scopeDirs: iso.sparseDirs ?? null,
      extraScopePaths: iso.trackedExtraPaths ?? [],
      beforeWriteHook,
    });
    const summary = compactDiffSummary(res.diff);
    const skippedLargeFiles = Array.isArray(res.diff?.skippedLargeFiles)
      ? res.diff.skippedLargeFiles.map((f) => ({ path: f.path, bytes: Number(f.bytes ?? 0) }))
      : [];
    const depManifests = summary.dependencyManifests;
    const depNotice =
      depManifests.length > 0
        ? `本次收编涉及依赖清单变动（${depManifests.join(', ')}），主目录跑测前请按需同步依赖。`
        : null;

    if (!res.absorbed) {
      iso.state = 'conflicted';
      iso.lastDiff = summary;
      iso.conflicts = res.conflicts;
      onTouch?.();
      persist();
      return {
        absorbed: false,
        res,
        summary,
        skippedLargeFiles,
        depManifests,
        depNotice,
      };
    }
    const baseWarnings = Array.isArray(res.diff?.warnings) ? [...res.diff.warnings] : [];
    if (skippedLargeFiles.length > 0) {
      let baseAdvanced = false;
      if (res.changed && res.diff?.roomCommit) {
        const refName = iso.baseRefName || roomBaseRefName(ws.id, th.id);
        try {
          await pinInternalRef(iso.repoRoot, refName, res.diff.roomCommit);
          iso.baseCommit = res.diff.roomCommit;
          iso.baseRefName = refName;
          if (Array.isArray(iso.sparseDirs) && iso.sparseDirs.length > 0) {
            const tracked = new Map();
            for (const p of iso.trackedExtraPaths ?? []) {
              if (p && !isPathInCone(p, iso.sparseDirs)) tracked.set(normConeKey(p), p);
            }
            for (const f of res.diff.files ?? []) {
              if (f.oldPath) tracked.delete(normConeKey(f.oldPath));
              if (f.status === 'D') {
                if (f.path) tracked.delete(normConeKey(f.path));
              } else if (f.path && !isPathInCone(f.path, iso.sparseDirs)) {
                tracked.set(normConeKey(f.path), f.path);
              }
            }
            iso.trackedExtraPaths = [...tracked.values()];
          }
          baseAdvanced = true;
        } catch (err) {
          baseWarnings.push(`收编已写入主目录，但刷新隔离基线失败: ${err?.message ?? String(err)}`);
        }
      }
      iso.state = 'pending_review';
      iso.lastDiff = baseAdvanced ? compactDiffSummary({ skippedLargeFiles }) : summary;
      iso.conflicts = [];
      iso.warnings = baseWarnings;
      onTouch?.();
      persist();
    }
    return { absorbed: true, res, summary, skippedLargeFiles, depManifests, depNotice, baseWarnings };
  });

  if (merged.absorbed) {
    if (merged.skippedLargeFiles.length > 0) {
      const hint = `隔离房间中存在 ${merged.skippedLargeFiles.length} 个超过 5 MiB 未纳入 Git 快照的新文件，已保留隔离房间目录（${iso.slotPath}）未拆除，请先从该目录手动取出所需文件后再运行 hbus thread discard 清理房间。`;
      return {
        ok: true,
        absorbed: true,
        changed: merged.res.changed,
        conflicted: false,
        conflicts: [],
        conflictMessages: [],
        tornDown: false,
        slotPath: iso.slotPath,
        skippedLargeFiles: merged.skippedLargeFiles,
        warnings: merged.baseWarnings,
        diff: merged.summary,
        dependencySyncRequired: merged.depManifests.length > 0,
        dependencyManifests: merged.depManifests,
        ...(merged.depNotice ? { dependencyNotice: merged.depNotice } : {}),
        hint,
      };
    }
    await stopAgent();
    const cleanupWarnings = await runCleanupHookIfConfigured(ws, iso, {
      hookEnv,
      hookCwd: worktreeWorkCwd(iso, th.dir),
    });
    const combinedWarnings = [...(merged.baseWarnings ?? []), ...cleanupWarnings];
    let tornDown = false;
    let teardownWarnings = [...combinedWarnings];
    try {
      const td = await withRepoLock(repoLockTarget(iso), () =>
        teardownUnlocked(iso, { roomKey, extraWarnings: combinedWarnings }),
      );
      tornDown = td.tornDown;
      teardownWarnings = td.warnings;
    } catch (err) {
      tornDown = false;
      teardownWarnings.push(`收编已写入主目录，但拆房未彻底完成: ${err?.message ?? String(err)}`);
      const keptPorts = iso.ports;
      resetIsolationToRemoved(iso, { warnings: teardownWarnings });
      if (keptPorts) iso.ports = keptPorts;
    }
    persist();
    return {
      ok: true,
      absorbed: true,
      changed: merged.res.changed,
      conflicted: false,
      conflicts: [],
      conflictMessages: [],
      tornDown,
      warnings: teardownWarnings,
      diff: merged.summary,
      dependencySyncRequired: merged.depManifests.length > 0,
      dependencyManifests: merged.depManifests,
      ...(merged.depNotice ? { dependencyNotice: merged.depNotice } : {}),
    };
  }

  return {
    ok: true,
    absorbed: false,
    changed: true,
    conflicted: true,
    conflicts: merged.res.conflicts,
    conflictMessages: merged.res.conflictMessages,
    tornDown: false,
    ...(merged.skippedLargeFiles.length ? { slotPath: iso.slotPath, skippedLargeFiles: merged.skippedLargeFiles } : {}),
    diff: merged.summary,
    dependencySyncRequired: merged.depManifests.length > 0,
    dependencyManifests: merged.depManifests,
    ...(merged.depNotice ? { dependencyNotice: merged.depNotice } : {}),
    hint: '已将冲突现场交回主目录（文本冲突已写入冲突标记，删除或二进制冲突请按冲突详情核对），请在主目录结合整体意图解决并重跑验收；解决完毕后请放弃清理该隔离房间。',
  };
}
