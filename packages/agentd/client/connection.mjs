import net from 'node:net';
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GLOBAL_DIR } from '../core/base/index.mjs';
import { PROTOCOL, resolveEndpoint } from './protocol.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NODE_BIN = process.env.MCODE_NODE_BIN || process.execPath;
const DAEMON = join(ROOT, 'daemon', 'agentd.mjs');
const LOG = join(GLOBAL_DIR, 'agentd.log');

const log = (...a) => process.stderr.write(`[agentd-client] ${a.join(' ')}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AgentdClient {
  constructor(socket) {
    this.socket = socket;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.recent = new Map();
    this.lastEventId = null;
    this.epoch = null;
    this.closed = false;

    socket.unref?.();
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (line) this._onLine(line);
      }
    });
    socket.on('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error('agentd connection closed'));
      this.pending.clear();
    });
    socket.on('error', (err) => {
      if (!this.closed) log('socket error:', err.message);
    });
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.event) {
      if (msg.id) this.lastEventId = msg.id;
      const ring = this.recent.get(msg.event) ?? [];
      ring.push(msg);
      while (ring.length > 100) ring.shift();
      this.recent.set(msg.event, ring);
      for (const fn of this.listeners.get(msg.event) ?? []) fn(msg);
      return;
    }
    if (msg.id != null && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error ?? 'agentd error'));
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
      this.socket.write(JSON.stringify({ id, op, args }) + '\n');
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
    this.listeners.clear();
    try {
      this.socket.end();
    } catch {
    }
    this.closed = true;
  }
}

function tryConnect(timeoutMs = 800, endpoint = resolveEndpoint()) {
  return new Promise((resolve) => {
    const sock = net.createConnection(endpoint);
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeAllListeners('error');
      resolve(v);
    };
    const timer = setTimeout(() => {
      sock.destroy();
      done(null);
    }, timeoutMs);
    sock.once('connect', () => done(sock));
    sock.once('error', () => {
      sock.destroy();
      done(null);
    });
  });
}

function spawnDaemon() {
  try {
    mkdirSync(dirname(LOG), { recursive: true });
  } catch {
  }
  let out = 'ignore';
  try {
    out = openSync(LOG, 'a');
  } catch {
  }
  log('starting agentd in the background');
  try {
    const child = spawn(NODE_BIN, [DAEMON], {
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
    });
    child.unref();
    return child;
  } finally {
    if (typeof out === 'number') closeSync(out);
  }
}

export async function connect({ spawnOnDemand = true, attempts = 40, delayMs = 150, endpoint } = {}) {
  const target = endpoint ?? resolveEndpoint();
  let sock = await tryConnect(800, target);
  if (!sock && spawnOnDemand) {
    spawnDaemon();
    for (let i = 0; i < attempts && !sock; i++) {
      await sleep(delayMs);
      sock = await tryConnect(800, endpoint ?? resolveEndpoint());
    }
  }
  if (!sock) throw new Error('could not connect to agentd');

  const client = new AgentdClient(sock);
  const hello = await client.call('hello');
  client.epoch = hello.epoch ?? null;
  if (hello.protocol !== PROTOCOL) {
    client.close();
    throw new Error(
      `agentd protocol mismatch: daemon=${hello.protocol} client=${PROTOCOL}. ` +
        'Stop the daemon (or let it idle out) and retry.',
    );
  }
  return client;
}

export async function isRunning() {
  const sock = await tryConnect(300);
  if (!sock) return null;
  sock.destroy();
  return true;
}

export function createConnector({ wrap } = {}) {
  let promise = null;
  let raw = null;
  const get = async () => {
    if (promise) {
      const existing = await promise.catch(() => null);
      if (existing && raw && !raw.closed) return existing;
      promise = null;
      raw = null;
    }
    promise = connect()
      .then((c) => {
        raw = c;
        return wrap ? wrap(c) : c;
      })
      .catch((err) => {
        promise = null;
        raw = null;
        throw err;
      });
    return promise;
  };
  const close = async () => {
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
