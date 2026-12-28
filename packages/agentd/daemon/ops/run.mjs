import { isAbsolute, resolve } from 'node:path';
import { CONFIG } from '../../core/base/index.mjs';
import { enrichAuthError, formatAuthHint, hasAuthHint } from '../../core/env/index.mjs';
import {
  effectiveEffortOf,
  effectiveModelOf,
  findJobOwner,
  getAgent,
  hasInflightJob,
  inflightJobsForAgent,
  isJobInflight,
  lookupJobOwner,
  pool,
  providerChoiceOf,
  saved,
  trackInflightJob,
  untrackInflightJob,
} from '../../core/pool/index.mjs';
import { channelsForCli } from '../../core/providers/index.mjs';
import { appendAudit, appendReceipt, clearInterrupted, fitReply, journalEnd, journalStart } from '../../core/records/index.mjs';
import * as threads from '../../core/threads/index.mjs';
import { allocEvent, onEvent, publish, subscribe } from '../events.mjs';

function providerIdOf(agent, fallbackThread = null) {
  for (const raw of [providerChoiceOf(agent?.spec), fallbackThread?.provider]) {
    if (raw && typeof raw === 'object' && raw.id) return String(raw.id);
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return null;
}

function liveQueueState(agent, jobId, fallbackAhead = 0) {
  const waiting = typeof agent?.waitingJobs === 'function' ? agent.waitingJobs() : [];
  const idx = waiting.findIndex((w) => w?.jobId === jobId);
  if (idx >= 0) {
    const ahead = idx + (agent.run || agent.line?.activeJobId ? 1 : 0);
    if (ahead > 0) return { state: 'queued', running: false, queued: true, ahead };
  }
  if (!agent?.run && !agent?.line?.activeJobId && !waiting.length && !agent?.jobs?.has(jobId) && fallbackAhead > 0) {
    return { state: 'queued', running: false, queued: true, ahead: fallbackAhead };
  }
  return { state: 'running', running: true, queued: false, ahead: 0 };
}

function activeJobIds(key) {
  const agent = pool.get(key);
  return new Set([
    agent?.run?.jobId,
    agent?.line?.activeJobId,
    ...(agent?.waitingJobs?.() ?? []).map((w) => w.jobId),
    ...inflightJobsForAgent(key),
  ].filter(Boolean));
}

const authHintOpts = (cli, providerId) => (providerId ? { providerId } : { channels: channelsForCli(cli) });

function auditDeny(actor, project, target, detail) {
  appendAudit({ actor, project: project ?? null, op: 'run', target: target ?? null, status: 'denied', detail });
  throw new Error(detail);
}

function tailSnapshot(a, jobId, mode = 'summary') {
  const snap = a.tail(jobId);
  const waiting = jobId && a.queuedJobs?.get(jobId);
  if (!snap && waiting) {
    const { ahead } = liveQueueState(a, jobId);
    return {
      jobId, thread: a.name, agent: a.name, cli: a.type, topic: threads.findThreadByKey(a.name)?.th?.topic ?? null,
      phase: 'queued', running: false, queued: true, ahead, elapsedMs: Math.max(0, Date.now() - waiting.at),
    };
  }
  if (!snap) return null;
  let reply = snap.reply ?? null;
  if (!snap.running && !reply) {
    reply = fitReply(snap.jobId, snap.text ?? '');
    const rec = a.jobs.get(snap.jobId);
    if (rec) rec.reply = reply;
  }
  const found = threads.findThreadByKey(a.name);
  const snapMetrics = { model: snap.model ?? snap.metrics?.model, effort: snap.effort ?? snap.metrics?.effort };
  const resolvedModel = effectiveModelOf(a, { metrics: snapMetrics, fallback: found?.th?.model, provider: found?.th?.provider });
  const resolvedEffort = effectiveEffortOf(a, { metrics: snapMetrics, fallback: found?.th?.effort });
  const { providerId: snapProviderId, ...snapRest } = snap;
  const resolvedProviderId = snapProviderId !== undefined ? snapProviderId : providerIdOf(a, found?.th);
  const base = {
    ...snapRest,
    thread: a.name,
    agent: a.name,
    cli: a.type ?? null,
    topic: found?.th?.topic ?? null,
    model: resolvedModel,
    effort: resolvedEffort,
    ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
    reply,
  };
  if (mode === 'tools') {
    return {
      jobId: base.jobId,
      thread: base.thread,
      cli: base.cli,
      topic: base.topic,
      model: base.model,
      effort: base.effort,
      ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
      running: base.running,
      phase: base.phase,
      upstreamRetry: base.upstreamRetry ?? null,
      elapsedMs: base.elapsedMs,
      idleMs: base.idleMs,
      toolCalls: base.toolCalls,
      openTools: base.openTools,
      openToolMs: base.openToolMs,
      openToolSummary: base.openToolSummary,
      lastTool: base.lastTool,
      recentTools: base.recentTools,
      chars: base.chars ?? 0,
      thinkingChars: base.thinkingChars ?? 0,
      thinkingRecent60s: base.thinkingRecent60s ?? 0,
      lastThoughtMs: base.lastThoughtMs ?? null,
      thoughtTail: base.thoughtTail ?? null,
      error: base.metrics?.error ?? null,
      outcome: base.metrics?.outcome ?? null,
    };
  }
  if (mode === 'summary') {
    const { pendingThought: _pt, text: _tx, ...rest } = base;
    return {
      ...rest,
      preview:
        reply?.text ??
        (typeof base.text === 'string'
          ? base.text.slice(-1200)
          : typeof base.textTail === 'string'
            ? base.textTail.slice(-1200)
            : ''),
    };
  }
  return base;
}

function serverMaxDepth() {
  const raw = process.env.AGENTD_MAX_DEPTH ?? CONFIG?.limits?.maxDepth ?? 1;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function resolveDelegationContext({ callerAgent, maxDepth }) {
  let parent = null;
  try {
    parent = getAgent(callerAgent);
  } catch {
    parent = null;
  }
  const activeRun = parent?.run ?? null;
  const parentDepth = activeRun ? (activeRun.callDepth ?? 1) : null;
  const parentChain = activeRun?.callChain?.length ? activeRun.callChain : activeRun ? [callerAgent] : null;
  const cap = serverMaxDepth();
  const requested = Number(maxDepth);
  const limit = Number.isFinite(requested) && requested >= 1 ? Math.min(Math.floor(requested), cap) : cap;
  return { activeRun, parentDepth, parentChain, limit };
}

function checkCallChain(targetName, { callerAgent, maxDepth }) {
  if (!callerAgent) return { callDepth: 1, callChain: targetName ? [targetName] : [] };
  const { activeRun, parentDepth, parentChain, limit } = resolveDelegationContext({ callerAgent, maxDepth });
  const callerWsId = threads.findThreadByKey(callerAgent)?.ws?.id ?? null;
  const actor = `agent:${callerAgent}`;
  if (!activeRun) auditDeny(actor, callerWsId, targetName, `managed child agent "${callerAgent}" has no active turn for cross-CLI delegation`);
  if (targetName && (targetName === callerAgent || parentChain.includes(targetName))) {
    auditDeny(actor, callerWsId, targetName, `circular cross-CLI delegation refused: ${[...parentChain, targetName].join(' -> ')}`);
  }
  if (parentDepth >= limit) {
    auditDeny(actor, callerWsId, targetName, `cross-CLI delegation depth limit reached (caller "${callerAgent}" is at depth ${parentDepth}, maxDepth=${limit})`);
  }
  return {
    callDepth: parentDepth + 1,
    callChain: targetName ? [...parentChain, targetName] : [...parentChain],
  };
}

async function executeRun(params, sock) {
  const runEntryAt = Date.now();
  const {
    thread,
    cwd,
    topic,
    title,
    cli,
    role,
    model,
    effort,
    provider,
    dir,
    isolate,
    worktree,
    baseRef,
    base,
    prompt,
    timeoutMs,
    waitMs,
    reset,
    sessionId,
    async: isAsync,
    subscribe: wantSub,
    caller,
    callerAgent,
    maxDepth,
    _scopedWorkspaceId,
  } = params ?? {};

  const wantIsolate = isolate !== undefined ? isolate : worktree !== undefined ? worktree : null;
  const wantBaseRef = baseRef ?? base ?? null;

  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('prompt is required');
  }
  if (sessionId !== undefined && sessionId !== null && String(sessionId).trim() !== '') {
    throw new Error('threads are 1:1 with sessions; cannot target an arbitrary sessionId in run');
  }

  const isManaged = Boolean(callerAgent) || caller === 'managed' || Boolean(_scopedWorkspaceId);
  let targetKey = thread ?? null;
  if (targetKey) {
    targetKey = threads.resolveThreadTarget({
      thread: targetKey,
      cwd,
      allowCrossWorkspaceHint: !isManaged,
      suggestTopicFlag: true,
    }).key;
  }
  if (callerAgent) {
    let previewKey = targetKey;
    if (!previewKey && cwd && topic) {
      try {
        previewKey = threads.findThread({ cwd, topic })?.key ?? null;
      } catch {
        previewKey = null;
      }
    }
    checkCallChain(previewKey, { callerAgent, maxDepth });
  }

  let resolvedMeta = null;
  let createdThread = false;
  if (!targetKey) {
    if (!cwd) throw new Error('thread key or cwd is required');
    let res;
    try {
      res = await threads.resolveThread({
        cwd,
        topic,
        ...(title !== undefined ? { title } : {}),
        cli,
        role,
        model,
        effort,
        provider,
        dir,
        isolate: wantIsolate,
        baseRef: wantBaseRef,
        allowMutateExisting: !isManaged,
      });
    } catch (err) {
      if (isManaged && /not allowed to mutate/i.test(err?.message ?? '')) {
        const actor = callerAgent ? `agent:${callerAgent}` : 'managed';
        const callerWsId = callerAgent ? (threads.findThreadByKey(callerAgent)?.ws?.id ?? null) : null;
        appendAudit({ actor, project: callerWsId, op: 'run', target: topic ?? null, status: 'denied', detail: err.message });
      }
      throw err;
    }
    targetKey = res.key;
    resolvedMeta = res.thread;
    createdThread = Boolean(res.created);
    publish(allocEvent('threads.changed', { workspaceId: res.thread.workspaceId, thread: targetKey }));
  }

  let a = getAgent(targetKey);
  const { callDepth, callChain } = checkCallChain(a.name, { callerAgent, maxDepth });

  const found = threads.findThreadByKey(a.name);
  if (!resolvedMeta && found) {
    threads.assertIsolationImmutable(found.th, { isolate: wantIsolate, baseRef: wantBaseRef });
  }
  const hasExplicitTitle = title !== undefined;
  const hasExplicitConfig =
    cli !== undefined || role !== undefined || model !== undefined || effort !== undefined || provider !== undefined;
  let directWriteNotice = resolvedMeta?.directWriteNotice ?? null;
  const cliFallbackNotice = resolvedMeta?.cliFallbackNotice ?? null;
  if (!resolvedMeta && (hasExplicitConfig || hasExplicitTitle)) {
    if (!found) {
      if (model && String(model) !== String(a.preferModel ?? '')) {
        throw new Error(`cannot hot-switch model on live instance "${a.name}"; update thread config while idle`);
      }
    } else {
      try {
        const updatedView = await threads.updateThread(a.name, {
          ...(hasExplicitTitle ? { title } : {}),
          ...(cli !== undefined ? { type: cli } : {}),
          ...(role !== undefined ? { role } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(provider !== undefined ? { provider } : {}),
          allowMutate: !isManaged,
        });
        if (updatedView?.directWriteNotice) directWriteNotice = updatedView.directWriteNotice;
      } catch (err) {
        if (isManaged && /not allowed to mutate/i.test(err?.message ?? '')) {
          const actor = callerAgent ? `agent:${callerAgent}` : 'managed';
          appendAudit({ actor, project: found.ws?.id ?? null, op: 'run', target: a.name, status: 'denied', detail: err.message });
        }
        throw err;
      }
      a = getAgent(targetKey);
      publish(allocEvent('threads.changed', { workspaceId: found.ws.id, thread: a.name }));
    }
  }

  threads.assertThreadConfigured(a.name);

  if (reset && isManaged) {
    const actor = callerAgent ? `agent:${callerAgent}` : 'managed';
    auditDeny(actor, found?.ws?.id ?? null, a.name, `managed child agent "${actor}" is not allowed to reset thread context`);
  }

  if (reset && a.inUse) {
    throw new Error(`cannot reset context while thread "${a.name}" is busy; stop the current task or wait for it to finish`);
  }
  if (wantBaseRef && found?.th?.isolation?.mode === 'worktree' && a.inUse && String(wantBaseRef).trim() !== (found.th.isolation.baseRef ?? null)) {
    throw new Error(`cannot switch isolation baseRef while thread "${a.name}" is busy; stop the current task or wait for it to finish`);
  }

  if (!resolvedMeta && found) threads.touchThreadByKey(a.name);
  const latestFound = threads.findThreadByKey(a.name);
  const runProviderId = providerIdOf(a, latestFound?.th ?? resolvedMeta);
  const taskId = `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const taskTitle = latestFound?.th?.title ?? found?.th?.title ?? resolvedMeta?.title ?? null;
  const task = {
    taskId,
    caller: caller ?? (callerAgent ? `agent:${callerAgent}` : 'user'),
    thread: a.name,
    topic: latestFound?.th?.topic ?? found?.th?.topic ?? resolvedMeta?.topic ?? null,
    ...(taskTitle ? { title: taskTitle } : {}),
    workspaceRoot: latestFound?.ws?.root ?? found?.ws?.root ?? resolvedMeta?.workspaceRoot ?? null,
    cli: a.type,
    role: a.role ?? null,
    ...(runProviderId ? { providerId: runProviderId } : {}),
    ...(directWriteNotice ? { directWriteNotice } : {}),
    ...(cliFallbackNotice ? { cliFallbackNotice } : {}),
  };

  let consumedHandoff = null;
  const launchPrompt = (prep) => {
    let effectiveCwd;
    if (prep?.isolated) {
      const wsSlotRoot = threads.worktreeWorkspaceRoot(found.th) || found.th.isolation.slotPath;
      if (dir !== undefined && dir !== null && String(dir).trim() !== '' && !createdThread) {
        let relTarget = String(dir);
        if (isAbsolute(relTarget)) {
          try {
            relTarget = threads.relativeInside(found.ws.root, relTarget);
          } catch {
          }
        } else if (cwd) {
          try {
            const baseCwd = threads.resolveInside(found.ws.root, cwd);
            relTarget = threads.relativeInside(found.ws.root, resolve(baseCwd, relTarget));
          } catch {
          }
        }
        effectiveCwd = threads.resolveInside(wsSlotRoot, isAbsolute(relTarget) ? resolve(relTarget) : resolve(wsSlotRoot, relTarget));
      } else {
        effectiveCwd = prep.cwd;
      }
    } else if (createdThread && resolvedMeta) {
      effectiveCwd = resolvedMeta.cwd;
    } else if (found) {
      const boundCwd = threads.resolveInside(found.ws.root, found.th.dir || '.');
      if (dir !== undefined && dir !== null && String(dir).trim() !== '') {
        const baseCwd = cwd ? threads.resolveInside(found.ws.root, cwd) : found.ws.root;
        effectiveCwd = threads.resolveInside(found.ws.root, isAbsolute(String(dir)) ? resolve(String(dir)) : resolve(baseCwd, String(dir)));
      } else {
        effectiveCwd = boundCwd;
      }
    } else if (cwd) {
      effectiveCwd = cwd;
    }
    const preambles = [];
    if (prep?.rebuilt) {
      preambles.push('[Harness Bus 隔离房间提示：本会话的隔离工作树已按主目录最新代码原地重建，请基于当前工作目录中的最新源码继续处理。]');
    }
    if (!reset) {
      consumedHandoff = threads.takePendingHandoff(a.name);
      const handoffPrefix = threads.formatPendingHandoffPrefix(consumedHandoff);
      if (handoffPrefix) preambles.push(handoffPrefix);
    }
    const promptForAgent = preambles.length ? `${preambles.join('\n\n---\n\n')}\n\n---\n\n${prompt}` : prompt;
    try {
      return a.startPrompt(promptForAgent, {
        timeoutMs,
        cwd: effectiveCwd,
        reset,
        callDepth,
        callChain,
        meta: { taskId: task.taskId },
        ...(preambles.length ? { display: prompt } : {}),
      });
    } catch (err) {
      if (consumedHandoff) {
        threads.restorePendingHandoff(a.name, consumedHandoff);
        consumedHandoff = null;
      }
      throw err;
    }
  };

  let prep = null;
  let started;
  if (found) {
    const locked = await threads.runWithPreparedThread(a.name, { baseRef: wantBaseRef, reset: Boolean(reset) }, launchPrompt);
    prep = locked.prep;
    started = locked.out;
    if (prep?.created) {
      publish(allocEvent('threads.changed', { workspaceId: found.ws.id, thread: a.name }));
    }
  } else {
    started = launchPrompt(null);
  }

  const threadObj = latestFound?.th ?? found?.th ?? resolvedMeta;
  const modelMeta = (metrics = null) => ({
    model: effectiveModelOf(a, { metrics, fallback: threadObj?.model, provider: threadObj?.provider }),
    effort: effectiveEffortOf(a, { metrics, fallback: threadObj?.effort }),
  });
  const receiptModelOf = (metrics = null) =>
    effectiveModelOf(a, { metrics, fallback: threadObj?.model, provider: threadObj?.provider, preferModelName: true });

  const finish = async (result, error) => {
    try {
      journalEnd(started.jobId);
      let payloadResult = result;
      if (!error && result) {
        const reply = fitReply(started.jobId, result.text ?? '');
        const rec = a.jobs.get(started.jobId);
        if (rec) rec.reply = reply;
        payloadResult = { ...result, reply };
      }
      const isCancelled =
        error?.kind === 'cancelled' ||
        payloadResult?.stopReason === 'cancelled' ||
        payloadResult?.metrics?.outcome === 'cancelled';
      if (consumedHandoff && (error?.neverStarted || payloadResult?.neverStarted)) {
        threads.restorePendingHandoff(a.name, consumedHandoff);
      }
      consumedHandoff = null;
      const isolation = prep?.isolated
        ? await threads
            .finishThreadIsolationTurn(a.name, {
              ok: !error && !isCancelled,
              cancelled: isCancelled,
              neverStarted: Boolean(error?.neverStarted),
              error,
            })
            .catch(() => null)
        : null;
      if (isolation && found) {
        publish(allocEvent('threads.changed', { workspaceId: found.ws.id, thread: a.name }));
      }
      const mm = modelMeta(error ? error.metrics : payloadResult?.metrics);
      const curTh = threads.findThreadByKey(a.name)?.th ?? null;
      const handoffSuggested = threads.evaluateHandoffSuggestion({
        context: payloadResult?.metrics?.context ?? a.status?.().context ?? null,
        compactions: saved(a.name, a.sessionId ?? a.preferSession)?.compactions ?? 0,
        unstable: Boolean(a.unstable),
        pendingHandoff: curTh?.pendingHandoff ?? null,
      });
      const ev = allocEvent('job.done', {
        jobId: started.jobId,
        ...task,
        ...mm,
        agent: a.name,
        ...(isCancelled ? { cancelled: true } : {}),
        ...(isolation ? { isolation } : {}),
        ...(handoffSuggested ? { handoffSuggested } : {}),
        ...(error
          ? { error: error.message, metrics: error.metrics ?? { error: error.message, attention: [], health: 'error' } }
          : { result: payloadResult }),
      });
      if (!error?.neverStarted) {
        const mForReceipt = error ? ev.metrics : payloadResult?.metrics;
        ev.receipt = appendReceipt(
          a.name,
          error ? { metrics: ev.metrics, sessionId: error.sessionId ?? null } : payloadResult,
          prompt,
          ev.id,
          { ...task, ...mm, receiptModel: receiptModelOf(mForReceipt) },
        );
      }
      untrackInflightJob(started.jobId);
      publish(ev);
      return ev;
    } finally {
      untrackInflightJob(started.jobId);
    }
  };

  trackInflightJob(started.jobId, a.name);
  let settled;
  try {
    settled = started.done.then(
      async (r) => ({ ok: true, ev: await finish(r), result: r }),
      async (e) => ({ ok: false, ev: await finish(null, e), error: e }),
    );
    if (wantSub && sock) subscribe(sock, started.jobId);

    const startMm = modelMeta();
    task.queued = started.ahead > 0;
    task.ahead = started.ahead;
    journalStart({
      jobId: started.jobId,
      agent: a.name,
      project: a.project,
      prompt,
      ...task,
      ...(startMm.model ? { model: startMm.model } : {}),
    });
    clearInterrupted(a.name);
    publish(
      allocEvent('job.started', {
        jobId: started.jobId,
        ...task,
        agent: a.name,
        sessionId: a.sessionId,
        prompt: prompt.slice(0, 160),
      }),
    );
  } catch (err) {
    untrackInflightJob(started.jobId);
    throw err;
  }

  if (isAsync) {
    const live = liveQueueState(a, started.jobId, started.ahead);
    return {
      jobId: started.jobId,
      async: true,
      ...task,
      ...live,
      ...modelMeta(),
      ...(prep?.isolated ? { isolation: prep.isolation } : {}),
    };
  }

  const finalizeOutcome = (outcome) => {
    if (!outcome.ok && !outcome.ev.cancelled) throw enrichAuthError(a.type, outcome.error, authHintOpts(a.type, runProviderId));
    const finalRes = outcome.ok
      ? outcome.ev.result ?? outcome.result
      : { stopReason: 'cancelled', metrics: outcome.ev.metrics, neverStarted: Boolean(outcome.error.neverStarted) };
    return {
      ...finalRes,
      jobId: started.jobId,
      ...task,
      ...modelMeta(finalRes?.metrics),
      ...(outcome.ev.cancelled ? { cancelled: true } : {}),
      ...(outcome.ev.isolation ? { isolation: outcome.ev.isolation } : {}),
      ...(outcome.ev.handoffSuggested ? { handoffSuggested: outcome.ev.handoffSuggested } : {}),
      receipt: outcome.ev.receipt,
    };
  };

  const softWait = Number(waitMs);
  if (Number.isFinite(softWait) && softWait > 0) {
    const remainingWait = Math.max(1, softWait - (Date.now() - runEntryAt));
    let timer = null;
    const outcome = await Promise.race([
      settled,
      new Promise((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout({ timedOut: true }), remainingWait);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.timedOut) {
      const live = liveQueueState(a, started.jobId, started.ahead);
      return {
        jobId: started.jobId,
        timedOut: true,
        ...task,
        ...live,
        ...modelMeta(),
        ...(prep?.isolated ? { isolation: prep.isolation } : {}),
        tail: tailSnapshot(a, started.jobId, 'tools'),
      };
    }
    return finalizeOutcome(outcome);
  }

  return finalizeOutcome(await settled);
}

export function runOps(_ctx) {
  return {
    run: (params, sock) => executeRun(params, sock),

    fanout: async ({ cwd, dir, title, isolate, worktree, baseRef, base, prompt, targets, timeoutMs, waitMs, async: isAsync, caller, callerAgent, maxDepth, _scopedWorkspaceId } = {}, sock) => {
      if (!Array.isArray(targets) || targets.length === 0) throw new Error('targets array (1-8 items) is required');
      if (targets.length > 8) throw new Error('fanout supports at most 8 targets at once');
      const topIsolate = isolate !== undefined ? isolate : worktree;
      const topBase = baseRef ?? base;

      const startedAt = Date.now();
      const settled = await Promise.allSettled(
        targets.map((t, index) => {
          const item = typeof t === 'string' ? { cli: t } : t;
          const itemPrompt = item.prompt || prompt;
          const itemAsync = Boolean(item.async ?? isAsync);
          const hasItemIso = item.isolate !== undefined || item.worktree !== undefined;
          const hasItemBase = item.baseRef !== undefined || item.base !== undefined;
          const rawItemIso = item.isolate !== undefined ? item.isolate : item.worktree;
          const rawItemBase = item.baseRef ?? item.base;
          const itemIsolate = hasItemIso ? rawItemIso : hasItemBase && topIsolate === false ? undefined : topIsolate;
          const itemBase = hasItemBase ? rawItemBase : rawItemIso === false ? undefined : topBase;
          return executeRun(
            {
              ...(item.thread ? { thread: item.thread } : {}),
              cwd: item.cwd || cwd,
              ...(item.topic !== undefined ? { topic: item.topic } : {}),
              ...(item.title !== undefined ? { title: item.title } : title !== undefined ? { title } : {}),
              ...(item.cli !== undefined ? { cli: item.cli } : {}),
              ...(item.role !== undefined ? { role: item.role } : {}),
              ...(item.model !== undefined ? { model: item.model } : {}),
              ...(item.effort !== undefined ? { effort: item.effort } : {}),
              ...(item.provider !== undefined ? { provider: item.provider } : {}),
              ...(item.dir !== undefined ? { dir: item.dir } : dir !== undefined ? { dir } : {}),
              ...(itemIsolate !== undefined ? { isolate: itemIsolate } : {}),
              ...(itemBase !== undefined ? { baseRef: itemBase } : {}),
              prompt: itemPrompt,
              timeoutMs: item.timeoutMs ?? timeoutMs,
              waitMs: itemAsync ? undefined : (item.waitMs ?? waitMs),
              ...(itemAsync ? { async: true } : {}),
              reset: item.reset,
              caller,
              callerAgent,
              maxDepth,
              _scopedWorkspaceId,
            },
            sock,
          ).then((res) => ({
            index, target: item, ...res,
            ...(res.cancelled ? { ok: false, error: 'cancelled' } : { ok: true }),
          }));
        }),
      );

      const results = settled.map((s, index) => {
        const target = typeof targets[index] === 'string' ? { cli: targets[index] } : targets[index];
        if (s.status === 'fulfilled') return s.value;
        const errMsg = s.reason?.message ?? String(s.reason);
        const foundTh = target?.thread
          ? (threads.tryFindThreadTarget({ thread: target.thread, cwd: target.cwd || cwd })?.th ?? null)
          : null;
        const cliName = target?.cli ?? foundTh?.type ?? null;
        const targetProv =
          target?.provider === null || target?.provider === ''
            ? null
            : typeof target?.provider === 'string' && target.provider.trim()
              ? target.provider.trim()
              : providerIdOf(null, foundTh);
        const authHint = hasAuthHint(errMsg) ? null : formatAuthHint(cliName, errMsg, authHintOpts(cliName, targetProv));
        return {
          index,
          target,
          ok: false,
          cli: cliName,
          role: target?.role ?? null,
          ...(targetProv ? { providerId: targetProv } : {}),
          error: errMsg,
          ...(authHint ? { authHint } : {}),
        };
      });

      return {
        totalMs: Date.now() - startedAt,
        succeeded: results.filter((r) => r.ok && !r.timedOut && !r.async).length,
        running: results.filter((r) => r.ok && (r.timedOut || r.async)).length,
        failed: results.filter((r) => !r.ok).length,
        results,
      };
    },

    tail: ({ target, thread, jobId, cwd, topic, mode = 'summary', caller, callerAgent, _scopedWorkspaceId } = {}) => {
      const isManaged = Boolean(callerAgent || caller === 'managed' || _scopedWorkspaceId);
      if (target && !thread && !jobId) {
        const raw = String(target).trim();
        const owner = findJobOwner(raw);
        if (owner) return tailSnapshot(owner, raw, mode);
        const key = threads.resolveThreadTarget({ thread: raw, cwd, allowCrossWorkspaceHint: !isManaged }).key;
        return tailSnapshot(getAgent(key), undefined, mode);
      }
      if (thread || (cwd && topic)) {
        const key = threads.resolveThreadTarget({ thread, cwd, topic, allowCrossWorkspaceHint: !isManaged }).key;
        return tailSnapshot(getAgent(key), jobId, mode);
      }
      if (!jobId) throw new Error('thread, cwd+topic, or jobId is required');
      const owner = findJobOwner(jobId);
      if (!owner) return null;
      return tailSnapshot(owner, jobId, mode);
    },

    wait: async ({ jobIds = null, cwd = null, timeoutMs = 60_000, stallWarnMs = 120_000, caller = null, callerAgent = null, _scopedWorkspaceId = null, _scopedThreadKey = null } = {}, sock = null) => {
      const isManaged = Boolean(callerAgent || caller === 'managed' || _scopedWorkspaceId || _scopedThreadKey);
      const inScope = (agentName) => {
        const n = String(agentName ?? '');
        if (_scopedThreadKey) return n === _scopedThreadKey;
        return !_scopedWorkspaceId || n.startsWith(`${_scopedWorkspaceId}${threads.SEP}`);
      };
      const resolvedIdleThreads = [];
      let watchSet = null;
      if (Array.isArray(jobIds) && jobIds.length) {
        watchSet = new Set();
        for (const item of jobIds) {
          const raw = String(item).trim();
          if (isJobInflight(raw) || lookupJobOwner(raw)) {
            watchSet.add(raw);
            continue;
          }
          const matched = threads.findThreadByKey(raw) ?? (cwd ? threads.findThread({ cwd, topic: raw }) : null);
          if (matched && inScope(matched.key)) {
            const activeIds = activeJobIds(matched.key);
            if (activeIds.size) {
              for (const jid of activeIds) watchSet.add(jid);
            } else {
              const agent = pool.get(matched.key);
              const latestJob = agent?.jobs?.size ? [...agent.jobs.values()].at(-1) : null;
              if (latestJob?.jobId) {
                watchSet.add(latestJob.jobId);
              } else {
                resolvedIdleThreads.push({ thread: matched.key, topic: matched.th?.topic ?? raw });
              }
            }
          } else {
            watchSet.add(raw);
          }
        }
        if (watchSet.size === 0 && resolvedIdleThreads.length > 0) {
          return {
            reason: 'idle',
            jobIds: [],
            threads: resolvedIdleThreads,
          };
        }
      }

      const listActive = () => {
        const active = [];
        for (const a of pool.values()) {
          if (!inScope(a.name)) continue;
          for (const jobId of activeJobIds(a.name)) {
            if (watchSet && !watchSet.has(jobId)) continue;
            const snap = tailSnapshot(a, jobId, 'tools');
            active.push(snap ?? { jobId, thread: a.name, cli: a.type, phase: 'starting', running: true });
          }
        }
        return active;
      };

      const remainingActiveOf = (doneJobId) => {
        if (!watchSet || watchSet.size <= 1) return [];
        return [...watchSet].filter((jid) => {
          if (jid === doneJobId) return false;
          const job = lookupJobOwner(jid);
          return job?.state === 'active' && inScope(job.threadKey);
        });
      };

      const checkImmediate = () => {
        if (watchSet) {
          let hasActive = false;
          for (const jid of watchSet) {
            const job = lookupJobOwner(jid);
            if (!job || !inScope(job.threadKey)) continue;
            if (job.state === 'active') {
              hasActive = true;
              continue;
            }
            const owner = job.agent;
            const snap = owner ? tailSnapshot(owner, jid, 'summary') : null;
            if (!snap && job.outcome === 'cancelled') {
              const remaining = remainingActiveOf(jid);
              return {
                reason: 'error', jobId: jid, thread: job.threadKey, cancelled: true, error: 'cancelled', snapshot: null,
                ...(remaining.length ? { remaining } : {}),
              };
            }
            if (snap && !snap.running) {
              const outcome = snap.metrics?.outcome ?? null;
              const errMsg = snap.metrics?.error ?? null;
              const failed = Boolean(errMsg) || outcome === 'failed' || outcome === 'cancelled' || outcome === 'error' || outcome === 'timeout';
              const waitProv = snap.providerId ?? null;
              const authHint = failed && !hasAuthHint(errMsg) ? formatAuthHint(owner.type, errMsg, authHintOpts(owner.type, waitProv)) : null;
              const ownerView = threads.findThreadByKey(owner.name) ? threads.getThreadView(owner.name) : null;
              const waitIso = ownerView?.isolation
                ? {
                    ...ownerView.isolation,
                    ...(ownerView.isolation.lastDiff ? { diff: ownerView.isolation.lastDiff } : {}),
                  }
                : null;
              const remaining = remainingActiveOf(jid);
              return {
                reason: failed ? 'error' : 'done',
                jobId: jid,
                thread: owner.name,
                topic: ownerView?.topic ?? null,
                workspaceRoot: ownerView?.workspaceRoot ?? null,
                cli: owner.type ?? null,
                ...(waitProv ? { providerId: waitProv } : {}),
                ...(waitIso ? { isolation: waitIso } : {}),
                ...(ownerView?.handoffSuggested ? { handoffSuggested: ownerView.handoffSuggested } : {}),
                ...(failed ? { error: errMsg || outcome || 'failed' } : {}),
                ...(outcome === 'cancelled' ? { cancelled: true } : {}),
                ...(authHint ? { authHint } : {}),
                ...(remaining.length ? { remaining } : {}),
                snapshot: snap,
              };
            }
          }
          if (!hasActive) return { reason: isManaged ? 'empty' : 'unknown', jobIds: [...watchSet] };
        } else {
          const running = [...pool.values()].filter((a) => a.run && inScope(a.name));
          if (running.length === 0 && !hasInflightJob(inScope)) return { reason: 'empty', jobIds: [] };
        }
        return null;
      };

      const immediate = checkImmediate();
      if (immediate) return immediate;

      const parsedTimeout = Number(timeoutMs);
      if (timeoutMs !== undefined && timeoutMs !== null && Number.isFinite(parsedTimeout) && parsedTimeout <= 0) {
        return { reason: 'timeout', active: listActive() };
      }

      if (sock?.destroyed) {
        return { reason: 'disconnected' };
      }

      return new Promise((resolveWait) => {
        let done = false;
        let off = () => {};
        let timeoutTimer = null;
        let pollTimer = null;

        const onSockClose = () => finish({ reason: 'disconnected' });

        const finish = (payload) => {
          if (done) return;
          done = true;
          off();
          sock?.off?.('close', onSockClose);
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (pollTimer) clearInterval(pollTimer);
          resolveWait(payload);
        };

        sock?.once?.('close', onSockClose);

        off = onEvent((ev) => {
          if (ev.event !== 'job.done') return;
          if (watchSet && !watchSet.has(ev.jobId)) return;
          const owner = findJobOwner(ev.jobId);
          if (!inScope(ev.agent ?? owner?.name)) return;
          const cliName = ev.cli ?? owner?.type ?? null;
          const waitProv = ev.providerId ?? providerIdOf(owner, ev.agent ? threads.findThreadByKey(ev.agent)?.th ?? null : null);
          const cancelledResult = ev.cancelled || ev.result?.stopReason === 'cancelled' || ev.result?.metrics?.outcome === 'cancelled';
          const waitErr = ev.error ?? (cancelledResult ? 'cancelled' : null);
          const authHint = waitErr && !hasAuthHint(waitErr) ? formatAuthHint(cliName, waitErr, authHintOpts(cliName, waitProv)) : null;
          const remaining = remainingActiveOf(ev.jobId);
          finish({
            reason: waitErr ? 'error' : 'done',
            jobId: ev.jobId,
            thread: ev.agent ?? null,
            topic: ev.topic ?? null,
            workspaceRoot: ev.workspaceRoot ?? null,
            cli: cliName,
            ...(waitProv ? { providerId: waitProv } : {}),
            ...(ev.isolation ? { isolation: ev.isolation } : {}),
            ...(ev.handoffSuggested ? { handoffSuggested: ev.handoffSuggested } : {}),
            error: waitErr,
            ...(cancelledResult ? { cancelled: true } : {}),
            ...(authHint ? { authHint } : {}),
            ...(remaining.length ? { remaining } : {}),
            snapshot: owner ? tailSnapshot(owner, ev.jobId, 'summary') : null,
          });
        });

        const warnLimit = Number(stallWarnMs);
        if (Number.isFinite(warnLimit) && warnLimit > 0) {
          pollTimer = setInterval(() => {
            const candidates = watchSet
              ? [...watchSet].map((jid) => ({ jid, owner: findJobOwner(jid) })).filter((x) => x.owner?.run?.jobId === x.jid && inScope(x.owner.name))
              : [...pool.values()].filter((a) => a.run && inScope(a.name)).map((owner) => ({ jid: owner.run.jobId, owner }));
            for (const { jid, owner } of candidates) {
              const snap = tailSnapshot(owner, jid, 'tools');
              if (snap && snap.running && (snap.idleMs ?? 0) >= warnLimit) {
                finish({ reason: 'stall', jobId: jid, thread: owner.name, snapshot: snap });
                return;
              }
            }
          }, 2_000);
          pollTimer.unref?.();
        }

        const limit = Math.max(100, Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 60_000);
        timeoutTimer = setTimeout(() => {
          finish({ reason: 'timeout', active: listActive() });
        }, limit);
      });
    },
  };
}
