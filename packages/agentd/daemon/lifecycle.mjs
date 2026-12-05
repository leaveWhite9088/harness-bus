import { rmSync } from 'node:fs';

const SHUTDOWN_MS = 10_000;

export function startLifecycle({
  endpointFile,
  socketPath = null,
  server = null,
  setDraining = null,
  ownsEndpoint = () => true,
  pool,
  activeProbeCount = () => 0,
  shutdownProbes = async () => {},
  sweepIdle,
  stats,
  idleMs,
  idleInstanceMs,
  log,
}) {
  let ending = null;
  function shutdown(code) {
    if (ending) return ending;
    try {
      setDraining?.(true);
    } catch {
    }
    try {
      server?.close?.();
    } catch {
    }
    const owns = typeof ownsEndpoint === 'function' ? Boolean(ownsEndpoint()) : Boolean(ownsEndpoint);
    if (owns) {
      try {
        rmSync(endpointFile, { force: true });
      } catch {
      }
      if (socketPath && process.platform !== 'win32') {
        try {
          rmSync(socketPath, { force: true });
        } catch {
        }
      }
    }
    const force = setTimeout(() => {
      log(`some processes did not stop within ${SHUTDOWN_MS / 1000}s; exiting anyway`);
      process.exit(code);
    }, SHUTDOWN_MS);
    ending = Promise.all([
      ...[...pool.values()].map((a) => a.shutdown().catch(() => {})),
      Promise.resolve(shutdownProbes()).catch(() => {}),
    ]).then(() => {
      clearTimeout(force);
      process.exit(code);
    });
    return ending;
  }

  let sweeping = false;
  setInterval(async () => {
    if (sweeping || ending) return;
    sweeping = true;
    try {
      const stopped = await sweepIdle(idleInstanceMs);
      if (stopped.length) log(`idle, stopped: ${stopped.join(', ')}`);
    } catch (err) {
      log('idle sweep failed:', err.message);
    } finally {
      sweeping = false;
    }
  }, 60_000).unref();

  setInterval(() => {
    const busy = [...pool.values()].some((a) => a.busy || a.inUse || a.inflight > 0) || activeProbeCount() > 0;
    if (!ending && stats.connections === 0 && !busy && Date.now() - stats.lastActivity > idleMs) {
      log('idle; shutting down');
      shutdown(0);
    }
  }, 30_000).unref();

  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => shutdown(0));
  process.on('uncaughtException', (e) => {
    log('uncaught:', e?.stack ?? String(e));
  });
  process.on('unhandledRejection', (e) => {
    log('unhandledRejection:', e?.stack ?? String(e));
  });

  return { shutdown };
}
