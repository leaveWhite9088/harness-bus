import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { killTree } from '../base/index.mjs';
import { canonicalDir, pathCompareKey, relativeInside } from './paths.mjs';

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const HEAVY_GIT_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_DIFF_CHARS = 8_000;
export const SNAPSHOT_ENV = {
  GIT_AUTHOR_NAME: 'Harness Bus',
  GIT_AUTHOR_EMAIL: 'harness-bus@local',
  GIT_COMMITTER_NAME: 'Harness Bus',
  GIT_COMMITTER_EMAIL: 'harness-bus@local',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

const SCRUBBED_GIT_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]);

const GIT_VALUE_FLAGS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const MIN_WORKTREE_GIT = [2, 40];
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const repoLocks = new Map();
let cachedGitVersion = null;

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

function buildGitEnv(env = null) {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (SCRUBBED_GIT_ENV.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  out.GIT_TERMINAL_PROMPT = '0';
  out.LC_ALL = 'C';
  if (env) {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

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

export function summarizeGitError(stderr, stdout, fallback = 'git command failed', maxChars = 600) {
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

function spawnGitProcess(args, { cwd, env = null, input = null, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, textEncoding = null, onStdout, onStderr }) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now();
    const subcmd = gitSubcommand(args);
    const hasInput = input !== null && input !== undefined;
    const child = spawn('git', args, {
      cwd,
      env: buildGitEnv(env),
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let timedOut = false;
    let abortedReason = null;
    let settled = false;
    let closeGraceTimer = null;

    const destroyStreams = () => {
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    };

    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      resolvePromise(val);
    };

    const settle = (code, signal) => {
      finish({
        subcmd,
        code,
        signal,
        timedOut,
        abortedReason,
        spawnError: null,
        durationMs: Date.now() - startedAt,
      });
    };

    const armForcedSettle = (delayMs, code = null, signal = null) => {
      if (settled || closeGraceTimer) return;
      closeGraceTimer = setTimeout(() => {
        destroyStreams();
        settle(code, signal);
      }, delayMs);
      closeGraceTimer.unref?.();
    };

    const abort = (reason) => {
      if (abortedReason || timedOut) return;
      abortedReason = reason;
      try {
        killTree(child);
      } catch {
      }
      armForcedSettle(2_000);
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

    if (textEncoding) {
      child.stdout.setEncoding(textEncoding);
      child.stderr.setEncoding(textEncoding);
    }

    child.stdout.on('data', (chunk) => {
      if (abortedReason || timedOut) return;
      onStdout?.(chunk, abort);
    });

    child.stderr.on('data', (chunk) => {
      if (abortedReason || timedOut) return;
      onStderr?.(chunk, abort);
    });

    child.on('error', (err) => {
      finish({
        subcmd,
        code: 1,
        signal: null,
        timedOut: false,
        abortedReason: null,
        spawnError: err,
        durationMs: Date.now() - startedAt,
      });
    });

    child.on('exit', (code, signal) => {
      if (timedOut || abortedReason) {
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

export async function gitExec(
  args,
  { cwd, env = null, input = null, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, allowFail = false, maxBuffer = 16 * 1024 * 1024 } = {},
) {
  const stdoutChunks = [];
  const stderrChunks = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;

  const outcome = await spawnGitProcess(args, {
    cwd,
    env,
    input,
    timeoutMs,
    onStdout: (chunk, abort) => {
      stdoutBytes += chunk.length;
      if (maxBuffer > 0 && stdoutBytes > maxBuffer) {
        abort(`stdout maxBuffer (${maxBuffer} bytes) exceeded`);
        return;
      }
      stdoutChunks.push(chunk);
    },
    onStderr: (chunk, abort) => {
      stderrBytes += chunk.length;
      if (maxBuffer > 0 && stderrBytes > maxBuffer) {
        abort(`stderr maxBuffer (${maxBuffer} bytes) exceeded`);
        return;
      }
      stderrChunks.push(chunk);
    },
  });

  if (outcome.spawnError) {
    if (allowFail) {
      return {
        code: 1,
        stdout: '',
        stderr: '',
        error: outcome.spawnError,
        timedOut: false,
        bufferExceeded: false,
        spawnError: true,
        durationMs: outcome.durationMs,
      };
    }
    throw new Error(`git ${outcome.subcmd} failed: ${outcome.spawnError.message}`);
  }

  const stdout = Buffer.concat(stdoutChunks).toString('utf8');
  const stderr = Buffer.concat(stderrChunks).toString('utf8');

  if (outcome.timedOut) {
    const err = new Error(`git ${outcome.subcmd} timed out after ${outcome.durationMs}ms (limit ${timeoutMs}ms)`);
    err.timedOut = true;
    err.durationMs = outcome.durationMs;
    if (allowFail) {
      return { code: 124, stdout, stderr, error: err, timedOut: true, bufferExceeded: false, spawnError: false, durationMs: outcome.durationMs };
    }
    throw err;
  }

  if (outcome.abortedReason) {
    const err = new Error(`git ${outcome.subcmd} failed: ${outcome.abortedReason}`);
    err.bufferExceeded = true;
    err.durationMs = outcome.durationMs;
    if (allowFail) {
      return { code: 1, stdout, stderr, error: err, timedOut: false, bufferExceeded: true, spawnError: false, durationMs: outcome.durationMs };
    }
    throw err;
  }

  if (outcome.code === 0) {
    return { code: 0, stdout, stderr, timedOut: false, bufferExceeded: false, spawnError: false, durationMs: outcome.durationMs };
  }

  const exitCode = typeof outcome.code === 'number' ? outcome.code : 1;
  const fallback = outcome.signal ? `killed by ${outcome.signal}` : 'git command failed';
  const detail = summarizeGitError(stderr, stdout, fallback);
  const err = new Error(`git ${outcome.subcmd} failed (${exitCode}): ${detail}`);
  err.durationMs = outcome.durationMs;
  if (allowFail) {
    return { code: exitCode, stdout, stderr, error: err, timedOut: false, bufferExceeded: false, spawnError: false, durationMs: outcome.durationMs };
  }
  throw err;
}

export function isGitTransportFailure(res) {
  return Boolean(res?.timedOut || res?.bufferExceeded || res?.spawnError);
}

export async function gitDiffPreview(
  args,
  { cwd, env = null, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, maxDiffChars = DEFAULT_MAX_DIFF_CHARS } = {},
) {
  let patch = '';
  let totalChars = 0;
  let stderr = '';

  const outcome = await spawnGitProcess(args, {
    cwd,
    env,
    timeoutMs,
    textEncoding: 'utf8',
    onStdout: (chunk) => {
      totalChars += chunk.length;
      if (patch.length < maxDiffChars) {
        patch += chunk.slice(0, maxDiffChars - patch.length);
      }
    },
    onStderr: (chunk) => {
      stderr = (stderr + chunk).slice(-8192);
    },
  });

  if (outcome.spawnError) {
    throw new Error(`git ${outcome.subcmd} failed: ${outcome.spawnError.message}`);
  }
  if (outcome.timedOut) {
    throw new Error(`git ${outcome.subcmd} timed out after ${outcome.durationMs}ms (limit ${timeoutMs}ms)`);
  }
  if (outcome.code !== 0) {
    const detail = summarizeGitError(stderr, '', 'git diff failed');
    throw new Error(`git ${outcome.subcmd} failed (${outcome.code ?? 1}): ${detail}`);
  }
  const omitted = Math.max(0, totalChars - maxDiffChars);
  return {
    patch: omitted > 0 ? `${patch}\n... (差异已截断，省略 ${omitted} 字符)` : patch,
    patchTruncated: omitted > 0,
    patchOmittedChars: omitted,
  };
}

export function parseGitVersion(raw) {
  const m = /\bgit\s+version\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(String(raw ?? ''));
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  const version = m[3] !== undefined ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
  const supportsMergeTree = major > MIN_WORKTREE_GIT[0] || (major === MIN_WORKTREE_GIT[0] && minor >= MIN_WORKTREE_GIT[1]);
  return { raw: String(raw).trim(), version, major, minor, patch, supportsMergeTree };
}

export async function checkGitVersion({ forceRefresh = false } = {}) {
  if (cachedGitVersion && !forceRefresh) return cachedGitVersion;
  const res = await gitExec(['--version'], { allowFail: true, timeoutMs: 5_000 });
  if (res.code !== 0 || !res.stdout) {
    return { available: false, version: null, supportsMergeTree: false, raw: '' };
  }
  const parsed = parseGitVersion(res.stdout);
  if (!parsed) {
    return { available: true, version: null, supportsMergeTree: false, raw: res.stdout.trim() };
  }
  cachedGitVersion = { available: true, ...parsed };
  return cachedGitVersion;
}

export function resetGitVersionCache() {
  cachedGitVersion = null;
}

export function roomKeyOf(wsId, thId) {
  return `${wsId}~${thId}`;
}

export function worktreeSlotDirName(threadId) {
  const id = String(threadId ?? '').trim();
  const plainLower =
    /^[a-z0-9][a-z0-9._-]*$/.test(id) &&
    !id.includes('..') &&
    !id.includes('--') &&
    !id.endsWith('.') &&
    !/\.lock$/i.test(id) &&
    !WIN_RESERVED_RE.test(id);
  if (plainLower) return id;
  const hash = createHash('sha1').update(id).digest('hex').slice(0, 10);
  const slug = id
    .toLowerCase()
    .replace(/\.lock$/i, '-lock')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/--+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  const safeSlug = slug && !WIN_RESERVED_RE.test(slug) ? slug : 'room';
  return `${safeSlug}--${hash}`;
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

function refSegmentForSlot(wsId, slotDirName) {
  const hash = createHash('sha1').update(roomKeyOf(wsId, slotDirName)).digest('hex').slice(0, 10);
  const base = sanitizeRefSegment(`${wsId}-${slotDirName}`).toLowerCase().slice(0, 80).replace(/^[-./]+|[-./]+$/g, '');
  return `${base || 'room'}-${hash}`;
}

export function roomBaseRefName(wsId, thId) {
  return `refs/harness-bus/base/${refSegmentForSlot(wsId, worktreeSlotDirName(thId))}`;
}

export function roomRollbackRefName(wsId, thId) {
  return `refs/harness-bus/rollback/${refSegmentForSlot(wsId, worktreeSlotDirName(thId))}`;
}

export function slotInternalRefNames(wsId, dirName) {
  const hashedSeg = refSegmentForSlot(wsId, dirName);
  const legacySeg = sanitizeRefSegment(`${wsId}-${dirName}`);
  return [
    ...new Set([
      `refs/harness-bus/base/${hashedSeg}`,
      `refs/harness-bus/rollback/${hashedSeg}`,
      `refs/harness-bus/base/${legacySeg}`,
      `refs/harness-bus/rollback/${legacySeg}`,
    ]),
  ];
}

export async function detectGitRepo(dir) {
  const abs = canonicalDir(dir);
  const [gitInfo, top] = await Promise.all([
    checkGitVersion(),
    gitExec(['--no-optional-locks', 'rev-parse', '--show-toplevel', '--git-common-dir'], {
      cwd: abs,
      allowFail: true,
    }),
  ]);
  if (top.code !== 0) {
    return { isGit: false, gitVersion: gitInfo.version, gitSupportsMergeTree: gitInfo.supportsMergeTree };
  }
  const lines = top.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    return { isGit: false, gitVersion: gitInfo.version, gitSupportsMergeTree: gitInfo.supportsMergeTree };
  }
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
    gitVersion: gitInfo.version,
    gitSupportsMergeTree: gitInfo.supportsMergeTree,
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

export async function pinInternalRef(repoRoot, refName, oid) {
  await gitExec(['update-ref', refName, oid], { cwd: repoRoot });
}

export async function deleteInternalRef(repoRoot, refName) {
  if (!refName) return;
  await gitExec(['update-ref', '-d', refName], { cwd: repoRoot, allowFail: true });
}
