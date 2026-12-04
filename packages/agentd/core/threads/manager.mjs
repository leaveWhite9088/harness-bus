import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { AGENTS, cliAvailability } from '../env/index.mjs';
import { buildInstance, forgetProject as forgetPoolWorkspace, listInstances, pool } from '../pool/index.mjs';
import { executorRulesFor, getRole } from '../prompts/index.mjs';
import { cleanInstanceProvider, listProviders } from '../providers/index.mjs';
import { forgetProject as forgetRecordsWorkspace, withInterrupted } from '../records/index.mjs';
import { canonicalDir, relativeInside, resolveInside, threadIdForTopic, workspaceIdOf } from './paths.mjs';
import {
  EPHEMERAL_KEEP_MS,
  SEP,
  allWorkspaces,
  checkId,
  clearMemoryStore,
  deleteWorkspace,
  findWorkspaceByRoot,
  getWorkspace,
  keyOf,
  loadWorkspacesFromDisk,
  saveWorkspace,
  upsertWorkspace,
} from './store.mjs';

const DEFAULT_CLI_ORDER = ['claude', 'codex', 'dsh', 'kimi', 'opencode', 'mcode', 'pi', 'agy', 'qoder', 'grok'];

let threadHooks = null;
export function setThreadHooks(hooks) {
  threadHooks = hooks ?? null;
  for (const agent of pool.values()) applyHooks(agent);
}

function applyHooks(agent) {
  if (!threadHooks || !agent) return;
  if (typeof threadHooks.onProgress === 'function') agent.setProgressSink?.((jobId, payload) => threadHooks.onProgress(agent, jobId, payload));
  if (typeof threadHooks.onRunStart === 'function') agent.onRunStart = (info) => threadHooks.onRunStart(agent, info);
  if (typeof threadHooks.onExit === 'function') agent.onExit = (info) => threadHooks.onExit(agent, info);
  if (typeof threadHooks.onForcedStop === 'function') agent.onForcedStop = (info) => threadHooks.onForcedStop(agent, info);
  if (typeof threadHooks.onCompact === 'function') agent.onCompact = (info) => threadHooks.onCompact(agent, info);
}

function touchThread(ws, th, now = new Date().toISOString()) {
  th.lastActiveAt = now;
  ws.updatedAt = now;
  const idx = ws.threads.indexOf(th);
  if (idx > 0) {
    ws.threads.splice(idx, 1);
    ws.threads.unshift(th);
  }
}

function persistWorkspace(ws) {
  const busyIds = new Set();
  for (const t of ws.threads) {
    const a = pool.get(keyOf(ws.id, t.id));
    if (a && (a.busy || a.inUse || a.inflight > 0)) busyIds.add(t.id);
  }
  const { dropped } = saveWorkspace(ws, { busyIds });
  for (const t of dropped) {
    const k = keyOf(ws.id, t.id);
    const a = pool.get(k);
    if (a) {
      pool.delete(k);
      a.shutdown({ clearQueue: false }).catch(() => {});
    }
  }
}

let resolveChain = Promise.resolve();
function withResolveLock(fn) {
  const next = resolveChain.then(fn, fn);
  resolveChain = next.catch(() => {});
  return next;
}

function cleanEffort(v) {
  const s = String(v ?? '').trim();
  return s && s !== 'default' ? s.slice(0, 40) : null;
}

function inferProviderForModel(cli, model) {
  if (!model) return null;
  for (const p of listProviders()) {
    if (!Array.isArray(p.types) || !p.types.includes(cli)) continue;
    const models = Array.isArray(p.models) ? p.models : [];
    if (models.includes(model)) return { id: p.id, model };
  }
  return null;
}

function normalizeProvider(provider, cli, model) {
  if (provider === null || provider === '') return null;
  if (typeof provider === 'string') {
    return cleanInstanceProvider({ id: provider, ...(model ? { model } : {}) }, cli);
  }
  if (provider && typeof provider === 'object') {
    return cleanInstanceProvider(provider, cli);
  }
  return inferProviderForModel(cli, model);
}

function pickDefaultCli() {
  const installed = new Set(cliAvailability().filter((c) => c.installed).map((c) => c.type));
  for (const t of DEFAULT_CLI_ORDER) {
    if (installed.has(t)) return t;
  }
  const avail = Object.keys(AGENTS);
  for (const t of DEFAULT_CLI_ORDER) {
    if (avail.includes(t)) return t;
  }
  if (avail.length) return avail[0];
  throw new Error('no native CLI driver available');
}

function registerThread(ws, th) {
  const key = keyOf(ws.id, th.id);
  if (pool.has(key)) return pool.get(key);
  const cwd = resolve(ws.root, th.dir || '.');
  const agent = buildInstance({
    id: key,
    type: th.type,
    cwd,
    project: ws.id,
    shortId: th.id,
    role: th.role ?? null,
    model: th.model ?? null,
    effort: th.effort ?? null,
    sessionId: th.sessionId ?? null,
    provider: () => th.provider ?? null,
    systemPrompt: () => executorRulesFor(th.role, { cwd }) || null,
    ephemeral: Boolean(th.ephemeral),
    onSession: (sid) => {
      th.sessionId = sid;
      touchThread(ws, th);
      persistWorkspace(ws);
    },
  });
  applyHooks(agent);
  pool.set(key, agent);
  return agent;
}

export function initThreads() {
  const loaded = loadWorkspacesFromDisk();
  for (const ws of loaded) {
    for (const th of ws.threads) {
      if (!AGENTS[th.type]) continue;
      registerThread(ws, th);
    }
  }
  return loaded;
}

export function resetThreadsForTest() {
  pool.clear();
  clearMemoryStore();
}

export function findThreadByKey(key) {
  const s = String(key ?? '');
  const idx = s.indexOf(SEP);
  if (idx < 0) return null;
  const wsId = s.slice(0, idx);
  const thId = s.slice(idx + SEP.length);
  const ws = getWorkspace(wsId);
  if (!ws) return null;
  const th = ws.threads.find((t) => t.id === thId);
  if (!th) return null;
  return { ws, th, key: keyOf(ws.id, th.id), agent: pool.get(keyOf(ws.id, th.id)) ?? null };
}

export function findThread({ key, cwd, topic }) {
  if (key) return findThreadByKey(key);
  if (!cwd) return null;
  const root = canonicalDir(cwd);
  const ws = findWorkspaceByRoot(root) ?? getWorkspace(workspaceIdOf(root));
  if (!ws || !topic) return null;
  const trimmed = String(topic).trim();
  const th = ws.threads.find((t) => t.topic === trimmed || t.id === trimmed);
  if (!th) return null;
  const k = keyOf(ws.id, th.id);
  return { ws, th, key: k, agent: pool.get(k) ?? null };
}

function viewThread(ws, th, liveByKey) {
  const key = keyOf(ws.id, th.id);
  const live = liveByKey.get(key) ?? null;
  return {
    key,
    id: th.id,
    workspaceId: ws.id,
    workspaceRoot: ws.root,
    workspaceLabel: ws.label,
    topic: th.topic ?? null,
    ephemeral: Boolean(th.ephemeral),
    type: th.type,
    dir: th.dir || '.',
    cwd: resolve(ws.root, th.dir || '.'),
    role: th.role ?? null,
    model: live?.model ?? th.model ?? null,
    preferModel: th.model ?? null,
    effort: th.effort ?? null,
    provider: th.provider ?? null,
    sessionId: live?.sessionId ?? th.sessionId ?? null,
    createdAt: th.createdAt,
    lastActiveAt: th.lastActiveAt,
    alive: live?.alive ?? false,
    busy: live?.busy ?? false,
    activity: live?.activity ?? null,
    waiting: live?.waiting ?? 0,
    waitingJobs: live?.waitingJobs ?? [],
    unstable: live?.unstable ?? false,
    lastError: live?.lastError ?? null,
    interrupted: live?.interrupted ?? null,
    context: live?.context ?? null,
  };
}

export function listWorkspaces({ cwd = null } = {}) {
  const liveRows = withInterrupted(listInstances());
  const liveByKey = new Map(liveRows.map((r) => [r.id, r]));
  let targetRoot = null;
  if (cwd) {
    try {
      targetRoot = canonicalDir(cwd);
    } catch {
      targetRoot = resolve(cwd);
    }
  }
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  return allWorkspaces()
    .filter((ws) => (!targetRoot ? true : norm(ws.root) === norm(targetRoot)))
    .map((ws) => ({
      id: ws.id,
      root: ws.root,
      label: ws.label,
      updatedAt: ws.updatedAt,
      threads: ws.threads
        .map((th) => viewThread(ws, th, liveByKey))
        .sort((a, b) => Number(b.busy) - Number(a.busy) || String(b.lastActiveAt ?? '').localeCompare(String(a.lastActiveAt ?? ''))),
    }))
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
}

export function listThreads({ cwd = null, onlyBusy = false } = {}) {
  const all = listWorkspaces({ cwd }).flatMap((w) => w.threads);
  return onlyBusy ? all.filter((t) => t.busy || t.waiting > 0) : all;
}

export function getThreadView(key) {
  const found = findThreadByKey(key);
  if (!found) throw new Error(`unknown thread "${key}"`);
  const liveRows = withInterrupted(listInstances());
  const liveByKey = new Map(liveRows.map((r) => [r.id, r]));
  return viewThread(found.ws, found.th, liveByKey);
}

export function resolveThread({ cwd, topic = null, cli = null, role = null, model = null, effort = null, provider = undefined, dir = '.', allowMutateExisting = true } = {}) {
  return withResolveLock(async () => {
    const root = canonicalDir(cwd);
    const relDir = relativeInside(root, dir);
    const targetCwd = resolveInside(root, relDir);
    const wsId = workspaceIdOf(root);
    const ws = findWorkspaceByRoot(root) ?? upsertWorkspace({ id: wsId, root });

    const roleDef = role ? getRole(role, { cwd: targetCwd }) : null;
    if (role && !roleDef) throw new Error(`unknown role "${role}"`);

    const cleanTopic = topic !== null && topic !== undefined ? String(topic).trim() : '';
    const now = new Date().toISOString();

    if (cleanTopic) {
      const existing = ws.threads.find((t) => t.topic === cleanTopic || t.id === cleanTopic);
      if (existing) {
        const key = keyOf(ws.id, existing.id);
        const requestedCli = cli || null;
        const targetCli = requestedCli || existing.type;
        const nextEffort = effort !== null && effort !== undefined ? cleanEffort(effort) : undefined;
        let providerChanged = false;
        if (provider !== undefined) {
          const previewProv = normalizeProvider(provider, targetCli, model ?? existing.model);
          providerChanged = JSON.stringify(existing.provider ?? null) !== JSON.stringify(previewProv ?? null);
        }
        const wantsMutation =
          Boolean(requestedCli && requestedCli !== existing.type) ||
          (role !== null && role !== undefined && (role || null) !== existing.role) ||
          (model !== null && model !== undefined && (model || null) !== existing.model) ||
          (nextEffort !== undefined && nextEffort !== existing.effort) ||
          providerChanged;
        if (wantsMutation && !allowMutateExisting) {
          throw new Error(`managed child agent is not allowed to mutate existing thread "${cleanTopic}"`);
        }
        if (wantsMutation) {
          await updateThread(key, {
            ...(requestedCli && requestedCli !== existing.type ? { type: requestedCli } : {}),
            ...(role !== null && role !== undefined ? { role } : {}),
            ...(model !== null && model !== undefined ? { model } : {}),
            ...(effort !== null && effort !== undefined ? { effort } : {}),
            ...(provider !== undefined ? { provider } : {}),
          });
        }
        touchThread(ws, existing, now);
        persistWorkspace(ws);
        return { key, created: false, thread: getThreadView(key) };
      }

      const chosenCli = cli || (roleDef?.type && AGENTS[roleDef.type] ? roleDef.type : null) || pickDefaultCli();
      if (!AGENTS[chosenCli]) throw new Error(`unknown CLI "${chosenCli}"; available: ${Object.keys(AGENTS).join(', ')}`);
      const chosenModel = model || roleDef?.model || null;
      const chosenProvider = normalizeProvider(provider, chosenCli, chosenModel);
      const baseId = threadIdForTopic(cleanTopic);
      let id = baseId;
      let n = 2;
      while (ws.threads.some((t) => t.id === id)) {
        id = `${baseId}-${n}`;
        n += 1;
      }
      checkId('thread', id);
      const th = {
        id,
        topic: cleanTopic,
        ephemeral: false,
        type: chosenCli,
        dir: relDir,
        role: roleDef?.id ?? null,
        model: chosenModel,
        effort: cleanEffort(effort),
        provider: chosenProvider,
        sessionId: null,
        createdAt: now,
        lastActiveAt: now,
      };
      ws.threads.unshift(th);
      ws.updatedAt = now;
      registerThread(ws, th);
      persistWorkspace(ws);
      const key = keyOf(ws.id, th.id);
      return { key, created: true, thread: getThreadView(key) };
    }

    const chosenCli = cli || (roleDef?.type && AGENTS[roleDef.type] ? roleDef.type : null) || pickDefaultCli();
    if (!AGENTS[chosenCli]) throw new Error(`unknown CLI "${chosenCli}"; available: ${Object.keys(AGENTS).join(', ')}`);
    const chosenModel = model || roleDef?.model || null;
    const chosenProvider = normalizeProvider(provider, chosenCli, chosenModel);
    const id = `run-${chosenCli}-${randomBytes(3).toString('hex')}`;
    const th = {
      id,
      topic: null,
      ephemeral: true,
      type: chosenCli,
      dir: relDir,
      role: roleDef?.id ?? null,
      model: chosenModel,
      effort: cleanEffort(effort),
      provider: chosenProvider,
      sessionId: null,
      createdAt: now,
      lastActiveAt: now,
    };
    ws.threads.unshift(th);
    ws.updatedAt = now;
    registerThread(ws, th);
    persistWorkspace(ws);
    const key = keyOf(ws.id, th.id);
    return { key, created: true, thread: getThreadView(key) };
  });
}

export async function updateThread(key, { type, role, model, effort, provider } = {}) {
  const found = findThreadByKey(key);
  if (!found) throw new Error(`unknown thread "${key}"`);
  const { ws, th } = found;
  let agent = found.agent ?? registerThread(ws, th);
  const retype = type !== undefined && type !== th.type;

  if (retype) {
    if (!AGENTS[type]) throw new Error(`unknown CLI "${type}"; available: ${Object.keys(AGENTS).join(', ')}`);
    if (agent.inUse) throw new Error(`thread "${key}" is currently running; cancel it first or use a new topic`);
    // Only pre-validate an explicitly supplied provider; an inherited provider is gracefully cleared below if incompatible.
    if (provider !== undefined && provider) normalizeProvider(provider, type, model ?? null);
    await agent.shutdown({ clearQueue: true });
    pool.delete(key);
    th.type = type;
    th.sessionId = null;
    if (model === undefined) th.model = null;
    if (effort === undefined) th.effort = null;
    if (provider === undefined && th.provider) {
      try {
        th.provider = normalizeProvider(th.provider, type, th.model);
      } catch {
        th.provider = null;
      }
    }
    agent = registerThread(ws, th);
  }

  if (role !== undefined) {
    if (role && !getRole(role, { cwd: resolve(ws.root, th.dir || '.') })) {
      throw new Error(`unknown role "${role}"`);
    }
    th.role = role || null;
    agent.role = th.role;
  }

  if (model !== undefined) {
    th.model = model ? String(model).slice(0, 200) : null;
    agent.preferModel = th.model;
  }

  if (effort !== undefined) {
    const nextEffort = cleanEffort(effort);
    if (nextEffort !== th.effort) {
      th.effort = nextEffort;
      await agent.chooseEffort(th.effort);
    }
  }

  if (provider !== undefined) {
    const nextProv = normalizeProvider(provider, th.type, th.model);
    const changed = JSON.stringify(th.provider ?? null) !== JSON.stringify(nextProv ?? null);
    th.provider = nextProv;
    if (changed && agent.child && !agent.inUse) {
      await agent.shutdown({ clearQueue: false });
    }
  }

  touchThread(ws, th);
  persistWorkspace(ws);
  return getThreadView(key);
}

export function touchThreadByKey(key) {
  const found = findThreadByKey(key);
  if (!found) return null;
  touchThread(found.ws, found.th);
  persistWorkspace(found.ws);
  return found.th;
}

export async function removeThread(key) {
  const found = findThreadByKey(key);
  if (!found) throw new Error(`unknown thread "${key}"`);
  const { ws, th, agent } = found;
  if (agent) {
    await agent.shutdown({ clearQueue: true }).catch(() => {});
    pool.delete(key);
  }
  ws.threads = ws.threads.filter((t) => t.id !== th.id);
  if (ws.threads.length === 0) {
    deleteWorkspace(ws.id);
    forgetPoolWorkspace(ws.id);
    forgetRecordsWorkspace(ws.id);
  } else {
    ws.updatedAt = new Date().toISOString();
    persistWorkspace(ws);
  }
  return { removed: key };
}

export async function sweepIdle(idleMs, { ephemeralKeepMs = EPHEMERAL_KEEP_MS } = {}) {
  const now = Date.now();
  const stopped = [];
  for (const ws of allWorkspaces()) {
    const keep = [];
    let dropped = false;
    for (const th of ws.threads) {
      const key = keyOf(ws.id, th.id);
      const a = pool.get(key);
      if (a && a.child && !a.busy && now - a.lastActive > idleMs) {
        await a.shutdown().catch(() => {});
        stopped.push(key);
      }
      const last = a?.lastActive ?? Date.parse(th.lastActiveAt || th.createdAt || 0);
      if (th.ephemeral && (!a || (!a.busy && !a.child)) && now - last > ephemeralKeepMs) {
        if (a) pool.delete(key);
        dropped = true;
        continue;
      }
      keep.push(th);
    }
    ws.threads = keep;
    if (dropped) {
      if (ws.threads.length === 0) {
        deleteWorkspace(ws.id);
        forgetPoolWorkspace(ws.id);
        forgetRecordsWorkspace(ws.id);
      } else {
        persistWorkspace(ws);
      }
    }
  }
  return stopped;
}

export function workspaceRootOf(workspaceId) {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new Error(`unknown workspace "${workspaceId}"`);
  return ws.root;
}
