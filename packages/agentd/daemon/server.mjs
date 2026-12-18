import { chmodSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { dirname } from 'node:path';
import { attachLineReader, atomicWriteJson } from '../core/base/index.mjs';
import { addClient, dropClient } from './events.mjs';

const MAX_LINE = 32 * 1024 * 1024;
const MAX_BACKLOG = 32 * 1024 * 1024;
const LOCK_STALE_MS = 10_000;

const DRAIN_BLOCKED_OPS = new Set(
  'run fanout thread.resolve thread.update thread.remove thread.start thread.probe thread.new thread.absorb thread.discard thread.isolation thread.orphans provider.save provider.remove provider.test cli.models cli.effort auth.login.start role.save role.remove'.split(' '),
);

function safeWrite(sock, payload) {
  if (!sock || sock.destroyed || !sock.writable) return;
  if (sock.writableLength > MAX_BACKLOG) {
    sock.destroy();
    return;
  }
  try { sock.write(JSON.stringify(payload) + '\n'); } catch {}
}

function probeSocket(connectOpts, timeoutMs = 500) {
  return new Promise((resolve) => {
    const sock = net.createConnection(connectOpts);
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

function readLiveTcpEndpoint(endpointFile) {
  if (!endpointFile) return null;
  try {
    const ep = JSON.parse(readFileSync(endpointFile, 'utf8'));
    if (ep?.transport === 'tcp' && ep.host && Number.isInteger(ep.port) && ep.port > 0) return { host: ep.host, port: ep.port };
  } catch {}
  return null;
}

function tryAcquireLock(lockPath) {
  const write = () => writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now() }) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    write();
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
        unlinkSync(lockPath);
        write();
        return true;
      }
    } catch {}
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
  const setDraining = (v = true) => { draining = Boolean(v); };

  const server = net.createServer((sock) => {
    stats.connections += 1;
    addClient(sock);
    stats.lastActivity = Date.now();

    attachLineReader(
      sock,
      (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { safeWrite(sock, { ok: false, error: 'invalid json' }); return; }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
          safeWrite(sock, { ok: false, error: 'invalid request' });
          return;
        }
        stats.lastActivity = Date.now();
        const opName = typeof msg.op === 'string' ? msg.op : '';
        if (!opName || !Object.hasOwn(ops, opName) || typeof ops[opName] !== 'function') {
          safeWrite(sock, { id: msg.id, ok: false, error: `unknown op: ${msg.op}` });
          return;
        }
        if (draining && DRAIN_BLOCKED_OPS.has(opName)) {
          safeWrite(sock, { id: msg.id, ok: false, error: 'agentd is shutting down' });
          return;
        }
        const op = ops[opName];
        Promise.resolve()
          .then(() => op(scopeArgs(opName, msg.args ?? {}), sock))
          .then((result) => safeWrite(sock, { id: msg.id, ok: true, result }))
          .catch((err) =>
            safeWrite(sock, {
              id: msg.id,
              ok: false,
              error: err?.message ?? String(err),
              ...(err?.code ? { code: String(err.code) } : {}),
            }),
          );
      },
      { maxLine: MAX_LINE, onOverflow: () => sock.destroy() },
    );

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
    try { unlinkSync(p); } catch {}
  };

  const onBound = () => {
    try {
      if (!isTcp && process.platform !== 'win32') {
        try { chmodSync(pipe, 0o600); } catch (err) { log('could not restrict unix socket permissions:', err.message); }
      }
      const addr = server.address();
      const boundPort = isTcp && typeof addr === 'object' && addr ? addr.port : port;
      const boundHost = isTcp && typeof addr === 'object' && addr ? addr.address : bindHost;
      const endpoint = isTcp ? `${boundHost}:${boundPort}` : pipe;
      try {
        onListening(endpoint);
      } catch (err) {
        log('startup failed:', err?.stack ?? err?.message ?? String(err));
        try { server.close(); } catch {}
        releaseRecoveryLock();
        process.exit(1);
      }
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
    } finally {
      releaseRecoveryLock();
    }
  };

  const listen = () => (isTcp ? server.listen(port, bindHost, onBound) : server.listen(pipe, onBound));

  const listenUnderLock = (lockPath, probeAlive, { beforeListen, lockLabel, errLabel }) => {
    (async () => {
      if (!(await acquireRecoveryLock(lockPath))) {
        if (await probeAlive()) {
          log('another agentd is already listening; exiting');
          process.exit(0);
        }
        log(`could not acquire ${lockLabel}; exiting`);
        process.exit(1);
      }
      heldLockPath = lockPath;
      let retryingListen = false;
      try {
        if (await probeAlive()) {
          log('another agentd is already listening; exiting');
          releaseRecoveryLock();
          process.exit(0);
        }
        beforeListen?.();
        retryingListen = true;
        listen();
      } finally {
        if (!retryingListen) releaseRecoveryLock();
      }
    })().catch((e) => {
      releaseRecoveryLock();
      log(`${errLabel}:`, e?.message ?? String(e));
      process.exit(1);
    });
  };

  let retriedUnix = false;
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && !isTcp && process.platform !== 'win32' && !retriedUnix) {
      retriedUnix = true;
      listenUnderLock(`${pipe}.lock`, () => probeSocket({ path: pipe }), {
        beforeListen: () => { try { unlinkSync(pipe); } catch {} },
        lockLabel: 'unix socket recovery lock',
        errLabel: 'unix socket recovery error',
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
  if (isTcp && port === 0 && endpointFile) {
    mkdirSync(dirname(endpointFile), { recursive: true });
    const probeTcp = async () => {
      const existing = readLiveTcpEndpoint(endpointFile);
      return Boolean(existing && (await probeSocket({ host: existing.host, port: existing.port })));
    };
    listenUnderLock(`${endpointFile}.lock`, probeTcp, { lockLabel: 'tcp endpoint lock', errLabel: 'tcp startup lock error' });
  } else {
    listen();
  }

  return { stats, server, setDraining };
}
