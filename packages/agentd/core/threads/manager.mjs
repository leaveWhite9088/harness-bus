import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_CLI_ORDER } from '@harness-bus/catalog';
import { displayModelLabel, instanceIdOf, workspacePath } from '../base/index.mjs';
import { AGENTS, cliAvailability, defaultModelFor } from '../env/index.mjs';
import { buildInstance, forgetProject as forgetPoolWorkspace, listInstances, pool, unmarkEphemeral } from '../pool/index.mjs';
import { executorRulesFor, getRole } from '../prompts/index.mjs';
import { cleanInstanceProvider, cleanupInstanceProvider, listProviders } from '../providers/index.mjs';
import { appendAudit, forgetProject as forgetRecordsWorkspace, forgetTranscriptsForInstance, withInterrupted } from '../records/index.mjs';
import { deleteInternalRef } from './git.mjs';
import { pruneOrphanWorktrees, scanOrphanWorktrees } from './orphans.mjs';
import { canonicalDir, realAnchor, relativeInside, resolveInside, threadIdForTopic, workspaceIdOf } from './paths.mjs';
import { releasePortBlock, resetPortBlocksForTest } from './ports.mjs';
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
import {
  absorbRoom,
  compactDiffSummary,
  createInitialIsolation,
  decideIsolationMode,
  diffRoom,
  ensureRoomReady,
  hasActiveWorktree,
  hydrateRoomPorts,
  isWorktreeThread,
  isolationEnvFor,
  isolationRulesFor,
  probeRoomDrift,
  resolveWorkspaceIsolationSettings,
  teardownRoom,
  viewIsolation,
  worktreeWorkCwd,
} from './worktree.mjs';
import { hasWorkspaceIsolationConfig, readWorkspaceIsolationConfig, writeWorkspaceIsolationConfig } from './workspace-config.mjs';

function activeCwdOf(ws, th) {
  return isWorktreeThread(th) ? worktreeWorkCwd(th.isolation, th.dir) : resolve(ws.root, th.dir || '.');
}

let threadHooks = null;
export function setThreadHooks(hooks) {
  threadHooks = hooks ?? null;
  for (const agent of pool.values()) applyHooks(agent);
}

function applyHooks(agent) {
  if (!threadHooks || !agent) return;
  if (typeof threadHooks.onProgress === 'function') agent.setProgressSink?.((jobId, payload) => threadHooks.onProgress(agent, jobId, payload));
  for (const name of ['onRunStart', 'onExit', 'onForcedStop', 'onCompact']) {
    if (typeof threadHooks[name] === 'function') agent[name] = (info) => threadHooks[name](agent, info);
  }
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

function cleanupThreadState(key, type) {
  unmarkEphemeral(key);
  forgetTranscriptsForInstance(key);
  cleanupInstanceProvider(key);
  if (type) {
    try { rmSync(workspacePath(key, `${type}-sessions`, instanceIdOf(key)), { recursive: true, force: true }); } catch {}
  }
}

function pruneEmptyWorkspace(ws) {
  // Never wipe user's workspace isolation.json on thread eviction/removal; only explicit reset clears it.
  deleteWorkspace(ws.id);
  forgetPoolWorkspace(ws.id);
  forgetRecordsWorkspace(ws.id);
}

function releaseWorktreeResources(key, th) {
  releasePortBlock(key);
  lastDriftProbeAt.delete(key);
  if (isWorktreeThread(th) && th.isolation?.repoRoot && th.isolation?.baseRefName) {
    deleteInternalRef(th.isolation.repoRoot, th.isolation.baseRefName).catch(() => {});
  }
}

function persistWorkspace(ws) {
  const busyIds = new Set();
  for (const t of ws.threads) {
    const a = pool.get(keyOf(ws.id, t.id));
    if ((a && (a.busy || a.inUse || a.inflight > 0)) || hasActiveWorktree(t)) busyIds.add(t.id);
  }
  const { dropped } = saveWorkspace(ws, { busyIds });
  for (const t of dropped) {
    const k = keyOf(ws.id, t.id);
    const a = pool.get(k);
    if (a) {
      pool.delete(k);
      a.shutdown({ clearQueue: true, dispose: true }).catch(() => {});
    }
    releaseWorktreeResources(k, t);
    cleanupThreadState(k, t.type);
  }
}

let resolveChain = Promise.resolve();
function withResolveLock(fn) {
  const next = resolveChain.then(fn, fn);
  resolveChain = next.catch(() => {});
  return next;
}

const threadIsoLocks = new Map();
const activeTeardownSlots = new Set();
const lastDriftProbeAt = new Map();
const DRIFT_PROBE_INTERVAL_MS = 30 * 60 * 1000;

const normSlotCmp = (p) => {
  let s = resolve(String(p));
  try {
    s = realAnchor(s);
  } catch {
  }
  s = s.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};
function withThreadIsoLock(key, fn) {
  const k = String(key);
  const prev = threadIsoLocks.get(k) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => {
      if (threadIsoLocks.get(k) === tail) threadIsoLocks.delete(k);
    },
    () => {
      if (threadIsoLocks.get(k) === tail) threadIsoLocks.delete(k);
    },
  );
  threadIsoLocks.set(k, tail);
  return next;
}

export function worktreeWorkspaceRoot(th) {
  return isWorktreeThread(th) ? worktreeWorkCwd(th.isolation, '.') : null;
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
  if (typeof provider === 'string' || (provider && typeof provider === 'object')) {
    const spec = typeof provider === 'string' ? { id: provider } : provider;
    const keepModel = !spec.model && !model && existingProvider?.id === spec.id ? existingProvider.model : null;
    const chosenModel = spec.model || model || keepModel || null;
    return cleanInstanceProvider({ ...spec, ...(chosenModel ? { model: chosenModel } : {}) }, cli);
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
  hydrateRoomPorts(ws, th);
  const cwd = activeCwdOf(ws, th);
  const roleCwd = resolve(ws.root, th.dir || '.');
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
    extraEnv: () => isolationEnvFor(ws, th),
    systemPrompt: () => {
      const base = executorRulesFor(th.role, { cwd: roleCwd });
      const iso = isolationRulesFor(th);
      return [base, iso].filter(Boolean).join('\n\n---\n\n') || null;
    },
    ephemeral: Boolean(th.ephemeral),
    onSession: (sid) => {
      if (pool.get(key) !== agent) return;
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
  const mutated = new Set();
  // Two-pass port hydration: first claim persisted port blocks so older rooms without ports cannot displace them.
  for (const ws of loaded) {
    for (const th of ws.threads) {
      if (!AGENTS[th.type]) continue;
      if (hasActiveWorktree(th) && Number.isInteger(th.isolation?.ports?.start)) {
        if (hydrateRoomPorts(ws, th)) mutated.add(ws);
      }
    }
  }
  for (const ws of loaded) {
    for (const th of ws.threads) {
      if (!AGENTS[th.type]) continue;
      if (hasActiveWorktree(th) && !Number.isInteger(th.isolation?.ports?.start)) {
        if (hydrateRoomPorts(ws, th)) mutated.add(ws);
      }
      registerThread(ws, th);
    }
  }
  for (const ws of mutated) persistWorkspace(ws);
  return loaded;
}

export function resetThreadsForTest() {
  pool.clear();
  clearMemoryStore();
  resetPortBlocksForTest();
  activeTeardownSlots.clear();
  lastDriftProbeAt.clear();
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

export function findThreadsByTopicAcrossWorkspaces(topic) {
  const trimmed = String(topic ?? '').trim();
  if (!trimmed) return [];
  const matches = [];
  for (const ws of allWorkspaces()) {
    const th = ws.threads.find((t) => t.topic === trimmed || t.id === trimmed);
    if (th) matches.push({ ws, th, key: keyOf(ws.id, th.id) });
  }
  return matches;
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
    cwd: activeCwdOf(ws, th),
    isolation: viewIsolation(th.isolation),
    role: th.role ?? null,
    model: th.provider?.model || displayModelLabel(live?.model) || displayModelLabel(th.model) || null,
    preferModel: th.provider ? null : (th.model ?? null),
    effort: th.effort ?? null,
    activeEffort: cleanEffort(live?.effort) ?? th.effort ?? null,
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
  const norm = (p) => {
    let resolved = p;
    try {
      resolved = realAnchor(p);
    } catch {
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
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

export function resolveThread({
  cwd,
  topic = null,
  cli = null,
  role = null,
  model = null,
  effort = null,
  provider = undefined,
  dir = '.',
  isolate = null,
  baseRef = null,
  allowMutateExisting = true,
} = {}) {
  return withResolveLock(async () => {
    const root = canonicalDir(cwd);
    const relDir = relativeInside(root, dir);
    const targetCwd = resolveInside(root, relDir);
    const wsId = workspaceIdOf(root);

    const roleDef = role ? getRole(role, { cwd: targetCwd }) : null;
    if (role && !roleDef) throw new Error(`unknown role "${role}"`);

    const cleanTopic = topic !== null && topic !== undefined ? String(topic).trim() : '';
    const existingWs = findWorkspaceByRoot(root);
    const now = new Date().toISOString();

    if (cleanTopic && existingWs) {
      const existing = existingWs.threads.find((t) => t.topic === cleanTopic || t.id === cleanTopic);
      if (existing) {
        const existingIso = isWorktreeThread(existing);
        if (isolate === true && !existingIso) {
          throw new Error(`会话 "${cleanTopic}" 已绑定直通模式，不支持中途热切换为隔离模式；请新建独立主题会话。`);
        }
        if (isolate === false && existingIso) {
          throw new Error(`会话 "${cleanTopic}" 已绑定隔离工作树模式，不支持中途热切换为直通模式；请新建独立主题会话。`);
        }
        if (baseRef && !existingIso) {
          throw new Error(`会话 "${cleanTopic}" 不是隔离模式，不支持指定隔离基线 "${baseRef}"。`);
        }
        const key = keyOf(existingWs.id, existing.id);
        await updateThreadUnlocked(key, {
          ...(cli && cli !== existing.type ? { type: cli } : {}),
          ...(role !== null && role !== undefined ? { role } : {}),
          ...(model !== null && model !== undefined ? { model } : {}),
          ...(effort !== null && effort !== undefined ? { effort } : {}),
          ...(provider !== undefined ? { provider } : {}),
          allowMutate: allowMutateExisting,
          mutateLabel: cleanTopic,
        });
        return { key, created: false, thread: getThreadView(key) };
      }
    }

    const chosenCli = cli || (roleDef?.type && AGENTS[roleDef.type] ? roleDef.type : null) || pickDefaultCli();
    if (!AGENTS[chosenCli]) throw new Error(`unknown CLI "${chosenCli}"; available: ${Object.keys(AGENTS).join(', ')}`);
    const chosenModel = model || roleDef?.model || null;
    const chosenProvider = normalizeProvider(provider, chosenCli, chosenModel);
    const effectiveModel = chosenProvider ? null : chosenModel;
    const isoDecision = await decideIsolationMode({
      isolate,
      baseRef,
      role: roleDef?.id ?? null,
      cwd: targetCwd,
    });

    const ws = existingWs ?? upsertWorkspace({ id: wsId, root });
    let id;
    if (cleanTopic) {
      const baseId = threadIdForTopic(cleanTopic);
      id = baseId;
      for (let n = 2; ws.threads.some((t) => t.id === id); n += 1) id = `${baseId}-${n}`;
      checkId('thread', id);
    } else {
      id = `run-${chosenCli}-${randomBytes(3).toString('hex')}`;
    }
    const th = {
      id,
      topic: cleanTopic || null,
      ephemeral: !cleanTopic,
      type: chosenCli,
      dir: relDir,
      role: roleDef?.id ?? null,
      model: effectiveModel,
      effort: cleanEffort(effort),
      provider: chosenProvider,
      ...(isoDecision.mode === 'worktree'
        ? {
            isolation: createInitialIsolation({
              wsId: ws.id,
              wsRoot: root,
              threadId: id,
              repo: isoDecision.repo,
              baseRef: isoDecision.baseRef,
            }),
          }
        : {}),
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

async function updateThreadUnlocked(key, { type, role, model, effort, provider, native = false, allowMutate = true, mutateLabel = key } = {}) {
  const found = findThreadByKey(key);
  if (!found) throw new Error(`unknown thread "${key}"`);
  const { ws, th } = found;
  let agent = found.agent ?? registerThread(ws, th);
  const typeChanged = type !== undefined && type !== th.type;

  // Validate managed-agent mutation denial before CLI/role lookup so invalid mutation attempts still hit security audit.
  if (!allowMutate && (typeChanged || (role !== undefined && (role || null) !== (th.role ?? null)))) {
    throw new Error(`managed child agent is not allowed to mutate existing thread "${mutateLabel}"`);
  }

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
    if (explicitModel === th.provider.model) {
      nextProvider = th.provider;
    } else {
      const inferred = explicitModel ? inferProviderForModel(nextType, explicitModel, th.provider.id) : null;
      if (inferred && inferred.id === th.provider.id) nextProvider = inferred;
      else if (explicitModel) nextProvider = inferred;
    }
  } else if (hasExplicitModel && !th.provider && explicitModel) {
    if (typeChanged || th.providerDetached || explicitModel !== th.model) {
      const inferred = inferProviderForModel(nextType, explicitModel);
      if (inferred) nextProvider = inferred;
    }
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
    throw new Error(`managed child agent is not allowed to mutate existing thread "${mutateLabel}"`);
  }

  if (anyChanged && agent && (agent.inUse || (agent.waitingJobs?.().length ?? 0) > 0)) {
    throw new Error(`thread "${key}" is busy; stop the current task or wait for it to finish before changing its configuration`);
  }

  if (typeChanged || anyChanged) {
    const prevType = th.type;
    const prevHadProvider = Boolean(th.provider);
    if (typeChanged) {
      pool.delete(key);
      await agent.shutdown({ clearQueue: true, dispose: true });
      forgetTranscriptsForInstance(key);
      cleanupInstanceProvider(key);
      if (prevType) {
        try { rmSync(workspacePath(key, `${prevType}-sessions`, instanceIdOf(key)), { recursive: true, force: true }); } catch {}
      }
      th.type = nextType;
      th.sessionId = null;
      delete th.providerDetached;
    }
    th.role = nextRole;
    th.model = nextModel;
    th.effort = nextEffort;
    th.provider = nextProvider;
    if (typeChanged) {
      agent = registerThread(ws, th);
    } else {
      if (detachedCleared) delete th.providerDetached;
      if (prevHadProvider && !nextProvider) cleanupInstanceProvider(key);
      agent.role = th.role;
      agent.preferModel = th.provider ? null : (th.model ?? defaultModelFor(th.type));
      agent.preferEffort = th.effort;
      if (roleChanged) agent.resetRulesChannel?.();
      if (agent.child) await agent.shutdown({ clearQueue: false });
    }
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
    `会话 "${label}" 原绑定的第三方渠道 "${det.providerId}" ${why}，请先重新选择供应商和模型（或运行 hbus thread update ${key} --native 切回自带登录）后再启用`,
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

async function prepareThreadExecutionUnlocked(key, { baseRef = null, reset = false } = {}) {
  const found = findThreadByKey(key);
  if (!found) throw new Error(`unknown thread "${key}"`);
  const { ws, th, agent } = found;
  if (!isWorktreeThread(th)) {
    return { isolated: false, rebuilt: false, created: false, cwd: resolve(ws.root, th.dir || '.'), isolation: null };
  }
  const cleanBase = baseRef != null && String(baseRef).trim() ? String(baseRef).trim() : null;
  const busy = Boolean(agent && (agent.busy || agent.inUse || agent.waitingJobs().length > 0));
  if (busy && cleanBase && cleanBase !== (th.isolation.baseRef ?? null)) {
    throw new Error(`会话 "${th.topic || th.id}" 正在运行或有排队任务，不能中途切换隔离基线`);
  }
  if (reset && hasActiveWorktree(th)) {
    if (busy) {
      throw new Error(`会话 "${th.topic || th.id}" 正在运行或有排队任务，不能重置隔离会话`);
    }
    const diff = await diffRoom(ws, th, { includePatch: false });
    if (diff.hasChanges) {
      throw new Error(
        `当前隔离房间仍有未收编的净改动（${diff.changedFiles} 个文件），请先收编（hbus thread absorb）或放弃（hbus thread discard）后再重置会话`,
      );
    }
    await teardownRoom(ws, th, {
      stopAgent: () => (agent ? agent.shutdown({ clearQueue: false }).catch(() => {}) : Promise.resolve()),
      persist: () => persistWorkspace(ws),
    });
  }
  const res = await ensureRoomReady(ws, th, {
    baseRef: cleanBase,
    stopAgent: () => (agent ? agent.shutdown({ clearQueue: false }).catch(() => {}) : Promise.resolve()),
    persist: () => persistWorkspace(ws),
  });
  return { isolated: true, ...res };
}

export function prepareThreadExecution(key, opts = {}) {
  return withThreadIsoLock(key, () => prepareThreadExecutionUnlocked(key, opts));
}

export function runWithPreparedThread(key, opts, startFn) {
  return withThreadIsoLock(key, async () => {
    const prep = await prepareThreadExecutionUnlocked(key, opts);
    const out = await startFn(prep);
    return { prep, out };
  });
}

export function finishThreadIsolationTurn(key, { ok = true, cancelled = false, error = null, neverStarted = false } = {}) {
  if (neverStarted || error?.neverStarted) return Promise.resolve(null);
  return withThreadIsoLock(key, async () => {
    const found = findThreadByKey(key);
    if (!found) return null;
    const { ws, th, agent } = found;
    if (!isWorktreeThread(th) || !hasActiveWorktree(th)) return null;
    if (agent && (agent.busy || agent.inUse || agent.waitingJobs().length > 0)) {
      return null;
    }
    const diff = await diffRoom(ws, th, { includePatch: false, persist: () => persistWorkspace(ws) });
    const summary = compactDiffSummary(diff);
    if ((!ok || cancelled || Boolean(error)) && !diff.hasChanges) {
      await teardownRoom(ws, th, {
        stopAgent: () => (agent ? agent.shutdown({ clearQueue: false }).catch(() => {}) : Promise.resolve()),
        persist: () => persistWorkspace(ws),
      });
      return {
        mode: 'worktree',
        state: 'removed',
        autoCleaned: true,
        reason: 'empty_failure',
        diff: summary,
      };
    }
    th.isolation.state = 'pending_review';
    th.isolation.lastDiff = summary;
    touchThread(ws, th);
    persistWorkspace(ws);
    const depNotice =
      summary.dependencyManifests.length > 0
        ? `检测到依赖清单变动（${summary.dependencyManifests.join(', ')}），收编后请在主目录按需同步依赖。`
        : null;
    return {
      mode: 'worktree',
      state: 'pending_review',
      autoCleaned: false,
      repoRoot: th.isolation.repoRoot,
      workspaceRoot: ws.root,
      slotPath: th.isolation.slotPath,
      baseCommit: th.isolation.baseCommit,
      diff: summary,
      ...(depNotice ? { dependencyNotice: depNotice } : {}),
    };
  });
}

export function resetThreadContextLazy(key) {
  return withThreadIsoLock(key, async () => {
    const found = findThreadByKey(key);
    if (!found) throw new Error(`unknown thread "${key}"`);
    const { ws, th, agent } = found;
    if (agent && (agent.busy || agent.inUse || agent.waitingJobs().length > 0)) {
      throw new Error(`cannot reset context while thread "${key}" is busy; stop the current task or wait for it to finish`);
    }
    if (isWorktreeThread(th) && (hasActiveWorktree(th) || th.isolation?.baseCommit || th.isolation?.ports || th.isolation?.baseRefName)) {
      if (hasActiveWorktree(th)) {
        const diff = await diffRoom(ws, th, { includePatch: false });
        if (diff.hasChanges) {
          throw new Error(
            `当前隔离房间仍有未收编的净改动（${diff.changedFiles} 个文件），请先收编（hbus thread absorb）或放弃（hbus thread discard）后再重置会话`,
          );
        }
      }
      await teardownRoom(ws, th, {
        stopAgent: () => (agent ? agent.shutdown({ clearQueue: false }).catch(() => {}) : Promise.resolve()),
        persist: () => persistWorkspace(ws),
      });
    } else if (agent?.child) {
      await agent.shutdown({ clearQueue: false }).catch(() => {});
    }
    th.sessionId = null;
    if (agent) {
      agent.sessionId = null;
      agent.preferSession = null;
      if (agent.tracker) agent.tracker.lastUsage = null;
    }
    touchThread(ws, th);
    persistWorkspace(ws);
    return {
      thread: key,
      workspaceId: ws.id,
      sessionId: null,
      cwd: resolve(ws.root, th.dir || '.'),
    };
  });
}

export async function diffThreadWorktree(key, { maxDiffChars = 8_000, includePatch = true } = {}) {
  const found = findThreadByKey(key);
  if (!found) throw new Error(`unknown thread "${key}"`);
  const { ws, th } = found;
  const diff = await diffRoom(ws, th, { maxDiffChars, includePatch, persist: () => persistWorkspace(ws) });
  const depNotice =
    diff.dependencyManifests?.length > 0
      ? `涉及依赖清单变动（${diff.dependencyManifests.join(', ')}），收编后请在主目录按需同步依赖。`
      : null;
  return {
    thread: key,
    topic: th.topic ?? null,
    workspaceRoot: ws.root,
    ...diff,
    ...(depNotice ? { dependencyNotice: depNotice } : {}),
  };
}

export function absorbThreadWorktree(key, { beforeWriteHook = null } = {}) {
  return withThreadIsoLock(key, async () => {
    const found = findThreadByKey(key);
    if (!found) throw new Error(`unknown thread "${key}"`);
    const { ws, th, agent } = found;
    if (agent && (agent.busy || agent.inUse || agent.waitingJobs().length > 0)) {
      throw new Error(`会话 "${th.topic || th.id}" 正在运行或有排队任务，无法收编隔离房间`);
    }
    const res = await absorbRoom(ws, th, {
      stopAgent: () => (agent ? agent.shutdown({ clearQueue: false }).catch(() => {}) : Promise.resolve()),
      persist: () => persistWorkspace(ws),
      onTouch: () => touchThread(ws, th),
      beforeWriteHook,
    });
    return { thread: key, topic: th.topic ?? null, workspaceRoot: ws.root, ...res };
  });
}

export function discardThreadWorktree(key, { force = false } = {}) {
  return withThreadIsoLock(key, async () => {
    const found = findThreadByKey(key);
    if (!found) throw new Error(`unknown thread "${key}"`);
    const { ws, th, agent } = found;
    if (!isWorktreeThread(th)) {
      throw new Error(`会话 "${th.topic || th.id}" 不是隔离工作树模式`);
    }
    if (!force && agent && (agent.busy || agent.inUse || agent.waitingJobs().length > 0)) {
      throw new Error(`会话 "${th.topic || th.id}" 正在运行或有排队任务，无法放弃隔离房间（如需强停请传 --force）`);
    }
    const res = await teardownRoom(ws, th, {
      stopAgent: () => (agent ? agent.shutdown({ clearQueue: Boolean(force) }).catch(() => {}) : Promise.resolve()),
      persist: () => persistWorkspace(ws),
    });
    return { ok: true, thread: key, topic: th.topic ?? null, discarded: true, ...res };
  });
}

export async function removeThread(key) {
  let slotNorm = null;
  const removed = await withResolveLock(async () => {
    const found = findThreadByKey(key);
    if (!found) throw new Error(`unknown thread "${key}"`);
    const { ws, th, agent } = found;
    if (isWorktreeThread(th) && th.isolation?.slotPath) {
      slotNorm = normSlotCmp(th.isolation.slotPath);
      activeTeardownSlots.add(slotNorm);
    }
    if (agent) pool.delete(key);
    ws.threads = ws.threads.filter((t) => t.id !== th.id);
    if (ws.threads.length > 0) {
      ws.updatedAt = new Date().toISOString();
      persistWorkspace(ws);
    }
    return { ws, wsId: ws.id, th, type: th.type, agent };
  });
  try {
    // Stop any busy child and let run completion handlers close the journal before forgetting workspace state.
    if (removed.agent) {
      await removed.agent.shutdown({ clearQueue: true, dispose: true }).catch(() => {});
      await new Promise((r) => setImmediate(r));
    }
    if (isWorktreeThread(removed.th)) {
      await withThreadIsoLock(key, () =>
        teardownRoom(removed.ws, removed.th, { removeMetadata: true, persist: () => {} }).catch(() => {}),
      );
    }
    releaseWorktreeResources(key, removed.th);
    await withResolveLock(async () => {
      cleanupThreadState(key, removed.type);
      const ws = getWorkspace(removed.wsId);
      if (ws && ws.threads.length === 0) pruneEmptyWorkspace(ws);
    });
  } finally {
    if (slotNorm) activeTeardownSlots.delete(slotNorm);
  }
  return { removed: key };
}

function findAncestorGitRootSync(startDir) {
  let cur = startDir;
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(join(cur, '.git'))) {
      try {
        return canonicalDir(cur);
      } catch {
        return cur;
      }
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

export function getWorkspaceIsolationConfig({ cwd }) {
  if (!cwd) throw new Error('cwd is required');
  const root = canonicalDir(cwd);
  const ws = findWorkspaceByRoot(root);
  const wsId = ws?.id ?? workspaceIdOf(root);
  if (!hasWorkspaceIsolationConfig(wsId)) {
    const repoRoot = findAncestorGitRootSync(root);
    const sameRoot =
      repoRoot && (process.platform === 'win32' ? repoRoot.toLowerCase() === root.toLowerCase() : repoRoot === root);
    if (repoRoot && !sameRoot) {
      const repoWs = findWorkspaceByRoot(repoRoot);
      const repoWsId = repoWs?.id ?? workspaceIdOf(repoRoot);
      if (hasWorkspaceIsolationConfig(repoWsId)) {
        return {
          workspaceId: wsId,
          workspaceRoot: root,
          inheritedFrom: { workspaceId: repoWsId, workspaceRoot: repoRoot },
          config: readWorkspaceIsolationConfig(repoWsId),
        };
      }
    }
  }
  return {
    workspaceId: wsId,
    workspaceRoot: root,
    inheritedFrom: null,
    config: readWorkspaceIsolationConfig(wsId),
  };
}

export function setWorkspaceIsolationConfig({ cwd, symlinkDirs, setup, cleanup, hookTimeoutSec, cooldownHours, ttlDays, reset = false }) {
  if (!cwd) throw new Error('cwd is required');
  const root = canonicalDir(cwd);
  const ws = findWorkspaceByRoot(root);
  const wsId = ws?.id ?? workspaceIdOf(root);
  const isReset = Boolean(reset);
  const config = writeWorkspaceIsolationConfig(
    wsId,
    {
      ...(symlinkDirs !== undefined ? { symlinkDirs } : {}),
      ...(setup !== undefined ? { setup } : {}),
      ...(cleanup !== undefined ? { cleanup } : {}),
      ...(hookTimeoutSec !== undefined ? { hookTimeoutSec } : {}),
      ...(cooldownHours !== undefined ? { cooldownHours } : {}),
      ...(ttlDays !== undefined ? { ttlDays } : {}),
    },
    { reset: isReset },
  );
  if (isReset) {
    return {
      ...getWorkspaceIsolationConfig({ cwd: root }),
      reset: true,
    };
  }
  return {
    workspaceId: wsId,
    workspaceRoot: root,
    inheritedFrom: null,
    reset: false,
    config,
  };
}

function isSlotCurrentlyRegistered(slotPath) {
  const target = normSlotCmp(slotPath);
  if (activeTeardownSlots.has(target)) return true;
  for (const ws of allWorkspaces()) {
    for (const th of ws.threads) {
      const key = keyOf(ws.id, th.id);
      if (
        isWorktreeThread(th) &&
        th.isolation?.slotPath &&
        (th.isolation.baseCommit || threadIsoLocks.has(key)) &&
        normSlotCmp(th.isolation.slotPath) === target
      ) {
        return true;
      }
    }
  }
  return false;
}

export async function inspectOrphanWorktrees({ prune = false } = {}) {
  if (!prune) {
    return scanOrphanWorktrees({ isSlotRegistered: isSlotCurrentlyRegistered });
  }
  return pruneOrphanWorktrees({ isSlotRegistered: isSlotCurrentlyRegistered, dryRun: false });
}

export async function sweepIdle(idleMs, { ephemeralKeepMs = EPHEMERAL_KEEP_MS, now = Date.now() } = {}) {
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
    if (!agent.child || agent.busy || agent.inUse || now - agent.lastActive <= idleMs) continue;
    await agent.shutdown().catch(() => {});
    stopped.push(key);
  }

  // Phase C: Abandoned isolated room auto-lifecycle (cooldown + read-only drift conflict OR hard TTL fallback).
  const isoCandidateKeys = [];
  for (const ws of allWorkspaces()) {
    for (const th of [...ws.threads]) {
      if (!hasActiveWorktree(th)) continue;
      const key = keyOf(ws.id, th.id);
      const a = pool.get(key);
      if (a && (a.busy || a.inUse || a.child || a.waitingJobs().length > 0)) continue;
      const { cfg: wsCfg } = resolveWorkspaceIsolationSettings(ws, th.isolation);
      const cooldownMs = wsCfg.cooldownHours * 3600 * 1000;
      const ttlMs = wsCfg.ttlDays * 24 * 3600 * 1000;
      const last = Math.max(
        Date.parse(th.lastActiveAt || 0) || 0,
        Date.parse(th.isolation?.createdAt || 0) || 0,
      );
      const ageMs = now - last;
      if (ageMs >= cooldownMs || ageMs >= ttlMs) {
        isoCandidateKeys.push(key);
      }
    }
  }

  for (const key of isoCandidateKeys) {
    await withThreadIsoLock(key, async () => {
      // Re-verify live membership, activity, and fresh timestamps strictly inside lock to prevent TOCTOU.
      const found = findThreadByKey(key);
      if (!found) return;
      const { ws, th, agent: a } = found;
      if (!hasActiveWorktree(th)) return;
      if (a && (a.busy || a.inUse || a.child || a.waitingJobs().length > 0)) return;
      const { cfg: wsCfg } = resolveWorkspaceIsolationSettings(ws, th.isolation);
      const cooldownMs = wsCfg.cooldownHours * 3600 * 1000;
      const ttlMs = wsCfg.ttlDays * 24 * 3600 * 1000;
      const last = Math.max(
        Date.parse(th.lastActiveAt || 0) || 0,
        Date.parse(th.isolation?.createdAt || 0) || 0,
      );
      const ageMs = now - last;
      if (ageMs >= ttlMs) {
        try {
          await teardownRoom(ws, th, { persist: () => persistWorkspace(ws) });
          lastDriftProbeAt.delete(key);
          appendAudit({
            actor: 'daemon:sweep',
            project: ws.id,
            op: 'worktree.expire',
            target: key,
            status: 'cleaned',
            detail: `超过保底期限 (${Math.round(ageMs / (24 * 3600 * 1000))} 天) 自动清理隔离房间`,
          });
          threadHooks?.onThreadsChanged?.({ workspaceId: ws.id, thread: key, reason: 'worktree.expire' });
        } catch {
        }
        return;
      }
      if (ageMs < cooldownMs) return;
      const lastProbe = lastDriftProbeAt.get(key) ?? -Infinity;
      if (now - lastProbe < DRIFT_PROBE_INTERVAL_MS) return;
      lastDriftProbeAt.set(key, now);
      let probe;
      try {
        probe = await probeRoomDrift(ws, th);
      } catch {
        return;
      }
      if (probe.active && (!probe.hasChanges || probe.conflicted)) {
        const detail = probe.conflicted
          ? `超过冷却期且与主目录产生冲突 (${probe.conflicts.slice(0, 5).join(', ')})，自动清理过期隔离房间`
          : '超过冷却期且净改动为空，自动清理空置隔离房间';
        try {
          await teardownRoom(ws, th, { persist: () => persistWorkspace(ws) });
          lastDriftProbeAt.delete(key);
          appendAudit({
            actor: 'daemon:sweep',
            project: ws.id,
            op: 'worktree.drift_cleanup',
            target: key,
            status: 'cleaned',
            detail,
          });
          threadHooks?.onThreadsChanged?.({ workspaceId: ws.id, thread: key, reason: 'worktree.drift_cleanup' });
        } catch {
        }
      }
    });
  }

  await withResolveLock(async () => {
    for (const ws of allWorkspaces()) {
      const expiredIds = new Set();
      for (const th of ws.threads) {
        if (!th.ephemeral || hasActiveWorktree(th)) continue;
        const key = keyOf(ws.id, th.id);
        const a = pool.get(key);
        const last = a?.lastActive ?? Date.parse(th.lastActiveAt || th.createdAt || 0);
        if ((!a || (!a.busy && !a.inUse && !a.child)) && now - last > ephemeralKeepMs) {
          if (a) pool.delete(key);
          releaseWorktreeResources(key, th);
          cleanupThreadState(key, th.type);
          expiredIds.add(th.id);
        }
      }
      if (expiredIds.size > 0) {
        ws.threads = ws.threads.filter((t) => !expiredIds.has(t.id));
        if (ws.threads.length === 0) pruneEmptyWorkspace(ws);
        else persistWorkspace(ws);
      }
    }
  });

  return stopped;
}
