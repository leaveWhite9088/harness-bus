import { connect } from '@harness-bus/agentd/client';

const LIVE_EVENTS = [
  'threads.changed',
  'queue.changed',
  'progress',
  'job.done',
  'job.started',
  'job.running',
  'job.interrupted',
  'agent.exit',
  'agent.forced-stop',
  'agent.recovered',
  'agent.compacted',
];

let client = null;
let opening = null;
let reconnectTimer = null;
const listeners = new Set();
let shouldReconnectFn = () => listeners.size > 0;

export function setShouldReconnect(fn) {
  shouldReconnectFn = typeof fn === 'function' ? fn : () => listeners.size > 0;
}

export function onLive(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function scheduleReconnect() {
  if (reconnectTimer || !shouldReconnectFn()) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!shouldReconnectFn()) return;
    // Passive reconnect must never respawn an intentionally stopped daemon.
    daemon({ spawnOnDemand: false }).catch(() => scheduleReconnect());
  }, 1500);
  reconnectTimer.unref?.();
}

async function open({ spawnOnDemand = true } = {}) {
  const c = await connect({ spawnOnDemand });
  for (const name of LIVE_EVENTS) {
    c.on(name, (ev) => {
      for (const fn of listeners) fn(name, ev);
    });
  }
  c.socket.once('close', () => {
    if (client === c) client = null;
    scheduleReconnect();
  });
  await c.call('subscribe', { jobId: '*' });
  client = c;
  return c;
}

export async function daemon({ spawnOnDemand = true } = {}) {
  if (client && !client.closed) return client;
  if (!opening) {
    opening = open({ spawnOnDemand }).finally(() => {
      opening = null;
    });
  }
  try {
    return await opening;
  } catch (err) {
    if (spawnOnDemand) {
      opening = open({ spawnOnDemand: true }).finally(() => {
        opening = null;
      });
      return opening;
    }
    throw err;
  }
}

export async function call(op, args = {}, opts) {
  const c = await daemon({ spawnOnDemand: true });
  return c.call(op, args, opts);
}

export function close() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  client?.close();
  client = null;
}
