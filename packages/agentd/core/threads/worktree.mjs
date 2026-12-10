import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { WORKSPACES_DIR } from '../base/index.mjs';
import { copyIgnoredConfigs } from './copy-ignored.mjs';
import {
  absorbWorktreeToMain,
  computeNetDiff,
  deleteInternalRef,
  detectGitRepo,
  gitExec,
  pinInternalRef,
  probeReadOnlyMergeConflict,
  resolveBaseRef,
  safeRmDir,
  sanitizeRefSegment,
  snapshotDirToCommit,
  withRepoLock,
} from './git.mjs';
import { runIsolationHook } from './hooks.mjs';
import { relativeInside, resolveInside } from './paths.mjs';
import { allocatePortBlock, releasePortBlock } from './ports.mjs';
import { readWorkspaceIsolationConfig } from './workspace-config.mjs';

const WRITE_ROLES = new Set(['coder', 'debugger', 'tester']);

function worktreeSlotPath(wsId, threadId) {
  return join(WORKSPACES_DIR, wsId, 'worktrees', threadId);
}

export function isWorktreeThread(th) {
  return th?.isolation?.mode === 'worktree';
}

export function hasActiveWorktree(th) {
  return Boolean(isWorktreeThread(th) && th.isolation.baseCommit && existsSync(th.isolation.slotPath));
}

export function worktreeWorkCwd(isolation, dir = '.') {
  if (!isolation || isolation.mode !== 'worktree') return null;
  const sub = isolation.repoSubDir && isolation.repoSubDir !== '.' ? isolation.repoSubDir : '.';
  return resolve(isolation.slotPath, sub, dir || '.');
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
    lastDiff: isolation.lastDiff ?? null,
    conflicts: Array.isArray(isolation.conflicts) ? [...isolation.conflicts] : [],
    warnings: Array.isArray(isolation.warnings) ? [...isolation.warnings] : [],
  };
}

export function compactDiffSummary(diff) {
  if (!diff) return null;
  return {
    hasChanges: Boolean(diff.hasChanges),
    changedFiles: Number(diff.changedFiles ?? 0),
    addedLines: Number(diff.addedLines ?? 0),
    deletedLines: Number(diff.deletedLines ?? 0),
    hasUntracked: Boolean(diff.hasUntracked),
    dependencyManifests: Array.isArray(diff.dependencyManifests) ? [...diff.dependencyManifests] : [],
    files: Array.isArray(diff.files) ? diff.files.slice(0, 30) : [],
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
  if (!hasActiveWorktree(th)) return;
  const roomKey = `${ws.id}~${th.id}`;
  const block = allocatePortBlock(roomKey, th.isolation.ports?.start ?? null);
  th.isolation.ports = { start: block.start, end: block.end };
}

export async function decideIsolationMode({ isolate = null, baseRef = null, role = null, cwd }) {
  const cleanBase = baseRef != null && String(baseRef).trim() ? String(baseRef).trim() : null;
  if (isolate === false && cleanBase) {
    throw new Error('不能同时指定直通模式（--no-worktree）与隔离基线（--base）');
  }
  const explicitWorktree = isolate === true || Boolean(cleanBase);
  if (isolate === false) {
    return { mode: 'direct', repo: null, baseRef: null };
  }
  const shouldTryWorktree = explicitWorktree || Boolean(role && WRITE_ROLES.has(String(role).trim()));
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
  return {
    mode: 'worktree',
    repoRoot: repo.repoRoot,
    commonDir: repo.commonDir ?? repo.repoRoot,
    repoSubDir: relativeInside(repo.repoRoot, wsRoot),
    slotPath: worktreeSlotPath(wsId, threadId),
    state: 'removed',
    baseCommit: null,
    baseRef: baseRef || null,
    baseRefName: null,
    createdAt: null,
    ports: null,
    linkedDirs: [],
    lastDiff: null,
    conflicts: [],
    warnings: [],
  };
}

function repoLockTarget(iso) {
  return iso.commonDir || iso.repoRoot;
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function removeSingleLinkNode(linkPath) {
  const st = lstatOrNull(linkPath);
  if (!st || !st.isSymbolicLink()) return false;
  try {
    unlinkSync(linkPath);
    return true;
  } catch {
    // Fallback for Windows junctions if unlinkSync reports EPERM on specific filesystems
    rmdirSync(linkPath);
    return true;
  }
}

function unlinkSymlinksBounded(dir, depthLeft) {
  if (depthLeft < 0) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.name === '.git') continue;
    const full = join(dir, ent.name);
    const st = lstatOrNull(full);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      try {
        removeSingleLinkNode(full);
      } catch {
      }
      continue;
    }
    if (st.isDirectory() && depthLeft > 0) {
      unlinkSymlinksBounded(full, depthLeft - 1);
    }
  }
}

// FATAL RED LINE: Always unlink junctions/symlinks as link nodes BEFORE removing worktree
// so neither git worktree remove nor rmSync can ever recurse into host dependency directories.
export function unlinkSafeJunctions(slotPath, linkedDirs = [], { scanNested = false } = {}) {
  if (!slotPath || !existsSync(slotPath)) return;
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
    try {
      removeSingleLinkNode(candidate);
    } catch {
    }
  }
  // Defensive sweep of symlinks/junctions inside slotPath (never recurses into link targets).
  unlinkSymlinksBounded(slotPath, scanNested ? 6 : 0);
}

function createSafeJunctions(repoRoot, slotPath, symlinkDirs = []) {
  const linked = [];
  const warnings = [];
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const rel of symlinkDirs ?? []) {
    try {
      const safeSrc = resolveInside(repoRoot, rel);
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

async function teardownUnlocked(iso, { roomKey = null, workspaceId = null, removeMetadata = false, hookEnv = null, hookCwd = null } = {}) {
  const slotPath = iso.slotPath;
  const repoRoot = iso.repoRoot;
  const warnings = [];

  // Step 2: optional user-registered private cleanup hook inside room before dismantling
  if (workspaceId && existsSync(slotPath)) {
    const cfg = readWorkspaceIsolationConfig(workspaceId);
    if (cfg.cleanup) {
      const resolvedCwd = hookCwd && existsSync(hookCwd) ? hookCwd : slotPath;
      const hookRes = await runIsolationHook(cfg.cleanup, {
        cwd: resolvedCwd,
        env: hookEnv ?? {
          HARNESS_BUS_WORKTREE: slotPath,
          HARNESS_BUS_REPO_ROOT: repoRoot,
          ...(iso.baseCommit ? { HARNESS_BUS_BASE_COMMIT: iso.baseCommit } : {}),
          ...(iso.ports ? { HARNESS_BUS_PORT: String(iso.ports.start), HARNESS_BUS_PORT_END: String(iso.ports.end) } : {}),
        },
        timeoutMs: cfg.hookTimeoutSec * 1000,
        label: 'cleanup',
      });
      if (!hookRes.ok) {
        warnings.push(`cleanup 钩子告警: ${hookRes.output}`);
      }
    }
  }

  // Step 3: FIRST unlink all junctions/symlinks safely, THEN switch cwd to repoRoot and remove worktree
  if (existsSync(slotPath)) {
    unlinkSafeJunctions(slotPath, iso.linkedDirs ?? [], { scanNested: true });
    const rem = await gitExec(['worktree', 'remove', '--force', slotPath], {
      cwd: repoRoot,
      allowFail: true,
    });
    if (rem.code !== 0 || existsSync(slotPath)) {
      unlinkSafeJunctions(slotPath, iso.linkedDirs ?? [], { scanNested: true });
      safeRmDir(slotPath);
      await gitExec(['worktree', 'prune'], { cwd: repoRoot, allowFail: true });
    }
  } else {
    await gitExec(['worktree', 'prune'], { cwd: repoRoot, allowFail: true });
  }

  // Step 4: delete internal ref & release port block
  await deleteInternalRef(repoRoot, iso.baseRefName);
  if (roomKey) releasePortBlock(roomKey);
  pruneEmptyWorktreesDir(slotPath);

  if (!removeMetadata) {
    iso.state = 'removed';
    iso.baseCommit = null;
    iso.baseRef = null;
    iso.baseRefName = null;
    iso.ports = null;
    iso.linkedDirs = [];
    iso.lastDiff = null;
    iso.conflicts = [];
    iso.warnings = warnings;
  }
  return { warnings };
}

export async function ensureRoomReady(ws, th, { baseRef = null, persist = () => {} } = {}) {
  if (!isWorktreeThread(th)) {
    return { rebuilt: false, created: false, cwd: resolve(ws.root, th.dir || '.'), isolation: null };
  }
  const iso = th.isolation;
  const roomKey = `${ws.id}~${th.id}`;
  const cleanBase = baseRef != null && String(baseRef).trim() ? String(baseRef).trim() : null;

  return withRepoLock(repoLockTarget(iso), async () => {
    const activeOnDisk = Boolean(iso.baseCommit && existsSync(iso.slotPath));
    if (activeOnDisk) {
      if (cleanBase && cleanBase !== iso.baseRef) {
        const diff = await computeNetDiff(iso.slotPath, iso.baseCommit, {
          includePatch: false,
          excludePaths: iso.linkedDirs ?? [],
        });
        if (diff.hasChanges) {
          throw new Error(
            `当前隔离房间仍有未收编的净改动（${diff.changedFiles} 个文件），请先收编（absorb）或放弃（discard）后再开启新基线`,
          );
        }
        await teardownUnlocked(iso, {
          roomKey,
          workspaceId: ws.id,
          hookEnv: isolationEnvFor(ws, th),
          hookCwd: worktreeWorkCwd(iso, th.dir),
        });
      } else {
        const cwd = worktreeWorkCwd(iso, th.dir);
        resolveInside(iso.slotPath, cwd);
        if (!existsSync(cwd)) {
          throw new Error(`工作树基线中不存在目标子目录 "${th.dir}"`);
        }
        if (!iso.ports) {
          const block = allocatePortBlock(roomKey);
          iso.ports = { start: block.start, end: block.end };
        }
        iso.state = 'active';
        iso.conflicts = [];
        persist();
        return { rebuilt: false, created: false, cwd, isolation: viewIsolation(iso) };
      }
    }

    const rebuiltAfterTeardown = Boolean(th.sessionId);
    const effectiveRef = cleanBase ?? iso.baseRef ?? null;
    const wsCfg = readWorkspaceIsolationConfig(ws.id);
    let baseCommit;
    const warnings = [];
    if (effectiveRef) {
      baseCommit = await resolveBaseRef(iso.repoRoot, effectiveRef);
    } else {
      const headRes = await gitExec(['--no-optional-locks', 'rev-parse', 'HEAD'], { cwd: iso.repoRoot });
      const headCommit = headRes.stdout.trim();
      const snap = await snapshotDirToCommit(iso.repoRoot, headCommit, {
        label: `harness-bus base ${ws.id}~${th.id}`,
        excludePaths: wsCfg.symlinkDirs,
      });
      baseCommit = snap.commitHash;
      for (const skipped of snap.skippedLargeFiles) {
        warnings.push(`起点快照跳过超大未忽略文件 ${skipped.path} (${Math.round(skipped.bytes / 1024)} KB)`);
      }
    }

    const baseRefName = `refs/harness-bus/base/${sanitizeRefSegment(`${ws.id}-${th.id}`)}`;
    await pinInternalRef(iso.repoRoot, baseRefName, baseCommit);

    const portBlock = allocatePortBlock(roomKey);
    const ports = { start: portBlock.start, end: portBlock.end };

    let copiedRes;
    let linkedDirs = [];
    let cwd;
    try {
      mkdirSync(dirname(iso.slotPath), { recursive: true });
      if (existsSync(iso.slotPath)) {
        unlinkSafeJunctions(iso.slotPath, iso.linkedDirs ?? [], { scanNested: true });
        safeRmDir(iso.slotPath);
      }
      await gitExec(['worktree', 'prune'], { cwd: iso.repoRoot, allowFail: true });
      await gitExec(['worktree', 'add', '--detach', iso.slotPath, baseCommit], { cwd: iso.repoRoot });

      copiedRes = await copyIgnoredConfigs(iso.repoRoot, iso.slotPath);
      warnings.push(...copiedRes.warnings);

      if (wsCfg.symlinkDirs.length > 0) {
        const linkRes = createSafeJunctions(iso.repoRoot, iso.slotPath, wsCfg.symlinkDirs);
        linkedDirs = linkRes.linked;
        warnings.push(...linkRes.warnings);
      }

      cwd = worktreeWorkCwd(iso, th.dir);
      resolveInside(iso.slotPath, cwd);
      if (!existsSync(cwd)) {
        throw new Error(`工作树基线中不存在目标子目录 "${th.dir}"`);
      }

      if (wsCfg.setup) {
        const hookEnv = {
          HARNESS_BUS_WORKTREE: iso.slotPath,
          HARNESS_BUS_REPO_ROOT: iso.repoRoot,
          HARNESS_BUS_THREAD_ID: th.id,
          HARNESS_BUS_WORKSPACE_ID: ws.id,
          HARNESS_BUS_BASE_COMMIT: baseCommit,
          HARNESS_BUS_PORT: String(ports.start),
          HARNESS_BUS_PORT_END: String(ports.end),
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
      await teardownUnlocked(
        { ...iso, baseRefName, linkedDirs, ports },
        { roomKey, workspaceId: null, removeMetadata: true },
      ).catch(() => {});
      throw err;
    }

    iso.state = 'active';
    iso.baseCommit = baseCommit;
    iso.baseRef = effectiveRef;
    iso.baseRefName = baseRefName;
    iso.createdAt = new Date().toISOString();
    iso.ports = ports;
    iso.linkedDirs = linkedDirs;
    iso.lastDiff = null;
    iso.conflicts = [];
    iso.warnings = warnings;
    persist();

    return {
      rebuilt: rebuiltAfterTeardown,
      created: true,
      cwd,
      ports,
      linkedDirs,
      copiedConfigs: copiedRes.copied,
      warnings,
      isolation: viewIsolation(iso),
    };
  });
}

export async function diffRoom(ws, th, { maxDiffChars = 8_000, includePatch = true, persist = null } = {}) {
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
    };
  }
  const snapBase = iso.baseCommit;
  const diff = await computeNetDiff(iso.slotPath, snapBase, {
    maxDiffChars,
    includePatch,
    excludePaths: iso.linkedDirs ?? [],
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
      worktreeRoot: iso.slotPath,
      baseCommit: iso.baseCommit,
      excludePaths: iso.linkedDirs ?? [],
    });
    return { active: true, ...res };
  });
}

export async function teardownRoom(ws, th, { stopAgent = async () => {}, persist = () => {}, removeMetadata = false } = {}) {
  if (!isWorktreeThread(th)) return { tornDown: false };
  const iso = th.isolation;
  const roomKey = `${ws.id}~${th.id}`;
  const hookEnv = isolationEnvFor(ws, th);
  await stopAgent();
  const res = await withRepoLock(repoLockTarget(iso), async () => {
    return teardownUnlocked(iso, {
      roomKey,
      workspaceId: ws.id,
      removeMetadata,
      hookEnv,
      hookCwd: worktreeWorkCwd(iso, th.dir),
    });
  });
  persist();
  return { tornDown: true, slotPath: iso.slotPath, warnings: res.warnings };
}

export async function absorbRoom(ws, th, { stopAgent = async () => {}, persist = () => {}, beforeWriteHook = null } = {}) {
  if (!isWorktreeThread(th)) {
    throw new Error(`会话 "${th.topic || th.id}" 不是隔离工作树模式，无需收编`);
  }
  const iso = th.isolation;
  const roomKey = `${ws.id}~${th.id}`;
  const hookEnv = isolationEnvFor(ws, th);

  return withRepoLock(repoLockTarget(iso), async () => {
    if (!iso.baseCommit || !existsSync(iso.slotPath)) {
      throw new Error(`会话 "${th.topic || th.id}" 当前没有活跃的隔离房间可收编`);
    }
    const res = await absorbWorktreeToMain({
      repoRoot: iso.repoRoot,
      worktreeRoot: iso.slotPath,
      baseCommit: iso.baseCommit,
      roomId: `${ws.id}-${th.id}`,
      excludePaths: iso.linkedDirs ?? [],
      beforeWriteHook,
    });
    const summary = compactDiffSummary(res.diff);
    const depManifests = summary.dependencyManifests;
    const depNotice =
      depManifests.length > 0
        ? `本次收编涉及依赖清单变动（${depManifests.join(', ')}），主目录跑测前请按需同步依赖。`
        : null;

    if (res.absorbed) {
      await stopAgent();
      await teardownUnlocked(iso, {
        roomKey,
        workspaceId: ws.id,
        hookEnv,
        hookCwd: worktreeWorkCwd(iso, th.dir),
      });
      persist();
      return {
        ok: true,
        absorbed: true,
        changed: res.changed,
        conflicted: false,
        conflicts: [],
        conflictMessages: [],
        tornDown: true,
        diff: summary,
        dependencySyncRequired: depManifests.length > 0,
        dependencyManifests: depManifests,
        ...(depNotice ? { dependencyNotice: depNotice } : {}),
      };
    }

    iso.state = 'conflicted';
    iso.lastDiff = summary;
    iso.conflicts = res.conflicts;
    persist();
    return {
      ok: true,
      absorbed: false,
      changed: true,
      conflicted: true,
      conflicts: res.conflicts,
      conflictMessages: res.conflictMessages,
      tornDown: false,
      diff: summary,
      dependencySyncRequired: depManifests.length > 0,
      dependencyManifests: depManifests,
      ...(depNotice ? { dependencyNotice: depNotice } : {}),
      hint: '已将冲突现场交回主目录（文本冲突已写入冲突标记，删除或二进制冲突请按冲突详情核对），请在主目录结合整体意图解决并重跑验收；解决完毕后请放弃清理该隔离房间。',
    };
  });
}
