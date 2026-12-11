import { randomUUID } from 'node:crypto';

export const EPOCH = randomUUID().slice(0, 8);
export const RING_MAX = 2000;
const ring = [];
let seq = 0;

const subscribers = new Map();
const allSubscribers = new Set();
const clients = new Set();
const listeners = new Set();
const MAX_BACKLOG = 32 * 1024 * 1024;

function writeAll(socks, payload) {
  if (!socks.size) return;
  const line = JSON.stringify(payload) + '\n';
  for (const sock of socks) {
    try {
      if (sock.destroyed) continue;
      if (sock.writableLength > MAX_BACKLOG) {
        sock.destroy();
        continue;
      }
      sock.write(line);
    } catch {
    }
  }
}

export function allocEvent(type, payload = {}) {
  seq += 1;
  return { id: `${EPOCH}-${seq}`, seq, epoch: EPOCH, event: type, ts: new Date().toISOString(), ...payload };
}

function deliverTargets(jobId) {
  const jobSet = subscribers.get(jobId);
  if (!jobSet || jobSet.size === 0) return allSubscribers;
  if (allSubscribers.size === 0) return jobSet;
  const merged = new Set(jobSet);
  for (const sock of allSubscribers) merged.add(sock);
  return merged;
}

function deliver(ev) {
  if (!ev.jobId) return writeAll(allSubscribers, ev);
  const targets = deliverTargets(ev.jobId);
  if (targets.size) writeAll(targets, ev);
  if (ev.event === 'job.done' || ev.event === 'job.interrupted') {
    subscribers.delete(ev.jobId);
  }
}

export function publish(ev) {
  ring.push(ev);
  while (ring.length > RING_MAX) ring.shift();
  deliver(ev);
  for (const fn of [...listeners]) {
    try {
      fn(ev);
    } catch {
    }
  }
  return ev;
}

export function onEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function publishEphemeral(jobId, payload) {
  const ev = { event: 'progress', jobId, ts: new Date().toISOString(), ...payload };
  const targets = deliverTargets(jobId);
  if (targets.size) writeAll(targets, ev);
}

export function publishLive(event, payload) {
  if (!allSubscribers.size) return;
  writeAll(allSubscribers, { event, ts: new Date().toISOString(), ...payload });
}

export function subscribe(sock, jobId) {
  if (!sock || sock.destroyed || !clients.has(sock)) return;
  if (jobId === '*') {
    allSubscribers.add(sock);
    return;
  }
  if (!subscribers.has(jobId)) subscribers.set(jobId, new Set());
  subscribers.get(jobId).add(sock);
}

export function unsubscribe(sock, jobId) {
  if (jobId === '*') {
    allSubscribers.delete(sock);
    return;
  }
  const set = subscribers.get(jobId);
  if (!set) return;
  set.delete(sock);
  if (set.size === 0) subscribers.delete(jobId);
}

export function eventsSince(afterId, limit = 500) {
  const safeLimit = Math.max(1, Math.min(Math.floor(Number(limit)) || 500, RING_MAX));
  if (!afterId) return { reset: false, epoch: EPOCH, events: ring.slice(-safeLimit), hasMore: ring.length > safeLimit };

  const dash = String(afterId).lastIndexOf('-');
  const epoch = dash > 0 ? String(afterId).slice(0, dash) : null;
  const fromSeq = dash > 0 ? Number(String(afterId).slice(dash + 1)) : NaN;

  if (epoch !== EPOCH || !Number.isFinite(fromSeq)) {
    return { reset: true, epoch: EPOCH, events: [], reason: 'epoch-mismatch' };
  }

  if (ring.length > 0 && fromSeq < ring[0].seq - 1) {
    return { reset: true, epoch: EPOCH, events: [], reason: 'ring-evicted' };
  }

  const newer = ring.filter((e) => e.seq > fromSeq);
  return { reset: false, epoch: EPOCH, events: newer.slice(0, safeLimit), hasMore: newer.length > safeLimit };
}

export const addClient = (sock) => clients.add(sock);

export function dropClient(sock) {
  clients.delete(sock);
  allSubscribers.delete(sock);
  for (const [jobId, set] of subscribers) {
    set.delete(sock);
    if (set.size === 0) subscribers.delete(jobId);
  }
}
