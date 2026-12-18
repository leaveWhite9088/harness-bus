import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { killTree } from '../base/index.mjs';
import { canonicalDir, pathCompareKey, relativeInside, resolveInside } from './paths.mjs';

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const HEAVY_GIT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_UNTRACKED_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_DIFF_CHARS = 8_000;
const PATHSPEC_BATCH_SIZE = 200;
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

const GIT_VALUE_FLAGS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);

function gitSubcommand(args) {
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; ) {
    const a = String(list[i] ?? '');
    if (GIT_VALUE_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith('-')) {
      i += 1;
      continue;
    }
    const next = String(list[i + 1] ?? '');
    if ((a === 'worktree' || a === 'sparse-checkout') && next && !next.startsWith('-')) {
      return `${a} ${next}`;
    }
    return a;
  }
  return String(list[0] ?? '');
}

function summarizeGitError(stderr, stdout, fallback = 'git command failed', maxChars = 600) {
  const raw = String(stderr || stdout || fallback || 'git command failed').trim();
  if (!raw) return String(fallback || 'git command failed');
  const lines = raw
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const priority = lines.filter((l) => /\b(?:fatal|error):/i.test(l));
  if (priority.length > 0) {
    const picked = priority.slice(-6).join(' | ');
    return picked.length > maxChars ? `...${picked.slice(-(maxChars - 3))}` : picked;
  }
  if (raw.length <= maxChars) return raw;
  const tail = lines.slice(-8).join('\n');
  if (tail.length <= maxChars) return `...${tail}`;
  return `...${raw.slice(-(maxChars - 3))}`;
}

export function gitExec(
  args,
  { cwd, env = null, input = null, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, allowFail = false, maxBuffer = 16 * 1024 * 1024 } = {},
) {
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now();
    const subcmd = gitSubcommand(args);
    const hasInput = input !== null && input !== undefined;
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(env ?? {}) },
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let bufferExceeded = null;
    let settled = false;
    let closeGraceTimer = null;

    const destroyStreams = () => {
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    };

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      fn(val);
    };

    const settle = (code, signal) => {
      const durationMs = Date.now() - startedAt;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        const err = new Error(`git ${subcmd} timed out after ${durationMs}ms (limit ${timeoutMs}ms)`);
        err.timedOut = true;
        err.durationMs = durationMs;
        if (allowFail) {
          finish(resolvePromise, { code: 124, stdout, stderr, error: err, timedOut: true, durationMs });
          return;
        }
        finish(rejectPromise, err);
        return;
      }
      if (bufferExceeded) {
        const err = new Error(`git ${subcmd} failed: ${bufferExceeded}`);
        err.durationMs = durationMs;
        if (allowFail) {
          finish(resolvePromise, { code: 1, stdout, stderr, error: err, timedOut: false, durationMs });
          return;
        }
        finish(rejectPromise, err);
        return;
      }
      if (code === 0) {
        finish(resolvePromise, { code: 0, stdout, stderr, timedOut: false, durationMs });
        return;
      }
      const exitCode = typeof code === 'number' ? code : 1;
      const fallback = signal ? `killed by ${signal}` : 'git command failed';
      const detail = summarizeGitError(stderr, stdout, fallback);
      const err = new Error(`git ${subcmd} failed (${exitCode}): ${detail}`);
      err.durationMs = durationMs;
      if (allowFail) {
        finish(resolvePromise, { code: exitCode, stdout, stderr, error: err, timedOut: false, durationMs });
        return;
      }
      finish(rejectPromise, err);
    };

    const armForcedSettle = (delayMs, code = null, signal = null) => {
      if (settled || closeGraceTimer) return;
      closeGraceTimer = setTimeout(() => {
        destroyStreams();
        settle(code, signal);
      }, delayMs);
      closeGraceTimer.unref?.();
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              killTree(child);
            } catch {
            }
            armForcedSettle(2_000);
          }, timeoutMs)
        : null;
    timer?.unref?.();

    child.stdout.on('data', (chunk) => {
      if (bufferExceeded || timedOut) return;
      stdoutBytes += chunk.length;
      if (maxBuffer > 0 && stdoutBytes > maxBuffer) {
        bufferExceeded = `stdout maxBuffer (${maxBuffer} bytes) exceeded`;
        try {
          killTree(child);
        } catch {
        }
        armForcedSettle(2_000);
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      if (bufferExceeded || timedOut) return;
      stderrBytes += chunk.length;
      if (maxBuffer > 0 && stderrBytes > maxBuffer) {
        bufferExceeded = `stderr maxBuffer (${maxBuffer} bytes) exceeded`;
        try {
          killTree(child);
        } catch {
        }
        armForcedSettle(2_000);
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', (err) => {
      const durationMs = Date.now() - startedAt;
      if (allowFail) {
        finish(resolvePromise, { code: 1, stdout: '', stderr: '', error: err, timedOut: false, durationMs });
        return;
      }
      finish(rejectPromise, new Error(`git ${subcmd} failed: ${err.message}`));
    });

    child.on('exit', (code, signal) => {
      if (timedOut || bufferExceeded) {
        if (closeGraceTimer) {
          clearTimeout(closeGraceTimer);
          closeGraceTimer = null;
        }
        armForcedSettle(150, code, signal);
      }
    });

    child.on('close', (code, signal) => {
      settle(code, signal);
    });

    if (hasInput && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function gitDiffPreview(args, { cwd, env = null, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, maxDiffChars = DEFAULT_MAX_DIFF_CHARS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now();
    const subcmd = gitSubcommand(args);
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
      stderr = (stderr + chunk).slice(-8192);
    });
    child.on('error', (err) => {
      finish(rejectPromise, new Error(`git ${subcmd} failed: ${err.message}`));
    });
    child.on('close', (code) => {
      const durationMs = Date.now() - startedAt;
      if (timedOut) {
        finish(rejectPromise, new Error(`git ${subcmd} timed out after ${durationMs}ms (limit ${timeoutMs}ms)`));
        return;
      }
      if (code !== 0) {
        const detail = summarizeGitError(stderr, '', 'git diff failed');
        finish(rejectPromise, new Error(`git ${subcmd} failed (${code ?? 1}): ${detail}`));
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

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function normConeKey(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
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

function collectExtraDirFiles(absDir, startRel, excludeSet, out) {
  const fullDir = join(absDir, startRel);
  let entries;
  try {
    entries = readdirSync(fullDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.name === '.git') continue;
    const childRel = `${startRel}/${ent.name}`;
    if (isExcludedPath(childRel, excludeSet)) continue;
    const st = lstatOrNull(join(absDir, childRel));
    if (!st || st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      collectExtraDirFiles(absDir, childRel, excludeSet, out);
    } else if (st.isFile()) {
      out.push({ path: childRel, bytes: st.size });
    }
  }
}

function collectOutOfConePaths(files, scopeDirs) {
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
    const s = String(p ?? '')
      .trim()
      .replace(/\\/g, '/')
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
  const idxEnv = { ...SNAPSHOT_ENV, ...(extraEnv ?? {}), GIT_INDEX_FILE: tempIndex, GIT_LITERAL_PATHSPECS: '1' };
  const skippedLargeFiles = [];
  try {
    await gitExec(['--no-optional-locks', 'read-tree', parentCommit], {
      cwd: absDir,
      env: idxEnv,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });

    const candidates = new Set();

    if (!cone) {
      await gitExec(['-c', 'core.safecrlf=false', '--no-optional-locks', 'add', '-u', '--', '.'], {
        cwd: absDir,
        env: idxEnv,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });

      const lsArgs = ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'];
      for (const ex of cleanExcludes) {
        lsArgs.push(`--exclude=/${ex}`, `--exclude=/${ex}/`);
      }
      const othersRes = await gitExec(lsArgs, {
        cwd: absDir,
        env: idxEnv,
        timeoutMs: HEAVY_GIT_TIMEOUT_MS,
      });
      for (const p of othersRes.stdout.split('\0').filter(Boolean)) candidates.add(p);
    } else {
      // 1. Scoped `add -u`: update only root/ancestor direct non-tree entries, parentCommit scopeDirs, and indexed extraScopePaths.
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
        await gitExec(
          ['-c', 'core.safecrlf=false', '--no-optional-locks', 'add', '-u', '--pathspec-from-file=-', '--pathspec-file-nul'],
          { cwd: absDir, env: idxEnv, input: `${updatePaths.join('\0')}\0`, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
        );
      }

      // 2. Scoped untracked scan: never descend into sibling directories.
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
          lsArgs.push(`--exclude=/${ex}`, `--exclude=/${ex}/`);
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

    // Also capture force-staged new files in the real index (not yet in parentCommit) if still on disk.
    const stagedAdded = await gitExec(['--no-optional-locks', 'diff', '--cached', '--name-only', '--diff-filter=A', '-z'], {
      cwd: absDir,
      env: extraEnv,
      allowFail: true,
      timeoutMs: HEAVY_GIT_TIMEOUT_MS,
    });
    if (stagedAdded.code === 0) {
      for (const p of stagedAdded.stdout.split('\0').filter(Boolean)) {
        if (!cone || isPathInCone(p, cone.dirs) || extraPathKeys.has(normConeKey(p))) {
          candidates.add(p);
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
        skippedLargeFiles.push({ path: rel, bytes: st.size });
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

    // 3. Sparse-worktree out-of-scope physical write fallback (never enabled on main repo snapshots).
    if (cone && includeOutOfScopeFiles) {
      const outOfScopeRaw = [];
      const scopeAndAncKeys = new Set([...cone.dirKeys, ...cone.ancestorKeys]);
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
          if (ent.name === '.git') continue;
          const childRel = exactAnc ? `${exactAnc}/${ent.name}` : ent.name;
          if (isExcludedPath(childRel, excludeSet)) continue;
          if (scopeAndAncKeys.has(normConeKey(childRel))) continue;
          const st = lstatOrNull(join(absDir, childRel));
          if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
          collectExtraDirFiles(absDir, childRel, excludeSet, outOfScopeRaw);
        }
      }

      if (outOfScopeRaw.length > 0) {
        const ignoredOutKeys = new Set();
        const checkIgnoreEnv = { ...idxEnv, GIT_LITERAL_PATHSPECS: '0' };
        for (let i = 0; i < outOfScopeRaw.length; i += PATHSPEC_BATCH_SIZE) {
          const batchPaths = outOfScopeRaw.slice(i, i + PATHSPEC_BATCH_SIZE).map((f) => f.path);
          const ignRes = await gitExec(['--no-optional-locks', 'check-ignore', '--stdin', '-z'], {
            cwd: absDir,
            env: checkIgnoreEnv,
            input: `${batchPaths.join('\0')}\0`,
            allowFail: true,
            timeoutMs: HEAVY_GIT_TIMEOUT_MS,
          });
          if (ignRes.code !== 0 && ignRes.code !== 1) {
            throw ignRes.error ?? new Error(`git check-ignore failed (${ignRes.code})`);
          }
          if (ignRes.code === 0) {
            for (const p of ignRes.stdout.split('\0').filter(Boolean)) {
              ignoredOutKeys.add(normConeKey(p));
            }
          }
        }
        for (const item of outOfScopeRaw) {
          const key = normConeKey(item.path);
          if (ignoredOutKeys.has(key)) continue;
          if (item.bytes > maxUntrackedBytes) {
            skippedLargeFiles.push({ path: item.path, bytes: item.bytes });
            continue;
          }
          if (!toAddKeys.has(key)) {
            toAddKeys.add(key);
            toAdd.push(item.path);
          }
        }
      }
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
  { maxDiffChars = DEFAULT_MAX_DIFF_CHARS, includePatch = true, excludePaths = [], extraEnv = null, scopeDirs = null } = {},
) {
  const cleanScope = normalizeScopeDirs(scopeDirs);
  const snap = await snapshotDirToCommit(worktreeRoot, baseCommit, {
    label: 'harness-bus room-diff',
    excludePaths,
    extraEnv,
    scopeDirs: cleanScope.length > 0 ? cleanScope : null,
    includeOutOfScopeFiles: cleanScope.length > 0,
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
  scopeDirs = null,
  beforeWriteHook = null,
}) {
  const cleanScope = normalizeScopeDirs(scopeDirs);
  const effectiveScope = cleanScope.length > 0 ? cleanScope : null;
  const diff = await computeNetDiff(worktreeRoot, baseCommit, {
    includePatch: false,
    excludePaths,
    scopeDirs: effectiveScope,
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
  const extraScopePaths = collectOutOfConePaths(diff.files, effectiveScope);
  const mainSnap = await snapshotDirToCommit(repoRoot, headCommit, {
    label: 'harness-bus absorb-rollback',
    excludePaths,
    scopeDirs: effectiveScope,
    extraScopePaths,
    includeOutOfScopeFiles: false,
  });
  const rollbackRef = `refs/harness-bus/rollback/${sanitizeRefSegment(roomId)}`;
  await pinInternalRef(repoRoot, rollbackRef, mainSnap.commitHash);
  try {
    const mergeRes = await gitExec(
      ['merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${baseCommit}`, mainSnap.commitHash, diff.roomCommit],
      { cwd: repoRoot, allowFail: true, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
    );
    if (mergeRes.code !== 0 && mergeRes.code !== 1) {
      throw new Error(`git merge-tree failed (${mergeRes.code}): ${summarizeGitError(mergeRes.stderr, mergeRes.stdout, mergeRes.error?.message)}`);
    }
    const parsed = parseMergeTreeOutput(mergeRes.stdout, mergeRes.code);
    if (!parsed.treeHash) {
      throw new Error(`git merge-tree returned no merged tree: ${summarizeGitError(mergeRes.stderr, mergeRes.stdout)}`);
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
  scopeDirs = null,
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
    const extraScopePaths = collectOutOfConePaths(diff.files, effectiveScope);
    const mainSnap = await snapshotDirToCommit(repoRoot, headCommit, {
      label: 'harness-bus drift-probe',
      excludePaths,
      extraEnv: roEnv,
      scopeDirs: effectiveScope,
      extraScopePaths,
      includeOutOfScopeFiles: false,
    });
    const mergeRes = await gitExec(
      ['--no-optional-locks', 'merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${baseCommit}`, mainSnap.commitHash, diff.roomCommit],
      { cwd: repoRoot, env: roEnv, allowFail: true, timeoutMs: HEAVY_GIT_TIMEOUT_MS },
    );
    if (mergeRes.code !== 0 && mergeRes.code !== 1) {
      throw new Error(`git merge-tree probe failed (${mergeRes.code}): ${summarizeGitError(mergeRes.stderr, mergeRes.stdout, mergeRes.error?.message)}`);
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
