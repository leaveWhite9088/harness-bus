import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, projectDir, projectIdOf } from '../../base/index.mjs';
import { log } from '../../env/index.mjs';

const fileOf = (project) => join(projectDir(project), 'session-labels.json');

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
  if (store) return store;
  store = {};
  try {
    if (existsSync(fileOf(project))) store = JSON.parse(readFileSync(fileOf(project), 'utf8')) ?? {};
  } catch (err) {
    log(`labels file of project "${project}" unreadable, starting empty:`, err.message);
    store = {};
  }
  stores.set(project, store);
  return store;
}

const dirty = new Set();
let timer = null;
const SAVE_DELAY_MS = 500;

function writeProject(project) {
  try {
    atomicWriteJson(fileOf(project), storeOf(project));
  } catch (err) {
    log('failed to save labels:', err.message);
  }
}

let exitHooked = false;
function ensureExitHook() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', flushStore);
}

export function flushStore() {
  clearTimeout(timer);
  timer = null;
  for (const project of [...dirty]) {
    dirty.delete(project);
    writeProject(project);
  }
}

export function saveStore(name = null) {
  if (name && ephemeralAgents.has(name)) return;
  for (const project of name ? [projectIdOf(name)] : [...stores.keys()]) dirty.add(project);
  if (!dirty.size) return;
  ensureExitHook();
  if (timer) return;
  timer = setTimeout(flushStore, SAVE_DELAY_MS);
  timer.unref?.();
}

export function forgetProject(project) {
  dirty.delete(project);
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
  saveStore(agent);
}

export function seedContexts(receipts) {
  const changed = new Set();
  for (const r of [...receipts].reverse()) {
    const c = r?.context;
    if (!r?.agent || !r?.sessionId || c?.percent == null) continue;
    const e = entry(r.agent, r.sessionId);
    if (!e.context) {
      e.context = { used: c.used ?? null, size: c.size ?? null, percent: c.percent };
      changed.add(r.agent);
    }
  }
  for (const agent of changed) saveStore(agent);
}

export const saved = (agent, sessionId) => (ephemeralAgents.has(agent) ? undefined : storeOf(projectIdOf(agent))[agent]?.[sessionId]);
export const savedAll = (agent) => (ephemeralAgents.has(agent) ? {} : (storeOf(projectIdOf(agent))[agent] ?? {}));
