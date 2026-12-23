import { START_ATTEMPTS, log } from '../../env/index.mjs';
import { providerForSpawn } from '../../providers/index.mjs';
import { issueManagedToken, revokeManagedTokens } from '../support/index.mjs';

export function spawnProcess(client) {
  if (client.child) return;
  client.assertProcessLimit?.();
  client.spawnCount += 1;
  log(`[${client.name}] spawning (spawn #${client.spawnCount})`);

  const l = client.spec.launch();
  if (l.missing?.length) {
    if (client.spec.driver?.serviceStatus) throw new Error(`${client.type} 未配置: ${l.missing.join(', ')}。${l.installHint ?? ''}`);
    if (l.brokenHint) {
      throw new Error(`${client.type} is broken: ${l.brokenHint}`);
    }
    throw new Error(`${client.type} is not installed: ${l.missing.join(', ')} not found. ${l.installHint || 'Run hbus doctor --json for installation guidance.'}`);
  }
  const inj = client._inj();
  const driver = client.spec.driver;
  revokeManagedTokens(client.name);
  const { token: managedToken } = issueManagedToken(client.name);
  try {
    const choice = typeof client.spec.provider === 'function' ? client.spec.provider() : client.spec.provider;
    const extraEnv = typeof client.spec.extraEnv === 'function' ? (client.spec.extraEnv() ?? {}) : (client.spec.extraEnv ?? {});
    let env = {
      ...process.env,
      ...l.env,
      ...(client.spec.env ?? {}),
      ...extraEnv,
      ...(!choice ? (client.spec.envFn?.() ?? {}) : {}),
      ...(driver.spawnEnv?.({ cwd: client.spec.defaultCwd, model: client.preferModel }) ?? {}),
      ...inj.env,
      // Marks managed child processes so Harness Bus daemon attests identity and enforces delegation guards.
      HARNESS_BUS_MANAGED_AGENT: client.name,
      HARNESS_BUS_MANAGED_TOKEN: managedToken,
    };
    let extraArgs = [];
    if (choice) {
      const prov = providerForSpawn({ driver, name: client.name, choice, effort: client.preferEffort, env, probe: Boolean(client.spec.probe) });
      for (const [k, v] of Object.entries(prov.env ?? {})) {
        if (v === undefined || v === null) delete env[k];
        else env[k] = v;
      }
      extraArgs = prov.args;
      client.preferModel = prov.model || null;
    }
    client.spawnedEnv = env;
    client.transport.spawn({ cmd: l.cmd, args: [...l.args, ...inj.args, ...extraArgs], env });
  } catch (err) {
    revokeManagedTokens(client.name);
    throw err;
  }
}

export function stoppedError(name, suffix = 'process stopped') {
  const err = new Error(`${name} ${suffix}`);
  err.stopped = true;
  err.kind = 'cancelled';
  return err;
}

export async function initProcess(client) {
  if (client._disposed) throw stoppedError(client.name);
  if (client.initPromise) return client.initPromise;
  const gen = client._shutdownGen ?? 0;
  const aborted = () => Boolean(client._disposed || (client._shutdownGen ?? 0) !== gen || client.run?.cancelRequested);
  let p;
  p = client.withStartLock(client.type, async () => {
    if (aborted()) throw stoppedError(client.name);
    client._initializing = true;
    try {
      let lastErr;
      for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
        if (aborted()) throw stoppedError(client.name);
        try {
          if (typeof client.ensureProcessSlot === 'function') {
            await client.ensureProcessSlot(client, () => {
              if (aborted()) throw stoppedError(client.name);
              client._spawn();
            });
          } else {
            if (aborted()) throw stoppedError(client.name);
            client._spawn();
          }
          if (aborted()) {
            await client.transport.stop();
            throw stoppedError(client.name);
          }
          const init = await client._request('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'harness-bus', version: '1.0.0' },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, ...client.spec?.driver?.clientCapabilities },
          });
          if (aborted()) {
            await client.transport.stop();
            throw stoppedError(client.name);
          }
          client.agentInfo = init?.agentInfo ?? null;
          client.capabilities = init?.agentCapabilities ?? null;
          return client.capabilities;
        } catch (err) {
          lastErr = err;
          if (client.child) {
            revokeManagedTokens(client.name);
            client.stopping = true;
            try {
              await client.transport.stop().catch(() => {});
            } finally {
              client.stopping = false;
            }
          }
          if (aborted() || err?.stopped || !/ACP exited/.test(err.message) || attempt === START_ATTEMPTS) break;
          log(`[${client.name}] died while starting (attempt ${attempt}/${START_ATTEMPTS}); retrying`);
          await new Promise((r) => setTimeout(r, attempt * 1500));
          if (aborted()) throw stoppedError(client.name);
        }
      }
      if (aborted() || lastErr?.stopped) throw lastErr?.stopped ? lastErr : stoppedError(client.name);
      const tail = (client.stderrTail ?? []).join(' | ');
      throw new Error(`${client.type} could not start: ${lastErr.message}${tail ? ` (${tail})` : ''}`);
    } finally {
      client._initializing = false;
    }
  }).catch((err) => {
    if (client.initPromise === p) {
      client.initPromise = null;
      if (!aborted() && !err?.stopped && err?.kind !== 'cancelled') {
        client.lastError = err.message;
      }
    }
    throw err;
  });
  client.initPromise = p;
  return p;
}

export function handleProcessClose(client, { code, replaced }) {
  if (replaced) {
    client.stopping = false;
    return;
  }
  revokeManagedTokens(client.name);
  const wasRunning = Boolean(client.run);
  client.initPromise = null;
  client.sessions.forgetProcess();
  if (client.stopping) {
    client.stopping = false;
    return;
  }
  try {
    client.onExit?.({ agent: client.name, code, wasRunning, spawns: client.spawnCount });
  } catch {}
}

export function forceStopProcess(client, reason) {
  if (!client.child) return false;
  log(`[${client.name}] stopping the process: ${reason}`);
  revokeManagedTokens(client.name);
  client.initPromise = null;
  client.sessions.forgetProcess();
  client.transport.abandon(() => {
    const err = new Error(`${client.name} process was stopped`);
    err.forced = true;
    if (client.run?.cancelRequested) err.kind = 'cancelled';
    return err;
  });
  client.health.note(Date.now());
  try {
    client.onForcedStop?.({ agent: client.name, reason, forcedStops: client.health.count, unstable: client.unstable });
  } catch {}
  return true;
}

export async function shutdownProcess(client, { clearQueue = false, dispose = false } = {}) {
  client._shutdownGen = (client._shutdownGen ?? 0) + 1;
  if (dispose) client._disposed = true;
  if (clearQueue) client.line.clearWaiting();
  if (clearQueue || dispose) client._hardStopping = true;
  if (client.run) client.run.cancelRequested = true;
  revokeManagedTokens(client.name);
  // Reset process pointers immediately so in-flight startup or recovery never reuses stale session state.
  client.initPromise = null;
  client.sessions.forgetProcess();
  if (!client.child) {
    if (client._stopPromise) await client._stopPromise.catch(() => {});
    if (!dispose) client._hardStopping = false;
    return;
  }
  client.stopping = true;
  client._shuttingDown = true;
  let stopTask;
  stopTask = (async () => {
    try {
      await client.transport.stop();
    } finally {
      if (!client.child) revokeManagedTokens(client.name);
      client.stopping = false;
      client._shuttingDown = false;
      if (!client._disposed) client._hardStopping = false;
      if (client._stopPromise === stopTask) client._stopPromise = null;
    }
  })();
  client._stopPromise = stopTask;
  await stopTask;
}
