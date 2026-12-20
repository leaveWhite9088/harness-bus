import net from 'node:net';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAEMON_LOG_MAX_BYTES, GLOBAL_DIR, attachLineReader, readTailLines, rotateFileIfLarge, terminateChild, waitForProcessExit } from '../core/base/index.mjs';
import { PROTOCOL, resolveEndpoint } from './protocol.mjs';

export { terminateChild, waitForProcessExit };

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NODE_BIN = process.env.MCODE_NODE_BIN || process.execPath;
const DAEMON = join(ROOT, 'daemon', 'agentd.mjs');
const LOG = join(GLOBAL_DIR, 'agentd.log');

export function readOfflineDaemonLog(lines = 80) {
  const file = LOG;
  if (!existsSync(file)) return { file, lines: [], offline: true };
  try {
    return { file, lines: readTailLines(file, lines, { maxLines: 2000 }), offline: true };
  } catch (err) {
    return { file, lines: [], offline: true, error: err.message };
  }
}

export function readOfflineProviders() {
  const file = process.env.AGENTD_PROVIDERS_FILE || join(GLOBAL_DIR, 'providers.json');
  if (!existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const map = data && typeof data === 'object' && data.providers && typeof data.providers === 'object' ? data.providers : null;
    if (!map) return [];
    return Object.values(map)
      .filter((p) => p && typeof p === 'object' && typeof p.id === 'string' && p.id)
      .map((p) => ({
        id: p.id,
        name: typeof p.name === 'string' ? p.name : p.id,
        types: Array.isArray(p.types) ? [...p.types] : null,
        protocols: Object.entries(p.endpoints ?? {})
          .filter(([, url]) => typeof url === 'string' && url.trim())
          .map(([proto]) => proto),
      }));
  } catch {
    return [];
  }
}

const log = (...a) => {
  if (process.env.AGENTD_DEBUG === '1') process.stderr.write(`[agentd-client] ${a.join(' ')}\n`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noop = () => {};

export class AgentdClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.recent = new Map();
    this.lastEventId = null;
    this.epoch = null;
    this.closed = false;

    socket.unref?.();
    attachLineReader(socket, (line) => this._onLine(line));
    socket.on('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error('agentd connection closed'));
      this.pending.clear();
    });
    socket.on('error', (err) => {
      if (!this.closed) log('socket error:', err.message);
    });
    socket.off?.('error', noop);
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.event) {
      if (msg.id) this.lastEventId = msg.id;
      const ring = this.recent.get(msg.event) ?? [];
      ring.push(msg);
      while (ring.length > 100) ring.shift();
      this.recent.set(msg.event, ring);
      for (const fn of [...(this.listeners.get(msg.event) ?? [])]) {
        try {
          fn(msg);
        } catch (err) {
          log(`event listener error (${msg.event}):`, err?.message ?? String(err));
        }
      }
      return;
    }
    if (msg.id != null && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.ok) resolve(msg.result);
      else {
        const err = new Error(msg.error ?? 'agentd error');
        if (typeof msg.code === 'string' && msg.code) err.code = msg.code;
        reject(err);
      }
    }
  }

  call(op, args = {}, { timeoutMs = 900_000 } = {}) {
    if (this.closed) return Promise.reject(new Error('agentd connection closed'));
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this._refreshRef();
        reject(new Error(`agentd ${op} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          this._refreshRef();
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          this._refreshRef();
          reject(e);
        },
      });
      this._refreshRef();
      try {
        const line = JSON.stringify({ id, op, args }) + '\n';
        this.socket.write(line);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this._refreshRef();
        reject(err);
      }
    });
  }

  eventsSince(afterId = this.lastEventId, limit = 500) {
    return this.call('events.since', { afterId, limit });
  }

  waitFor(event, predicate, timeoutMs = 300_000) {
    const already = (this.recent.get(event) ?? []).find(predicate);
    if (already) return Promise.resolve(already);
    if (this.closed) return Promise.reject(new Error('agentd connection closed'));

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        off();
        this.socket.off?.('close', onClose);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('agentd connection closed'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ${event}`));
      }, timeoutMs);
      const off = this.on(event, (ev) => {
        if (!predicate(ev)) return;
        cleanup();
        resolve(ev);
      });
      this.socket.once?.('close', onClose);
    });
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    this._refreshRef();
    return () => {
      this.listeners.get(event)?.delete(fn);
      this._refreshRef();
    };
  }

  _refreshRef() {
    let waiting = this.pending.size;
    for (const set of this.listeners.values()) waiting += set.size;
    if (waiting > 0) this.socket.ref?.();
    else this.socket.unref?.();
  }

  close() {
    const hadPending = this.pending.size > 0;
    this.listeners.clear();
    this.closed = true;
    for (const { reject } of this.pending.values()) {
      reject(new Error('agentd connection closed'));
    }
    this.pending.clear();
    this._refreshRef();
    try {
      if (hadPending) this.socket.destroy();
      else this.socket.end();
    } catch {}
  }
}

function tryConnect(timeoutMs = 800, endpoint = resolveEndpoint()) {
  return new Promise((resolve) => {
    const sock = net.createConnection(endpoint);
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.off('connect', onConnect);
      sock.off('error', onFail);
      sock.on('error', noop);
      if (!ok) sock.destroy();
      resolve(ok ? sock : null);
    };
    const onConnect = () => finish(true);
    const onFail = () => finish(false);
    const timer = setTimeout(onFail, timeoutMs);
    sock.once('connect', onConnect);
    sock.once('error', onFail);
  });
}

function spawnDaemon(daemonScript = DAEMON) {
  try { mkdirSync(dirname(LOG), { recursive: true }); } catch {}
  let out = 'ignore';
  try {
    rotateFileIfLarge(LOG, DAEMON_LOG_MAX_BYTES);
    out = openSync(LOG, 'a');
  } catch {}
  log('starting agentd in the background');
  const env = { ...process.env };
  delete env.HARNESS_BUS_MANAGED_AGENT;
  delete env.HARNESS_BUS_MANAGED_TOKEN;
  delete env.HARNESS_BUS_MAX_DEPTH;
  try {
    const child = spawn(NODE_BIN, [daemonScript], {
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
      env,
    });
    child.on('error', noop);
    child.unref();
    return child;
  } finally {
    if (typeof out === 'number') closeSync(out);
  }
}

export async function connect({ spawnOnDemand = true, attempts = 40, delayMs = 150, endpoint, allowProtocolMismatch = false, daemonPath = DAEMON } = {}) {
  const target = endpoint ?? resolveEndpoint();
  let sock = await tryConnect(800, target);
  if (!sock && spawnOnDemand) {
    let spawnFailure = null;
    const child = spawnDaemon(daemonPath);
    const onError = (err) => {
      spawnFailure = `启动后台守护进程失败 (${err?.message ?? String(err)})`;
    };
    const onExit = (code, signal) => {
      if (code && code !== 0) {
        spawnFailure = `后台守护进程启动后立即退出 (code ${code})`;
      } else if (signal) {
        spawnFailure = `后台守护进程启动后被信号终止 (${signal})`;
      }
    };
    child.once('error', onError);
    child.once('exit', onExit);
    try {
      for (let i = 0; i < attempts && !sock; i++) {
        await sleep(delayMs);
        sock = await tryConnect(800, endpoint ?? resolveEndpoint());
        if (sock) break;
        if (spawnFailure) {
          sock = await tryConnect(300, endpoint ?? resolveEndpoint());
          if (sock) break;
          throw new Error(`${spawnFailure}；请运行 "hbus logs" 查看后台日志。`);
        }
      }
    } finally {
      child.off('error', onError);
      child.off('exit', onExit);
    }
  }
  if (!sock) throw new Error('could not connect to agentd');

  const client = new AgentdClient(sock);
  let hello;
  try {
    hello = await client.call('hello', {}, { timeoutMs: 10_000 });
  } catch (err) {
    try {
      client.close();
      sock.destroy();
    } catch {
    }
    throw err;
  }
  client.epoch = hello.epoch ?? null;
  if (!allowProtocolMismatch && hello.protocol !== PROTOCOL) {
    try {
      client.close();
    } catch {
    }
    const err = new Error(
      `agentd protocol mismatch: daemon=${hello.protocol} client=${PROTOCOL}. ` +
        'Stop the daemon (or let it idle out) and retry.',
    );
    err.code = 'PROTOCOL_MISMATCH';
    err.daemonProtocol = hello.protocol;
    err.clientProtocol = PROTOCOL;
    err.daemonVersion = hello.version ?? null;
    err.daemonPid = hello.pid ?? null;
    throw err;
  }
  return client;
}

export async function isRunning() {
  const sock = await tryConnect(300);
  if (!sock) return null;
  if (sock.listenerCount?.('error') === 0) sock.on('error', noop);
  sock.destroy();
  return true;
}

export function createConnector({ wrap, connectImpl = connect } = {}) {
  let promise = null;
  let raw = null;
  let gen = 0;

  const get = async () => {
    while (promise) {
      const prev = promise;
      const prevGen = gen;
      const existing = await prev.catch(() => null);
      if (promise === prev && gen === prevGen) {
        if (existing && raw && !raw.closed) return existing;
        promise = null;
        raw = null;
        break;
      }
    }
    const myGen = gen;
    const next = connectImpl()
      .then((c) => {
        if (gen !== myGen) {
          try {
            c.close();
          } catch {
          }
          throw new Error('connector closed while connecting');
        }
        raw = c;
        return wrap ? wrap(c) : c;
      })
      .catch((err) => {
        if (promise === next) {
          promise = null;
          raw = null;
        }
        throw err;
      });
    promise = next;
    return next;
  };

  const close = async () => {
    gen += 1;
    const p = promise;
    const c = raw;
    promise = null;
    raw = null;
    if (c) {
      c.close();
      return;
    }
    if (!p) return;
    try {
      (await p)?.close?.();
    } catch {
    }
  };

  return { get, close };
}
