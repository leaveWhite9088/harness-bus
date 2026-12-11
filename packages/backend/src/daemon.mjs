import { connect } from '@harness-bus/agentd/client';

const LIVE_EVENTS = [
  'threads.changed', 'queue.changed', 'progress',
  'job.done', 'job.started', 'job.running', 'job.interrupted',
  'agent.exit', 'agent.forced-stop', 'agent.recovered', 'agent.compacted',
];

const ALLOW_SPAWN_DAEMON = process.env.BACKEND_SPAWN_DAEMON !== '0' && process.env.AGENTD_NO_SPAWN !== '1';

let client = null;
let opening = null;
let openingSpawn = false;
let reconnectTimer = null;
let everConnected = false;
let notifyReconnect = false;
let shuttingDown = false;
const listeners = new Set();
let shouldReconnectFn = () => listeners.size > 0;

function emitLocal(name, ev) {
  for (const fn of listeners) fn(name, ev);
}

export function setShouldReconnect(fn) {
  shouldReconnectFn = typeof fn === 'function' ? fn : () => listeners.size > 0;
}

export function onLive(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer || !shouldReconnectFn()) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (shuttingDown || !shouldReconnectFn()) return;
    // Passive reconnect must never respawn an intentionally stopped daemon.
    daemon({ spawnOnDemand: false }).catch(() => scheduleReconnect());
  }, 1500);
  reconnectTimer.unref?.();
}

export function ensureReconnect() {
  if (!client || client.closed) {
    notifyReconnect = true;
    scheduleReconnect();
  }
}

async function open({ spawnOnDemand = true } = {}) {
  const c = await connect({ spawnOnDemand });
  for (const name of LIVE_EVENTS) {
    c.on(name, (ev) => emitLocal(name, ev));
  }
  try {
    await c.call('subscribe', { jobId: '*' });
  } catch (err) {
    c.close();
    throw err;
  }
  if (c.closed) {
    c.close();
    throw new Error('agentd connection closed');
  }
  c.socket.once('close', () => {
    if (client === c) client = null;
    if (shuttingDown) return;
    notifyReconnect = true;
    emitLocal('daemon.disconnected', { ts: new Date().toISOString() });
    scheduleReconnect();
  });
  const shouldNotify = everConnected || notifyReconnect;
  everConnected = true;
  notifyReconnect = false;
  client = c;
  if (shouldNotify) {
    emitLocal('reconnected', { ts: new Date().toISOString() });
  }
  return c;
}

function startOpening(wantSpawn) {
  const p = open({ spawnOnDemand: wantSpawn }).finally(() => {
    if (opening === p) {
      opening = null;
      openingSpawn = false;
    }
  });
  opening = p;
  openingSpawn = wantSpawn;
  return p;
}

export async function daemon({ spawnOnDemand = true } = {}) {
  if (client && !client.closed) return client;
  const wantSpawn = Boolean(spawnOnDemand) && ALLOW_SPAWN_DAEMON;
  const inFlight = opening ? { promise: opening, wasSpawn: openingSpawn } : { promise: startOpening(wantSpawn), wasSpawn: wantSpawn };
  try {
    return await inFlight.promise;
  } catch (err) {
    if (!wantSpawn || inFlight.wasSpawn) throw err;
    if (client && !client.closed) return client;
    const retry = opening ?? startOpening(true);
    return await retry;
  }
}

export async function call(op, args = {}, opts) {
  const c = await daemon({ spawnOnDemand: true });
  return c.call(op, args, opts);
}

export function close() {
  shuttingDown = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  client?.close();
  client = null;
}
