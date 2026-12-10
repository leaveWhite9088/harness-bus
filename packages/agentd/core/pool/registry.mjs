import { CONFIG, log } from '../env/index.mjs';

export const pool = new Map();

export const maxProcesses = () => Number(process.env.AGENTD_MAX_PROCESSES) || Number(CONFIG?.limits?.maxProcesses) || 12;

const startChains = new Map();
let slotChain = Promise.resolve();

function withSlotLock(fn) {
  const next = slotChain.then(fn, fn);
  slotChain = next.catch(() => {});
  return next;
}

export function withStartLock(key, fn) {
  const prev = startChains.get(key) ?? Promise.resolve();
  const next = prev.then(fn);
  startChains.set(key, next.catch(() => {}));
  return next;
}

export function aliveCount(filter = () => true) {
  let n = 0;
  for (const a of pool.values()) if (a.child && filter(a)) n += 1;
  return n;
}

function isIdleEvictable(agent, requester, tried) {
  if (!agent || agent === requester || tried.has(agent)) return false;
  if (!agent.child) return false;
  if (agent.busy || agent.inUse || (agent.inflight ?? 0) > 0) return false;
  if (agent.stopping || agent._shuttingDown || agent._initializing) return false;
  return true;
}

function pickIdleEvictionVictim(requester = null, tried = new Set()) {
  let victim = null;
  for (const a of pool.values()) {
    if (!isIdleEvictable(a, requester, tried)) continue;
    if (!victim || (a.lastActive ?? 0) < (victim.lastActive ?? 0)) victim = a;
  }
  return victim;
}

export function assertProcessLimit() {
  const limit = maxProcesses();
  if (aliveCount() >= limit) {
    throw new Error(
      `process limit reached (${limit} agent processes are running); stop an idle instance or raise limits.maxProcesses`,
    );
  }
}

export function ensureProcessSlot(requester = null, spawnFn = null) {
  return withSlotLock(async () => {
    if (requester?.child) return;
    const limit = maxProcesses();
    const tried = new Set();
    while (aliveCount() >= limit) {
      const victim = pickIdleEvictionVictim(requester, tried);
      if (!victim) {
        throw new Error(
          `process limit reached (${limit} active agent processes are busy); wait for a running task to finish or cancel one`,
        );
      }
      tried.add(victim);
      log(`[pool] process limit (${limit}) reached; evicting least-recently-used idle process ${victim.name}`);
      await victim.shutdown({ clearQueue: false }).catch(() => {});
    }
    if (typeof spawnFn === 'function') spawnFn();
  });
}

export function getAgent(name) {
  if (!name) throw new Error('a thread key is required (<workspace>~<thread>); there is no default one');
  const agent = pool.get(name);
  if (!agent) throw new Error(`unknown thread "${name}"`);
  return agent;
}

export const providerChoiceOf = (spec) => (typeof spec?.provider === 'function' ? spec.provider() : (spec?.provider ?? null));

export function findJobOwner(jobId) {
  const jid = String(jobId);
  return [...pool.values()].find((a) => a.run?.jobId === jid || a.jobs.has(jid) || a.waitingJobs().some((w) => w.jobId === jid)) ?? null;
}
