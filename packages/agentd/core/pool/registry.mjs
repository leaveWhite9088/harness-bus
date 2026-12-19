import { PROJECT_SEP } from '../base/index.mjs';
import { CONFIG, log } from '../env/index.mjs';
import { clearRecentJobs, findRecentJob, forgetRecentJobsForProject, forgetRecentJobsForThread } from './support/index.mjs';

export const pool = new Map();
const inflightJobs = new Map();

export const trackInflightJob = (jobId, key) => {
  if (jobId && key) inflightJobs.set(String(jobId), String(key));
};
export const untrackInflightJob = (jobId) => {
  if (jobId) inflightJobs.delete(String(jobId));
};
export const isJobInflight = (jobId) => Boolean(jobId && inflightJobs.has(String(jobId)));
export const hasInflightJob = (inScope = null) => [...inflightJobs.values()].some((k) => !inScope || inScope(k));
export const inflightJobsForAgent = (agentKey) =>
  [...inflightJobs.entries()].filter(([, key]) => key === String(agentKey)).map(([jid]) => jid);

export function forgetJobsForThread(threadKey) {
  const target = String(threadKey ?? '').trim();
  if (!target) return;
  for (const [jid, key] of inflightJobs) if (key === target) inflightJobs.delete(jid);
  forgetRecentJobsForThread(target);
}

export function forgetJobsForWorkspace(workspaceId) {
  const prefix = `${workspaceId}${PROJECT_SEP}`;
  for (const [jid, key] of inflightJobs) if (key === workspaceId || key.startsWith(prefix)) inflightJobs.delete(jid);
  forgetRecentJobsForProject(workspaceId);
}

export function resetPoolRegistryForTest() {
  inflightJobs.clear();
  clearRecentJobs();
}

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
      `process limit reached (${limit} agent processes are running); stop an idle instance or raise via AGENTD_MAX_PROCESSES (or limits.maxProcesses)`,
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
          `process limit reached (${limit} active agent processes are busy); wait for a running task to finish, cancel one, or raise via AGENTD_MAX_PROCESSES`,
        );
      }
      tried.add(victim);
      log(`[pool] process limit (${limit}) reached; evicting least-recently-used idle process ${victim.name} (raise via AGENTD_MAX_PROCESSES)`);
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
  const jid = String(jobId ?? '').trim();
  if (!jid) return null;
  const inflightKey = inflightJobs.get(jid);
  if (inflightKey && pool.has(inflightKey)) return pool.get(inflightKey);
  return [...pool.values()].find((a) => a.ownsJob(jid)) ?? null;
}

export function lookupJobOwner(jobId) {
  const jid = String(jobId ?? '').trim();
  if (!jid) return null;
  const owner = findJobOwner(jid);
  if (owner) {
    const isActive =
      inflightJobs.has(jid) ||
      owner.run?.jobId === jid ||
      owner.line?.activeJobId === jid ||
      owner.waitingJobs().some((w) => w.jobId === jid);
    return {
      state: isActive ? 'active' : 'finished',
      agent: owner,
      threadKey: owner.name,
      ...(!isActive ? { outcome: findRecentJob(jid)?.outcome ?? null } : {}),
    };
  }
  const recent = findRecentJob(jid);
  if (!recent) return null;
  return { state: 'finished', agent: pool.get(recent.threadKey) ?? null, threadKey: recent.threadKey, outcome: recent.outcome ?? null };
}
