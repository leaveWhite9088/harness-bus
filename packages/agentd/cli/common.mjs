import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, isRunning, waitForProcessExit } from '../client/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const AGENTD_ROOT = dirname(HERE);
export const MONO_ROOT = dirname(dirname(AGENTD_ROOT));

export const BOOL_FLAGS = new Set([
  'active',
  'all',
  'api-key-stdin',
  'async',
  'check',
  'clear-anthropic',
  'clear-cleanup',
  'clear-effort',
  'clear-env',
  'clear-model',
  'clear-openai',
  'clear-provider',
  'clear-role',
  'clear-setup',
  'clear-symlink-dirs',
  'clear-title',
  'discover',
  'fix',
  'force',
  'full',
  'help',
  'json',
  'native',
  'no-open',
  'no-worktree',
  'probe',
  'prune-worktrees',
  'refresh',
  'remove',
  'reset',
  'reset-custom',
  'reset-routing',
  'stdin',
  'strict',
  'tail',
  'test',
  'version',
  'watch',
  'worktree',
  'yes',
]);

// Flags that take a value. Together with BOOL_FLAGS this is the full set the CLI
// understands; cli-arg-guard-test.mjs scans the sources and fails when a flag is
// read without being declared here, so unknown flags can be rejected instead of
// being silently ignored (or misreported as "missing value").
export const VALUE_FLAGS = new Set([
  'add-models',
  'add-types',
  'after',
  'anthropic',
  'api-key',
  'api-key-env',
  'arg',
  'base',
  'base-url',
  'cautions',
  'cleanup',
  'cli',
  'cmd',
  'context',
  'contexts',
  'cooldown-hours',
  'cwd',
  'days',
  'desc',
  'dir',
  'effort',
  'env',
  'file',
  'hook-timeout',
  'id',
  'interval',
  'job',
  'jobId',
  'limit',
  'lines',
  'max-output',
  'max-outputs',
  'method',
  'mode',
  'model',
  'models',
  'n',
  'name',
  'openai',
  'permission',
  'port',
  'prompt',
  'protocol',
  'provider',
  'reason',
  'region',
  'remove-models',
  'remove-types',
  'role',
  'setup',
  'spec-file',
  'stall-warn',
  'symlink-dirs',
  'sync-wait',
  'tag',
  'targets',
  'thread',
  'timeout',
  'title',
  'to',
  'topic',
  'ttl-days',
  'types',
  'url',
  'wait',
]);

export const KNOWN_FLAGS = new Set([...BOOL_FLAGS, ...VALUE_FLAGS]);

// Unified single source of truth for top-level CLI commands, their accepted flags, and positional limits.
const UPGRADE_FLAGS = ['check', 'tag', 'to', 'force', 'reset-custom', 'reset-routing', 'json'];

export const COMMAND_SPECS = {
  list: { flags: ['cwd', 'json'], positionals: 0 },
  models: { flags: ['cli', 'refresh', 'model', 'provider', 'json'], positionals: (_rest, flags) => (flags?.cli && flags.cli !== true ? 0 : 1) },
  run: {
    flags: ['cwd', 'dir', 'thread', 'topic', 'title', 'cli', 'role', 'model', 'effort', 'provider', 'native', 'clear-provider', 'worktree', 'no-worktree', 'base', 'reset', 'async', 'sync-wait', 'wait', 'timeout', 'stdin', 'file', 'json'],
    positionals: Infinity,
  },
  fanout: {
    flags: ['cwd', 'dir', 'targets', 'spec-file', 'title', 'role', 'model', 'effort', 'provider', 'native', 'clear-provider', 'worktree', 'no-worktree', 'base', 'async', 'sync-wait', 'wait', 'timeout', 'stdin', 'file', 'json'],
    positionals: Infinity,
  },
  tail: { flags: ['cwd', 'job', 'topic', 'thread', 'mode', 'full', 'json'], positionals: (_rest, flags) => (flags?.job || flags?.topic || flags?.thread ? 0 : 1) },
  wait: { flags: ['cwd', 'timeout', 'stall-warn', 'json'], positionals: Infinity },
  cancel: { flags: ['cwd', 'topic', 'thread', 'remove', 'force', 'json'], positionals: (_rest, flags) => (flags?.topic || flags?.thread ? 0 : 1) },
  ps: { flags: ['cwd', 'all', 'active', 'full', 'watch', 'interval', 'json'], positionals: 0 },
  stats: { flags: ['cwd', 'all', 'days', 'limit', 'n', 'json'], positionals: 0 },
  auth: {
    flags: ['strict', 'region', 'provider', 'method', 'timeout', 'json'],
    positionals: (rest) => (['login', 'status', 'wait', 'cancel'].includes(rest[0]) ? 2 : undefined),
  },
  doctor: { flags: ['fix', 'yes', 'probe', 'prune-worktrees', 'cli', 'json'], positionals: (_rest, flags) => (flags?.probe ? (flags?.cli && flags.cli !== true ? 0 : 1) : 0) },
  init: { flags: ['all', 'targets', 'reset-custom', 'reset-routing', 'json'], positionals: 0 },
  upgrade: { flags: UPGRADE_FLAGS, positionals: 0 },
  update: { flags: UPGRADE_FLAGS, positionals: 0 },
  ui: { flags: ['port', 'no-open'], positionals: 0 },
  logs: { flags: ['lines', 'n', 'json'], positionals: 0 },
  restart: { flags: [], positionals: 0 },
  stop: { flags: ['json'], positionals: 0 },
  uninstall: { flags: ['targets', 'force', 'json'], positionals: 0 },
  version: { flags: [], positionals: 0 },
  help: { flags: [], positionals: 1 },
  '__bg-update-check': { flags: [], positionals: 0, internal: true },
  provider: {
    flags: ['id', 'name', 'base-url', 'url', 'openai', 'anthropic', 'protocol', 'api-key', 'api-key-env', 'api-key-stdin', 'models', 'add-models', 'remove-models', 'contexts', 'context', 'max-outputs', 'max-output', 'types', 'add-types', 'remove-types', 'discover', 'test', 'model', 'clear-openai', 'clear-anthropic', 'json'],
    subcommands: { help: 1, list: 1, ls: 1, show: 2, get: 2, discover: 2, probe: 2, add: 2, save: 2, update: 2, set: 2, edit: 2, remove: 2, rm: 2, test: 2 },
  },
  role: {
    flags: ['cwd', 'id', 'name', 'role', 'cautions', 'cli', 'model', 'dir', 'prompt', 'file', 'stdin', 'json'],
    subcommands: { list: 1, show: 2, get: 2, remove: 2, rm: 2 },
  },
  tool: {
    flags: ['id', 'name', 'desc', 'cmd', 'arg', 'env', 'clear-env', 'permission', 'worktree', 'no-worktree', 'test', 'timeout', 'json'],
    subcommands: { help: 1, list: 1, ls: 1, show: 2, get: 2, add: 2, save: 2, remove: 2, rm: 2, test: 2 },
  },
  thread: {
    flags: [
      'cwd', 'thread', 'topic', 'title', 'clear-title', 'cli', 'role', 'clear-role', 'provider', 'native', 'clear-provider',
      'model', 'clear-model', 'effort', 'clear-effort', 'mode', 'reason', 'timeout', 'limit', 'n', 'tail', 'after', 'all',
      'job', 'jobId', 'full', 'force', 'reset', 'symlink-dirs', 'clear-symlink-dirs', 'setup',
      'clear-setup', 'cleanup', 'clear-cleanup', 'hook-timeout', 'cooldown-hours', 'ttl-days', 'json',
    ],
    subcommands: { show: 2, get: 2, update: 2, edit: 2, set: 2, reset: 2, new: 2, handoff: 2, probe: 2, recover: 2, diff: 2, absorb: 2, discard: 2, remove: 2, isolation: 2, transcript: 2, queue: 2 },
  },
};

export const TOP_LEVEL_COMMANDS = new Set(Object.keys(COMMAND_SPECS).filter((k) => !COMMAND_SPECS[k].internal));

export const QUEUE_SUBCOMMAND_LIMITS = { list: 3, show: 3, clear: 3, promote: 4 };

export function allowedFlagsFor(cmd) {
  const spec = COMMAND_SPECS[cmd];
  return spec ? new Set([...spec.flags, 'help', 'version']) : null;
}

export function maxPositionals(cmd, rest = [], flags = {}) {
  const spec = COMMAND_SPECS[cmd];
  if (!spec) return undefined;
  const hasThreadFlag = Boolean((flags?.thread && flags.thread !== true) || (flags?.topic && flags.topic !== true));
  const hasJobFlag = Boolean((flags?.job && flags.job !== true) || (flags?.jobId && flags.jobId !== true));
  if (cmd === 'thread' && rest[0] === 'queue') {
    const qSub = rest[1];
    if (qSub === 'promote') {
      return 4 - (hasThreadFlag ? 1 : 0) - (hasJobFlag ? 1 : 0);
    }
    return (Object.hasOwn(QUEUE_SUBCOMMAND_LIMITS, qSub) ? QUEUE_SUBCOMMAND_LIMITS[qSub] : spec.subcommands.queue) - (hasThreadFlag ? 1 : 0);
  }
  if (spec.subcommands) {
    const base = Object.hasOwn(spec.subcommands, rest[0]) ? spec.subcommands[rest[0]] : undefined;
    if (base === undefined) return undefined;
    if (cmd === 'thread' && rest[0] === 'remove' && (hasThreadFlag || hasJobFlag) && base >= 2) return base - 1;
    if (cmd === 'thread' && hasThreadFlag && base >= 2) return base - 1;
    if ((cmd === 'role' || cmd === 'provider' || cmd === 'tool') && flags?.id && flags.id !== true && base >= 2) return base - 1;
    return base;
  }
  if (typeof spec.positionals === 'function') return spec.positionals(rest, flags);
  return spec.positionals === Infinity ? undefined : spec.positionals;
}

const MANAGED_BLOCKED_COMMANDS = new Set([
  'ui', 'init', 'upgrade', 'update', 'uninstall', 'restart', 'stop', 'logs', 'doctor', 'auth', '__bg-update-check',
]);

let atomicTmpSeq = 0;

export function atomicWriteText(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  atomicTmpSeq += 1;
  const tmp = `${file}.hbus-tmp-${process.pid}-${atomicTmpSeq}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
    }
    throw err;
  }
}

export function findDisallowedSubFlags(flags, allowed) {
  return Object.keys(flags ?? {}).filter((k) => k !== 'json' && k !== 'help' && k !== 'version' && !allowed.has(k));
}

export function parseNumberFlag(raw, flagName, { integer = false, allowZero = false, min = null } = {}) {
  if (raw === undefined) return { ok: true, value: undefined };
  const text = String(raw ?? '').trim();
  const pattern = integer ? /^-?\d+$/ : /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
  const kindLabel = integer ? (allowZero ? '非负整数' : '正整数') : (allowZero ? '非负数' : '正数');
  if (!text || !pattern.test(text)) {
    return { ok: false, error: `参数 ${flagName} 必须为${kindLabel}（收到 "${raw}"），无需带单位后缀。` };
  }
  const val = Number(text);
  if (!Number.isFinite(val) || (integer && !Number.isSafeInteger(val))) {
    return { ok: false, error: `参数 ${flagName} 必须为${kindLabel}（收到 "${raw}"）。` };
  }
  const floor = min !== null ? min : allowZero ? 0 : null;
  if (floor !== null ? val < floor : val <= 0) {
    return { ok: false, error: `参数 ${flagName} 必须为${kindLabel}（收到 "${raw}"）。` };
  }
  return { ok: true, value: val };
}

export const strVal = (v) => (v && v !== true ? String(v) : '');

export function splitListArg(raw, { unique = false } = {}) {
  const items = String(raw ?? '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return unique ? [...new Set(items)] : items;
}

export function parseJsonOr(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function isManagedCliEnv(env = process.env) {
  return Boolean(env.HARNESS_BUS_MANAGED_AGENT || env.HARNESS_BUS_MANAGED_TOKEN);
}

export function managedBlockedLabel(cmd, rest = []) {
  if (MANAGED_BLOCKED_COMMANDS.has(cmd)) return `hbus ${cmd}`;
  if (cmd === 'thread' && ['recover', 'handoff', 'diff', 'absorb', 'discard', 'remove', 'isolation'].includes(rest[0])) {
    return `hbus thread ${rest[0]}`;
  }
  if (cmd === 'tool' && ['add', 'save', 'remove', 'rm', 'test'].includes(rest[0])) {
    return `hbus tool ${rest[0]}`;
  }
  return null;
}

export function locateScript(relFromMono, fallbackFromAgentd = null) {
  const p1 = join(MONO_ROOT, relFromMono);
  if (existsSync(p1)) return p1;
  if (fallbackFromAgentd) {
    const p2 = join(AGENTD_ROOT, fallbackFromAgentd);
    if (existsSync(p2)) return p2;
  }
  return p1;
}

const FLAG_TOKEN_RE = /^-(?:-|[A-Za-z])/;
const SHORT_FLAG_RE = /^-[A-Za-z][A-Za-z0-9-]*(?:=.*)?$/;
const TARGET_FLAGS = new Set(['cli', 'cwd', 'topic', 'thread', 'job', 'jobId']);

export function findMissingValueFlag(flags) {
  for (const [k, v] of Object.entries(flags ?? {})) {
    if (v === true && !BOOL_FLAGS.has(k)) return k;
    if (TARGET_FLAGS.has(k) && !String(v).trim()) return k;
  }
  return null;
}

const REPEATABLE_CSV_FLAGS = new Set([
  'symlink-dirs',
  'targets',
  'models',
  'add-models',
  'remove-models',
  'types',
  'add-types',
  'remove-types',
  'contexts',
  'context',
  'max-outputs',
  'max-output',
]);

const REPEATABLE_LIST_FLAGS = new Set(['arg', 'env']);

const BOOL_TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const BOOL_FALSE_VALUES = new Set(['false', '0', 'no', 'off']);

export function parseArgv(argv) {
  const positionals = [];
  const afterDash = [];
  const flags = {};
  const unknownShortFlags = [];
  const invalidBoolFlags = [];
  let conflictingTarget = null;
  let dashIndex = null;
  const assignFlag = (key, val) => {
    if (flags[key] === true && !BOOL_FLAGS.has(key)) return;
    if (TARGET_FLAGS.has(key) && flags[key] !== undefined && flags[key] !== val) conflictingTarget ??= key;
    if (REPEATABLE_LIST_FLAGS.has(key)) {
      if (flags[key] === undefined) flags[key] = [val];
      else if (Array.isArray(flags[key])) flags[key].push(val);
      else flags[key] = [flags[key], val];
      return;
    }
    if (REPEATABLE_CSV_FLAGS.has(key) && typeof flags[key] === 'string' && flags[key] !== '') {
      if (typeof val === 'string' && val !== '') flags[key] = `${flags[key]},${val}`;
      return;
    }
    flags[key] = val;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const takeValue = (key) => {
      const next = argv[i + 1];
      if (next !== undefined && !FLAG_TOKEN_RE.test(next)) {
        assignFlag(key, next);
        i += 1;
      } else {
        flags[key] = true;
      }
    };
    if (a === '--') {
      dashIndex = positionals.length;
      const tail = argv.slice(i + 1);
      afterDash.push(...tail);
      positionals.push(...tail);
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        const key = a.slice(2, eq);
        const rawVal = a.slice(eq + 1);
        if (BOOL_FLAGS.has(key)) {
          const norm = rawVal.trim().toLowerCase();
          if (BOOL_TRUE_VALUES.has(norm)) flags[key] = true;
          else if (BOOL_FALSE_VALUES.has(norm)) flags[key] = false;
          else {
            flags[key] = false;
            invalidBoolFlags.push({ key, value: rawVal });
          }
        } else {
          assignFlag(key, rawVal);
        }
      } else {
        const key = a.slice(2);
        if (BOOL_FLAGS.has(key)) flags[key] = true;
        else takeValue(key);
      }
      continue;
    }
    if (a === '-h') flags.help = true;
    else if (a === '-v') flags.version = true;
    else if (a === '-C') takeValue('cwd');
    else if (a.startsWith('-C=')) assignFlag('cwd', a.slice(3));
    else if (a === '-n') takeValue('n');
    else if (a.startsWith('-n=')) assignFlag('n', a.slice(3));
    else if (SHORT_FLAG_RE.test(a)) unknownShortFlags.push(a.split('=')[0]);
    else positionals.push(a);
  }
  return { positionals, afterDash, dashIndex, flags, unknownShortFlags, invalidBoolFlags, conflictingTarget };
}

export function resolveCwd(flags, { fallbackNull = false } = {}) {
  const raw = flags.cwd || process.env.HBUS_CWD;
  if (raw) return resolve(String(raw));
  return fallbackNull ? null : process.cwd();
}

export async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export async function resolvePromptText(positionals, flags) {
  const hasFile = Boolean(strVal(flags.file));
  const hasStdin = Boolean(flags.stdin);
  const inline = positionals.join(' ').trim();
  const hasInline = Boolean(inline);
  if (hasFile && hasStdin) {
    return { ok: false, error: '参数冲突：--file 与 --stdin 不能同时使用。' };
  }
  if (hasFile && hasInline) {
    return {
      ok: false,
      error: '参数冲突：--file 用于从文件读取提示词正文（不是附加代码文件），不能与位置提示词同时传入；如需让子代理查看源码文件，请去掉 --file 并在提示词中直接写明文件路径。',
    };
  }
  if (hasStdin && hasInline) {
    return { ok: false, error: '参数冲突：--stdin 不能与位置提示词同时传入，请只保留一种提示词输入方式。' };
  }
  if (hasFile) {
    const filePath = resolve(String(flags.file));
    try {
      return { ok: true, text: readFileSync(filePath, 'utf8') };
    } catch (err) {
      const reason =
        err?.code === 'ENOENT'
          ? '文件不存在'
          : err?.code === 'EISDIR'
            ? '路径是目录而非文件'
            : (err?.message ?? String(err));
      return { ok: false, error: `无法读取 --file 指定的文件 "${flags.file}"（${reason}）。` };
    }
  }
  if (hasStdin) {
    return { ok: true, text: await readStdinText() };
  }
  if (hasInline) return { ok: true, text: inline };
  if (!process.stdin.isTTY) {
    const piped = (await readStdinText()).trim();
    if (piped) return { ok: true, text: piped };
  }
  return { ok: true, text: '' };
}

export function callerMeta() {
  const callerAgent = process.env.HARNESS_BUS_MANAGED_AGENT || undefined;
  const callerToken = process.env.HARNESS_BUS_MANAGED_TOKEN || undefined;
  const maxDepth = process.env.HARNESS_BUS_MAX_DEPTH ? Number(process.env.HARNESS_BUS_MAX_DEPTH) : undefined;
  return {
    ...(callerAgent ? { callerAgent } : {}),
    ...(callerToken ? { callerToken } : {}),
    ...(Number.isFinite(maxDepth) ? { maxDepth } : {}),
  };
}

export async function withDaemon(fn, { start = true, allowProtocolMismatch = false } = {}) {
  const client = await connect({ spawnOnDemand: start, allowProtocolMismatch });
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

export async function stopRunningDaemon() {
  const res = await withDaemon((c) => c.call('daemon.shutdown', { ...callerMeta() }), {
    start: false,
    allowProtocolMismatch: true,
  });
  const exited = res?.pid ? await waitForProcessExit(res.pid, 15_000, 100) : !(await isRunning());
  return { ...res, exited };
}

export function runPreflightAsync(subArgs) {
  const bin = locateScript(join('packages', 'preflight', 'bin', 'preflight.mjs'), join('..', 'preflight', 'bin', 'preflight.mjs'));
  return new Promise((resolveDone) => {
    const child = spawn(process.execPath, [bin, ...subArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.once('error', (err) => resolveDone({ status: 1, stdout, stderr: stderr || err.message }));
    child.once('close', (code) => resolveDone({ status: code ?? 1, stdout, stderr }));
  });
}

export function resolveBrowserOpener(url, { platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') return { cmd: 'cmd', args: ['/c', 'start', '', url] };
  const custom = String(env?.BROWSER ?? '')
    .split(':')
    .map((s) => s.trim())
    .find(Boolean);
  if (platform === 'darwin') {
    const isSsh = Boolean(env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.SSH_TTY);
    if (isSsh) return custom ? { cmd: custom, args: [url] } : null;
    return { cmd: 'open', args: [url] };
  }
  if (custom) return { cmd: custom, args: [url] };
  if (env?.DISPLAY || env?.WAYLAND_DISPLAY) return { cmd: 'xdg-open', args: [url] };
  if (platform === 'linux' && (env?.WSL_DISTRO_NAME || env?.WSL_INTEROP)) {
    return { cmd: 'cmd.exe', args: ['/c', 'start', '', url] };
  }
  return null;
}

export function openBrowser(url, { platform = process.platform, env = process.env } = {}) {
  const opener = resolveBrowserOpener(url, { platform, env });
  if (!opener) return false;
  try {
    spawn(opener.cmd, opener.args, { detached: true, stdio: 'ignore', windowsHide: true, env }).on('error', () => {}).unref();
    return true;
  } catch {
    return false;
  }
}

export function targetSpecOf(raw, flags) {
  const s = String(raw ?? '').trim();
  const explicitTopic = flags?.topic && flags.topic !== true ? String(flags.topic).trim() : null;
  if (explicitTopic && explicitTopic === s && !(flags?.thread && flags.thread !== true)) {
    return { cwd: resolveCwd(flags), topic: s };
  }
  if (s.includes('~')) return { thread: s };
  return { cwd: resolveCwd(flags), topic: s };
}

function escapeWinCmdExe(cmd) {
  const s = String(cmd ?? '');
  if (/[\r\n\0]/.test(s)) throw new Error('command path must not contain newlines or NUL bytes');
  if (!s) return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  if (!/["%!]/.test(s)) return `"${s.replace(/(\\+)$/, '$1$1')}"`;
  return s.replace(/([()%!^"<>&| ])/g, '^$1');
}

function quoteWinCmdArg(arg) {
  let s = String(arg ?? '');
  if (/[\r\n\0]/.test(s)) throw new Error('command argument must not contain newlines or NUL bytes');
  if (!s) return '""';
  if (!/[\s"&|<>^()%!;,=]/.test(s)) return s;
  if (!/["&|<>^()%!]/.test(s)) return `"${s.replace(/(\\+)$/, '$1$1')}"`;
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  s = `"${s}"`;
  s = s.replace(/([()%!^"<>&|])/g, '^$1');
  s = s.replace(/([()%!^"<>&|])/g, '^$1');
  return s;
}

export function winCmdSpec(cmd, args = [], platform = process.platform) {
  const list = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(cmd ?? ''))) {
    const cmdExe = process.env.ComSpec || 'cmd.exe';
    const winCmd = String(cmd).replaceAll('/', '\\');
    const cmdLine = [escapeWinCmdExe(winCmd), ...list.map(quoteWinCmdArg)].join(' ');
    return { cmd: cmdExe, args: ['/d', '/s', '/c', `"${cmdLine}"`], windowsVerbatimArguments: true };
  }
  return { cmd, args: list, windowsVerbatimArguments: false };
}
