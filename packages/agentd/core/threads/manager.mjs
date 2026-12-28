import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_CLI_ORDER } from '@harness-bus/catalog';
import { instanceIdOf, workspacePath } from '../base/index.mjs';
import { AGENTS, cliAvailability, defaultModelFor } from '../env/index.mjs';
import {
  buildInstance,
  cleanEffortLabel,
  cleanupRulesFile,
  effectiveEffortOf,
  effectiveModelOf,
  forgetJobsForThread,
  forgetJobsForWorkspace,
  forgetProject as forgetPoolWorkspace,
  listInstances,
  pool,
  resetPoolRegistryForTest,
  saved,
  unmarkEphemeral,
} from '../pool/index.mjs';
import { executorRulesFor, getRole } from '../prompts/index.mjs';
import { channelsForCli, cleanInstanceProvider, cleanupInstanceProvider, listProviders } from '../providers/index.mjs';
import { appendAudit, forgetProject as forgetRecordsWorkspace, forgetTranscriptsForInstance, withInterrupted } from '../records/index.mjs';
import { checkGitVersion, deleteInternalRef, detectGitRepo, resetGitVersionCache, withRepoLock } from './git.mjs';
import {
  HANDOFF_MAX_CHARS,
  SUMMARY_HANDOFF_PROMPT,
  appendWorktreeFilesFooter,
  buildFactsHandoff,
  evaluateHandoffSuggestion,
  viewPendingHandoff,
} from './handoff.mjs';
import { pruneOrphanWorktrees, scanOrphanWorktrees } from './orphans.mjs';
import { canonicalDir, pathCompareKey, relativeInside, resolveInside, samePath, threadIdForTopic, workspaceIdOf } from './paths.mjs';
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
  isWriteRole,
  isolationConfigForRepo,
  isolationEnvFor,
  isolationRulesFor,
  probeRoomDrift,
  teardownRoom,
  viewIsolation,
  worktreeWorkCwd,
} from './worktree.mjs';
import { readWorkspaceIsolationConfig, writeWorkspaceIsolationConfig } from './workspace-config.mjs';

const isAgentInUse = (agent) => Boolean(agent?.inUse);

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
  const a = pool.get(keyOf(ws.id, th.id));
  const ts = Date.parse(now);
  if (a && Number.isFinite(ts)) a.lastActive = ts;
  const idx = ws.threads.indexOf(th);
  if (idx > 0) {
    ws.threads.splice(idx, 1);
    ws.threads.unshift(th);
  }
}

function cleanupThreadState(key, type) {
  forgetJobsForThread(key);
  unmarkEphemeral(key);
  forgetTranscriptsForInstance(key);
  cleanupInstanceProvider(key);
  cleanupRulesFile(key);
  if (type) {
    try { rmSync(workspacePath(key, `${type}-sessions`, instanceIdOf(key)), { recursive: true, force: true }); } catch {}
  }
}

function pruneEmptyWorkspace(ws) {
  // Never wipe user's workspace isolation.json on thread eviction/removal; only explicit reset clears it.
  deleteWorkspace(ws.id);
  forgetPoolWorkspace(ws.id);
  forgetJobsForWorkspace(ws.id);
  forgetRecordsWorkspace(ws.id);
}

function releaseWorktreeResources(key, th) {
  releasePortBlock(key);
  lastDriftProbeAt.delete(key);
  if (isWorktreeThread(th) && th.isolation?.repoRoot && th.isolation?.baseRefName) {
    deleteInternalRef(th.isolation.repoRoot, th.isolation.baseRefName).catch(() => {});
  }
}

function persistWorkspace(ws, { protectId = null } = {}) {
  const busyIds = new Set();
  if (protectId) busyIds.add(protectId);
  for (const t of ws.threads) {
    const k = keyOf(ws.id, t.id);
    const a = pool.get(k);
    if (isAgentInUse(a) || (a && a.inflight > 0) || hasActiveWorktree(t) || threadIsoLocks.has(k)) busyIds.add(t.id);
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
const removingKeys = new Set();
const removingPromises = new Map();
const activeTeardownSlots = new Set();
const lastDriftProbeAt = new Map();
const DRIFT_PROBE_INTERVAL_MS = 30 * 60 * 1000;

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

function withThreadIsoLocks(keys, fn) {
  const sorted = [...new Set(keys.map(String))].sort();
  const acquire = (idx) => (idx >= sorted.length ? fn() : withThreadIsoLock(sorted[idx], () => acquire(idx + 1)));
  return acquire(0);
}

export function worktreeWorkspaceRoot(th) {
  return isWorktreeThread(th) ? worktreeWorkCwd(th.isolation, '.') : null;
}

function cleanEffort(v) {
  const s = cleanEffortLabel(v);
  return s ? s.slice(0, 40) : null;
}

function cleanTitle(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, 80) : null;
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
  const matches = all.filter((p) => Array.isArray(p.types) && p.types.includes(cli) && Array.isArray(p.models) && p.models.includes(model));
  if (matches.length > 1) {
    throw new Error(
      `模型 "${model}" 同时存在于多个适配 ${cli} 的第三方渠道 (${matches.map((p) => p.id).join(', ')})，请显式指定 --provider <id> 或 --native`,
    );
  }
  if (matches.length === 1) return { id: matches[0].id, model };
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

function isCliLikelyReady(type, { allowChannel = false } = {}) {
  if (allowChannel && channelsForCli(type).length > 0) return true;
  const envKeys = AGENTS[type]?.driver?.auth?.envKeys ?? [];
  return envKeys.some((k) => Boolean(String(process.env[k] ?? '').trim()));
}

function pickDefaultCli(installedSet = null, { allowChannel = false } = {}) {
  const installed = installedSet ?? new Set(cliAvailability().filter((c) => c.installed).map((c) => c.type));
  const installedOrdered = DEFAULT_CLI_ORDER.filter((t) => installed.has(t));
  const readyFirst = installedOrdered.find((t) => isCliLikelyReady(t, { allowChannel }));
  if (readyFirst) return readyFirst;
  if (installedOrdered.length) return installedOrdered[0];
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
  const persistedLast = Date.parse(th.lastActiveAt || th.createdAt || '');
  if (Number.isFinite(persistedLast) && persistedLast > 0) {
    agent.lastActive = persistedLast;
  }
  applyHooks(agent);
  pool.set(key, agent);
  return agent;
}

export function initThreads() {
  const loaded = loadWorkspacesFromDisk();
  const mutated = new Set();
  for (const ws of loaded) {
    if (ws._needsPersist) {
      delete ws._needsPersist;
      mutated.add(ws);
    }
    if (Array.isArray(ws._staleBaseRefs)) {
      for (const { repoRoot, commonDir, refName } of ws._staleBaseRefs) {
        if (repoRoot && refName && existsSync(repoRoot)) {
          withRepoLock(commonDir || repoRoot, () => deleteInternalRef(repoRoot, refName)).catch(() => {});
        }
      }
      delete ws._staleBaseRefs;
    }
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
  resetPoolRegistryForTest();
  clearMemoryStore();
  resetPortBlocksForTest();
  resetGitVersionCache();
  removingKeys.clear();
  removingPromises.clear();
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

function findThreadsByTopicAcrossWorkspaces(topic) {
  const trimmed = String(topic ?? '').trim();
  if (!trimmed) return [];
  const matches = [];
  for (const ws of allWorkspaces()) {
    const th = ws.threads.find((t) => t.topic === trimmed || t.id === trimmed);
    if (th) matches.push({ ws, th, key: keyOf(ws.id, th.id) });
  }
  return matches;
}

function buildUnknownThreadError(name, cwd = null, { allowCrossWorkspaceHint = true, suggestTopicFlag = false } = {}) {
  const cleanName = String(name ?? '').trim();
  if (cwd) {
    if (allowCrossWorkspaceHint) {
      const elsewhere = findThreadsByTopicAcrossWorkspaces(cleanName);
      if (elsewhere.length === 1) {
        return new Error(
          `unknown thread "${cleanName}" in "${cwd}"（其他工作区存在同名会话，请补加 -C "${elsewhere[0].ws.root}" 或使用完整 key: ${elsewhere[0].key}）`,
        );
      }
      if (elsewhere.length > 1) {
        return new Error(
          `unknown thread "${cleanName}" in "${cwd}"（其他工作区存在 ${elsewhere.length} 个同名会话，请补加 -C <工作区目录> 或使用完整 key，例如: ${elsewhere[0].key}）`,
        );
      }
    }
    if (suggestTopicFlag) {
      return new Error(`unknown thread "${cleanName}" in "${cwd}"（若要新建命名会话请改用 --topic ${cleanName}）`);
    }
    return new Error(`unknown thread "${cleanName}" in "${cwd}"`);
  }
  return new Error(`unknown thread "${cleanName}"`);
}

export function tryFindThreadTarget({ thread = null, cwd = null, topic = null } = {}) {
  const direct = thread !== null && thread !== undefined ? String(thread).trim() : '';
  if (direct) {
    const byKey = findThreadByKey(direct);
    if (byKey) return byKey;
    if (!direct.includes(SEP) && cwd) {
      try {
        return findThread({ cwd, topic: direct });
      } catch {
        return null;
      }
    }
    return null;
  }
  if (cwd && topic) {
    try {
      return findThread({ cwd, topic });
    } catch {
      return null;
    }
  }
  return null;
}

export function resolveThreadTarget({
  thread = null,
  cwd = null,
  topic = null,
  allowCrossWorkspaceHint = true,
  suggestTopicFlag = false,
} = {}) {
  const direct = thread !== null && thread !== undefined ? String(thread).trim() : '';
  if (direct) {
    const byKey = findThreadByKey(direct);
    if (byKey) return { key: byKey.key, found: byKey, source: 'key' };
    if (pool.has(direct)) return { key: direct, found: null, source: 'pool' };
    if (!direct.includes(SEP)) {
      if (cwd) {
        const matched = findThread({ cwd, topic: direct });
        if (matched) return { key: matched.key, found: matched, source: 'topic' };
      }
      throw buildUnknownThreadError(direct, cwd, { allowCrossWorkspaceHint, suggestTopicFlag });
    }
    throw new Error(`unknown thread "${direct}"`);
  }
  if (cwd && topic) {
    const matched = findThread({ cwd, topic });
    if (matched) return { key: matched.key, found: matched, source: 'topic' };
    throw buildUnknownThreadError(topic, cwd, { allowCrossWorkspaceHint, suggestTopicFlag: false });
  }
  throw new Error('thread key (or cwd + topic) is required');
}

export function assertIsolationImmutable(th, { isolate = null, baseRef = null, label = null } = {}) {
  if (!th) return;
  const display = label || th.topic || th.id;
  const existingIso = isWorktreeThread(th);
  if (isolate === true && !existingIso) {
    throw new Error(`会话 "${display}" 已绑定直通模式，不支持中途热切换为隔离模式；请新建独立主题会话。`);
  }
  if (isolate === false && existingIso) {
    throw new Error(`会话 "${display}" 已绑定隔离工作树模式，不支持中途热切换为直通模式；请新建独立主题会话。`);
  }
  if (baseRef && !existingIso) {
    throw new Error(`会话 "${display}" 不是隔离模式，不支持指定隔离基线 "${baseRef}"。`);
  }
}

function viewThread(ws, th, liveByKey) {
  const key = keyOf(ws.id, th.id);
  const live = liveByKey.get(key) ?? null;
  const agent = pool.get(key) ?? null;
  return {
    key,
    id: th.id,
    workspaceId: ws.id,
    workspaceRoot: ws.root,
    workspaceLabel: ws.label,
    topic: th.topic ?? null,
    title: th.title ?? null,
    ephemeral: Boolean(th.ephemeral),
    type: th.type,
    dir: th.dir || '.',
    cwd: resolve(ws.root, th.dir || '.'),
    isolation: viewIsolation(th.isolation),
    role: th.role ?? null,
    model: effectiveModelOf(agent, { fallback: live?.model ?? th.model, provider: th.provider }),
    preferModel: th.provider ? null : (th.model ?? null),
    effort: th.effort ?? null,
    activeEffort: effectiveEffortOf(agent, { fallback: live?.effort ?? th.effort }),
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
    pendingHandoff: viewPendingHandoff(th.pendingHandoff),
    handoffSuggested: evaluateHandoffSuggestion({
      context: live?.context ?? null,
      compactions: live?.compactions ?? saved(key, live?.sessionId ?? th.sessionId)?.compactions ?? 0,
      unstable: Boolean(live?.unstable),
      pendingHandoff: th.pendingHandoff ?? null,
    }),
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
  return allWorkspaces()
    .filter((ws) => (!targetRoot ? true : samePath(ws.root, targetRoot)))
    .map((ws) => ({
      id: ws.id,
      root: ws.root,
      label: ws.label,
      updatedAt: ws.updatedAt,
      threads: ws.threads
        .map((th) => viewThread(ws, th, liveByKey))
        .sort((a, b) => Number(b.busy) - Number(a.busy) || String(b.lastActiveAt ?? '').localeCompare(String(a.lastActiveAt ?? ''))),
    }))
    .sort((a, b) => {
      const aActive = a.threads.some((t) => t.busy || t.waiting > 0);
      const bActive = b.threads.some((t) => t.busy || t.waiting > 0);
      if (aActive !== bActive) return Number(bActive) - Number(aActive);
      return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));
    });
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

export async function resolveThread({
  cwd,
  topic = null,
  title = undefined,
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
  const preCleanTopic = topic !== null && topic !== undefined ? String(topic).trim() : '';
  if (preCleanTopic) {
    try {
      const preRoot = canonicalDir(cwd);
      const preWsId = findWorkspaceByRoot(preRoot)?.id ?? workspaceIdOf(preRoot);
      const candidateKey = keyOf(preWsId, threadIdForTopic(preCleanTopic));
      const pendingRemoval = removingPromises.get(candidateKey);
      if (pendingRemoval) await pendingRemoval.catch(() => {});
    } catch {
    }
  }
  const resolved = await withResolveLock(async () => {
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
        assertIsolationImmutable(existing, { isolate, baseRef, label: cleanTopic });
        const key = keyOf(existingWs.id, existing.id);
        const updateOpts = {
          ...(title !== undefined ? { title } : {}),
          ...(cli && cli !== existing.type ? { type: cli } : {}),
          ...(role !== null && role !== undefined ? { role } : {}),
          ...(model !== null && model !== undefined ? { model } : {}),
          ...(effort !== null && effort !== undefined ? { effort } : {}),
          ...(provider !== undefined ? { provider } : {}),
          allowMutate: allowMutateExisting,
          mutateLabel: cleanTopic,
          touch: true,
        };
        const plan = planThreadUpdate(key, updateOpts, { checkIsoLock: true });
        if (!plan.anyChanged && !plan.titleChanged) {
          const view = commitThreadUpdate(plan);
          return { key, created: false, thread: view };
        }
        return { _deferUpdate: { key, updateOpts } };
      }
    }

    const installed = cli ? null : new Set(cliAvailability().filter((c) => c.installed).map((c) => c.type));
    const roleCli =
      roleDef?.type &&
      AGENTS[roleDef.type] &&
      (roleDef.source !== 'builtin' || !installed || installed.size === 0 || installed.has(roleDef.type))
        ? roleDef.type
        : null;
    const chosenModel = model || roleDef?.model || null;
    const chosenCli = cli || roleCli || pickDefaultCli(installed, { allowChannel: Boolean(provider || chosenModel) });
    if (!AGENTS[chosenCli]) throw new Error(`unknown CLI "${chosenCli}"; available: ${Object.keys(AGENTS).join(', ')}`);
    const chosenProvider = normalizeProvider(provider, chosenCli, chosenModel);
    const effectiveModel = chosenProvider ? null : chosenModel;
    const isoDecision = await decideIsolationMode({
      isolate,
      baseRef,
      role: roleDef?.id ?? null,
      roleDef,
      cwd: targetCwd,
      toolWorktree: AGENTS[chosenCli]?.driver?.capabilities?.worktree !== false,
    });

    const ws = existingWs ?? upsertWorkspace({ id: wsId, root });
    let id;
    if (cleanTopic) {
      const baseId = threadIdForTopic(cleanTopic);
      id = baseId;
      for (let n = 2; ws.threads.some((t) => t.id === id) || removingKeys.has(keyOf(ws.id, id)); n += 1) id = `${baseId}-${n}`;
      checkId('thread', id);
    } else {
      id = `run-${chosenCli}-${randomBytes(3).toString('hex')}`;
    }
    const th = {
      id,
      topic: cleanTopic || null,
      title: cleanTitle(title),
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
    persistWorkspace(ws, { protectId: th.id });
    const key = keyOf(ws.id, th.id);
    const view = getThreadView(key);
    if (!cli && roleDef?.source === 'builtin' && roleDef.type && !roleCli && chosenCli !== roleDef.type) {
      view.cliFallbackNotice = `提示: 角色 "${roleDef.id}" 默认工具 ${roleDef.type} 未安装，已自动改用本机已安装的 ${chosenCli}。`;
    }
    if (isoDecision.directWriteNotice) {
      view.directWriteNotice = isoDecision.directWriteNotice;
    }
    return { key, created: true, thread: view };
  });

  if (resolved._deferUpdate) {
    const { key, updateOpts } = resolved._deferUpdate;
    const updated = await updateThread(key, updateOpts);
    return { key, created: false, thread: updated };
  }
  return resolved;
}

function planThreadUpdate(
  key,
  { title, type, role, model, effort, provider, native = false, allowMutate = true, mutateLabel = key, touch = undefined } = {},
  { checkIsoLock = false } = {},
) {
  const found = findThreadByKey(key);
  if (!found) throw new Error(`unknown thread "${key}"`);
  const { ws, th } = found;
  const agent = found.agent ?? registerThread(ws, th);
  const typeChanged = type !== undefined && type !== th.type;
  const hasExplicitTitle = title !== undefined;
  const nextTitle = hasExplicitTitle ? cleanTitle(title) : (th.title ?? null);
  const titleChanged = hasExplicitTitle && nextTitle !== (th.title ?? null);

  if (!allowMutate && (typeChanged || titleChanged || (role !== undefined && (role || null) !== (th.role ?? null)))) {
    throw new Error(`managed child agent is not allowed to mutate existing thread "${mutateLabel}"`);
  }

  if (typeChanged && !AGENTS[type]) {
    throw new Error(`unknown CLI "${type}"; available: ${Object.keys(AGENTS).join(', ')}`);
  }
  const nextType = typeChanged ? type : th.type;
  const nextRole = role !== undefined ? (role || null) : th.role;
  const nextRoleDef = role !== undefined && role ? getRole(role, { cwd: resolve(ws.root, th.dir || '.') }) : null;
  if (role !== undefined && role && !nextRoleDef) {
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
    if (typeChanged || th.providerDetached) {
      const inferred = inferProviderForModel(nextType, explicitModel);
      if (inferred) nextProvider = inferred;
    }
  }

  const nextModel = nextProvider ? null : hasExplicitModel ? explicitModel : typeChanged ? null : th.model;
  const roleChanged = nextRole !== (th.role ?? null);
  const modelChanged = nextModel !== (th.model ?? null);
  const effortChanged = nextEffort !== (th.effort ?? null);
  const providerChanged = JSON.stringify(th.provider ?? null) !== JSON.stringify(nextProvider ?? null);
  const detachedCleared =
    Boolean(th.providerDetached) && (typeChanged || explicitNative || provider !== undefined || (hasExplicitModel && Boolean(explicitModel)));
  const anyChanged = typeChanged || roleChanged || modelChanged || effortChanged || providerChanged || detachedCleared;

  if ((anyChanged || titleChanged) && !allowMutate) {
    throw new Error(`managed child agent is not allowed to mutate existing thread "${mutateLabel}"`);
  }

  if (anyChanged && (isAgentInUse(agent) || (checkIsoLock && threadIsoLocks.has(key)))) {
    throw new Error(`thread "${key}" is busy; stop the current task or wait for it to finish before changing its configuration`);
  }

  const titleOnlyUpdate =
    hasExplicitTitle &&
    type === undefined &&
    role === undefined &&
    model === undefined &&
    effort === undefined &&
    provider === undefined &&
    !native;
  const shouldTouch = touch !== undefined ? Boolean(touch) : !titleOnlyUpdate;
  const needsShutdown = Boolean(typeChanged || (anyChanged && agent.child));

  return {
    key,
    ws,
    th,
    agent,
    typeChanged,
    roleChanged,
    titleChanged,
    detachedCleared,
    anyChanged,
    nextTitle,
    nextType,
    nextRole,
    nextRoleDef,
    nextModel,
    nextEffort,
    nextProvider,
    shouldTouch,
    needsShutdown,
  };
}

function commitThreadUpdate(plan) {
  const { key, ws, th } = plan;
  let agent = plan.agent;
  if (plan.titleChanged) {
    th.title = plan.nextTitle;
  }
  if (plan.typeChanged || plan.anyChanged) {
    const prevType = th.type;
    const prevHadProvider = Boolean(th.provider);
    if (plan.typeChanged) {
      pool.delete(key);
      if (agent) {
        agent._disposed = true;
        agent._hardStopping = true;
      }
      forgetTranscriptsForInstance(key);
      cleanupInstanceProvider(key);
      if (prevType) {
        try { rmSync(workspacePath(key, `${prevType}-sessions`, instanceIdOf(key)), { recursive: true, force: true }); } catch {}
      }
      th.type = plan.nextType;
      th.sessionId = null;
      delete th.providerDetached;
    }
    th.role = plan.nextRole;
    th.model = plan.nextModel;
    th.effort = plan.nextEffort;
    th.provider = plan.nextProvider;
    if (plan.typeChanged) {
      agent = registerThread(ws, th);
    } else {
      if (plan.detachedCleared) delete th.providerDetached;
      if (prevHadProvider && !plan.nextProvider) cleanupInstanceProvider(key);
      agent.role = th.role;
      agent.preferModel = th.provider ? null : (th.model ?? defaultModelFor(th.type));
      agent.preferEffort = th.effort;
      if (plan.roleChanged) agent.resetRulesChannel?.();
    }
  }
  if (plan.shouldTouch) touchThread(ws, th);
  persistWorkspace(ws, { protectId: th.id });
  const view = getThreadView(key);
  if (plan.roleChanged && !isWorktreeThread(th) && isWriteRole(plan.nextRole, plan.nextRoleDef)) {
    view.directWriteNotice = `提示: 会话 "${th.topic || th.id}" 已绑定直通模式，切为写码角色 "${plan.nextRole}" 后仍将直接修改主目录；如需工作树隔离请新建独立 --topic 会话。`;
  }
  return view;
}

export async function updateThread(key, opts = {}) {
  return withThreadIsoLock(key, async () => {
    const initial = await withResolveLock(() => {
      const plan = planThreadUpdate(key, opts);
      if (!plan.needsShutdown) {
        return { done: true, view: commitThreadUpdate(plan) };
      }
      return { done: false, plan };
    });
    if (initial.done) return initial.view;

    const { plan } = initial;
    if (plan.typeChanged) {
      await plan.agent.shutdown({ clearQueue: true, dispose: false });
    } else if (plan.agent.child) {
      await plan.agent.shutdown({ clearQueue: false });
    }
    return withResolveLock(() => {
      const freshPlan = planThreadUpdate(key, opts);
      return commitThreadUpdate(freshPlan);
    });
  });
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
  const findMatchKeys = () => {
    const keys = [];
    for (const ws of allWorkspaces()) {
      for (const th of ws.threads) {
        if (th.provider?.id !== providerId) continue;
        if (typeSet && !typeSet.has(th.type)) continue;
        keys.push(keyOf(ws.id, th.id));
      }
    }
    return keys.sort();
  };

  let targetKeys = await withResolveLock(findMatchKeys);
  while (true) {
    if (targetKeys.length === 0) return { detached: [] };
    let retryKeys = null;
    const outcome = await withThreadIsoLocks(targetKeys, async () => {
      const checked = await withResolveLock(() => {
        const latestKeys = findMatchKeys();
        const heldSet = new Set(targetKeys);
        if (latestKeys.some((k) => !heldSet.has(k))) {
          return { stale: true, latestKeys };
        }
        const matches = [];
        for (const key of latestKeys) {
          const found = findThreadByKey(key);
          if (!found) continue;
          const { ws, th, agent } = found;
          if (th.provider?.id !== providerId) continue;
          if (typeSet && !typeSet.has(th.type)) continue;
          matches.push({ ws, th, key, agent });
        }
        const busy = matches.filter((m) => isAgentInUse(m.agent));
        if (busy.length) {
          throw new Error(
            `provider "${providerId}" is currently running or queued on: ${busy.map((m) => m.key).join(', ')}; wait for those tasks to finish or stop them first`,
          );
        }
        return { stale: false, matches };
      });
      if (checked.stale) {
        retryKeys = checked.latestKeys;
        return null;
      }
      for (const { agent } of checked.matches) {
        if (agent?.child) await agent.shutdown({ clearQueue: false });
      }
      return withResolveLock(() => {
        const latestKeys = findMatchKeys();
        const heldSet = new Set(targetKeys);
        if (latestKeys.some((k) => !heldSet.has(k))) {
          retryKeys = latestKeys;
          return null;
        }
        const finalMatches = [];
        for (const key of latestKeys) {
          const found = findThreadByKey(key);
          if (!found) continue;
          const { ws, th, agent } = found;
          if (th.provider?.id !== providerId) continue;
          if (typeSet && !typeSet.has(th.type)) continue;
          finalMatches.push({ ws, th, key, agent });
        }
        const finalBusy = finalMatches.filter((m) => isAgentInUse(m.agent));
        if (finalBusy.length) {
          throw new Error(
            `provider "${providerId}" is currently running or queued on: ${finalBusy.map((m) => m.key).join(', ')}; wait for those tasks to finish or stop them first`,
          );
        }
        if (finalMatches.some((m) => Boolean(m.agent?.child))) {
          retryKeys = latestKeys;
          return null;
        }
        const now = new Date().toISOString();
        const touchedWorkspaces = new Set();
        const detached = [];
        for (const { ws, th, key, agent } of finalMatches) {
          cleanupInstanceProvider(key);
          const prev = th.provider;
          th.provider = null;
          th.model = null;
          th.providerDetached = { providerId: prev.id, model: prev.model ?? null, reason, at: now };
          if (agent) agent.preferModel = null;
          touchedWorkspaces.add(ws);
          detached.push({
            key,
            workspaceId: ws.id,
            topic: th.topic ?? null,
            type: th.type,
            previousProvider: prev.id,
            previousModel: prev.model ?? null,
          });
        }
        for (const ws of touchedWorkspaces) {
          ws.updatedAt = now;
          persistWorkspace(ws);
        }
        return { detached };
      });
    });
    if (retryKeys) {
      targetKeys = retryKeys;
      continue;
    }
    return outcome;
  }
}

export function touchThreadByKey(key) {
  const found = findThreadByKey(key);
  if (!found) return null;
  touchThread(found.ws, found.th);
  persistWorkspace(found.ws);
  return found.th;
}

async function teardownWorktreeForReset(ws, th, agent) {
  if (!isWorktreeThread(th)) return false;
  const hasMetadata = Boolean(hasActiveWorktree(th) || th.isolation?.baseCommit || th.isolation?.ports || th.isolation?.baseRefName);
  if (!hasMetadata) return false;
  if (hasActiveWorktree(th)) {
    const diff = await diffRoom(ws, th, { includePatch: false });
    if (diff.hasChanges || (diff.skippedLargeFiles?.length ?? 0) > 0) {
      const detail = diff.hasChanges
        ? `未收编的净改动（${diff.changedFiles} 个文件）`
        : `未纳入快照的大文件（${diff.skippedLargeFiles.length} 个）`;
      throw new Error(
        `当前隔离房间仍有${detail}，请先处理（hbus thread absorb / 取出大文件）或放弃（hbus thread discard）后再重置会话`,
      );
    }
  }
  await teardownRoom(ws, th, {
    stopAgent: () => (agent ? agent.shutdown({ clearQueue: false }).catch(() => {}) : Promise.resolve()),
    persist: () => persistWorkspace(ws),
  });
  return true;
}

async function prepareThreadExecutionUnlocked(key, { baseRef = null, reset = false } = {}) {
  const found = findThreadByKey(key);
  if (!found) throw new Error(`unknown thread "${key}"`);
  const { ws, th, agent } = found;
  if (!isWorktreeThread(th)) {
    return { isolated: false, rebuilt: false, created: false, cwd: resolve(ws.root, th.dir || '.'), isolation: null };
  }
  const cleanBase = baseRef != null && String(baseRef).trim() ? String(baseRef).trim() : null;
  const busy = isAgentInUse(agent);
  if (busy && cleanBase && cleanBase !== (th.isolation.baseRef ?? null)) {
    throw new Error(`会话 "${th.topic || th.id}" 正在运行或有排队任务，不能中途切换隔离基线`);
  }
  if (reset) {
    if (busy) {
      throw new Error(`会话 "${th.topic || th.id}" 正在运行或有排队任务，不能重置隔离会话`);
    }
    await teardownWorktreeForReset(ws, th, agent);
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
    if (isAgentInUse(agent)) {
      return null;
    }
    const diff = await diffRoom(ws, th, { includePatch: false, persist: () => persistWorkspace(ws) });
    const summary = compactDiffSummary(diff);
    const hasSkippedLargeFiles = (diff.skippedLargeFiles?.length ?? 0) > 0;
    if ((!ok || cancelled || Boolean(error)) && !diff.hasChanges && !hasSkippedLargeFiles) {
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
      ...(th.isolation.warnings?.length ? { warnings: [...th.isolation.warnings] } : {}),
      ...(depNotice ? { dependencyNotice: depNotice } : {}),
    };
  });
}

export function resetThreadContext(key) {
  return withThreadIsoLock(key, async () => {
    const initial = await withResolveLock(() => {
      const found = findThreadByKey(key);
      if (!found) throw new Error(`unknown thread "${key}"`);
      if (isAgentInUse(found.agent)) {
        throw new Error(`cannot reset context while thread "${key}" is busy; stop the current task or wait for it to finish`);
      }
      return found;
    });
    const { ws, th, agent } = initial;
    const toreDown = await teardownWorktreeForReset(ws, th, agent);
    if (!toreDown && agent?.child) {
      await agent.shutdown({ clearQueue: false }).catch(() => {});
    }
    return withResolveLock(() => {
      const latest = findThreadByKey(key);
      if (!latest) throw new Error(`unknown thread "${key}"`);
      if (isAgentInUse(latest.agent)) {
        throw new Error(`cannot reset context while thread "${key}" is busy; stop the current task or wait for it to finish`);
      }
      latest.th.sessionId = null;
      latest.th.pendingHandoff = null;
      const threadCwd = resolve(latest.ws.root, latest.th.dir || '.');
      if (latest.agent) {
        latest.agent.sessionId = null;
        latest.agent.preferSession = null;
        latest.agent.cwd = activeCwdOf(latest.ws, latest.th);
        if (latest.agent.tracker) latest.agent.tracker.lastUsage = null;
      }
      touchThread(latest.ws, latest.th);
      persistWorkspace(latest.ws);
      return {
        thread: key,
        workspaceId: latest.ws.id,
        sessionId: null,
        cwd: threadCwd,
      };
    });
  });
}

export function takePendingHandoff(key) {
  const found = findThreadByKey(key);
  if (!found?.th?.pendingHandoff) return null;
  const handoff = found.th.pendingHandoff;
  found.th.pendingHandoff = null;
  persistWorkspace(found.ws, { protectId: found.th.id });
  return handoff;
}

export function restorePendingHandoff(key, handoff) {
  if (!handoff) return false;
  const found = findThreadByKey(key);
  if (!found) return false;
  if (!found.th.pendingHandoff) {
    found.th.pendingHandoff = handoff;
    persistWorkspace(found.ws, { protectId: found.th.id });
  }
  return true;
}

export function handoffThreadContext(
  key,
  {
    mode = 'auto',
    reason = null,
    timeoutMs = 35_000,
    type,
    cli,
    role,
    model,
    effort,
    provider,
    native = false,
  } = {},
) {
  const reqMode = String(mode ?? 'auto').trim().toLowerCase() || 'auto';
  if (!['auto', 'summary', 'facts'].includes(reqMode)) {
    throw new Error(`交接模式无效 "${mode}"（仅支持 auto / summary / facts）`);
  }
  const cleanReason = reason ? String(reason).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200) : null;
  const nextTypeArg = type !== undefined ? type : cli;
  const summaryBudgetMs = Math.max(5_000, Math.min(Number(timeoutMs) || 35_000, 120_000));

  return withThreadIsoLock(key, async () => {
    const pre = await withResolveLock(() => {
      const found = findThreadByKey(key);
      if (!found) throw new Error(`unknown thread "${key}"`);
      const { ws, th } = found;
      const agent = found.agent ?? registerThread(ws, th);
      if (isAgentInUse(agent)) {
        throw new Error(`会话 "${th.topic || th.id}" 正在运行或有排队任务，请先停止或等本轮结束后再交接`);
      }
      const hasConfigPatch =
        nextTypeArg !== undefined ||
        role !== undefined ||
        model !== undefined ||
        effort !== undefined ||
        provider !== undefined ||
        Boolean(native);
      const plan = hasConfigPatch
        ? planThreadUpdate(key, { type: nextTypeArg, role, model, effort, provider, native, touch: true })
        : null;
      return {
        ws,
        th,
        agent,
        hasConfigPatch,
        plan,
        from: {
          cli: th.type,
          model: effectiveModelOf(agent, { fallback: th.model, provider: th.provider }),
          sessionId: agent.sessionId ?? th.sessionId ?? null,
        },
        wasUnstable: Boolean(agent.unstable),
        lastError: agent.lastError ?? null,
      };
    });

    const { ws, th, agent } = pre;
    const hasWorktree = hasActiveWorktree(th);
    const diff = hasWorktree
      ? await diffRoom(ws, th, { includePatch: false, persist: () => persistWorkspace(ws) }).catch(() => null)
      : null;

    let actualMode = reqMode === 'facts' ? 'facts' : 'summary';
    let fallbackReason = null;
    let handoffText = '';

    const canSummarize =
      reqMode !== 'facts' &&
      Boolean(pre.from.sessionId) &&
      !pre.wasUnstable &&
      !th.providerDetached;

    if (canSummarize) {
      let timer = null;
      try {
        const started = agent.startPrompt(SUMMARY_HANDOFF_PROMPT, {
          timeoutMs: summaryBudgetMs,
          cwd: activeCwdOf(ws, th),
          display: '（内部无痕交接）整理当前会话交接摘要',
        });
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            agent.cancel(started.jobId).catch(() => {});
            reject(new Error(`交接摘要生成超时（>${Math.round(summaryBudgetMs / 1000)}s）`));
          }, summaryBudgetMs + 1_000);
        });
        const res = await Promise.race([started.done, timeoutPromise]);
        const text = String(res?.text ?? '').trim();
        if (text.length < 20) throw new Error('旧会话返回的交接摘要为空或过短');
        handoffText = appendWorktreeFilesFooter(text.slice(0, HANDOFF_MAX_CHARS), diff);
      } catch (err) {
        if (reqMode === 'summary') {
          throw new Error(`交接摘要生成失败: ${err?.message ?? err}`);
        }
        actualMode = 'facts';
        fallbackReason = err?.message ?? String(err);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else if (reqMode === 'summary') {
      const why = pre.wasUnstable
        ? '会话处于熔断状态'
        : th.providerDetached
          ? '原渠道已失效'
          : '当前会话尚无已建立的底层上下文';
      throw new Error(`无法执行模型总结交接（${why}）；请改用 --mode facts 或默认 --mode auto 兜底`);
    } else {
      actualMode = 'facts';
      if (reqMode === 'auto') {
        fallbackReason = pre.wasUnstable
          ? '会话处于熔断状态，自动采用事实交接单'
          : th.providerDetached
            ? '原渠道已失效，自动采用事实交接单'
            : '无活跃底层上下文，自动采用事实交接单';
      }
    }

    if (actualMode === 'facts') {
      handoffText = buildFactsHandoff({
        key,
        th,
        diff,
        reason: cleanReason,
        lastError: pre.lastError,
      });
    }

    if (agent?.child) {
      await agent.shutdown({ clearQueue: false }).catch(() => {});
    }

    return withResolveLock(() => {
      const latest = findThreadByKey(key);
      if (!latest) throw new Error(`unknown thread "${key}"`);
      const curAgent = latest.agent ?? registerThread(latest.ws, latest.th);
      if (isAgentInUse(curAgent)) {
        throw new Error(`会话 "${latest.th.topic || latest.th.id}" 正在运行或有排队任务，无法完成交接`);
      }

      if (pre.hasConfigPatch) {
        const finalPlan = planThreadUpdate(key, {
          type: nextTypeArg,
          role,
          model,
          effort,
          provider,
          native,
          touch: true,
        });
        if (finalPlan.anyChanged) commitThreadUpdate(finalPlan);
      }

      const fresh = findThreadByKey(key);
      const nextAgent = fresh.agent ?? registerThread(fresh.ws, fresh.th);
      fresh.th.sessionId = null;
      if (nextAgent) {
        nextAgent.sessionId = null;
        nextAgent.preferSession = null;
        nextAgent.cwd = activeCwdOf(fresh.ws, fresh.th);
        if (nextAgent.tracker) nextAgent.tracker.lastUsage = null;
        nextAgent.resetRulesChannel?.();
        if (nextAgent.unstable) nextAgent.recover();
      }

      const createdAt = new Date().toISOString();
      fresh.th.pendingHandoff = {
        text: handoffText,
        mode: actualMode,
        reason: cleanReason,
        fromCli: pre.from.cli,
        fromModel: pre.from.model,
        fromSessionId: pre.from.sessionId,
        createdAt,
      };
      touchThread(fresh.ws, fresh.th, createdAt);
      persistWorkspace(fresh.ws, { protectId: fresh.th.id });

      const view = getThreadView(key);
      return {
        ok: true,
        thread: key,
        workspaceId: fresh.ws.id,
        workspaceRoot: fresh.ws.root,
        topic: fresh.th.topic ?? null,
        mode: actualMode,
        ...(fallbackReason ? { fallbackReason } : {}),
        reason: cleanReason,
        preservedWorktree: hasActiveWorktree(fresh.th),
        changedFiles: diff?.changedFiles ?? 0,
        recovered: pre.wasUnstable,
        from: pre.from,
        to: {
          cli: view.type,
          model: view.model,
          effort: view.effort,
          provider: view.provider,
        },
        handoffText,
        chars: handoffText.length,
        createdAt,
      };
    });
  });
}

export function diffThreadWorktree(key, { maxDiffChars = 8_000, includePatch = true } = {}) {
  return withThreadIsoLock(key, async () => {
    const found = findThreadByKey(key);
    if (!found) throw new Error(`unknown thread "${key}"`);
    const { ws, th } = found;
    const diff = await diffRoom(ws, th, {
      maxDiffChars,
      includePatch,
      persist: () => {
        if (findThreadByKey(key)) persistWorkspace(ws);
      },
    });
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
  });
}

export function absorbThreadWorktree(key, { beforeWriteHook = null } = {}) {
  return withThreadIsoLock(key, async () => {
    const found = findThreadByKey(key);
    if (!found) throw new Error(`unknown thread "${key}"`);
    const { ws, th, agent } = found;
    if (isAgentInUse(agent)) {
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
    if (!force && isAgentInUse(agent)) {
      throw new Error(`会话 "${th.topic || th.id}" 正在运行或有排队任务，无法放弃隔离房间（如需强停请传 --force）`);
    }
    const res = await teardownRoom(ws, th, {
      stopAgent: () => (agent ? agent.shutdown({ clearQueue: Boolean(force) }).catch(() => {}) : Promise.resolve()),
      persist: () => persistWorkspace(ws),
    });
    return { ok: true, thread: key, topic: th.topic ?? null, discarded: true, ...res };
  });
}

export function removeThread(key, { guardUnabsorbed = false } = {}) {
  const run = withThreadIsoLock(key, async () => {
    if (guardUnabsorbed) {
      const checkFound = findThreadByKey(key);
      if (checkFound && hasActiveWorktree(checkFound.th)) {
        const label = checkFound.th.topic || checkFound.th.id;
        if (isAgentInUse(checkFound.agent)) {
          throw new Error(
            `会话 "${label}" 正在运行或有排队任务，不能直接删除隔离工作树；请先取消或等本轮结束，或加 --force 强制删除`,
          );
        }
        let diff;
        try {
          diff = await diffRoom(checkFound.ws, checkFound.th, { includePatch: false });
        } catch (err) {
          throw new Error(
            `无法确认会话 "${label}" 隔离房间的改动状态（${err?.message ?? err}），已拒绝直接删除；请先用 hbus thread diff 核查，或加 --force 强制删除`,
          );
        }
        const changedFiles = diff?.changedFiles ?? 0;
        const skippedLarge = diff?.skippedLargeFiles?.length ?? 0;
        if (diff?.hasChanges || changedFiles > 0 || skippedLarge > 0) {
          const parts = [
            changedFiles > 0 ? `${changedFiles} 个改动文件` : '',
            skippedLarge > 0 ? `${skippedLarge} 个超过 5 MiB 未入快照大文件` : '',
          ].filter(Boolean);
          const guardErr = new Error(
            `会话 "${label}" 的隔离房间仍有未收编成果（${parts.join('、')}），已拒绝直接删除；请先用 hbus thread diff / absorb / discard 处理，或加 --force 强制删除并丢弃改动`,
          );
          guardErr.code = 'WORKTREE_UNABSORBED';
          throw guardErr;
        }
      }
    }
    let slotNorm = null;
    const removed = await withResolveLock(async () => {
      const found = findThreadByKey(key);
      if (!found) throw new Error(`unknown thread "${key}"`);
      const { ws, th, agent } = found;
      if (isWorktreeThread(th) && th.isolation?.slotPath) {
        slotNorm = pathCompareKey(th.isolation.slotPath);
        activeTeardownSlots.add(slotNorm);
      }
      removingKeys.add(key);
      if (agent) pool.delete(key);
      ws.threads = ws.threads.filter((t) => t.id !== th.id);
      if (ws.threads.length > 0) {
        ws.updatedAt = new Date().toISOString();
        persistWorkspace(ws);
      }
      return { ws, wsId: ws.id, th, type: th.type, agent };
    });
    const warnings = [];
    try {
      if (removed.agent) {
        await removed.agent.shutdown({ clearQueue: true, dispose: true }).catch(() => {});
        await new Promise((r) => setImmediate(r));
      }
      if (isWorktreeThread(removed.th)) {
        try {
          const td = await teardownRoom(removed.ws, removed.th, { removeMetadata: true, persist: () => {} });
          if (Array.isArray(td?.warnings) && td.warnings.length > 0) warnings.push(...td.warnings);
        } catch (err) {
          warnings.push(`移除会话时隔离房间拆房告警: ${err?.message ?? String(err)}`);
        }
      }
      releaseWorktreeResources(key, removed.th);
      await withResolveLock(async () => {
        cleanupThreadState(key, removed.type);
        const ws = getWorkspace(removed.wsId);
        if (ws && ws.threads.length === 0) pruneEmptyWorkspace(ws);
      });
    } finally {
      removingKeys.delete(key);
      if (slotNorm) activeTeardownSlots.delete(slotNorm);
    }
    return warnings.length > 0 ? { removed: key, warnings } : { removed: key };
  });
  removingPromises.set(key, run);
  const cleanupPromise = () => {
    if (removingPromises.get(key) === run) removingPromises.delete(key);
  };
  run.then(cleanupPromise, cleanupPromise);
  return run;
}

async function resolveIsolationTarget(cwd) {
  if (!cwd) throw new Error('cwd is required');
  const root = canonicalDir(cwd);
  const repo = await detectGitRepo(root);
  const targetRoot = repo.isGit && repo.repoRoot ? repo.repoRoot : root;
  const ws = findWorkspaceByRoot(targetRoot);
  return {
    wsId: ws?.id ?? workspaceIdOf(targetRoot),
    targetRoot,
    fromSubDir: !samePath(root, targetRoot),
  };
}

export async function getWorkspaceIsolationConfig({ cwd }) {
  const { wsId, targetRoot, fromSubDir } = await resolveIsolationTarget(cwd);
  return {
    workspaceId: wsId,
    workspaceRoot: targetRoot,
    ...(fromSubDir ? { fromSubDir: true } : {}),
    config: readWorkspaceIsolationConfig(wsId),
  };
}

export async function setWorkspaceIsolationConfig({ cwd, symlinkDirs, setup, cleanup, hookTimeoutSec, cooldownHours, ttlDays, reset = false }) {
  const { wsId, targetRoot, fromSubDir } = await resolveIsolationTarget(cwd);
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
  return {
    workspaceId: wsId,
    workspaceRoot: targetRoot,
    ...(fromSubDir ? { fromSubDir: true } : {}),
    reset: isReset,
    config,
  };
}

function isSlotCurrentlyRegistered(slotPath) {
  const target = pathCompareKey(slotPath);
  if (activeTeardownSlots.has(target)) return true;
  for (const ws of allWorkspaces()) {
    for (const th of ws.threads) {
      const key = keyOf(ws.id, th.id);
      if (
        isWorktreeThread(th) &&
        th.isolation?.slotPath &&
        (th.isolation.baseCommit || threadIsoLocks.has(key)) &&
        pathCompareKey(th.isolation.slotPath) === target
      ) {
        return true;
      }
    }
  }
  return false;
}

export async function inspectOrphanWorktrees({ prune = false } = {}) {
  const [gitInfo, report] = await Promise.all([
    checkGitVersion(),
    prune
      ? pruneOrphanWorktrees({ isSlotRegistered: isSlotCurrentlyRegistered, dryRun: false })
      : Promise.resolve(scanOrphanWorktrees({ isSlotRegistered: isSlotCurrentlyRegistered })),
  ]);
  return {
    ...report,
    gitVersion: gitInfo.version,
    gitSupportsMergeTree: gitInfo.supportsMergeTree,
  };
}

export async function sweepIdle(idleMs, { ephemeralKeepMs = EPHEMERAL_KEEP_MS, now = Date.now() } = {}) {
  const stopped = [];
  const toStop = [];

  for (const ws of allWorkspaces()) {
    for (const th of [...ws.threads]) {
      const key = keyOf(ws.id, th.id);
      const a = pool.get(key);
      if (a && a.child && !isAgentInUse(a) && now - a.lastActive > idleMs) {
        toStop.push({ key, agent: a });
      }
    }
  }

  for (const { key, agent } of toStop) {
    if (!agent.child || isAgentInUse(agent) || now - agent.lastActive <= idleMs) continue;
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
      if (a && (isAgentInUse(a) || a.child)) continue;
      const wsCfg = isolationConfigForRepo(th.isolation.repoRoot, ws.id);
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
      if (a && (isAgentInUse(a) || a.child)) return;
      const wsCfg = isolationConfigForRepo(th.isolation.repoRoot, ws.id);
      const cooldownMs = wsCfg.cooldownHours * 3600 * 1000;
      const ttlMs = wsCfg.ttlDays * 24 * 3600 * 1000;
      const last = Math.max(
        Date.parse(th.lastActiveAt || 0) || 0,
        Date.parse(th.isolation?.createdAt || 0) || 0,
      );
      const ageMs = now - last;
      const expiredByTtl = ageMs >= ttlMs;
      if (!expiredByTtl && ageMs < cooldownMs) return;
      const lastProbe = lastDriftProbeAt.get(key) ?? -Infinity;
      if (now - lastProbe < DRIFT_PROBE_INTERVAL_MS) return;
      lastDriftProbeAt.set(key, now);
      let probe;
      try {
        probe = await probeRoomDrift(ws, th);
      } catch {
        return;
      }
      if (!probe.active) return;
      const hasSkippedLargeFiles = (probe.skippedLargeFiles?.length ?? 0) > 0;
      const hasWork = Boolean(probe.hasChanges || hasSkippedLargeFiles);
      if (!hasWork) {
        const op = expiredByTtl ? 'worktree.expire' : 'worktree.drift_cleanup';
        const detail = expiredByTtl
          ? `超过保底期限 (${Math.round(ageMs / (24 * 3600 * 1000))} 天) 且净改动为空，自动清理空置隔离房间`
          : '超过冷却期且净改动为空，自动清理空置隔离房间';
        try {
          const td = await teardownRoom(ws, th, { persist: () => persistWorkspace(ws) });
          if (td.tornDown) {
            lastDriftProbeAt.delete(key);
            appendAudit({ actor: 'daemon:sweep', project: ws.id, op, target: key, status: 'cleaned', detail });
          } else {
            appendAudit({
              actor: 'daemon:sweep',
              project: ws.id,
              op,
              target: key,
              status: 'partial',
              detail: td.warnings?.join('; ') || `${detail}（隔离目录仍被占用，未能彻底移除）`,
            });
          }
          threadHooks?.onThreadsChanged?.({ workspaceId: ws.id, thread: key, reason: op });
        } catch {
        }
        return;
      }
      const warnMsg = expiredByTtl
        ? `隔离房间已闲置超过保底期限 (${wsCfg.ttlDays} 天) 但仍含未收编成果，已保留现场未自动删除，请查看 diff 后收编或放弃`
        : probe.conflicted
          ? `主目录已有冲突改动 (${probe.conflicts.slice(0, 5).join(', ')})，已保留隔离房间未自动删除，请查看 diff 后决定收编或放弃`
          : null;
      if (warnMsg) {
        const warnings = Array.isArray(th.isolation.warnings) ? th.isolation.warnings : [];
        if (!warnings.includes(warnMsg)) {
          th.isolation.warnings = [...warnings.filter((w) => w !== th.isolation.idleNotice), warnMsg];
          th.isolation.idleNotice = warnMsg;
          persistWorkspace(ws);
          appendAudit({
            actor: 'daemon:sweep',
            project: ws.id,
            op: expiredByTtl ? 'worktree.expire' : 'worktree.drift_cleanup',
            target: key,
            status: 'preserved',
            detail: warnMsg,
          });
          threadHooks?.onThreadsChanged?.({ workspaceId: ws.id, thread: key, reason: expiredByTtl ? 'worktree.expire' : 'worktree.drift_cleanup' });
        }
      }
    });
  }

  await withResolveLock(async () => {
    for (const ws of allWorkspaces()) {
      const expiredIds = new Set();
      for (const th of ws.threads) {
        const key = keyOf(ws.id, th.id);
        if (!th.ephemeral || hasActiveWorktree(th) || threadIsoLocks.has(key)) continue;
        const a = pool.get(key);
        const last = a?.lastActive ?? Date.parse(th.lastActiveAt || th.createdAt || 0);
        if ((!a || (!isAgentInUse(a) && !a.child)) && now - last > ephemeralKeepMs) {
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
