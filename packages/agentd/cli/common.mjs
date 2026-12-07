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
  'tail',
  'test',
  'version',
  'watch',
]);

export const MANAGED_BLOCKED_COMMANDS = new Set([
  'ui',
  'init',
  'upgrade',
  'update',
  'uninstall',
  'restart',
  'stop',
  'logs',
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

export function parseArgv(argv) {
  const positionals = [];
  const flags = {};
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
        if (!BOOL_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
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
    else if (a === '-C' && argv[i + 1] !== undefined) {
      flags.cwd = argv[i + 1];
      i += 1;
    } else if (a.startsWith('-C=')) {
      flags.cwd = a.slice(3);
    } else if (a === '-n' && argv[i + 1] !== undefined) {
      flags.n = argv[i + 1];
      i += 1;
    } else positionals.push(a);
  }
  return { positionals, flags };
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

export function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
  }
}

export function targetSpecOf(raw, flags) {
  const s = String(raw ?? '').trim();
  if (s.includes('~')) return { thread: s };
  return { cwd: resolveCwd(flags), topic: s };
}
