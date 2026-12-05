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
    throw new Error(`${client.type} is not installed: ${l.missing.join(', ')} not found. Run the preflight (npm run preflight) to see what is missing and where it looks.`);
  }
  const inj = client._inj();
  const driver = client.spec.driver;
  revokeManagedTokens(client.name);
  const { token: managedToken } = issueManagedToken(client.name);
  try {
    const choice = typeof client.spec.provider === 'function' ? client.spec.provider() : client.spec.provider;
    let env = {
      ...process.env,
      ...l.env,
      ...(client.spec.env ?? {}),
      ...(!choice ? (client.spec.envFn?.() ?? {}) : {}),
      ...(driver.spawnEnv?.({ cwd: client.spec.defaultCwd, model: client.preferModel }) ?? {}),
      ...inj.env,
      // Marks managed child processes so Harness Bus daemon attests identity and enforces delegation guards.
      HARNESS_BUS_MANAGED_AGENT: client.name,
      HARNESS_BUS_MANAGED_TOKEN: managedToken,
    };
    let extraArgs = [];
    if (choice) {
      const prov = providerForSpawn({ driver, name: client.name, choice, env, probe: Boolean(client.spec.probe) });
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

export async function initProcess(client) {
  if (client.initPromise) return client.initPromise;
  // Serialize starts per CLI type to prevent concurrent startup races (observed in mcode).
  client.initPromise = client.withStartLock(client.type, async () => {
    client._initializing = true;
    try {
      let lastErr;
      for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
        try {
          if (typeof client.ensureProcessSlot === 'function') {
            await client.ensureProcessSlot(client, () => client._spawn());
          } else {
            client._spawn();
          }
          const init = await client._request('initialize', {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          });
          client.agentInfo = init?.agentInfo ?? null;
          client.capabilities = init?.agentCapabilities ?? null;
          return client.capabilities;
        } catch (err) {
          lastErr = err;
          if (!/ACP exited/.test(err.message) || attempt === START_ATTEMPTS) break;
          log(`[${client.name}] died while starting (attempt ${attempt}/${START_ATTEMPTS}); retrying`);
          await new Promise((r) => setTimeout(r, attempt * 1500));
        }
      }
      const tail = (client.stderrTail ?? []).join(' | ');
      throw new Error(`${client.name} could not start: ${lastErr.message}${tail ? ` (${tail})` : ''}`);
    } finally {
      client._initializing = false;
    }
  }).catch((err) => {
    client.initPromise = null;
    client.lastError = err.message;
    throw err;
  });
  return client.initPromise;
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
  } catch {
  }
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
  } catch {
  }
  return true;
}

export async function shutdownProcess(client, { clearQueue = false } = {}) {
  if (clearQueue) client.line.clearWaiting();
  revokeManagedTokens(client.name);
  if (!client.child) return;
  client.stopping = true;
  client._shuttingDown = true;
  if (client.run) client.run.cancelRequested = true;
  // Reset process pointers immediately so a concurrent restart never reuses stale session state.
  client.initPromise = null;
  client.sessions.forgetProcess();
  try {
    await client.transport.stop();
  } finally {
    if (!client.child) revokeManagedTokens(client.name);
    client.stopping = false;
    client._shuttingDown = false;
  }
}
