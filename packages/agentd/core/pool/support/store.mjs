import { projectIdOf } from '../../base/index.mjs';

const stores = new Map();
const ephemeralAgents = new Set();

export function markEphemeral(agent) {
  if (agent) ephemeralAgents.add(agent);
}

export function unmarkEphemeral(agent) {
  if (agent) ephemeralAgents.delete(agent);
}

function storeOf(project) {
  let store = stores.get(project);
  if (!store) {
    store = {};
    stores.set(project, store);
  }
  return store;
}

export function forgetProject(project) {
  stores.delete(project);
  for (const agent of [...ephemeralAgents]) {
    if (projectIdOf(agent) === project) ephemeralAgents.delete(agent);
  }
}

export function entry(agent, sessionId) {
  if (ephemeralAgents.has(agent)) return {};
  const store = storeOf(projectIdOf(agent));
  store[agent] ??= {};
  store[agent][sessionId] ??= {};
  return store[agent][sessionId];
}

const same = (a, b) => a === b || (a && b && typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));

export function noteSession(agent, sessionId, patch) {
  if (!sessionId || ephemeralAgents.has(agent)) return;
  const e = entry(agent, sessionId);
  if (Object.entries(patch).every(([k, v]) => same(e[k], v))) return;
  Object.assign(e, patch);
}

export function seedContexts(receipts) {
  for (const r of [...receipts].reverse()) {
    const c = r?.context;
    if (!r?.agent || !r?.sessionId || c?.percent == null) continue;
    const e = entry(r.agent, r.sessionId);
    if (!e.context) {
      e.context = { used: c.used ?? null, size: c.size ?? null, percent: c.percent };
    }
  }
}

export const saved = (agent, sessionId) => (ephemeralAgents.has(agent) ? undefined : storeOf(projectIdOf(agent))[agent]?.[sessionId]);
