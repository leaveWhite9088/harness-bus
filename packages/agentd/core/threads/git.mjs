import { execFile, spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { killTree } from '../base/index.mjs';
import { canonicalDir, pathCompareKey, relativeInside, resolveInside } from './paths.mjs';

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_UNTRACKED_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_DIFF_CHARS = 8_000;
const SNAPSHOT_ENV = {
  GIT_AUTHOR_NAME: 'Harness Bus',
  GIT_AUTHOR_EMAIL: 'harness-bus@local',
  GIT_COMMITTER_NAME: 'Harness Bus',
  GIT_COMMITTER_EMAIL: 'harness-bus@local',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

const DEPENDENCY_MANIFEST_RE =
  /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|npm-shrinkwrap\.json|pyproject\.toml|poetry\.lock|uv\.lock|pipfile|pipfile\.lock|requirements(?:[-_.][^/]+)?\.txt|cargo\.toml|cargo\.lock|go\.mod|go\.sum|gemfile|gemfile\.lock|composer\.json|composer\.lock)$/i;

const repoLocks = new Map();

export function withRepoLock(repoRoot, fn) {
  const key = pathCompareKey(repoRoot);
  const prev = repoLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => {
      if (repoLocks.get(key) === tail) repoLocks.delete(key);
    },
    () => {
      if (repoLocks.get(key) === tail) repoLocks.delete(key);
    },
  );
  repoLocks.set(key, tail);
  return next;
}

export function safeRmDir(dir) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  } catch {
  }
}

export function gitExec(args, { cwd, env = null, input = null, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, allowFail = false, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      'git',
      args,
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(env ?? {}) },
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const code = typeof err.code === 'number' ? err.code : 1;
        if (allowFail) {
          resolvePromise({ code, stdout: stdout ?? '', stderr: stderr ?? '', error: err });
          return;
        }
        const detail = String(stderr || stdout || err.message || 'git command failed').trim();
        rejectPromise(new Error(`git ${args[0] ?? ''} failed (${code}): ${detail.slice(0, 400)}`));
      },
    );
    if (input !== null && input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function gitDiffPreview(args, { cwd, env = null, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, maxDiffChars = DEFAULT_MAX_DIFF_CHARS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let patch = '';
    let totalChars = 0;
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        killTree(child);
      } catch {
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      totalChars += chunk.length;
      if (patch.length < maxDiffChars) {
        patch += chunk.slice(0, maxDiffChars - patch.length);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.slice(0, 4000 - stderr.length);
    });
    child.on('error', (err) => {
      finish(rejectPromise, new Error(`git ${args[0] ?? ''} failed: ${err.message}`));
    });
    child.on('close', (code) => {
      if (timedOut) {
        finish(rejectPromise, new Error(`git ${args[0] ?? ''} timed out after ${timeoutMs}ms`));
        return;
      }
      if (code !== 0) {
        const detail = String(stderr || 'git diff failed').trim();
        finish(rejectPromise, new Error(`git ${args[0] ?? ''} failed (${code ?? 1}): ${detail.slice(0, 400)}`));
        return;
      }
      const omitted = Math.max(0, totalChars - maxDiffChars);
      finish(resolvePromise, {
        patch: omitted > 0 ? `${patch}\n... (差异已截断，省略 ${omitted} 字符)` : patch,
        patchTruncated: omitted > 0,
        patchOmittedChars: omitted,
      });
    });
  });
}

export function sanitizeRefSegment(raw) {
  let cleaned = String(raw ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .slice(0, 96)
    .replace(/^[-./]+|[-./]+$/g, '');
  while (/\.lock$/i.test(cleaned)) {
    cleaned = cleaned.replace(/\.lock$/i, '-lock');
  }
  cleaned = cleaned.replace(/^[-./]+|[-./]+$/g, '');
  return cleaned || 'room';
}

function isDependencyManifest(relPath) {
  const name = basename(String(relPath ?? '').replace(/\\/g, '/'));
  return DEPENDENCY_MANIFEST_RE.test(name);
}

export async function detectGitRepo(dir) {
  const abs = canonicalDir(dir);
  const top = await gitExec(['--no-optional-locks', 'rev-parse', '--show-toplevel', '--git-common-dir'], {
    cwd: abs,
    allowFail: true,
  });
  if (top.code !== 0) return { isGit: false };
  const lines = top.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return { isGit: false };
  const repoRoot = canonicalDir(lines[0]);
  const commonDir = canonicalDir(resolve(abs, lines[1]));
  const headCheck = await gitExec(['--no-optional-locks', 'rev-parse', '--verify', 'HEAD'], {
    cwd: repoRoot,
    allowFail: true,
  });
  const hasHead = headCheck.code === 0 && Boolean(headCheck.stdout.trim());
  const relSubDir = relativeInside(repoRoot, abs);
  return {
    isGit: true,
    repoRoot,
    commonDir,
    relSubDir,
    hasHead,
    headCommit: hasHead ? headCheck.stdout.trim() : null,
  };
}

export async function resolveBaseRef(repoRoot, ref) {
  const clean = String(ref ?? '').trim();
  if (!clean) throw new Error('基线引用不能为空');
  if (clean.startsWith('-') || /[\0\r\n]/.test(clean)) {
    throw new Error(`非法基线引用: "${clean}"`);
  }
  const r = await gitExec(['--no-optional-locks', 'rev-parse', '--verify', `${clean}^{commit}`], {
    cwd: repoRoot,
    allowFail: true,
  });
  if (r.code !== 0 || !r.stdout.trim()) {
    throw new Error(`找不到基线提交 "${clean}"`);
  }
  return r.stdout.trim();
}

function normExcludePath(p) {
  const s = String(p ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function isExcludedPath(relPath, excludeSet) {
  if (!excludeSet || excludeSet.size === 0) return false;
  const norm = normExcludePath(relPath);
  if (excludeSet.has(norm)) return true;
  for (const prefix of excludeSet) {
    if (norm.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

export async function snapshotDirToCommit(
  dir,
  parentCommit,
  { maxUntrackedBytes = DEFAULT_MAX_UNTRACKED_BYTES, label = 'harness-bus snapshot', excludePaths = [], extraEnv = null } = {},
) {
  const absDir = canonicalDir(dir);
  const cleanExcludes = (excludePaths ?? [])
    .map((p) => String(p ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
  const excludeSet = new Set(cleanExcludes.map((p) => normExcludePath(p)));
  const tmp = mkdtempSync(join(tmpdir(), 'hbus-git-idx-'));
  const tempIndex = join(tmp, 'index');
  const idxEnv = { ...SNAPSHOT_ENV, ...(extraEnv ?? {}), GIT_INDEX_FILE: tempIndex, GIT_LITERAL_PATHSPECS: '1' };
  const skippedLargeFiles = [];
  try {
    await gitExec(['--no-optional-locks', 'read-tree', parentCommit], { cwd: absDir, env: idxEnv });
    await gitExec(['--no-optional-locks', 'add', '-u', '--', '.'], { cwd: absDir, env: idxEnv });

    const lsArgs = ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'];
    for (const ex of cleanExcludes) {
      lsArgs.push(`--exclude=/${ex}`, `--exclude=/${ex}/`);
    }
    const othersRes = await gitExec(lsArgs, {
      cwd: absDir,
      env: idxEnv,
    });
    const candidates = new Set(othersRes.stdout.split('\0').filter(Boolean));

    // Also capture force-staged new files in the real index (not yet in parentCommit) if still on disk.
    const stagedAdded = await gitExec(['--no-optional-locks', 'diff', '--cached', '--name-only', '--diff-filter=A', '-z'], {
      cwd: absDir,
      allowFail: true,
    });
    if (stagedAdded.code === 0) {
      for (const p of stagedAdded.stdout.split('\0').filter(Boolean)) candidates.add(p);
    }

    const toAdd = [];
    for (const rel of candidates) {
      if (isExcludedPath(rel, excludeSet)) continue;
      const full = join(absDir, rel);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) continue;
      if (st.isFile() && st.size > maxUntrackedBytes) {
        skippedLargeFiles.push({ path: rel, bytes: st.size });
        continue;
      }
      if (st.isFile() || st.isSymbolicLink()) {
        toAdd.push(rel);
      }
    }

    if (toAdd.length > 0) {
      await gitExec(
        ['--no-optional-locks', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { cwd: absDir, env: idxEnv, input: `${toAdd.join('\0')}\0` },
      );
    }

    const treeOut = await gitExec(['--no-optional-locks', 'write-tree'], { cwd: absDir, env: idxEnv });
    const treeHash = treeOut.stdout.trim();
    const commitOut = await gitExec(
      ['--no-optional-locks', 'commit-tree', treeHash, '-p', parentCommit, '-m', label],
      { cwd: absDir, env: idxEnv },
    );
    return {
      treeHash,
      commitHash: commitOut.stdout.trim(),
      untrackedCount: toAdd.length,
      skippedLargeFiles,
    };
  } finally {
    safeRmDir(tmp);
  }
}

export async function pinInternalRef(repoRoot, refName, oid) {
  await gitExec(['update-ref', refName, oid], { cwd: repoRoot });
}

export async function deleteInternalRef(repoRoot, refName) {
  if (!refName) return;
  await gitExec(['update-ref', '-d', refName], { cwd: repoRoot, allowFail: true });
}

function parseNameStatusZ(raw) {
  const parts = String(raw ?? '').split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (!code) break;
    const status = code[0];
    if (status === 'R' || status === 'C') {
      const oldPath = parts[i++] ?? '';
      const newPath = parts[i++] ?? '';
      entries.push({ status, path: newPath, oldPath });
    } else {
      const filePath = parts[i++] ?? '';
      entries.push({ status, path: filePath, oldPath: null });
    }
  }
  return entries;
}

function parseNumstatZ(raw) {
  const parts = String(raw ?? '').split('\0');
  const map = new Map();
  for (let i = 0; i < parts.length; ) {
    const row = parts[i++];
    if (!row) continue;
    const tab1 = row.indexOf('\t');
    const tab2 = tab1 >= 0 ? row.indexOf('\t', tab1 + 1) : -1;
    if (tab1 < 0 || tab2 < 0) continue;
    const addRaw = row.slice(0, tab1);
    const delRaw = row.slice(tab1 + 1, tab2);
    const rest = row.slice(tab2 + 1);
    let filePath = rest;
    if (!filePath) {
      // Rename entry under -z: empty path after second tab followed by oldPath\0newPath\0
      i++; // skip oldPath
      filePath = parts[i++] ?? '';
    }
    const binary = addRaw === '-' || delRaw === '-';
    map.set(filePath, {
      added: binary ? 0 : Number(addRaw) || 0,
      deleted: binary ? 0 : Number(delRaw) || 0,
      binary,
    });
  }
  return map;
}

export async function computeNetDiff(
  worktreeRoot,
  baseCommit,
  { maxDiffChars = DEFAULT_MAX_DIFF_CHARS, includePatch = true, excludePaths = [], extraEnv = null } = {},
) {
  const snap = await snapshotDirToCommit(worktreeRoot, baseCommit, { label: 'harness-bus room-diff', excludePaths, extraEnv });
  const baseTreeRes = await gitExec(['--no-optional-locks', 'rev-parse', `${baseCommit}^{tree}`], { cwd: worktreeRoot, env: extraEnv });
  const baseTree = baseTreeRes.stdout.trim();
  if (snap.treeHash === baseTree) {
    return {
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
      roomCommit: snap.commitHash,
      roomTree: snap.treeHash,
      skippedLargeFiles: snap.skippedLargeFiles,
    };
  }

  const [nsRes, numRes] = await Promise.all([
    gitExec(['--no-optional-locks', 'diff-tree', '-r', '--name-status', '--find-renames', '-z', baseCommit, snap.commitHash], {
      cwd: worktreeRoot,
      env: extraEnv,
    }),
    gitExec(['--no-optional-locks', 'diff-tree', '-r', '--numstat', '--find-renames', '-z', baseCommit, snap.commitHash], {
      cwd: worktreeRoot,
      env: extraEnv,
    }),
  ]);
  const statuses = parseNameStatusZ(nsRes.stdout);
  const stats = parseNumstatZ(numRes.stdout);

  let addedLines = 0;
  let deletedLines = 0;
  const dependencyManifests = [];
  const files = statuses.map((item) => {
    const st = stats.get(item.path) ?? { added: 0, deleted: 0, binary: false };
    addedLines += st.added;
    deletedLines += st.deleted;
    if (isDependencyManifest(item.path) || (item.oldPath && isDependencyManifest(item.oldPath))) {
      dependencyManifests.push(item.path);
    }
    return {
      status: item.status,
      path: item.path,
      ...(item.oldPath ? { oldPath: item.oldPath } : {}),
      added: st.added,
      deleted: st.deleted,
      ...(st.binary ? { binary: true } : {}),
    };
  });

  let patch = '';
  let patchTruncated = false;
  let patchOmittedChars = 0;
  if (includePatch) {
    const pRes = await gitDiffPreview(
      ['--no-optional-locks', 'diff', '--no-ext-diff', '--find-renames', '--no-color', baseCommit, snap.commitHash],
      {
        cwd: worktreeRoot,
        env: extraEnv,
        maxDiffChars,
      },
    );
    patch = pRes.patch;
    patchTruncated = pRes.patchTruncated;
    patchOmittedChars = pRes.patchOmittedChars;
  }

  return {
    hasChanges: files.length > 0,
    changedFiles: files.length,
    addedLines,
    deletedLines,
    hasUntracked: snap.untrackedCount > 0,
    dependencyManifests: [...new Set(dependencyManifests)],
    files,
    patch,
    patchTruncated,
    patchOmittedChars,
    roomCommit: snap.commitHash,
    roomTree: snap.treeHash,
    skippedLargeFiles: snap.skippedLargeFiles,
  };
}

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
  idx++; // skip NUL separator between conflicted file list and informational tuples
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

function resolveLeafNoFollow(repoRoot, relPath) {
  const clean = String(relPath ?? '').replace(/\\/g, '/');
  if (!clean || clean.startsWith('/') || clean.split('/').some((seg) => seg === '..' || seg === '')) {
    throw new Error(`非法相对路径: "${relPath}"`);
  }
  const parentRel = dirname(clean);
  const safeParent = parentRel === '.' ? canonicalDir(repoRoot) : resolveInside(repoRoot, parentRel);
  return join(safeParent, basename(clean));
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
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
    await gitExec(['--no-optional-locks', 'read-tree', treeOid], { cwd: repoRoot, env });
    await gitExec(
      ['--no-optional-locks', '--work-tree', repoRoot, 'checkout-index', '--force', '--stdin', '-z'],
      { cwd: repoRoot, env, input: `${relPaths.join('\0')}\0` },
    );
  } finally {
    safeRmDir(tmp);
  }
}

async function applyTreeDelta(repoRoot, fromCommit, toTree, { beforeWriteHook = null } = {}) {
  const deltaRes = await gitExec(['--no-optional-locks', 'diff-tree', '-r', '--name-status', '-z', fromCommit, toTree], {
    cwd: repoRoot,
  });
  const changes = parseNameStatusZ(deltaRes.stdout);
  if (!changes.length) return [];

  const toDelete = [];
  const toCheckout = [];
  const rollbackCheckout = [];
  const createdByAbsorb = [];
  const deleteSet = new Set(changes.filter((c) => c.status === 'D').map((c) => c.path));
  const deleteSetLower = new Set([...deleteSet].map((p) => p.toLowerCase()));

  for (const ch of changes) {
    const leaf = resolveLeafNoFollow(repoRoot, ch.path);
    if (ch.status === 'D') {
      toDelete.push(ch.path);
      rollbackCheckout.push(ch.path);
    } else if (ch.status === 'A') {
      const existing = lstatOrNull(leaf);
      const sameDeletedCase =
        (process.platform === 'win32' || process.platform === 'darwin') && deleteSetLower.has(ch.path.toLowerCase());
      if (existing && !deleteSet.has(ch.path) && !sameDeletedCase) {
        throw new Error(
          `收编中止：主目录中已存在未被起点快照追踪的本地文件或目录 "${ch.path}"，为避免静默覆盖已取消收编`,
        );
      }
      toCheckout.push(ch.path);
      createdByAbsorb.push(ch.path);
    } else {
      toCheckout.push(ch.path);
      rollbackCheckout.push(ch.path);
    }
  }

  const checkedAncestors = new Set();
  for (const rel of toCheckout) {
    const parts = String(rel).replace(/\\/g, '/').split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const ancRel = parts.slice(0, i).join('/');
      if (deleteSet.has(ancRel)) break;
      if (checkedAncestors.has(ancRel)) continue;
      checkedAncestors.add(ancRel);
      const ancSt = lstatOrNull(resolveLeafNoFollow(repoRoot, ancRel));
      if (ancSt && !ancSt.isDirectory()) {
        throw new Error(
          `收编中止：主目录中已存在未被起点快照追踪的本地文件或目录 "${ancRel}"，为避免静默覆盖已取消收编`,
        );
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
    // Best-effort atomic rollback: isolate per-file unlink from tree restoration so every step executes.
    for (const rel of createdByAbsorb) {
      try {
        const leaf = resolveLeafNoFollow(repoRoot, rel);
        const st = lstatOrNull(leaf);
        if (st && !st.isDirectory()) {
          unlinkSync(leaf);
          removeEmptyParentDirs(repoRoot, leaf);
        }
      } catch {
      }
    }
    if (rollbackCheckout.length > 0) {
      try {
        await checkoutPathsFromTree(repoRoot, fromCommit, rollbackCheckout);
      } catch {
      }
    }
    throw err;
  }
}

const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

function labelConflictMarkers(repoRoot, conflictPaths, { mainCommit, baseCommit, roomCommit, roomLabel }) {
  if (!HEX_OID_RE.test(String(mainCommit ?? '')) || !HEX_OID_RE.test(String(roomCommit ?? ''))) return;
  const hasBaseOid = HEX_OID_RE.test(String(baseCommit ?? ''));
  const cleanLabel = String(roomLabel || 'worktree').replace(/[\r\n]+/g, ' ').trim() || 'worktree';
  const oursRe = new RegExp(`^(<{7,}) ${mainCommit}(?=\\r?$)`, 'gm');
  const baseRe = hasBaseOid ? new RegExp(`^(\\|{7,}) ${baseCommit}(?=\\r?$)`, 'gm') : null;
  const theirsRe = new RegExp(`^(>{7,}) ${roomCommit}(?=\\r?$)`, 'gm');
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
        // Non-UTF-8 encoding (e.g. GBK / Latin-1): leave bytes untouched to prevent corruption.
        continue;
      }
      if (!text.includes(mainCommit) && !text.includes(roomCommit) && (!hasBaseOid || !text.includes(baseCommit))) continue;
      let updated = text
        .replace(oursRe, (_, m) => `${m} 主目录 (current)`)
        .replace(theirsRe, (_, m) => `${m} 隔离房间 (${cleanLabel})`);
      if (baseRe) updated = updated.replace(baseRe, (_, m) => `${m} 起点快照 (base)`);
      if (updated !== text) writeFileSync(leaf, updated, 'utf8');
    } catch {
    }
  }
}

export async function absorbWorktreeToMain({
  repoRoot,
  worktreeRoot,
  baseCommit,
  roomId,
  roomLabel = null,
  excludePaths = [],
  beforeWriteHook = null,
}) {
  const diff = await computeNetDiff(worktreeRoot, baseCommit, { includePatch: false, excludePaths });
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
  const mainSnap = await snapshotDirToCommit(repoRoot, headCommit, { label: 'harness-bus absorb-rollback', excludePaths });
  const rollbackRef = `refs/harness-bus/rollback/${sanitizeRefSegment(roomId)}`;
  await pinInternalRef(repoRoot, rollbackRef, mainSnap.commitHash);
  try {
    const mergeRes = await gitExec(
      ['merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${baseCommit}`, mainSnap.commitHash, diff.roomCommit],
      { cwd: repoRoot, allowFail: true },
    );
    if (mergeRes.code !== 0 && mergeRes.code !== 1) {
      throw new Error(`git merge-tree failed (${mergeRes.code}): ${String(mergeRes.stderr || mergeRes.stdout).trim()}`);
    }
    const parsed = parseMergeTreeOutput(mergeRes.stdout, mergeRes.code);
    if (!parsed.treeHash) {
      throw new Error(`git merge-tree returned no merged tree: ${String(mergeRes.stderr || mergeRes.stdout).trim()}`);
    }

    await applyTreeDelta(repoRoot, mainSnap.commitHash, parsed.treeHash, { beforeWriteHook });
    if (mergeRes.code === 1 && parsed.conflicts.length > 0) {
      labelConflictMarkers(repoRoot, parsed.conflicts, {
        mainCommit: mainSnap.commitHash,
        baseCommit,
        roomCommit: diff.roomCommit,
        roomLabel: roomLabel || roomId,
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
  } finally {
    await deleteInternalRef(repoRoot, rollbackRef);
  }
}

export async function probeReadOnlyMergeConflict({
  repoRoot,
  commonDir = null,
  worktreeRoot,
  baseCommit,
  excludePaths = [],
}) {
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
    const mainSnap = await snapshotDirToCommit(repoRoot, headCommit, {
      label: 'harness-bus drift-probe',
      excludePaths,
      extraEnv: roEnv,
    });
    const mergeRes = await gitExec(
      ['--no-optional-locks', 'merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${baseCommit}`, mainSnap.commitHash, diff.roomCommit],
      { cwd: repoRoot, env: roEnv, allowFail: true },
    );
    if (mergeRes.code !== 0 && mergeRes.code !== 1) {
      throw new Error(`git merge-tree probe failed (${mergeRes.code}): ${String(mergeRes.stderr || mergeRes.stdout).trim()}`);
    }
    const parsed = parseMergeTreeOutput(mergeRes.stdout, mergeRes.code);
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
