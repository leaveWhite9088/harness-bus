import { isAbsolute, resolve } from 'node:path';
import { pool, resolveManagedToken } from '../core/pool/index.mjs';
import { appendAudit } from '../core/records/index.mjs';
import * as threads from '../core/threads/index.mjs';

export const THREAD_ARG_OPS = new Set([
  'thread.get',
  'thread.update',
  'thread.remove',
  'thread.start',
  'thread.probe',
  'thread.new',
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
  'thread.resolve',
  'thread.transcript',
  'thread.queue',
  'thread.cancel',
  'run',
  'fanout',
  'tail',
  'wait',
  'role.list',
  'role.get',
  'provider.list',
  'cli.models',
  'cli.effort',
  'health',
  'receipts',
]);

const WORKSPACE_SCOPED_OPS = new Set([
  'thread.list',
  'thread.get',
  'thread.resolve',
  'thread.transcript',
  'thread.queue',
  'thread.cancel',
  'run',
  'fanout',
  'tail',
  'wait',
  'receipts',
  'subscribe',
  'health',
  'provider.list',
]);

function deny(actor, project, op, target, detail) {
  appendAudit({ actor, project: project ?? null, op, target: target ?? null, status: 'denied', detail });
  throw new Error(detail);
}

function resolveCallerWorkspace(callerAgent) {
  if (!callerAgent) return null;
  const found = threads.findThreadByKey(callerAgent);
  if (found) return found.ws;
  const sepAt = callerAgent.indexOf(threads.SEP);
  if (sepAt > 0) return threads.getWorkspace(callerAgent.slice(0, sepAt));
  return null;
}

function workspaceIdFromKey(key) {
  if (!key) return null;
  const str = String(key);
  const found = threads.findThreadByKey(str);
  if (found) return found.ws.id;
  const sepAt = str.indexOf(threads.SEP);
  return sepAt > 0 ? str.slice(0, sepAt) : null;
}

function findJobOwnerInPool(jobId) {
  const jid = String(jobId);
  return (
    [...pool.values()].find(
      (a) => a.run?.jobId === jid || a.jobs.has(jid) || a.waitingJobs().some((w) => w.jobId === jid),
    ) ?? null
  );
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
  }

  if (!isManaged) return { isManaged: false, actor: args?.caller ?? 'user', callerWs: null, overrides: {} };

  const actor = callerAgent ? `agent:${callerAgent}` : 'managed';
  if (!MANAGED_AGENT_ALLOWED.has(op)) {
    deny(actor, null, op, args?.thread ?? args?.id ?? null, `managed child agent "${actor}" is not allowed to call "${op}"`);
  }

  const callerWs = resolveCallerWorkspace(callerAgent);

  const requireCallerWs = (target) => {
    if (!callerWs) {
      deny(actor, null, op, target ?? null, `managed child agent "${actor}" has no registered workspace scope for "${op}"`);
    }
    return callerWs;
  };

  const checkDirInsideCaller = (rawPath, _label) => {
    if (!rawPath) return null;
    const ws = requireCallerWs(String(rawPath));
    try {
      return threads.resolveInside(ws.root, rawPath);
    } catch (err) {
      deny(actor, ws.id, op, String(rawPath), err?.message ?? String(err));
    }
  };

  const normalizeCwdAndDir = (cwdVal, dirVal, labelPrefix = '') => {
    const safeCwd = cwdVal ? checkDirInsideCaller(cwdVal, `${labelPrefix}cwd`) : null;
    if (dirVal !== undefined && dirVal !== null && String(dirVal).trim() !== '') {
      const ws = requireCallerWs(String(dirVal));
      const base = safeCwd || ws.root;
      const rawDir = String(dirVal).trim();
      try {
        const candidate = isAbsolute(rawDir) ? resolve(rawDir) : resolve(base, rawDir);
        const safeTarget = threads.resolveInside(ws.root, candidate);
        const relDir = threads.relativeInside(ws.root, safeTarget);
        return { cwd: safeCwd ? ws.root : undefined, dir: relDir };
      } catch (err) {
        deny(actor, ws.id, op, String(dirVal), err?.message ?? String(err));
      }
    }
    if (safeCwd) {
      const ws = requireCallerWs(String(cwdVal));
      const relCwd = threads.relativeInside(ws.root, safeCwd);
      if (relCwd !== '.') {
        return { cwd: ws.root, dir: relCwd };
      }
      return { cwd: ws.root, dir: undefined };
    }
    return { cwd: undefined, dir: undefined };
  };

  const checkThreadBelongsToCaller = (targetKey) => {
    if (!targetKey) return;
    const ws = requireCallerWs(String(targetKey));
    const targetWsId = workspaceIdFromKey(targetKey);
    if (!targetWsId || targetWsId !== ws.id) {
      deny(actor, ws.id, op, String(targetKey), `managed child agent "${actor}" cannot access thread outside its workspace`);
    }
  };

  const checkJobBelongsToCaller = (jobId, { strict = false } = {}) => {
    const ws = requireCallerWs(jobId ? String(jobId) : null);
    const jid = String(jobId ?? '').trim();
    if (!jid || jid === '*') {
      deny(actor, ws.id, op, jid || '*', `managed child agent "${actor}" cannot access wildcard or empty job scope`);
    }
    const owner = findJobOwnerInPool(jid);
    if (owner) {
      const ownerWsId = workspaceIdFromKey(owner.name);
      if (!ownerWsId || ownerWsId !== ws.id) {
        deny(actor, ws.id, op, jid, `managed child agent "${actor}" cannot access job outside its workspace`);
      }
      return;
    }
    const sepAt = jid.indexOf(threads.SEP);
    if (sepAt > 0) {
      const prefixWs = jid.slice(0, sepAt);
      if (prefixWs !== ws.id) {
        deny(actor, ws.id, op, jid, `managed child agent "${actor}" cannot access job outside its workspace`);
      }
      return;
    }
    if (strict) {
      deny(actor, ws.id, op, jid, `managed child agent "${actor}" cannot subscribe to unowned job "${jid}"`);
    }
  };

  if (op === 'hello') {
    overrides._scopedWorkspaceId = callerWs?.id ?? '__none__';
    return { isManaged: true, actor, callerWs, overrides };
  }

  if (op === 'role.list' || op === 'role.get') {
    if (args?.cwd) checkDirInsideCaller(args.cwd, 'cwd');
    return { isManaged: true, actor, callerWs, overrides };
  }

  if (!WORKSPACE_SCOPED_OPS.has(op)) {
    return { isManaged: true, actor, callerWs, overrides };
  }

  const ws = requireCallerWs(args?.thread ?? args?.jobId ?? args?.workspace ?? args?.cwd ?? null);
  overrides._scopedWorkspaceId = ws.id;

  if (op === 'thread.list') {
    if (args?.cwd) checkDirInsideCaller(args.cwd, 'cwd');
    overrides.cwd = ws.root;
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  if (op === 'receipts') {
    if (args?.workspace && String(args.workspace) !== ws.id) {
      deny(actor, ws.id, op, String(args.workspace), `managed child agent "${actor}" cannot inspect receipts outside its workspace`);
    }
    overrides.workspace = ws.id;
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  if (op === 'health' || op === 'provider.list') {
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  if (op === 'subscribe') {
    checkJobBelongsToCaller(args?.jobId, { strict: true });
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  if (op === 'wait') {
    if (Array.isArray(args?.jobIds)) {
      for (const jid of args.jobIds) checkJobBelongsToCaller(jid);
    }
    return { isManaged: true, actor, callerWs: ws, overrides };
  }

  if (op === 'run' && args?.reset) {
    deny(actor, ws.id, op, String(args?.thread ?? args?.topic ?? ''), `managed child agent "${actor}" is not allowed to reset thread context`);
  }

  const targetKey = args?.thread ?? null;
  if (targetKey) {
    checkThreadBelongsToCaller(targetKey);
    if (op === 'run' && args?.model) {
      const existing = threads.findThreadByKey(targetKey);
      const currentModel = existing?.th?.provider?.model ?? existing?.th?.model ?? '';
      if (existing && String(args.model) !== String(currentModel)) {
        deny(actor, ws.id, op, String(targetKey), `managed child agent "${actor}" is not allowed to mutate model on existing thread "${targetKey}"`);
      }
    }
  }
  if (args?.jobId) {
    checkJobBelongsToCaller(args.jobId);
  }

  const isPathNormOp = op === 'thread.resolve' || op === 'run' || op === 'fanout';
  const topNorm = normalizeCwdAndDir(args?.cwd, args?.dir);
  if (isPathNormOp) {
    if (topNorm.cwd !== undefined) overrides.cwd = topNorm.cwd;
    if (topNorm.dir !== undefined) overrides.dir = topNorm.dir;
  }

  if (op === 'fanout' && Array.isArray(args?.targets)) {
    const safeTopCwd = args?.cwd ? checkDirInsideCaller(args.cwd, 'cwd') : null;
    const normalizedTargets = [];
    let targetsChanged = false;
    for (const item of args.targets) {
      if (!item || typeof item !== 'object') {
        normalizedTargets.push(item);
        continue;
      }
      if (item.thread) checkThreadBelongsToCaller(item.thread);
      if (item.reset) {
        deny(actor, ws.id, op, String(item.thread ?? item.topic ?? ''), `managed child agent "${actor}" is not allowed to reset thread context`);
      }
      const itemBaseCwd = item.cwd ?? (safeTopCwd || undefined);
      const itemNorm = normalizeCwdAndDir(itemBaseCwd, item.dir, 'fanout target ');
      if (itemNorm.cwd !== undefined || itemNorm.dir !== undefined) {
        const nextItem = { ...item };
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

  return { isManaged: true, actor, callerWs: ws, overrides };
}

export function scopeArgs(op, args) {
  const cleanArgs = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  delete cleanArgs._scopedWorkspaceId;
  const rawCallerToken = cleanArgs.callerToken;
  delete cleanArgs.callerToken;

  const { actor, overrides } = checkManagedCaller(op, cleanArgs, rawCallerToken);
  const nextArgs = Object.keys(overrides).length ? { ...cleanArgs, ...overrides } : cleanArgs;

  const threadKey = nextArgs?.thread ?? null;
  if (!threadKey || !THREAD_ARG_OPS.has(op)) return nextArgs;

  const found = threads.findThreadByKey(threadKey);
  if (found && nextArgs?.cwd) {
    try {
      const safeCwd = threads.resolveInside(found.ws.root, nextArgs.cwd);
      return { ...nextArgs, cwd: safeCwd };
    } catch (err) {
      deny(actor, found.ws.id, op, String(nextArgs.cwd), err?.message ?? String(err));
    }
  }
  return nextArgs;
}
