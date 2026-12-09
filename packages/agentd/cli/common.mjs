import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from '../client/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const AGENTD_ROOT = dirname(HERE);
export const MONO_ROOT = dirname(dirname(AGENTD_ROOT));

export const BOOL_FLAGS = new Set([
  'all',
  'api-key-stdin',
  'async',
  'check',
  'clear-anthropic',
  'clear-effort',
  'clear-model',
  'clear-openai',
  'clear-provider',
  'clear-role',
  'discover',
  'force',
  'full',
  'help',
  'json',
  'native',
  'no-open',
  'probe',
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
  'base-url',
  'cli',
  'context',
  'contexts',
  'cwd',
  'dir',
  'effort',
  'file',
  'id',
  'interval',
  'job',
  'jobId',
  'limit',
  'lines',
  'method',
  'mode',
  'model',
  'models',
  'n',
  'name',
  'openai',
  'port',
  'prompt',
  'protocol',
  'provider',
  'region',
  'remove-models',
  'remove-types',
  'role',
  'spec-file',
  'stall-warn',
  'sync-wait',
  'tag',
  'targets',
  'thread',
  'timeout',
  'to',
  'topic',
  'types',
  'url',
  'wait',
]);

export const KNOWN_FLAGS = new Set([...BOOL_FLAGS, ...VALUE_FLAGS]);

// Unified single source of truth for top-level CLI commands, their accepted flags, and positional limits.
export const COMMAND_SPECS = {
  list: { flags: ['cwd', 'json'], positionals: 0 },
  models: { flags: ['cli', 'refresh', 'model', 'provider', 'json'], positionals: (_rest, flags) => (flags?.cli && flags.cli !== true ? 0 : 1) },
  run: {
    flags: ['cwd', 'dir', 'thread', 'topic', 'cli', 'role', 'model', 'effort', 'provider', 'native', 'clear-provider', 'reset', 'async', 'sync-wait', 'wait', 'timeout', 'stdin', 'file', 'json'],
    positionals: Infinity,
  },
  fanout: {
    flags: ['cwd', 'dir', 'targets', 'spec-file', 'role', 'model', 'effort', 'provider', 'native', 'clear-provider', 'async', 'sync-wait', 'wait', 'timeout', 'stdin', 'file', 'json'],
    positionals: Infinity,
  },
  tail: { flags: ['cwd', 'job', 'topic', 'thread', 'mode', 'full', 'json'], positionals: (_rest, flags) => (flags?.job || flags?.topic || flags?.thread ? 0 : 1) },
  wait: { flags: ['timeout', 'stall-warn', 'json'], positionals: Infinity },
  cancel: { flags: ['cwd', 'topic', 'thread', 'remove', 'json'], positionals: (_rest, flags) => (flags?.topic || flags?.thread ? 0 : 1) },
  ps: { flags: ['cwd', 'all', 'watch', 'interval', 'json'], positionals: 0 },
  auth: {
    flags: ['strict', 'region', 'provider', 'method', 'timeout', 'json'],
    positionals: (rest) => {
      const sub = rest[0];
      if (sub === 'login' || sub === 'status' || sub === 'wait' || sub === 'cancel') return 2;
      return undefined;
    },
  },
  doctor: { flags: ['probe', 'cli', 'json'], positionals: (_rest, flags) => (flags?.probe ? (flags?.cli && flags.cli !== true ? 0 : 1) : 0) },
  init: { flags: ['all', 'targets', 'reset-custom', 'reset-routing', 'json'], positionals: 0 },
  upgrade: { flags: ['check', 'tag', 'to', 'force', 'reset-custom', 'reset-routing', 'json'], positionals: 0 },
  update: { flags: ['check', 'tag', 'to', 'force', 'reset-custom', 'reset-routing', 'json'], positionals: 0 },
  ui: { flags: ['port', 'no-open'], positionals: 0 },
  logs: { flags: ['lines', 'n', 'json'], positionals: 0 },
  restart: { flags: [], positionals: 0 },
  stop: { flags: ['json'], positionals: 0 },
  uninstall: { flags: ['targets', 'force', 'json'], positionals: 0 },
  version: { flags: [], positionals: 0 },
  help: { flags: [], positionals: 1 },
  '__bg-update-check': { flags: [], positionals: 0, internal: true },
  provider: {
    flags: ['id', 'name', 'base-url', 'url', 'openai', 'anthropic', 'protocol', 'api-key', 'api-key-env', 'api-key-stdin', 'models', 'add-models', 'remove-models', 'contexts', 'context', 'types', 'add-types', 'remove-types', 'discover', 'test', 'model', 'clear-openai', 'clear-anthropic', 'json'],
    subcommands: {
      help: 1,
      list: 1,
      ls: 1,
      show: 2,
      get: 2,
      discover: 2,
      probe: 2,
      add: 2,
      save: 2,
      update: 2,
      set: 2,
      edit: 2,
      remove: 2,
      rm: 2,
      test: 2,
    },
  },
  role: {
    flags: ['cwd', 'id', 'name', 'role', 'cli', 'model', 'dir', 'prompt', 'file', 'stdin', 'json'],
    subcommands: { list: 1, show: 2, get: 2, remove: 2, rm: 2 },
  },
  thread: {
    flags: ['cwd', 'thread', 'topic', 'cli', 'role', 'clear-role', 'provider', 'native', 'clear-provider', 'model', 'clear-model', 'effort', 'clear-effort', 'timeout', 'limit', 'n', 'tail', 'after', 'job', 'jobId', 'json'],
    subcommands: {
      show: 2,
      get: 2,
      update: 2,
      edit: 2,
      set: 2,
      reset: 2,
      new: 2,
      probe: 2,
      recover: 2,
      transcript: 2,
      queue: 2,
    },
  },
};

export const TOP_LEVEL_COMMANDS = new Set(Object.keys(COMMAND_SPECS).filter((k) => !COMMAND_SPECS[k].internal));

// `hbus thread queue [list|show|clear|promote] <topic|key> [jobId]`
export const QUEUE_SUBCOMMAND_LIMITS = { list: 3, show: 3, clear: 3, promote: 4 };

export function allowedFlagsFor(cmd) {
  const spec = COMMAND_SPECS[cmd];
  if (!spec) return null;
  return new Set([...spec.flags, 'help', 'version']);
}

export function maxPositionals(cmd, rest = [], flags = {}) {
  const spec = COMMAND_SPECS[cmd];
  if (!spec) return undefined;
  const hasThreadFlag = Boolean((flags?.thread && flags.thread !== true) || (flags?.topic && flags.topic !== true));
  if (cmd === 'thread' && rest[0] === 'queue') {
    const qSub = rest[1];
    if (qSub === 'promote') {
      const hasJobFlag = Boolean((flags?.job && flags.job !== true) || (flags?.jobId && flags.jobId !== true));
      return 4 - (hasThreadFlag ? 1 : 0) - (hasJobFlag ? 1 : 0);
    }
    if (qSub in QUEUE_SUBCOMMAND_LIMITS) {
      return QUEUE_SUBCOMMAND_LIMITS[qSub] - (hasThreadFlag ? 1 : 0);
    }
    return spec.subcommands.queue - (hasThreadFlag ? 1 : 0);
  }
  if (spec.subcommands) {
    const sub = rest[0];
    const base = spec.subcommands[sub];
    if (base === undefined) return undefined;
    if (cmd === 'thread' && hasThreadFlag && base >= 2) return base - 1;
    if ((cmd === 'role' || cmd === 'provider') && flags?.id && flags.id !== true && base >= 2) return base - 1;
    return base;
  }
  if (typeof spec.positionals === 'function') return spec.positionals(rest, flags);
  return spec.positionals === Infinity ? undefined : spec.positionals;
}

const MANAGED_BLOCKED_COMMANDS = new Set([
  'ui',
  'init',
  'upgrade',
  'update',
  'uninstall',
  'restart',
  'stop',
  'logs',
  'doctor',
  'auth',
  '__bg-update-check',
]);

export function isManagedCliEnv(env = process.env) {
  return Boolean(env.HARNESS_BUS_MANAGED_AGENT || env.HARNESS_BUS_MANAGED_TOKEN);
}

export function managedBlockedLabel(cmd, rest = []) {
  if (MANAGED_BLOCKED_COMMANDS.has(cmd)) return `hbus ${cmd}`;
  if (cmd === 'thread' && rest[0] === 'recover') return 'hbus thread recover';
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
const SHORT_FLAG_RE = /^-[A-Za-z][A-Za-z0-9-]*$/;

export function findMissingValueFlag(flags) {
  for (const [k, v] of Object.entries(flags ?? {})) {
    if (v === true && !BOOL_FLAGS.has(k)) return k;
  }
  return null;
}

export function parseArgv(argv) {
  const positionals = [];
  const flags = {};
  const unknownShortFlags = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!BOOL_FLAGS.has(key) && next !== undefined && !FLAG_TOKEN_RE.test(next)) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    if (a === '-h') flags.help = true;
    else if (a === '-v') flags.version = true;
    else if (a === '-C') {
      const next = argv[i + 1];
      if (next !== undefined && !FLAG_TOKEN_RE.test(next)) {
        flags.cwd = next;
        i += 1;
      } else {
        flags.cwd = true;
      }
    } else if (a.startsWith('-C=')) {
      flags.cwd = a.slice(3);
    } else if (a === '-n') {
      const next = argv[i + 1];
      if (next !== undefined && !FLAG_TOKEN_RE.test(next)) {
        flags.n = next;
        i += 1;
      } else {
        flags.n = true;
      }
    } else if (SHORT_FLAG_RE.test(a)) {
      unknownShortFlags.push(a);
    } else positionals.push(a);
  }
  return { positionals, flags, unknownShortFlags };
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
  if (flags.file) {
    return readFileSync(resolve(String(flags.file)), 'utf8');
  }
  if (flags.stdin) {
    return readStdinText();
  }
  const inline = positionals.join(' ').trim();
  if (inline) return inline;
  if (!process.stdin.isTTY) {
    const piped = (await readStdinText()).trim();
    if (piped) return piped;
  }
  return '';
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

export async function withDaemon(fn, { start = true } = {}) {
  const client = await connect({ spawnOnDemand: start });
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

export function runPreflight(subArgs) {
  const bin = locateScript(join('packages', 'preflight', 'bin', 'preflight.mjs'), join('..', 'preflight', 'bin', 'preflight.mjs'));
  const r = spawnSync(process.execPath, [bin, ...subArgs], { encoding: 'utf8', env: process.env });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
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

export function openBrowser(url, { platform = process.platform } = {}) {
  const [cmd, args] = platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : [platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  try {
    // A missing opener (no xdg-open on a headless Linux box) is reported as an async 'error' event, not a throw.
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
  } catch {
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
    const cmdLine = [escapeWinCmdExe(cmd), ...list.map(quoteWinCmdArg)].join(' ');
    return { cmd: cmdExe, args: ['/d', '/s', '/c', `"${cmdLine}"`], windowsVerbatimArguments: true };
  }
  return { cmd, args: list, windowsVerbatimArguments: false };
}
