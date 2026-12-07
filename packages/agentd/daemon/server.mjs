import { chmodSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { dirname } from 'node:path';
import { atomicWriteJson } from '../core/base/index.mjs';
import { addClient, dropClient } from './events.mjs';

const MAX_LINE = 32 * 1024 * 1024;
const MAX_BACKLOG = 32 * 1024 * 1024;
const LOCK_STALE_MS = 10_000;

const DRAIN_BLOCKED_OPS = new Set([
  'run',
  'fanout',
  'thread.resolve',
  'thread.update',
  'thread.remove',
  'thread.start',
  'thread.probe',
  'thread.new',
  'provider.save',
  'provider.remove',
  'provider.test',
  'cli.models',
  'cli.effort',
  'role.save',
  'role.remove',
]);

function safeWrite(sock, payload) {
  if (!sock || sock.destroyed || !sock.writable) return;
  if (sock.writableLength > MAX_BACKLOG) {
    sock.destroy();
    return;
  }
  try {
    sock.write(JSON.stringify(payload) + '\n');
  } catch {
  }
}

function probeUnixSocket(pipe, timeoutMs = 500) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ path: pipe });
    let settled = false;
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once('connect', () => finish(true));
    sock.on('error', () => finish(false));
  });
}

function tryAcquireLock(lockPath) {
  try {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now() }) + '\n', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    try {
      const st = statSync(lockPath);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        unlinkSync(lockPath);
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now() }) + '\n', { flag: 'wx', mode: 0o600 });
        return true;
      }
    } catch {
    }
    return false;
  }
}

async function acquireRecoveryLock(lockPath, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (tryAcquireLock(lockPath)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 80));
  }
}

export function startServer({ ops, scopeArgs, pipe, port, host, endpointFile, info, onListening, log }) {
  const stats = { connections: 0, lastActivity: Date.now() };
  const isTcp = typeof port === 'number' && Number.isFinite(port) && port >= 0;
  const bindHost = host || process.env.AGENTD_HOST || '127.0.0.1';
  let draining = false;
  const setDraining = (v = true) => {
    draining = Boolean(v);
  };

  const server = net.createServer((sock) => {
    stats.connections += 1;
    addClient(sock);
    stats.lastActivity = Date.now();
    let buf = '';
    sock.setEncoding('utf8');

    sock.on('data', (chunk) => {
      buf += chunk;
      // a client that never ends a line would grow this without limit
      if (buf.length > MAX_LINE) {
        sock.destroy();
        return;
      }
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          safeWrite(sock, { ok: false, error: 'invalid json' });
          continue;
        }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
          safeWrite(sock, { ok: false, error: 'invalid request' });
          continue;
        }
        stats.lastActivity = Date.now();
        const opName = typeof msg.op === 'string' ? msg.op : '';
        if (!opName || !Object.hasOwn(ops, opName) || typeof ops[opName] !== 'function') {
          safeWrite(sock, { id: msg.id, ok: false, error: `unknown op: ${msg.op}` });
          continue;
        }
        if (draining && DRAIN_BLOCKED_OPS.has(opName)) {
          safeWrite(sock, { id: msg.id, ok: false, error: 'agentd is shutting down' });
          continue;
        }
        const op = ops[opName];
        Promise.resolve()
          .then(() => op(scopeArgs(opName, msg.args ?? {}), sock))
          .then((result) => safeWrite(sock, { id: msg.id, ok: true, result }))
          .catch((err) => safeWrite(sock, { id: msg.id, ok: false, error: err?.message ?? String(err) }));
      }
    });

    let gone = false;
    const cleanup = () => {
      if (gone) return;
      gone = true;
      stats.connections = Math.max(0, stats.connections - 1);
      dropClient(sock);
    };
    sock.on('close', cleanup);
    sock.on('error', cleanup);
  });

  let heldLockPath = null;
  const releaseRecoveryLock = () => {
    if (!heldLockPath) return;
    const p = heldLockPath;
    heldLockPath = null;
    try {
      unlinkSync(p);
    } catch {
    }
  };

  const onBound = () => {
    releaseRecoveryLock();
    if (!isTcp && process.platform !== 'win32') {
      try {
        chmodSync(pipe, 0o600);
      } catch (err) {
        log('could not restrict unix socket permissions:', err.message);
      }
    }
    const addr = server.address();
    const boundPort = isTcp && typeof addr === 'object' && addr ? addr.port : port;
    const boundHost = isTcp && typeof addr === 'object' && addr ? addr.address : bindHost;
    const endpoint = isTcp ? `${boundHost}:${boundPort}` : pipe;
    try {
      atomicWriteJson(endpointFile, {
        ...info,
        transport: isTcp ? 'tcp' : 'pipe',
        path: isTcp ? undefined : pipe,
        host: isTcp ? boundHost : undefined,
        port: isTcp ? boundPort : undefined,
        pid: process.pid,
        endpoint,
      });
    } catch (err) {
      log('could not publish endpoint file:', err.message);
    }
    onListening(endpoint);
  };

  const listen = () => {
    if (isTcp) {
      server.listen(port, bindHost, onBound);
    } else {
      server.listen(pipe, onBound);
    }
  };

  let retriedUnix = false;
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && !isTcp && process.platform !== 'win32' && !retriedUnix) {
      retriedUnix = true;
      const lockPath = `${pipe}.lock`;
      (async () => {
        const acquired = await acquireRecoveryLock(lockPath);
        if (!acquired) {
          if (await probeUnixSocket(pipe)) {
            log('another agentd is already listening; exiting');
            process.exit(0);
          }
          log('could not acquire unix socket recovery lock; exiting');
          process.exit(1);
        }
        heldLockPath = lockPath;
        let retryingListen = false;
        try {
          const alive = await probeUnixSocket(pipe);
          if (alive) {
            log('another agentd is already listening; exiting');
            releaseRecoveryLock();
            process.exit(0);
          }
          try {
            unlinkSync(pipe);
          } catch {
          }
          retryingListen = true;
          listen();
        } finally {
          if (!retryingListen) releaseRecoveryLock();
        }
      })().catch((e) => {
        releaseRecoveryLock();
        log('unix socket recovery error:', e?.message ?? String(e));
        process.exit(1);
      });
      return;
    }
    releaseRecoveryLock();
    if (err.code === 'EADDRINUSE') {
      log('another agentd is already listening; exiting');
      process.exit(0);
    }
    log('server error:', err.message);
    process.exit(1);
  });

  if (!isTcp && process.platform !== 'win32') {
    if (Buffer.byteLength(pipe) > 103) {
      log(`unix socket path exceeds 103 UTF-8 bytes: ${pipe}`);
      process.exit(1);
      return { stats, server, setDraining };
    }
    mkdirSync(dirname(pipe), { recursive: true });
  }
  listen();

  return { stats, server, setDraining };
}
