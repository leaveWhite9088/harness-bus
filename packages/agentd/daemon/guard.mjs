import { isAbsolute, resolve } from 'node:path';
import { lookupJobOwner, resolveManagedToken } from '../core/pool/index.mjs';
import { appendAudit } from '../core/records/index.mjs';
import * as threads from '../core/threads/index.mjs';

export const THREAD_ARG_OPS = new Set([
  'thread.get',
  'thread.update',
  'thread.remove',
  'thread.start',
  'thread.probe',
  'thread.new',
  'thread.handoff',
  'thread.diff',
  'thread.absorb',
  'thread.discard',
  'thread.transcript',
  'thread.queue',
  'thread.queue.clear',
  'thread.promote',
  'thread.cancel',
  'run',
  'tail',
]);

// Fail-closed allowlist for managed child agents (`callerAgent` present via HARNESS_BUS_MANAGED_AGENT).
// Child executors cannot touch provider secrets, delete/mutate threads, edit roles, inspect audits, or shut down the daemon.
export const MANAGED_AGENT_ALLOWED = new Set([
  'hello',
  'subscribe',
  'unsubscribe',
  'thread.list',
  'thread.get',
  'thread.transcript',
  'thread.queue',
  'thread.cancel',
  'run',
  'fanout',
  'tail',
  'wait',
  'role.list',
  'role.get',
  'tool.list',
  'provider.list',
  'cli.models',
  'cli.effort',
  'health',
  'receipts',
  'stats',
]);

const WORKSPACE_SCOPED_OPS = new Set([
  'thread.list',
  'thread.get',
  'thread.transcript',
  'thread.queue',
  'thread.cancel',
  'run',
  'fanout',
  'tail',
  'wait',
  'receipts',
  'stats',
  'subscribe',
  'health',
  'provider.list',
]);

function deny(actor, project, op, target, detail) {
  appendAudit({ actor, project: project ?? null, op, target: target ?? null, status: 'denied', detail });
  throw new Error(detail);
}

function workspaceIdFromKey(key) {
  if (!key) return null;
  const str = String(key);
  const found = threads.findThreadByKey(str);
  if (found) return found.ws.id;
  const sepAt = str.indexOf(threads.SEP);
  return sepAt > 0 ? str.slice(0, sepAt) : null;
}

function resolveCallerWorkspace(callerAgent) {
  const wsId = workspaceIdFromKey(callerAgent);
  return wsId ? threads.getWorkspace(wsId) : null;
}

function checkManagedCaller(op, args, rawCallerToken) {
  const providedCallerAgent = args?.callerAgent ? String(args.callerAgent).trim() : '';
  const hasToken = rawCallerToken !== undefined && rawCallerToken !== null && rawCallerToken !== '';

  let callerAgent = providedCallerAgent;
  let isManaged = Boolean(providedCallerAgent) || args?.caller === 'managed';
  const overrides = {};

  if (hasToken) {
    const rawActor = providedCallerAgent ? `agent:${providedCallerAgent}` : 'managed';
    const target = args?.thread ?? args?.id ?? null;
    if (typeof rawCallerToken !== 'string') {
      deny(rawActor, null, op, target, 'invalid managed agent token');
    }
    const attestedAgent = resolveManagedToken(rawCallerToken);
    if (!attestedAgent) {
      deny(rawActor, null, op, target, 'invalid managed agent token');
    }
    const attestedActor = `agent:${attestedAgent}`;
    if (providedCallerAgent && providedCallerAgent !== attestedAgent) {
      const attestedWs = resolveCallerWorkspace(attestedAgent);
      deny(attestedActor, attestedWs?.id ?? null, op, target, 'callerAgent mismatch with managed token');
    }
    callerAgent = attestedAgent;
    isManaged = true;
    overrides.callerAgent = attestedAgent;
    overrides.caller = 'managed';
  } else if (isManaged) {
    const rawActor = providedCallerAgent ? `agent:${providedCallerAgent}` : 'managed';
    const target = args?.thread ?? args?.id ?? null;
    deny(rawActor, null, op, target, 'managed child agent requires a valid managed token');
  }

  if (!isManaged) return { isManaged: false, actor: args?.caller ?? 'user', callerWs: null, overrides: {} };

  const actor = callerAgent ? `agent:${callerAgent}` : 'managed';
  if (!MANAGED_AGENT_ALLOWED.has(op)) {
    deny(actor, null, op, args?.thread ?? args?.id ?? null, `managed child agent "${actor}" is not allowed to call "${op}"`);
  }

  const callerFound = callerAgent ? threads.findThreadByKey(callerAgent) : null;
  const callerWs = callerFound?.ws ?? resolveCallerWorkspace(callerAgent);
  const callerSandboxRoot = threads.worktreeWorkspaceRoot(callerFound?.th);

  const requireCallerWs = (target) => {
    if (!callerWs) {
      deny(actor, null, op, target ?? null, `managed child agent "${actor}" has no registered workspace scope for "${op}"`);
    }
    return callerWs;
  };

  const effectivePathRoot = (ws) => callerSandboxRoot || ws.root;

  const checkDirInsideCaller = (rawPath, _label) => {
    if (!rawPath) return null;
    const ws = requireCallerWs(String(rawPath));
    try {
      return threads.resolveInside(effectivePathRoot(ws), rawPath);
    } catch (err) {
      deny(actor, ws.id, op, String(rawPath), err?.message ?? String(err));
    }
  };

  const normalizeCwdAndDir = (cwdVal, dirVal, labelPrefix = '', { preserveExistingThreadDir = false } = {}) => {
    const safeCwd = cwdVal ? checkDirInsideCaller(cwdVal, `${labelPrefix}cwd`) : null;
    if (dirVal !== undefined && dirVal !== null && String(dirVal).trim() !== '') {
      const ws = requireCallerWs(String(dirVal));
      const rootBound = effectivePathRoot(ws);
      const base = safeCwd || rootBound;
      const rawDir = String(dirVal).trim();
      try {
        const candidate = isAbsolute(rawDir) ? resolve(rawDir) : resolve(base, rawDir);
        const safeTarget = threads.resolveInside(rootBound, candidate);
        const relDir = threads.relativeInside(rootBound, safeTarget);
        return { cwd: safeCwd ? ws.root : undefined, dir: relDir };
      } catch (err) {
        deny(actor, ws.id, op, String(dirVal), err?.message ?? String(err));
      }
    }
    if (safeCwd) {
      const ws = requireCallerWs(String(cwdVal));
      if (preserveExistingThreadDir) {
        return { cwd: ws.root, dir: undefined };
      }
      const rootBound = effectivePathRoot(ws);
      const relCwd = threads.relativeInside(rootBound, safeCwd);
      if (relCwd !== '.') {
        return { cwd: ws.root, dir: relCwd };
      }
      return { cwd: ws.root, dir: undefined };
    }
    return { cwd: undefined, dir: undefined };
  };

  const isCallerSelfRef = (raw) => {
    const s = String(raw ?? '').trim();
    if (!s) return false;
    if (s === callerAgent) return true;
    return Boolean(callerFound && (s === callerFound.th.topic || s === callerFound.th.id));
  };

  const checkThreadBelongsToCaller = (targetKey) => {
    if (!targetKey) return null;
    const raw = String(targetKey).trim();
    const ws = requireCallerWs(raw);
    if (callerSandboxRoot) {
      if (isCallerSelfRef(raw)) return callerAgent;
      if (raw.includes(threads.SEP)) {
        const targetWsId = workspaceIdFromKey(raw);
        if (!targetWsId || targetWsId !== ws.id) {
          deny(actor, ws.id, op, raw, `managed child agent "${actor}" cannot access thread outside its workspace`);
        }
      }
      deny(actor, ws.id, op, raw, `isolated managed child agent "${actor}" cannot access sibling room or other thread "${raw}"`);
    }
    const resolved =
      threads.findThreadByKey(raw)?.key ??
      threads.findThread({ cwd: ws.root, topic: raw })?.key ??
      (raw.includes(threads.SEP) ? raw : null);
    const targetWsId = resolved ? workspaceIdFromKey(resolved) : null;
    if (!targetWsId || targetWsId !== ws.id) {
      deny(actor, ws.id, op, raw, `managed child agent "${actor}" cannot access thread outside its workspace`);
    }
    return resolved;
  };

  const checkJobBelongsToCaller = (jobId, { strict = false } = {}) => {
    const ws = requireCallerWs(jobId ? String(jobId) : null);
    const jid = String(jobId ?? '').trim();
    if (!jid || jid === '*') {
      deny(actor, ws.id, op, jid || '*', `managed child agent "${actor}" cannot access wildcard or empty job scope`);
    }
    const found = lookupJobOwner(jid);
    if (found) {
      const ownerWsId = workspaceIdFromKey(found.threadKey);
      if (!ownerWsId || ownerWsId !== ws.id) {
        deny(actor, ws.id, op, jid, `managed child agent "${actor}" cannot access job outside its workspace`);
      }
      if (callerSandboxRoot && found.threadKey !== callerAgent) {
        deny(actor, ws.id, op, jid, `isolated managed child agent "${actor}" cannot access sibling room job "${jid}"`);
      }
      return;
    }
    const stripped = jid.replace(/-[0-9a-z]{7,10}-[0-9a-z]{1,4}$/, '');
    if (callerSandboxRoot && (stripped === jid || stripped !== callerAgent)) {
      deny(actor, ws.id, op, jid, `isolated managed child agent "${actor}" cannot access sibling room job "${jid}"`);
    }
    const sepAt = jid.indexOf(threads.SEP);
    if (sepAt > 0) {
      const prefixWs = jid.slice(0, sepAt);
      if (prefixWs !== ws.id) {
        deny(actor, ws.id, op, jid, `managed child agent "${actor}" cannot access job outside its workspace`);
      }
      if (!strict) return;
    }
    if (strict) {
      deny(actor, ws.id, op, jid, `managed child agent "${actor}" cannot subscribe to unowned job "${jid}"`);
    }
  };

  const checkIsolatedTopic = (topicVal, { existingOnly = false } = {}) => {
    if (!callerSandboxRoot || topicVal === undefined || topicVal === null) return;
    const wanted = String(topicVal).trim();
    if (!wanted || isCallerSelfRef(wanted)) return;
    const ws = requireCallerWs(wanted);
    if (!existingOnly || threads.findThread({ cwd: ws.root, topic: wanted })) {
      deny(actor, ws.id, op, wanted, `isolated managed child agent "${actor}" cannot access sibling room topic "${wanted}"`);
    }
  };

  const enforceIsolatedDispatch = (spec, targetLabel) => {
    if (!callerSandboxRoot) return {};
    const ws = requireCallerWs(targetLabel);
    if (spec?.isolate === false || spec?.worktree === false) {
      deny(actor, ws.id, op, targetLabel, `isolated managed child agent "${actor}" cannot bypass worktree isolation into main repo`);
    }
    if (spec?.baseRef !== undefined && spec?.baseRef !== null && String(spec.baseRef).trim() !== '') {
      deny(actor, ws.id, op, targetLabel, `isolated managed child agent "${actor}" cannot override isolation baseRef`);
    }
    if (spec?.base !== undefined && spec?.base !== null && String(spec.base).trim() !== '') {
      deny(actor, ws.id, op, targetLabel, `isolated managed child agent "${actor}" cannot override isolation base`);
    }
    return { isolate: true };
  };

  const allow = (ws = callerWs) => ({ isManaged: true, actor, callerWs: ws, overrides });

  if (op === 'hello') {
    overrides._scopedWorkspaceId = callerWs?.id ?? '__none__';
    if (callerSandboxRoot) overrides._scopedThreadKey = callerAgent;
    return allow();
  }
  if (op === 'role.list' || op === 'role.get') {
    if (args?.cwd) overrides.cwd = checkDirInsideCaller(args.cwd, 'cwd');
    return allow();
  }
  if (!WORKSPACE_SCOPED_OPS.has(op)) return allow();

  const ws = requireCallerWs(args?.thread ?? args?.jobId ?? args?.workspace ?? args?.cwd ?? null);
  overrides._scopedWorkspaceId = ws.id;

  if (op === 'thread.list') {
    if (args?.cwd) checkDirInsideCaller(args.cwd, 'cwd');
    overrides.cwd = ws.root;
    if (callerSandboxRoot) overrides._scopedThreadKey = callerAgent;
    return allow(ws);
  }
  if (op === 'receipts' || op === 'stats') {
    if (args?.cwd) checkDirInsideCaller(args.cwd, 'cwd');
    if (args?.workspace && String(args.workspace) !== ws.id) {
      deny(actor, ws.id, op, String(args.workspace), `managed child agent "${actor}" cannot inspect ${op} outside its workspace`);
    }
    overrides.workspace = ws.id;
    if (callerSandboxRoot) overrides._scopedThreadKey = callerAgent;
    return allow(ws);
  }
  if (op === 'health' || op === 'provider.list') {
    if (callerSandboxRoot) overrides._scopedThreadKey = callerAgent;
    return allow(ws);
  }
  if (op === 'subscribe') {
    checkJobBelongsToCaller(args?.jobId, { strict: true });
    return allow(ws);
  }
  if (op === 'wait') {
    if (args?.cwd) checkDirInsideCaller(args.cwd, 'cwd');
    overrides.cwd = ws.root;
    if (Array.isArray(args?.jobIds)) {
      for (const jid of args.jobIds) {
        const raw = String(jid ?? '').trim();
        if (!raw || raw === '*' || lookupJobOwner(raw)) {
          checkJobBelongsToCaller(jid);
          continue;
        }
        if (callerSandboxRoot && isCallerSelfRef(raw)) {
          continue;
        }
        if (!callerSandboxRoot) {
          const resolvedThread =
            threads.findThreadByKey(raw)?.key ??
            threads.findThread({ cwd: ws.root, topic: raw })?.key ??
            null;
          if (resolvedThread) {
            checkThreadBelongsToCaller(raw);
            continue;
          }
        }
        checkJobBelongsToCaller(jid);
      }
    }
    if (callerSandboxRoot) overrides._scopedThreadKey = callerAgent;
    return allow(ws);
  }

  if (op === 'run' && args?.reset) {
    deny(actor, ws.id, op, String(args?.thread ?? args?.topic ?? ''), `managed child agent "${actor}" is not allowed to reset thread context`);
  }

  const isExistingTarget = (spec) =>
    Boolean(
      spec?.thread ||
        (spec?.topic !== undefined &&
          spec?.topic !== null &&
          String(spec.topic).trim() !== '' &&
          threads.findThread({ cwd: ws.root, topic: String(spec.topic).trim() })),
    );
  const hasExplicitTopDir = args?.dir !== undefined && args?.dir !== null && String(args.dir).trim() !== '';
  const preserveTopDir =
    op === 'run'
      ? isExistingTarget(args)
      : op === 'fanout' && !hasExplicitTopDir && Array.isArray(args?.targets) && args.targets.some((item) => item && typeof item === 'object' && isExistingTarget(item));
  const isPathNormOp = op === 'run' || op === 'fanout';
  const topNorm = normalizeCwdAndDir(args?.cwd, args?.dir, '', { preserveExistingThreadDir: preserveTopDir });
  if (isPathNormOp) {
    Object.assign(overrides, enforceIsolatedDispatch(args, String(args?.thread ?? args?.topic ?? 'run')));
    if (topNorm.cwd !== undefined) overrides.cwd = topNorm.cwd;
    if (topNorm.dir !== undefined) overrides.dir = topNorm.dir;
  } else {
    overrides.cwd = ws.root;
  }

  const rawTarget = (op === 'thread.cancel' || op === 'tail') && args?.target !== undefined && args?.target !== null
    ? String(args.target).trim()
    : '';
  if (rawTarget) {
    if (args?.jobId) checkJobBelongsToCaller(args.jobId);
    if (lookupJobOwner(rawTarget)) {
      checkJobBelongsToCaller(rawTarget);
      overrides.jobId = rawTarget;
      overrides.target = undefined;
      overrides.thread = undefined;
      overrides.topic = undefined;
    } else {
      overrides.thread = checkThreadBelongsToCaller(rawTarget);
      overrides.jobId = undefined;
      overrides.target = undefined;
      overrides.topic = undefined;
    }
  } else {
    const targetKey = args?.thread ?? null;
    if (targetKey) {
      const resolvedKey = checkThreadBelongsToCaller(targetKey);
      if (resolvedKey && resolvedKey !== targetKey) overrides.thread = resolvedKey;
      if (op === 'run' && args?.model) {
        const existing = threads.findThreadByKey(resolvedKey || targetKey);
        const currentModel = existing?.th?.provider?.model ?? existing?.th?.model ?? '';
        if (existing && String(args.model) !== String(currentModel)) {
          deny(actor, ws.id, op, String(resolvedKey || targetKey), `managed child agent "${actor}" is not allowed to mutate model on existing thread "${resolvedKey || targetKey}"`);
        }
      }
    } else if (args?.topic) {
      checkIsolatedTopic(args.topic, { existingOnly: isPathNormOp });
    }
    if (args?.jobId) {
      checkJobBelongsToCaller(args.jobId);
    }
  }

  if (op === 'fanout' && Array.isArray(args?.targets)) {
    const safeTopCwd = args?.cwd ? checkDirInsideCaller(args.cwd, 'cwd') : null;
    const normalizedTargets = [];
    let targetsChanged = false;
    for (const item of args.targets) {
      if (!item || typeof item !== 'object') {
        const strNorm = preserveTopDir && safeTopCwd ? normalizeCwdAndDir(safeTopCwd, undefined, 'fanout target ') : { cwd: undefined, dir: undefined };
        if (callerSandboxRoot || strNorm.cwd !== undefined || strNorm.dir !== undefined) {
          const nextItem = { cli: String(item), ...(callerSandboxRoot ? { isolate: true } : {}) };
          if (strNorm.cwd !== undefined) nextItem.cwd = strNorm.cwd;
          if (strNorm.dir !== undefined) nextItem.dir = strNorm.dir;
          normalizedTargets.push(nextItem);
          targetsChanged = true;
        } else {
          normalizedTargets.push(item);
        }
        continue;
      }
      if (item.reset) {
        deny(actor, ws.id, op, String(item.thread ?? item.topic ?? ''), `managed child agent "${actor}" is not allowed to reset thread context`);
      }
      const isoPatch = enforceIsolatedDispatch(item, String(item.thread ?? item.topic ?? 'fanout'));
      const hasItemCwd = item.cwd !== undefined && item.cwd !== null && String(item.cwd).trim() !== '';
      const hasItemDir = item.dir !== undefined && item.dir !== null && String(item.dir).trim() !== '';
      const itemNorm =
        hasItemCwd || hasItemDir || preserveTopDir
          ? normalizeCwdAndDir(hasItemCwd ? item.cwd : safeTopCwd || undefined, item.dir, 'fanout target ', {
              preserveExistingThreadDir: isExistingTarget(item),
            })
          : { cwd: undefined, dir: undefined };
      const resolvedItemThread = item.thread ? checkThreadBelongsToCaller(item.thread) : null;
      if (!item.thread && item.topic) checkIsolatedTopic(item.topic, { existingOnly: true });
      const threadChanged = Boolean(resolvedItemThread && resolvedItemThread !== item.thread);
      if (itemNorm.cwd !== undefined || itemNorm.dir !== undefined || Object.keys(isoPatch).length > 0 || threadChanged) {
        const nextItem = { ...item, ...isoPatch };
        if (threadChanged) nextItem.thread = resolvedItemThread;
        if (itemNorm.cwd !== undefined) nextItem.cwd = itemNorm.cwd;
        if (itemNorm.dir !== undefined) nextItem.dir = itemNorm.dir;
        normalizedTargets.push(nextItem);
        targetsChanged = true;
      } else {
        normalizedTargets.push(item);
      }
    }
    if (targetsChanged) overrides.targets = normalizedTargets;
  }

  return allow(ws);
}

export function scopeArgs(op, args) {
  const cleanArgs = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  delete cleanArgs._scopedWorkspaceId;
  delete cleanArgs._scopedThreadKey;
  const rawCallerToken = cleanArgs.callerToken;
  delete cleanArgs.callerToken;

  const { isManaged, actor, overrides } = checkManagedCaller(op, cleanArgs, rawCallerToken);
  const nextArgs = Object.keys(overrides).length ? { ...cleanArgs, ...overrides } : cleanArgs;

  const threadKey = nextArgs?.thread ?? nextArgs?.target ?? null;
  if (!threadKey || !THREAD_ARG_OPS.has(op)) return nextArgs;

  const found = threads.findThreadByKey(threadKey);
  if (found && nextArgs?.cwd) {
    const slotPath = found.th?.isolation?.mode === 'worktree' ? found.th.isolation.slotPath : null;
    try {
      const safeCwd = threads.resolveInside(found.ws.root, nextArgs.cwd);
      return { ...nextArgs, cwd: safeCwd };
    } catch (err) {
      if (!isManaged && slotPath) {
        try {
          const safeSlotCwd = threads.resolveInside(slotPath, nextArgs.cwd);
          return { ...nextArgs, cwd: safeSlotCwd };
        } catch {
        }
      }
      deny(actor, found.ws.id, op, String(nextArgs.cwd), err?.message ?? String(err));
    }
  }
  return nextArgs;
}
