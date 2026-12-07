import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { instanceIdOf, workspacePath } from '../base/index.mjs';
import { AGENTS, cliAvailability, defaultModelFor } from '../env/index.mjs';
import { buildInstance, forgetProject as forgetPoolWorkspace, listInstances, pool, unmarkEphemeral } from '../pool/index.mjs';
import { executorRulesFor, getRole } from '../prompts/index.mjs';
import { cleanInstanceProvider, cleanupInstanceProvider, listProviders } from '../providers/index.mjs';
import { forgetProject as forgetRecordsWorkspace, forgetTranscriptsForInstance, withInterrupted } from '../records/index.mjs';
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

function cleanupThreadRuntimeDirs(key, type) {
  cleanupInstanceProvider(key);
  if (type) {
    try {
      rmSync(workspacePath(key, `${type}-sessions`, instanceIdOf(key)), { recursive: true, force: true });
    } catch {
    }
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
    unmarkEphemeral(k);
    forgetTranscriptsForInstance(k);
    cleanupThreadRuntimeDirs(k, t.type);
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

function inferProviderForModel(cli, model, preferProviderId = null) {
  if (!model) return null;
  const all = listProviders();
  if (preferProviderId) {
    const cur = all.find((p) => p.id === preferProviderId);
    if (cur && Array.isArray(cur.types) && cur.types.includes(cli) && Array.isArray(cur.models) && cur.models.includes(model)) {
      return { id: cur.id, model };
    }
  }
  for (const p of all) {
    if (!Array.isArray(p.types) || !p.types.includes(cli)) continue;
    const models = Array.isArray(p.models) ? p.models : [];
    if (models.includes(model)) return { id: p.id, model };
  }
  return null;
}

function normalizeProvider(provider, cli, model, existingProvider = null) {
  if (provider === null || provider === '') return null;
  if (typeof provider === 'string') {
    const keepModel = !model && existingProvider?.id === provider ? existingProvider.model : null;
    const chosenModel = model || keepModel || null;
    return cleanInstanceProvider({ id: provider, ...(chosenModel ? { model: chosenModel } : {}) }, cli);
  }
  if (provider && typeof provider === 'object') {
    const keepModel = !provider.model && !model && existingProvider?.id === provider.id ? existingProvider.model : null;
    const chosenModel = provider.model || model || keepModel || null;
    return cleanInstanceProvider({ ...provider, ...(chosenModel ? { model: chosenModel } : {}) }, cli);
  }
  return inferProviderForModel(cli, model, existingProvider?.id ?? null);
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
    model: th.provider ? null : (th.model ?? null),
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
    model: live?.model ?? th.provider?.model ?? th.model ?? null,
    preferModel: th.provider ? null : (th.model ?? null),
    effort: th.effort ?? null,
    activeEffort: live?.effort ?? th.effort ?? null,
    provider: th.provider ?? null,
    providerDetached: th.providerDetached ?? null,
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
        const explicitModel = model !== null && model !== undefined ? (model ? String(model).slice(0, 200) : null) : undefined;
        let providerChanged = false;
        if (provider !== undefined) {
          const previewProv = normalizeProvider(provider, targetCli, explicitModel ?? null, existing.provider ?? null);
          providerChanged = JSON.stringify(existing.provider ?? null) !== JSON.stringify(previewProv ?? null);
        }
        const modelChanged =
          explicitModel !== undefined &&
          (existing.provider ? provider === undefined && explicitModel !== existing.provider.model : explicitModel !== existing.model);
        const wantsMutation =
          Boolean(requestedCli && requestedCli !== existing.type) ||
          (role !== null && role !== undefined && (role || null) !== existing.role) ||
          modelChanged ||
          (nextEffort !== undefined && nextEffort !== existing.effort) ||
          providerChanged ||
          Boolean(existing.providerDetached && (provider !== undefined || Boolean(explicitModel)));
        if (wantsMutation && !allowMutateExisting) {
          throw new Error(`managed child agent is not allowed to mutate existing thread "${cleanTopic}"`);
        }
        if (wantsMutation) {
          await updateThreadUnlocked(key, {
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
      const effectiveModel = chosenProvider ? null : chosenModel;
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
        model: effectiveModel,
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
    const effectiveModel = chosenProvider ? null : chosenModel;
    const id = `run-${chosenCli}-${randomBytes(3).toString('hex')}`;
    const th = {
      id,
      topic: null,
      ephemeral: true,
      type: chosenCli,
      dir: relDir,
      role: roleDef?.id ?? null,
      model: effectiveModel,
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

async function updateThreadUnlocked(key, { type, role, model, effort, provider, native = false, allowMutate = true } = {}) {
  const found = findThreadByKey(key);
  if (!found) throw new Error(`unknown thread "${key}"`);
  const { ws, th } = found;
  let agent = found.agent ?? registerThread(ws, th);
  const typeChanged = type !== undefined && type !== th.type;

  // Validate all inputs before any state mutation or process shutdown.
  if (typeChanged && !AGENTS[type]) {
    throw new Error(`unknown CLI "${type}"; available: ${Object.keys(AGENTS).join(', ')}`);
  }
  const nextType = typeChanged ? type : th.type;
  const nextRole = role !== undefined ? (role || null) : th.role;
  if (role !== undefined && role && !getRole(role, { cwd: resolve(ws.root, th.dir || '.') })) {
    throw new Error(`unknown role "${role}"`);
  }
  const hasExplicitModel = model !== undefined;
  const explicitModel = hasExplicitModel ? (model ? String(model).slice(0, 200) : null) : undefined;
  const nextEffort = effort !== undefined ? cleanEffort(effort) : (typeChanged ? null : th.effort);

  const explicitNative = Boolean(native) || provider === null || provider === '';
  let nextProvider = th.provider ?? null;
  if (explicitNative) {
    nextProvider = null;
  } else if (provider !== undefined) {
    nextProvider = normalizeProvider(provider, nextType, explicitModel ?? null, th.provider ?? null);
  } else if (typeChanged && th.provider) {
    try {
      nextProvider = normalizeProvider(th.provider, nextType, explicitModel ?? null, th.provider ?? null);
    } catch {
      nextProvider = null;
    }
  } else if (hasExplicitModel && th.provider) {
    const inferred = explicitModel ? inferProviderForModel(nextType, explicitModel, th.provider.id) : null;
    if (inferred && inferred.id === th.provider.id) {
      nextProvider = inferred;
    } else if (explicitModel) {
      nextProvider = inferred;
    }
  } else if (hasExplicitModel && !th.provider && explicitModel) {
    const inferred = inferProviderForModel(nextType, explicitModel);
    if (inferred) nextProvider = inferred;
  }

  // Mutual exclusion on disk: third-party provider owns its model, so native model is cleared.
  const nextModel = nextProvider ? null : hasExplicitModel ? explicitModel : typeChanged ? null : th.model;

  const roleChanged = nextRole !== (th.role ?? null);
  const modelChanged = nextModel !== (th.model ?? null);
  const effortChanged = nextEffort !== (th.effort ?? null);
  const providerChanged = JSON.stringify(th.provider ?? null) !== JSON.stringify(nextProvider ?? null);
  const detachedCleared =
    Boolean(th.providerDetached) && (typeChanged || explicitNative || provider !== undefined || (hasExplicitModel && Boolean(explicitModel)));
  const anyChanged = typeChanged || roleChanged || modelChanged || effortChanged || providerChanged || detachedCleared;

  if (anyChanged && !allowMutate) {
    throw new Error(`managed child agent is not allowed to mutate existing thread "${key}"`);
  }

  if (anyChanged && agent && (agent.inUse || (agent.waitingJobs?.().length ?? 0) > 0)) {
    throw new Error(`thread "${key}" is busy; stop the current task or wait for it to finish before changing its configuration`);
  }

  if (typeChanged) {
    const prevType = th.type;
    await agent.shutdown({ clearQueue: true });
    forgetTranscriptsForInstance(key);
    cleanupThreadRuntimeDirs(key, prevType);
    pool.delete(key);
    th.type = nextType;
    th.sessionId = null;
    th.role = nextRole;
    th.model = nextModel;
    th.effort = nextEffort;
    th.provider = nextProvider;
    delete th.providerDetached;
    agent = registerThread(ws, th);
  } else if (anyChanged) {
    const prevHadProvider = Boolean(th.provider);
    th.role = nextRole;
    th.model = nextModel;
    th.effort = nextEffort;
    th.provider = nextProvider;
    if (detachedCleared) delete th.providerDetached;
    if (prevHadProvider && !nextProvider) cleanupInstanceProvider(key);
    agent.role = th.role;
    agent.preferModel = th.provider ? null : (th.model ?? defaultModelFor(th.type));
    agent.preferEffort = th.effort;
    if (roleChanged) agent.resetRulesChannel?.();
    if (agent.child) await agent.shutdown({ clearQueue: false });
  }

  touchThread(ws, th);
  persistWorkspace(ws);
  return getThreadView(key);
}

export async function updateThread(key, opts = {}) {
  return withResolveLock(() => updateThreadUnlocked(key, opts));
}

export function assertThreadConfigured(key) {
  const found = findThreadByKey(key);
  const det = found?.th?.providerDetached ?? null;
  if (!det) return;
  const label = found.th.topic || found.th.id;
  const why = det.reason === 'provider_unsupported' ? '不再支持当前 CLI 或协议端点' : '已移除';
  throw new Error(
    `工作线 "${label}" 原绑定的第三方渠道 "${det.providerId}" ${why}，请先重新选择供应商和模型（或运行 hbus thread update ${key} --native 切回自带登录）后再启用`,
  );
}

export async function detachThreadsForProvider(providerId, { types = null, reason = 'provider_removed' } = {}) {
  const typeSet = Array.isArray(types) && types.length ? new Set(types) : null;
  return withResolveLock(async () => {
    const matches = [];
    for (const ws of allWorkspaces()) {
      for (const th of ws.threads) {
        if (th.provider?.id !== providerId) continue;
        if (typeSet && !typeSet.has(th.type)) continue;
        const key = keyOf(ws.id, th.id);
        const agent = pool.get(key) ?? null;
        matches.push({ ws, th, key, agent });
      }
    }
    const busy = matches.filter((m) => m.agent && (m.agent.inUse || (m.agent.waitingJobs?.().length ?? 0) > 0));
    if (busy.length) {
      throw new Error(
        `provider "${providerId}" is currently running or queued on: ${busy.map((m) => m.key).join(', ')}; wait for those tasks to finish or stop them first`,
      );
    }
    const now = new Date().toISOString();
    const touchedWorkspaces = new Set();
    const detached = [];
    for (const { ws, th, key, agent } of matches) {
      if (agent?.child) await agent.shutdown({ clearQueue: false });
      cleanupInstanceProvider(key);
      const prev = th.provider;
      th.provider = null;
      th.model = null;
      th.providerDetached = { providerId: prev.id, model: prev.model ?? null, reason, at: now };
      if (agent) agent.preferModel = null;
      touchedWorkspaces.add(ws);
      detached.push({ key, workspaceId: ws.id, topic: th.topic ?? null, type: th.type, previousProvider: prev.id, previousModel: prev.model ?? null });
    }
    for (const ws of touchedWorkspaces) {
      ws.updatedAt = now;
      persistWorkspace(ws);
    }
    return { detached };
  });
}

export function touchThreadByKey(key) {
  const found = findThreadByKey(key);
  if (!found) return null;
  touchThread(found.ws, found.th);
  persistWorkspace(found.ws);
  return found.th;
}

export async function removeThread(key) {
  const removed = await withResolveLock(async () => {
    const found = findThreadByKey(key);
    if (!found) throw new Error(`unknown thread "${key}"`);
    const { ws, th, agent } = found;
    if (agent) pool.delete(key);
    ws.threads = ws.threads.filter((t) => t.id !== th.id);
    if (ws.threads.length > 0) {
      ws.updatedAt = new Date().toISOString();
      persistWorkspace(ws);
    }
    return { wsId: ws.id, type: th.type, agent };
  });
  // Stop any busy child and let run completion handlers close the journal before forgetting workspace state.
  if (removed.agent) {
    await removed.agent.shutdown({ clearQueue: true }).catch(() => {});
    await new Promise((r) => setImmediate(r));
  }
  await withResolveLock(async () => {
    unmarkEphemeral(key);
    forgetTranscriptsForInstance(key);
    cleanupThreadRuntimeDirs(key, removed.type);
    const ws = getWorkspace(removed.wsId);
    if (ws && ws.threads.length === 0) {
      deleteWorkspace(ws.id);
      forgetPoolWorkspace(ws.id);
      forgetRecordsWorkspace(ws.id);
    }
  });
  return { removed: key };
}

export async function sweepIdle(idleMs, { ephemeralKeepMs = EPHEMERAL_KEEP_MS } = {}) {
  const now = Date.now();
  const stopped = [];
  const toStop = [];

  for (const ws of allWorkspaces()) {
    for (const th of [...ws.threads]) {
      const key = keyOf(ws.id, th.id);
      const a = pool.get(key);
      if (a && a.child && !a.busy && !a.inUse && now - a.lastActive > idleMs) {
        toStop.push({ key, agent: a });
      }
    }
  }

  for (const { key, agent } of toStop) {
    if (!agent.child || agent.busy || agent.inUse || Date.now() - agent.lastActive <= idleMs) continue;
    await agent.shutdown().catch(() => {});
    stopped.push(key);
  }

  await withResolveLock(async () => {
    const sweepNow = Date.now();
    for (const ws of allWorkspaces()) {
      const expiredIds = new Set();
      for (const th of ws.threads) {
        if (!th.ephemeral) continue;
        const key = keyOf(ws.id, th.id);
        const a = pool.get(key);
        const last = a?.lastActive ?? Date.parse(th.lastActiveAt || th.createdAt || 0);
        if ((!a || (!a.busy && !a.inUse && !a.child)) && sweepNow - last > ephemeralKeepMs) {
          if (a) pool.delete(key);
          unmarkEphemeral(key);
          forgetTranscriptsForInstance(key);
          cleanupThreadRuntimeDirs(key, th.type);
          expiredIds.add(th.id);
        }
      }
      if (expiredIds.size > 0) {
        ws.threads = ws.threads.filter((t) => !expiredIds.has(t.id));
        if (ws.threads.length === 0) {
          deleteWorkspace(ws.id);
          forgetPoolWorkspace(ws.id);
          forgetRecordsWorkspace(ws.id);
        } else {
          persistWorkspace(ws);
        }
      }
    }
  });

  return stopped;
}

export function workspaceRootOf(workspaceId) {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new Error(`unknown workspace "${workspaceId}"`);
  return ws.root;
}
