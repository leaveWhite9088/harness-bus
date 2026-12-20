import { lstatSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  DEFAULT_MAX_DIFF_CHARS,
  HEAVY_GIT_TIMEOUT_MS,
  SNAPSHOT_ENV,
  gitDiffPreview,
  gitExec,
  isGitTransportFailure,
  safeRmDir,
} from './git-exec.mjs';
import { canonicalDir, relativeInside } from './paths.mjs';

const DEFAULT_MAX_UNTRACKED_BYTES = 5 * 1024 * 1024;
export const PATHSPEC_BATCH_SIZE = 200;
const DEFAULT_MAX_EXTRA_FILES = 10_000;
const DEFAULT_MAX_EXTRA_DIRS = 2_000;

const DEPENDENCY_MANIFEST_RE =
  /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|npm-shrinkwrap\.json|pyproject\.toml|poetry\.lock|uv\.lock|pipfile|pipfile\.lock|requirements(?:[-_.][^/]+)?\.txt|cargo\.toml|cargo\.lock|go\.mod|go\.sum|gemfile|gemfile\.lock|composer\.json|composer\.lock)$/i;

function isDependencyManifest(relPath) {
  const name = basename(String(relPath ?? '').replace(/\\/g, '/'));
  return DEPENDENCY_MANIFEST_RE.test(name);
}

export function normConeKey(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function normExcludePath(p) {
  const s = String(p ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

export function isExcludedPath(relPath, excludeSet) {
  if (!excludeSet || excludeSet.size === 0) return false;
  const norm = normExcludePath(relPath);
  if (excludeSet.has(norm)) return true;
  for (const prefix of excludeSet) {
    if (norm.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function escapeGitExcludeGlob(p) {
  return String(p ?? '').replace(/([\\*?[\]])/g, '\\$1');
}

export function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function lstatStrict(p) {
  try {
    return lstatSync(p);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
}

export function normalizeScopeDirs(scopeDirs) {
  if (!Array.isArray(scopeDirs) || scopeDirs.length === 0) return [];
  const raw = [];
  const seen = new Set();
  for (const item of scopeDirs) {
    const s = String(item ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/^(?:\.\/)+/, '')
      .replace(/^\/+|\/+$/g, '');
    if (!s || s === '.') continue;
    const key = normConeKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    raw.push(s);
  }
  if (raw.length <= 1) return raw;
  const sorted = [...raw].sort((a, b) => a.length - b.length);
  const kept = [];
  const keptKeys = [];
  for (const dir of sorted) {
    const k = normConeKey(dir);
    if (keptKeys.some((pk) => k === pk || k.startsWith(`${pk}/`))) continue;
    kept.push(dir);
    keptKeys.push(k);
  }
  return kept;
}

function computeConeInfo(scopeDirs) {
  const dirs = normalizeScopeDirs(scopeDirs);
  if (dirs.length === 0) return null;
  const dirKeys = dirs.map((d) => normConeKey(d));
  const ancestors = [''];
  const ancestorKeys = new Set(['']);
  for (const d of dirs) {
    const parts = d.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const anc = parts.slice(0, i).join('/');
      const key = normConeKey(anc);
      if (!ancestorKeys.has(key)) {
        ancestorKeys.add(key);
        ancestors.push(anc);
      }
    }
  }
  return { dirs, dirKeys, ancestors, ancestorKeys };
}

export function isPathInCone(relPath, scopeDirs) {
  const cone = computeConeInfo(scopeDirs);
  if (!cone) return true;
  const raw = String(relPath ?? '').replace(/\\/g, '/').replace(/\/+/g, '/');
  const isDir = raw.endsWith('/');
  const norm = raw.replace(/^(?:\.\/)+/, '').replace(/^\/+|\/+$/g, '');
  if (!norm || norm === '.') return false;
  const key = normConeKey(norm);
  if (cone.dirKeys.some((dk) => key === dk || key.startsWith(`${dk}/`))) {
    return true;
  }
  if (isDir) return false;
  if (cone.ancestorKeys.has(key)) return false;
  const slash = key.lastIndexOf('/');
  const parentKey = slash < 0 ? '' : key.slice(0, slash);
  return cone.ancestorKeys.has(parentKey);
}

function parseLsTreeZ(raw) {
  const entries = [];
  for (const record of String(raw ?? '').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    const type = meta[1] ?? '';
    const path = record.slice(tab + 1);
    if (path) entries.push({ type, path });
  }
  return entries;
}

function parseLsFilesStageZ(raw, withTag = false) {
  const entries = [];
  for (const rec of String(raw ?? '').split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(' ');
    const path = rec.slice(tab + 1);
    if (!path) continue;
    if (withTag) {
      if (meta.length < 4) continue;
      entries.push({ tag: meta[0], mode: meta[1], oid: meta[2], stage: meta[3], path });
    } else {
      if (meta.length < 3) continue;
      entries.push({ tag: '', mode: meta[0], oid: meta[1], stage: meta[2], path });
    }
  }
  return entries;
}

export function parseNameStatusZ(raw) {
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
      i++;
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

function diskRelPath(absDir, rel) {
  if (!rel) return '';
  try {
    const full = join(absDir, rel);
    const st = lstatOrNull(full);
    if (!st) return null;
    if (st.isSymbolicLink()) return rel;
    const canon = relativeInside(absDir, full);
    return canon === '.' ? '' : canon;
  } catch {
    return rel;
  }
}

export function collectOutOfConePaths(files, scopeDirs) {
  const cleanScope = normalizeScopeDirs(scopeDirs);
  if (cleanScope.length === 0 || !Array.isArray(files) || files.length === 0) return [];
  const out = [];
  const seen = new Set();
  const pushIfOut = (p) => {
    if (!p || isPathInCone(p, cleanScope)) return;
    const key = normConeKey(p);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  for (const f of files) {
    pushIfOut(f?.path);
    pushIfOut(f?.oldPath);
  }
  return out;
}

function hasOutOfConeLocalGitignore(absDir, relPath, cone) {
  const parts = String(relPath ?? '').split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const dirRel = parts.slice(0, i).join('/');
    if (cone?.ancestorKeys.has(normConeKey(dirRel))) continue;
    if (lstatOrNull(join(absDir, dirRel, '.gitignore'))) return true;
  }
  return false;
}

async function checkIgnoredExistingDirs(cwd, dirs, env) {
  const ignored = new Set();
  for (let i = 0; i < dirs.length; i += PATHSPEC_BATCH_SIZE) {
    const batch = dirs.slice(i, i + PATHSPEC_BATCH_SIZE);
    const res = await gitExec(['--no-optional-locks', 'check-ignore', '--stdin', '-z'], {
      cwd,
      env,
      input: `${batch.join('\0')}\0`,
      allowFail: true,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });
    if (isGitTransportFailure(res) || (res.code !== 0 && res.code !== 1)) {
      throw res.error ?? new Error(`git check-ignore failed (${res.code})`);
    }
    if (res.code === 0) {
      for (const p of res.stdout.split('\0').filter(Boolean)) {
        ignored.add(normConeKey(p.replace(/\/+$/, '')));
      }
    }
  }
  return ignored;
}

async function checkIgnoredVirtualDirs(cwd, dirs, env) {
  const ignored = new Set();
  for (let i = 0; i < dirs.length; i += PATHSPEC_BATCH_SIZE) {
    const batch = dirs.slice(i, i + PATHSPEC_BATCH_SIZE).map((d) => `${d}/`);
    const res = await gitExec(['--no-optional-locks', 'check-ignore', '-v', '--stdin', '-z'], {
      cwd,
      env,
      input: `${batch.join('\0')}\0`,
      allowFail: true,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });
    if (isGitTransportFailure(res) || (res.code !== 0 && res.code !== 1)) {
      throw res.error ?? new Error(`git check-ignore failed (${res.code})`);
    }
    if (res.code === 0) {
      const toks = res.stdout.split('\0');
      for (let j = 0; j + 3 < toks.length; j += 4) {
        const pattern = toks[j + 2];
        const pathname = toks[j + 3];
        if (!pattern || !pathname) continue;
        if (pattern.startsWith('!') || /\/\*+$/.test(pattern)) continue;
        ignored.add(normConeKey(pathname.replace(/\/+$/, '')));
      }
    }
  }
  return ignored;
}

async function pruneIgnoredDirs(absDir, dirs, { checkIgnoreEnv, hostRepoRoot, cone, idxEnv, excludeSet, out }) {
  if (!checkIgnoreEnv || dirs.length === 0) return dirs;
  const ignored = await checkIgnoredExistingDirs(absDir, dirs, checkIgnoreEnv);
  if (hostRepoRoot) {
    const hostCandidates = dirs.filter(
      (d) => !ignored.has(normConeKey(d)) && (!cone || !hasOutOfConeLocalGitignore(absDir, `${d}/_`, cone)),
    );
    const existInHost = [];
    const missingInHost = [];
    for (const d of hostCandidates) {
      if (lstatOrNull(join(hostRepoRoot, d))?.isDirectory()) existInHost.push(d);
      else missingInHost.push(d);
    }
    if (existInHost.length > 0) {
      for (const k of await checkIgnoredExistingDirs(hostRepoRoot, existInHost, checkIgnoreEnv)) ignored.add(k);
    }
    if (missingInHost.length > 0) {
      for (const k of await checkIgnoredVirtualDirs(hostRepoRoot, missingInHost, checkIgnoreEnv)) ignored.add(k);
    }
  }

  const kept = [];
  const pruned = [];
  for (const d of dirs) {
    if (ignored.has(normConeKey(d))) pruned.push(d);
    else kept.push(d);
  }

  if (pruned.length > 0 && idxEnv) {
    for (let i = 0; i < pruned.length; i += PATHSPEC_BATCH_SIZE) {
      const batch = pruned.slice(i, i + PATHSPEC_BATCH_SIZE);
      const lsRes = await gitExec(['--no-optional-locks', 'ls-files', '-z', '--', ...batch], {
        cwd: absDir,
        env: idxEnv,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
      for (const trackedRel of lsRes.stdout.split('\0').filter(Boolean)) {
        if (isExcludedPath(trackedRel, excludeSet)) continue;
        const st = lstatStrict(join(absDir, trackedRel));
        if (!st || st.isDirectory()) continue;
        if (st.isSymbolicLink()) out.push({ path: trackedRel, bytes: 0, isSymlink: true });
        else if (st.isFile()) out.push({ path: trackedRel, bytes: st.size, isSymlink: false });
      }
    }
  }

  return kept;
}

export async function collectExtraDirFiles(
  absDir,
  startRelOrDirs,
  excludeSet,
  out,
  {
    idxEnv = null,
    checkIgnoreEnv = null,
    hostRepoRoot = null,
    cone = null,
    maxFiles = DEFAULT_MAX_EXTRA_FILES,
    maxDirs = DEFAULT_MAX_EXTRA_DIRS,
  } = {},
) {
  const initialDirs = (Array.isArray(startRelOrDirs) ? startRelOrDirs : [startRelOrDirs]).filter(Boolean);
  const state = { dirsVisited: 0, truncated: false, warning: null };
  if (initialDirs.length === 0) return state;

  let queue = await pruneIgnoredDirs(absDir, initialDirs, {
    checkIgnoreEnv,
    hostRepoRoot,
    cone,
    idxEnv,
    excludeSet,
    out,
  });

  while (queue.length > 0) {
    const nextLevelDirs = [];
    for (const dirRel of queue) {
      if (out.length >= maxFiles) {
        state.truncated = true;
        state.warning = `稀疏范围外文件扫描超过安全上限 (${maxFiles} 个文件)，已跳过剩余目录`;
        return state;
      }
      if (state.dirsVisited >= maxDirs) {
        state.truncated = true;
        state.warning = `稀疏范围外目录扫描超过安全上限 (${maxDirs} 个目录)，已跳过剩余目录`;
        return state;
      }
      state.dirsVisited += 1;
      const fullDir = join(absDir, dirRel);
      let entries;
      try {
        entries = readdirSync(fullDir, { withFileTypes: true });
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') continue;
        throw err;
      }
      if (entries.some((e) => e.name === '.git')) continue;

      for (const ent of entries) {
        if (out.length >= maxFiles) {
          state.truncated = true;
          state.warning = `稀疏范围外文件扫描超过安全上限 (${maxFiles} 个文件)，已跳过剩余目录`;
          return state;
        }
        const childRel = `${dirRel}/${ent.name}`;
        if (isExcludedPath(childRel, excludeSet)) continue;
        const st = lstatStrict(join(absDir, childRel));
        if (!st) continue;
        if (st.isSymbolicLink()) {
          out.push({ path: childRel, bytes: 0, isSymlink: true });
        } else if (st.isDirectory()) {
          nextLevelDirs.push(childRel);
        } else if (st.isFile()) {
          out.push({ path: childRel, bytes: st.size, isSymlink: false });
        }
      }
    }

    if (nextLevelDirs.length === 0) break;
    queue = await pruneIgnoredDirs(absDir, nextLevelDirs, {
      checkIgnoreEnv,
      hostRepoRoot,
      cone,
      idxEnv,
      excludeSet,
      out,
    });
  }

  return state;
}

async function resolveUpdatePathsForSparseDir(absDir, updatePaths, idxEnv, realEnv, { extraPathKeys = null, isWorktree = false } = {}) {
  const cfgRes = await gitExec(['--no-optional-locks', 'config', '--bool', '--get', 'core.sparseCheckout'], {
    cwd: absDir,
    env: realEnv,
    allowFail: true,
  });
  if (cfgRes.code !== 0 || cfgRes.stdout.trim() !== 'true') {
    return { sparse: false, paths: updatePaths };
  }

  const missingSparse = [];
  if (updatePaths === null) {
    const lsRes = await gitExec(['--no-optional-locks', 'ls-files', '--stage', '-t', '-z'], {
      cwd: absDir,
      env: realEnv,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });
    for (const ent of parseLsFilesStageZ(lsRes.stdout, true)) {
      if (ent.tag !== 'S' || ent.stage !== '0') continue;
      if (!lstatOrNull(join(absDir, ent.path))) {
        missingSparse.push(ent);
      }
    }
  } else {
    for (let i = 0; i < updatePaths.length; i += PATHSPEC_BATCH_SIZE) {
      const batch = updatePaths.slice(i, i + PATHSPEC_BATCH_SIZE);
      const lsRes = await gitExec(['--no-optional-locks', 'ls-files', '--stage', '-t', '-z', '--', ...batch], {
        cwd: absDir,
        env: realEnv,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
      for (const ent of parseLsFilesStageZ(lsRes.stdout, true)) {
        if (ent.tag !== 'S' || ent.stage !== '0') continue;
        if (!lstatOrNull(join(absDir, ent.path))) {
          missingSparse.push(ent);
        }
      }
    }
  }

  if (missingSparse.length === 0) {
    return { sparse: true, paths: updatePaths };
  }

  const tempOidByKey = new Map();
  if (isWorktree && extraPathKeys?.size > 0) {
    const extraMissing = missingSparse.filter((e) => extraPathKeys.has(normConeKey(e.path))).map((e) => e.path);
    for (let i = 0; i < extraMissing.length; i += PATHSPEC_BATCH_SIZE) {
      const batch = extraMissing.slice(i, i + PATHSPEC_BATCH_SIZE);
      const stgRes = await gitExec(['--no-optional-locks', 'ls-files', '--stage', '-z', '--', ...batch], {
        cwd: absDir,
        env: idxEnv,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
      for (const ent of parseLsFilesStageZ(stgRes.stdout, false)) {
        if (ent.stage === '0') tempOidByKey.set(normConeKey(ent.path), ent.oid);
      }
    }
  }

  const skipWorktreeKeys = new Set();
  for (const ent of missingSparse) {
    const key = normConeKey(ent.path);
    if (isWorktree && extraPathKeys?.has(key)) {
      const tempOid = tempOidByKey.get(key);
      if (tempOid && tempOid !== ent.oid) continue;
    }
    skipWorktreeKeys.add(key);
  }
  if (skipWorktreeKeys.size === 0) {
    return { sparse: true, paths: updatePaths };
  }

  const filtered = [];
  const seen = new Set();
  if (updatePaths === null) {
    const idxRes = await gitExec(['--no-optional-locks', 'ls-files', '-z'], {
      cwd: absDir,
      env: idxEnv,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });
    for (const p of idxRes.stdout.split('\0').filter(Boolean)) {
      const k = normConeKey(p);
      if (skipWorktreeKeys.has(k) || seen.has(k)) continue;
      seen.add(k);
      filtered.push(p);
    }
  } else {
    for (let i = 0; i < updatePaths.length; i += PATHSPEC_BATCH_SIZE) {
      const batch = updatePaths.slice(i, i + PATHSPEC_BATCH_SIZE);
      const idxRes = await gitExec(['--no-optional-locks', 'ls-files', '-z', '--', ...batch], {
        cwd: absDir,
        env: idxEnv,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
      for (const p of idxRes.stdout.split('\0').filter(Boolean)) {
        const k = normConeKey(p);
        if (skipWorktreeKeys.has(k) || seen.has(k)) continue;
        seen.add(k);
        filtered.push(p);
      }
    }
  }
  return { sparse: true, paths: filtered };
}

export async function snapshotDirToCommit(
  dir,
  parentCommit,
  {
    maxUntrackedBytes = DEFAULT_MAX_UNTRACKED_BYTES,
    label = 'harness-bus snapshot',
    excludePaths = [],
    extraEnv = null,
    scopeDirs = null,
    extraScopePaths = [],
    includeOutOfScopeFiles = false,
    hostRepoRoot = null,
    maxExtraFiles = DEFAULT_MAX_EXTRA_FILES,
  } = {},
) {
  const absDir = canonicalDir(dir);
  const cone = computeConeInfo(scopeDirs);
  const cleanExcludes = (excludePaths ?? [])
    .map((p) => String(p ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
  const excludeSet = new Set(cleanExcludes.map((p) => normExcludePath(p)));
  const cleanExtraPaths = [];
  const extraPathKeys = new Set();
  for (const p of extraScopePaths ?? []) {
    const raw = String(p ?? '');
    const slashNorm = process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw;
    const s = slashNorm
      .replace(/\/+/g, '/')
      .replace(/^(?:\.\/)+/, '')
      .replace(/^\/+|\/+$/g, '');
    if (!s || s === '.') continue;
    const key = normConeKey(s);
    if (extraPathKeys.has(key)) continue;
    extraPathKeys.add(key);
    cleanExtraPaths.push(s);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'hbus-git-idx-'));
  const tempIndex = join(tmp, 'index');
  const realEnv = { ...SNAPSHOT_ENV, ...(extraEnv ?? {}), GIT_LITERAL_PATHSPECS: '1' };
  const idxEnv = { ...realEnv, GIT_INDEX_FILE: tempIndex };
  const skippedLargeFiles = [];
  const skippedLargeKeys = new Set();
  const warnings = [];
  const recordSkippedLarge = (relPath, bytes) => {
    const key = normConeKey(relPath);
    if (skippedLargeKeys.has(key)) return;
    skippedLargeKeys.add(key);
    skippedLargeFiles.push({ path: relPath, bytes });
  };
  try {
    await gitExec(['--no-optional-locks', 'read-tree', parentCommit], {
      cwd: absDir,
      env: idxEnv,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });

    const candidates = new Set();

    if (!cone) {
      const sparseResolved = await resolveUpdatePathsForSparseDir(absDir, null, idxEnv, realEnv);
      if (!sparseResolved.sparse || sparseResolved.paths === null) {
        const addArgs = [
          '-c',
          'core.safecrlf=false',
          ...(sparseResolved.sparse ? ['-c', 'core.sparseCheckout=false'] : []),
          '--no-optional-locks',
          'add',
          '-u',
          '--',
          '.',
        ];
        await gitExec(addArgs, {
          cwd: absDir,
          env: idxEnv,
          timeoutMs: HEAVY_GIT_TIMEOUT_MS,
        });
      } else if (sparseResolved.paths.length > 0) {
        await gitExec(
          [
            '-c',
            'core.safecrlf=false',
            '-c',
            'core.sparseCheckout=false',
            '--no-optional-locks',
            'add',
            '-u',
            '--pathspec-from-file=-',
            '--pathspec-file-nul',
          ],
          { cwd: absDir, env: idxEnv, input: `${sparseResolved.paths.join('\0')}\0`, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
        );
      }

      const lsArgs = ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'];
      for (const ex of cleanExcludes) {
        const escaped = escapeGitExcludeGlob(ex);
        lsArgs.push(`--exclude=/${escaped}`, `--exclude=/${escaped}/`);
      }
      const othersRes = await gitExec(lsArgs, {
        cwd: absDir,
        env: idxEnv,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
      for (const p of othersRes.stdout.split('\0').filter(Boolean)) candidates.add(p);
    } else {
      const updatePaths = [];
      const updatePathKeys = new Set();
      const addUpdatePath = (p) => {
        if (!p) return;
        const k = normConeKey(p);
        if (updatePathKeys.has(k)) return;
        updatePathKeys.add(k);
        updatePaths.push(p);
      };

      const scopeDirKeySet = new Set(cone.dirKeys);
      const exactAncestors = new Map([['', '']]);
      const orderedAncestors = [...cone.ancestors].sort((a, b) => {
        const da = a ? a.split('/').length : 0;
        const db = b ? b.split('/').length : 0;
        return da - db;
      });
      for (const anc of orderedAncestors) {
        const ancKey = normConeKey(anc);
        if (!exactAncestors.has(ancKey)) continue;
        const exactAnc = exactAncestors.get(ancKey);
        const treeArgs = exactAnc
          ? ['--no-optional-locks', 'ls-tree', '-z', parentCommit, '--', `${exactAnc}/`]
          : ['--no-optional-locks', 'ls-tree', '-z', parentCommit];
        const treeRes = await gitExec(treeArgs, {
          cwd: absDir,
          env: idxEnv,
          timeoutMs: HEAVY_GIT_TIMEOUT_MS,
        });
        for (const ent of parseLsTreeZ(treeRes.stdout)) {
          const entKey = normConeKey(ent.path);
          if (ent.type === 'blob') {
            addUpdatePath(ent.path);
            continue;
          }
          if (ent.type !== 'tree') continue;
          if (scopeDirKeySet.has(entKey)) {
            addUpdatePath(ent.path);
          }
          if (cone.ancestorKeys.has(entKey)) {
            exactAncestors.set(entKey, ent.path);
          }
        }
      }

      if (cleanExtraPaths.length > 0) {
        for (let i = 0; i < cleanExtraPaths.length; i += PATHSPEC_BATCH_SIZE) {
          const batch = cleanExtraPaths.slice(i, i + PATHSPEC_BATCH_SIZE);
          const idxRes = await gitExec(['--no-optional-locks', 'ls-files', '-z', '--', ...batch], {
            cwd: absDir,
            env: idxEnv,
            timeoutMs: HEAVY_GIT_TIMEOUT_MS,
          });
          for (const p of idxRes.stdout.split('\0').filter(Boolean)) {
            addUpdatePath(p);
          }
        }
      }

      if (updatePaths.length > 0) {
        const { paths: effectiveUpdatePaths } = await resolveUpdatePathsForSparseDir(absDir, updatePaths, idxEnv, realEnv, {
          extraPathKeys,
          isWorktree: includeOutOfScopeFiles,
        });
        if (effectiveUpdatePaths.length > 0) {
          await gitExec(
            [
              '-c',
              'core.safecrlf=false',
              '-c',
              'core.sparseCheckout=false',
              '--no-optional-locks',
              'add',
              '-u',
              '--pathspec-from-file=-',
              '--pathspec-file-nul',
            ],
            { cwd: absDir, env: idxEnv, input: `${effectiveUpdatePaths.join('\0')}\0`, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
          );
        }
      }

      const scanPaths = [];
      const scanPathKeys = new Set();
      const addScanPath = (p) => {
        if (!p || isExcludedPath(p, excludeSet)) return;
        const k = normConeKey(p);
        if (scanPathKeys.has(k)) return;
        scanPathKeys.add(k);
        scanPaths.push(p);
      };

      for (const anc of cone.ancestors) {
        const exactAnc = anc ? diskRelPath(absDir, anc) : '';
        if (exactAnc === null) continue;
        const ancAbs = exactAnc ? join(absDir, exactAnc) : absDir;
        let entries;
        try {
          entries = readdirSync(ancAbs, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const ent of entries) {
          if (ent.name === '.git' || ent.isDirectory()) continue;
          const rel = exactAnc ? `${exactAnc}/${ent.name}` : ent.name;
          addScanPath(rel);
        }
      }
      for (const sd of cone.dirs) {
        const diskSd = diskRelPath(absDir, sd);
        if (diskSd) addScanPath(diskSd);
      }
      for (const ep of cleanExtraPaths) {
        const diskEp = diskRelPath(absDir, ep);
        if (diskEp) addScanPath(diskEp);
      }

      for (let i = 0; i < scanPaths.length; i += PATHSPEC_BATCH_SIZE) {
        const batch = scanPaths.slice(i, i + PATHSPEC_BATCH_SIZE);
        const lsArgs = ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'];
        for (const ex of cleanExcludes) {
          const escaped = escapeGitExcludeGlob(ex);
          lsArgs.push(`--exclude=/${escaped}`, `--exclude=/${escaped}/`);
        }
        lsArgs.push('--', ...batch);
        const othersRes = await gitExec(lsArgs, {
          cwd: absDir,
          env: idxEnv,
          timeoutMs: HEAVY_GIT_TIMEOUT_MS,
        });
        for (const p of othersRes.stdout.split('\0').filter(Boolean)) candidates.add(p);
      }
    }

    const stagedAdded = await gitExec(['--no-optional-locks', 'diff', '--cached', '--name-only', '--diff-filter=A', '-z'], {
      cwd: absDir,
      env: extraEnv,
      allowFail: true,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });
    if (stagedAdded.code === 0 && !isGitTransportFailure(stagedAdded)) {
      for (const p of stagedAdded.stdout.split('\0').filter(Boolean)) {
        if (!cone || includeOutOfScopeFiles || isPathInCone(p, cone.dirs) || extraPathKeys.has(normConeKey(p))) {
          candidates.add(p);
        }
      }
    }

    const outOfScopeRemovals = [];
    const virtualIndexEntries = [];
    if (cone && includeOutOfScopeFiles) {
      const diffIdxRes = await gitExec(['--no-optional-locks', 'diff-index', '--name-status', '-z', parentCommit], {
        cwd: absDir,
        env: realEnv,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
      for (const ent of parseNameStatusZ(diffIdxRes.stdout)) {
        if (!ent.path || isExcludedPath(ent.path, excludeSet)) continue;
        const inCone = isPathInCone(ent.path, cone.dirs);
        const st = lstatStrict(join(absDir, ent.path));
        if (ent.status === 'D') {
          if (!inCone && (!st || st.isDirectory())) outOfScopeRemovals.push(ent.path);
        } else if (ent.status === 'A' || ent.status === 'M' || ent.status === 'T') {
          if (st && !st.isDirectory()) {
            if (!inCone && ent.status === 'A') candidates.add(ent.path);
          } else if (!st) {
            virtualIndexEntries.push({ path: ent.path, status: ent.status });
          }
        }
      }
    }

    const toAdd = [];
    const toAddKeys = new Set();
    for (const rel of candidates) {
      if (isExcludedPath(rel, excludeSet)) continue;
      const st = lstatOrNull(join(absDir, rel));
      if (!st || st.isDirectory()) continue;
      if (st.isFile() && st.size > maxUntrackedBytes) {
        recordSkippedLarge(rel, st.size);
        continue;
      }
      if (st.isFile() || st.isSymbolicLink()) {
        const key = normConeKey(rel);
        if (!toAddKeys.has(key)) {
          toAddKeys.add(key);
          toAdd.push(rel);
        }
      }
    }

    const virtualIndexUpdates = [];
    if (virtualIndexEntries.length > 0) {
      const statusByKey = new Map();
      const virtualPaths = [];
      for (const item of virtualIndexEntries) {
        const key = normConeKey(item.path);
        if (statusByKey.has(key)) continue;
        statusByKey.set(key, item.status);
        virtualPaths.push(item.path);
      }
      const stagedByKey = new Map();
      for (let i = 0; i < virtualPaths.length; i += PATHSPEC_BATCH_SIZE) {
        const batch = virtualPaths.slice(i, i + PATHSPEC_BATCH_SIZE);
        const stgRes = await gitExec(['--no-optional-locks', 'ls-files', '--stage', '-t', '-z', '--', ...batch], {
          cwd: absDir,
          env: realEnv,
          timeoutMs: HEAVY_GIT_TIMEOUT_MS,
        });
        for (const ent of parseLsFilesStageZ(stgRes.stdout, true)) {
          if (ent.stage === '0') stagedByKey.set(normConeKey(ent.path), ent);
        }
      }
      const headBeforeParent =
        extraPathKeys.size > 0
          ? (
              await gitExec(['--no-optional-locks', 'merge-base', '--is-ancestor', 'HEAD', parentCommit], {
                cwd: absDir,
                env: realEnv,
                allowFail: true,
              })
            ).code === 0
          : false;
      const headChangedKeys = new Set();
      if (headBeforeParent) {
        const stagedVsHead = await gitExec(['--no-optional-locks', 'diff-index', '--cached', '--name-only', '-z', 'HEAD'], {
          cwd: absDir,
          env: realEnv,
          timeoutMs: HEAVY_GIT_TIMEOUT_MS,
        });
        for (const p of stagedVsHead.stdout.split('\0').filter(Boolean)) {
          headChangedKeys.add(normConeKey(p));
        }
      }
      for (const p of virtualPaths) {
        const key = normConeKey(p);
        if (headBeforeParent && extraPathKeys.has(key) && !headChangedKeys.has(key)) {
          continue;
        }
        const ent = stagedByKey.get(key);
        if (!ent || ent.tag !== 'S') {
          throw new Error(`无法读取未物化稀疏索引条目 "${p}"，已中止快照以防丢失改动`);
        }
        if (statusByKey.get(key) === 'A' && ent.mode !== '120000') {
          const szRes = await gitExec(['--no-optional-locks', 'cat-file', '-s', ent.oid], {
            cwd: absDir,
            env: realEnv,
            timeoutMs: HEAVY_GIT_TIMEOUT_MS,
          });
          const bytes = Number(szRes.stdout.trim());
          if (Number.isFinite(bytes) && bytes > maxUntrackedBytes) {
            recordSkippedLarge(ent.path, bytes);
            continue;
          }
        }
        virtualIndexUpdates.push(`${ent.mode} ${ent.oid}\t${ent.path}`);
      }
    }

    if (cone && includeOutOfScopeFiles) {
      const outOfScopeRaw = [];
      const outOfScopeStartDirs = [];
      const scopeAndAncKeys = new Set([...cone.dirKeys, ...cone.ancestorKeys]);
      for (const anc of cone.ancestors) {
        const exactAnc = anc ? diskRelPath(absDir, anc) : '';
        if (exactAnc === null) continue;
        const ancAbs = exactAnc ? join(absDir, exactAnc) : absDir;
        let entries;
        try {
          entries = readdirSync(ancAbs, { withFileTypes: true });
        } catch (err) {
          if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') continue;
          throw err;
        }
        for (const ent of entries) {
          if (ent.name === '.git') continue;
          const childRel = exactAnc ? `${exactAnc}/${ent.name}` : ent.name;
          if (isExcludedPath(childRel, excludeSet)) continue;
          if (scopeAndAncKeys.has(normConeKey(childRel))) continue;
          const st = lstatStrict(join(absDir, childRel));
          if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
          outOfScopeStartDirs.push(childRel);
        }
      }

      const checkIgnoreEnv = { ...SNAPSHOT_ENV, ...(extraEnv ?? {}), GIT_LITERAL_PATHSPECS: '0' };
      if (outOfScopeStartDirs.length > 0) {
        const extraState = await collectExtraDirFiles(absDir, outOfScopeStartDirs, excludeSet, outOfScopeRaw, {
          idxEnv,
          checkIgnoreEnv,
          hostRepoRoot,
          cone,
          maxFiles: maxExtraFiles,
        });
        if (extraState.warning) warnings.push(extraState.warning);
      }

      if (outOfScopeRaw.length > 0) {
        const ignoredOutKeys = new Set();
        for (let i = 0; i < outOfScopeRaw.length; i += PATHSPEC_BATCH_SIZE) {
          const batchPaths = outOfScopeRaw.slice(i, i + PATHSPEC_BATCH_SIZE).map((f) => f.path);
          const ignRes = await gitExec(['--no-optional-locks', 'check-ignore', '--stdin', '-z'], {
            cwd: absDir,
            env: checkIgnoreEnv,
            input: `${batchPaths.join('\0')}\0`,
            allowFail: true,
            timeoutMs: HEAVY_GIT_TIMEOUT_MS,
          });
          if (isGitTransportFailure(ignRes) || (ignRes.code !== 0 && ignRes.code !== 1)) {
            throw ignRes.error ?? new Error(`git check-ignore failed (${ignRes.code})`);
          }
          if (ignRes.code === 0) {
            for (const p of ignRes.stdout.split('\0').filter(Boolean)) {
              ignoredOutKeys.add(normConeKey(p));
            }
          }
        }

        const remainingOutPaths = outOfScopeRaw
          .filter((item) => !ignoredOutKeys.has(normConeKey(item.path)))
          .map((item) => item.path);
        const trackedOutKeys = new Set();
        for (let i = 0; i < remainingOutPaths.length; i += PATHSPEC_BATCH_SIZE) {
          const batch = remainingOutPaths.slice(i, i + PATHSPEC_BATCH_SIZE);
          const lsRes = await gitExec(['--no-optional-locks', 'ls-files', '-z', '--', ...batch], {
            cwd: absDir,
            env: idxEnv,
            timeoutMs: HEAVY_GIT_TIMEOUT_MS,
          });
          for (const p of lsRes.stdout.split('\0').filter(Boolean)) {
            trackedOutKeys.add(normConeKey(p));
          }
        }

        if (hostRepoRoot) {
          const hostCheckPaths = outOfScopeRaw
            .filter((item) => {
              const key = normConeKey(item.path);
              return (
                !ignoredOutKeys.has(key) &&
                !trackedOutKeys.has(key) &&
                !toAddKeys.has(key) &&
                !hasOutOfConeLocalGitignore(absDir, item.path, cone)
              );
            })
            .map((item) => item.path);
          for (let i = 0; i < hostCheckPaths.length; i += PATHSPEC_BATCH_SIZE) {
            const batch = hostCheckPaths.slice(i, i + PATHSPEC_BATCH_SIZE);
            const hostIgnRes = await gitExec(['--no-optional-locks', 'check-ignore', '--stdin', '-z'], {
              cwd: hostRepoRoot,
              env: checkIgnoreEnv,
              input: `${batch.join('\0')}\0`,
              allowFail: true,
              timeoutMs: HEAVY_GIT_TIMEOUT_MS,
            });
            if (isGitTransportFailure(hostIgnRes) || (hostIgnRes.code !== 0 && hostIgnRes.code !== 1)) {
              throw hostIgnRes.error ?? new Error(`git check-ignore failed (${hostIgnRes.code})`);
            }
            if (hostIgnRes.code === 0) {
              for (const p of hostIgnRes.stdout.split('\0').filter(Boolean)) {
                ignoredOutKeys.add(normConeKey(p));
              }
            }
          }
        }

        for (const item of outOfScopeRaw) {
          const key = normConeKey(item.path);
          if (ignoredOutKeys.has(key)) continue;
          if (!item.isSymlink && item.bytes > maxUntrackedBytes && !trackedOutKeys.has(key)) {
            recordSkippedLarge(item.path, item.bytes);
            continue;
          }
          if (!toAddKeys.has(key)) {
            toAddKeys.add(key);
            toAdd.push(item.path);
          }
        }
      }
    }

    if (outOfScopeRemovals.length > 0) {
      await gitExec(['--no-optional-locks', 'update-index', '--force-remove', '-z', '--stdin'], {
        cwd: absDir,
        env: idxEnv,
        input: `${outOfScopeRemovals.join('\0')}\0`,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
    }

    if (virtualIndexUpdates.length > 0) {
      await gitExec(['--no-optional-locks', 'update-index', '-z', '--index-info'], {
        cwd: absDir,
        env: idxEnv,
        input: `${virtualIndexUpdates.join('\0')}\0`,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
    }

    if (toAdd.length > 0) {
      await gitExec(
        [
          '-c',
          'core.safecrlf=false',
          '-c',
          'core.sparseCheckout=false',
          '--no-optional-locks',
          'add',
          '-f',
          '--pathspec-from-file=-',
          '--pathspec-file-nul',
        ],
        { cwd: absDir, env: idxEnv, input: `${toAdd.join('\0')}\0`, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
      );
    }

    const treeOut = await gitExec(['-c', 'core.safecrlf=false', '--no-optional-locks', 'write-tree'], {
      cwd: absDir,
      env: idxEnv,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });
    const treeHash = treeOut.stdout.trim();
    const commitOut = await gitExec(
      ['-c', 'core.safecrlf=false', '--no-optional-locks', 'commit-tree', treeHash, '-p', parentCommit, '-m', label],
      { cwd: absDir, env: idxEnv, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
    );
    return {
      treeHash,
      commitHash: commitOut.stdout.trim(),
      untrackedCount: toAdd.length,
      skippedLargeFiles,
      warnings,
    };
  } finally {
    safeRmDir(tmp);
  }
}

export async function computeNetDiff(
  worktreeRoot,
  baseCommit,
  {
    maxDiffChars = DEFAULT_MAX_DIFF_CHARS,
    includePatch = true,
    excludePaths = [],
    extraEnv = null,
    scopeDirs = null,
    extraScopePaths = [],
    hostRepoRoot = null,
  } = {},
) {
  const cleanScope = normalizeScopeDirs(scopeDirs);
  const snap = await snapshotDirToCommit(worktreeRoot, baseCommit, {
    label: 'harness-bus room-diff',
    excludePaths,
    extraEnv,
    scopeDirs: cleanScope.length > 0 ? cleanScope : null,
    extraScopePaths: cleanScope.length > 0 ? extraScopePaths : [],
    includeOutOfScopeFiles: cleanScope.length > 0,
    hostRepoRoot: cleanScope.length > 0 ? hostRepoRoot : null,
  });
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
      ...(snap.warnings.length ? { warnings: snap.warnings } : {}),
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
    ...(snap.warnings.length ? { warnings: snap.warnings } : {}),
  };
}
