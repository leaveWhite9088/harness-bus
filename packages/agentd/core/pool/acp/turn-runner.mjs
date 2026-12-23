import { MAX_RUN_MS, log, recoveryFirstSignalTimeoutMs } from '../../env/index.mjs';
import { appendEntry } from '../../records/index.mjs';
import { isCompactCommand, noteFinishedJob, noteSession, revokeManagedTokens } from '../support/index.mjs';
import { stoppedError } from './process.mjs';
import { refusedRun } from './runs.mjs';

const MAX_NUDGES = 2;
const MAX_NET_RETRIES = 2;
const QUIET_MS = 20_000;

const NUDGE = {
  no_final: '【系统提示】你的上一轮停在了中途，没有给出结果。任务还没做完就继续做下去；已经做完，请直接给出报告（第一句话先说结果）。',
  max_tokens:
    '【系统提示】你上一轮在思考阶段撞到了单次输出上限被截断，没有产出工具调用或可见结果。请大幅压缩思考篇幅、先收敛核心结论，尽快直接发起工具调用或给出阶段结果。',
  tool_as_text:
    '【系统提示】你上一条回复把工具调用写成了普通文字（出现了 <｜DSML｜、<function=…> 或 <parameter=…> 这样的标记），这样不会真正执行。请直接发起真正的工具调用，文字保持简短，接着做刚才没做完的事。',
};

const isMaxTokensStop = (res) => res?.stopReason === 'max_tokens' || res?.stopReason === 'length';

const canSettleUnclosedThink = (res, run) =>
  !run?.cancelRequested &&
  !isMaxTokensStop(res) &&
  res?.stopReason !== 'cancelled' &&
  res?.stopReason !== 'refusal' &&
  res?.stopReason !== 'max_turn_requests' &&
  (!res?.stopReason || res.stopReason === 'end_turn');

function recordMaxTokensHit(run, res) {
  if (!isMaxTokensStop(res)) return;
  run.maxTokensHits = (run.maxTokensHits ?? 0) + 1;
  const meta = res?._meta;
  const out = Number(meta?.outputTokens);
  if (Number.isFinite(out) && out > 0) run.truncatedOutputTokens = Math.round(out);
  const reasoning = Number(meta?.reasoningTokens);
  if (Number.isFinite(reasoning) && reasoning > 0) run.truncatedReasoningTokens = Math.round(reasoning);
}

function classifyUnfinished(client, res) {
  const raw = client.tracker.unfinished({ allowUnclosedThink: canSettleUnclosedThink(res, client.run) });
  return raw === 'no_final' && isMaxTokensStop(res) ? 'max_tokens' : raw;
}
const NET_CONTINUE =
  '【系统提示】刚才流式连接发生了一次网络闪断。你之前的进度和工具修改都在，请不要重复已经完成的步骤，直接接着刚才中断的位置继续完成并给出结果。';

const BUSY_CONFLICT_RE =
  /already in[- ]flight|another (?:turn|prompt|request)|still (?:running|in progress)|agent[_ ]busy|turn\.agent_busy|\bbusy\b|正在进行|进行中/i;
const TRANSIENT_NET_RE =
  /\b(?:ECONNRESET|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ERR_STREAM_PREMATURE_CLOSE|socket hang up|fetch failed|network error|connection reset|connection closed|other side closed|premature close|broken pipe|Transport channel closed|overloaded_error|tls handshake eof|stream disconnected before completion)\b|\bupstream error:\s*(?:terminated|fetch failed|network|socket|timeout|connection|reset|closed|50[0234]|52[0-4]|429|overloaded)\b|\bmodel call failed:[\s\S]*?(?:terminated|fetch failed|ECONN\w+|ETIMEDOUT|UND_ERR_\w+|socket|network|reset|closed|premature|50[0234]|52[0-4]|overloaded|timeout)\b|\b(?:502|503|504)\s+(?:Bad Gateway|Service Unavailable|Gateway Time-?out)\b|\bTypeError:\s*terminated\b|\bstream ended without (?:stop_reason|finish_reason|any message events)\b/i;

async function prepareTurn(client, run, { reset, cwd }) {
  assertNotCancelled(client, run);
  if (reset) {
    client.sessionId = null;
    client.preferSession = null;
  }
  await client.ensureReady(cwd);
  client.tracker.streamedText = '';
  client.tracker.lastKind = null;
  client.tracker.textMark = 0;
  run.sessionId = client.sessionId;
  run.model = client.currentModel();
  run.effort = client.currentEffort() ?? client.preferEffort ?? null;
  run.spawnsAtStart = client.spawnCount;
}

const appendUser = (client, run, meta, text) =>
  appendEntry(client.name, client.sessionId, { role: 'user', jobId: run.jobId, ...meta, text, model: run.model });

async function stopProcessCleanly(client) {
  client.initPromise = null;
  client.sessions.forgetProcess();
  if (!client.child) return;
  revokeManagedTokens(client.name);
  client.stopping = true;
  try {
    await client.transport.stop();
  } finally {
    client.stopping = false;
  }
}

async function restartProcessForRecovery(client, sessionId, cwd) {
  const gen = client._shutdownGen ?? 0;
  const aborted = () => Boolean(client._disposed || client._shuttingDown || (client._shutdownGen ?? 0) !== gen || client.run?.cancelRequested);
  if (aborted()) throw stoppedError(client.name);
  await stopProcessCleanly(client);
  if (aborted()) throw stoppedError(client.name);
  client.preferSession = sessionId;
  try {
    await client._init();
    if (aborted()) {
      await stopProcessCleanly(client);
      throw stoppedError(client.name);
    }
    await client.sessions.attach(sessionId, cwd || client.cwd || client.spec.defaultCwd);
  } catch (err) {
    await stopProcessCleanly(client).catch(() => {});
    throw err;
  }
}

function assertNotCancelled(client, run) {
  if (run?.cancelRequested || client._disposed || client._hardStopping) throw stoppedError(client.name, 'cancelled');
}

function remainingHardCapMs(run, hardCapMs) {
  if (!run?.startedAt) return hardCapMs;
  return hardCapMs - (Date.now() - run.startedAt);
}

function hardCapError(client, hardCapMs) {
  const err = new Error(`${client.name} session/prompt reached hard cap of ${Math.round(hardCapMs / 1000)}s`);
  err.kind = 'timeout';
  err.hardCap = true;
  return err;
}

async function promptTurn(client, promptText, timeoutMs, run = client.run, { toolLimitMs = null, hardCapMs = MAX_RUN_MS, firstSignalMs = null } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    assertNotCancelled(client, run);
    const remCap = remainingHardCapMs(run, hardCapMs);
    if (remCap <= 0) throw hardCapError(client, hardCapMs);
    const sidBefore = client.sessionId;
    const wasPrimed = Boolean(sidBefore && client.primed?.has(sidBefore));
    const progressBefore = (run?.toolCalls ?? 0) + (run?.text?.length ?? 0) + (run?.thoughtChars ?? 0);
    const boundedFirstSignal = firstSignalMs ? Math.min(firstSignalMs, Math.max(100, remCap)) : null;
    try {
      return await client._request(
        'session/prompt',
        { sessionId: client.sessionId, prompt: [{ type: 'text', text: client._withRules(promptText) }] },
        { timeoutMs: Math.max(100, remCap), idleMs: Math.min(timeoutMs, Math.max(100, remCap)), firstSignalMs: boundedFirstSignal, toolLimitMs },
      );
    } catch (err) {
      lastErr = err;
      const progressAfter = (run?.toolCalls ?? 0) + (run?.text?.length ?? 0) + (run?.thoughtChars ?? 0);
      if (!wasPrimed && sidBefore && progressAfter === progressBefore) {
        client.rulesChannel?.unprime(sidBefore);
      }
      if (client.spec.driver?.capabilities?.replayPrompt === false || run?.cancelRequested || client._disposed || client._hardStopping) throw err;
      if (!client.child || err.forced || err.kind === 'timeout' || !BUSY_CONFLICT_RE.test(err.message)) throw err;
      if (attempt === 3) {
        const sid = client.sessionId ?? run?.sessionId;
        if (sid && !run?.lockRecovered && !run?.cancelRequested) {
          if (run) run.lockRecovered = true;
          log(`[${client.name}] session lock stayed wedged (${err.message}); restarting process and reattaching ${sid}`);
          await restartProcessForRecovery(client, sid, client.cwd);
          assertNotCancelled(client, run);
          const remAfter = remainingHardCapMs(run, hardCapMs);
          if (remAfter <= 0) throw hardCapError(client, hardCapMs);
          return client._request(
            'session/prompt',
            { sessionId: client.sessionId, prompt: [{ type: 'text', text: client._withRules(promptText) }] },
            { timeoutMs: Math.max(100, remAfter), idleMs: Math.min(timeoutMs, Math.max(100, remAfter)), toolLimitMs },
          );
        }
        throw err;
      }
      const waitMs = Math.min(1200 * 2 ** attempt, Math.max(60, Math.floor(timeoutMs / 4)));
      log(`[${client.name}] session still releasing lock (${err.message}); retrying in ${waitMs}ms (${attempt + 1}/3)`);
      await new Promise((r) => setTimeout(r, waitMs));
      assertNotCancelled(client, run);
    }
  }
  throw lastErr;
}

async function promptWithRecovery(client, run, promptText, { timeoutMs, toolLimitMs = null, hardCapMs = MAX_RUN_MS, meta }) {
  let currentPrompt = promptText;
  let postRestartFirstSignalMs = null;
  const startGen = client._shutdownGen ?? 0;
  const isAborted = () =>
    client.run !== run || run.cancelRequested || client._shuttingDown || client._disposed || (client._shutdownGen ?? 0) !== startGen;
  for (;;) {
    let result;
    try {
      result = await promptTurn(client, currentPrompt, timeoutMs, run, { toolLimitMs, hardCapMs, firstSignalMs: postRestartFirstSignalMs });
      postRestartFirstSignalMs = null;
    } catch (err) {
      if (err.recoveryTimeout) {
        await stopProcessCleanly(client).catch(() => {});
        throw err;
      }
      const retries = run.netRetries ?? 0;
      const stallRetries = run.stallRetries ?? 0;
      const hadProgress = (run.toolCalls ?? 0) > 0 || run.text.length > 0 || run.thoughtChars > 0;
      const diedMidStream = !client.child && /\bACP exited\b/i.test(err.message) && hadProgress;
      const baseEligible = client.spec.driver?.capabilities?.replayPrompt !== false && !isAborted() && !err.stopped && !err.stuckTool && !err.hardCap && !err.recoveryTimeout;
      const upstreamStall = err.upstreamStall || (!err.forced && err.kind === 'timeout' && (run.upstreamRetries ?? 0) > 0);
      const upstreamStallRecover = baseEligible && upstreamStall && retries < MAX_NET_RETRIES;
      const silentMidTurnRecover =
        baseEligible &&
        !upstreamStall &&
        !err.forced &&
        err.kind === 'timeout' &&
        hadProgress &&
        stallRetries < 1;
      const netErrRecover =
        baseEligible &&
        !err.forced &&
        err.kind !== 'timeout' &&
        retries < MAX_NET_RETRIES &&
        (TRANSIENT_NET_RE.test(err.message) || diedMidStream);
      const canRecover = upstreamStallRecover || silentMidTurnRecover || netErrRecover;
      if (!canRecover) {
        if (err.cancelIgnored && client.child && client._forceStop('upstream stall cancel ignored after retries exhausted')) {
          err.forced = true;
        }
        throw err;
      }
      const needRestart = upstreamStallRecover || silentMidTurnRecover || !client.child;
      let attemptLabel = '';
      if (silentMidTurnRecover) {
        run.stallRetries = stallRetries + 1;
        run.netRetried = true;
        attemptLabel = `${run.stallRetries}/1`;
      } else {
        run.netRetries = retries + 1;
        run.netRetried = true;
        attemptLabel = `${run.netRetries}/${MAX_NET_RETRIES}`;
      }
      const baseWait = (silentMidTurnRecover ? 1000 : retries === 0 ? 2000 : 5000);
      const waitMs = Math.min(baseWait, Math.max(60, Math.floor(timeoutMs / 5)));
      const reasonTag = upstreamStallRecover ? 'upstream reconnect stall' : silentMidTurnRecover ? 'mid-turn silent stall' : 'transient stream drop';
      log(`[${client.name}] ${reasonTag} (${err.message}); ${hadProgress ? 'restarting and continuing' : 'restarting and retrying original prompt'} (${attemptLabel}) after ${waitMs}ms`);
      client.tracker.flushPieces(run);
      client.tracker.closeOpenTools(run, err.message);
      run.upstreamRetry = null;
      run.upstreamRetries = 0;
      client.tracker.upstreamRetries = 0;
      client.tracker.lastUpstreamWarning = null;
      client.tracker.progress(run, true);
      await new Promise((r) => setTimeout(r, waitMs));
      if (isAborted()) throw err;
      if (needRestart) {
        const sid = client.sessionId ?? run.sessionId;
        if (!sid) throw err;
        await restartProcessForRecovery(client, sid, client.cwd);
        if (isAborted()) throw err;
        postRestartFirstSignalMs = Math.min(timeoutMs, recoveryFirstSignalTimeoutMs());
      }
      const notice = upstreamStallRecover
        ? hadProgress
          ? `（上游重连熔断自愈 ${attemptLabel}）上游连续重连无进展，已重启进程并接着刚才的进度继续…`
          : `（上游重连熔断自愈 ${attemptLabel}）上游连续重连无进展，已重启进程并重发原始任务…`
        : silentMidTurnRecover
          ? `（静默卡死自愈 ${attemptLabel}）任务中途长时间无新进展，已重启进程并接着刚才的进度继续…`
          : hadProgress
            ? `（网络闪断自动续接 ${attemptLabel}）流连接短暂中断，正在接着刚才的进度继续…`
            : `（网络闪断自动重试 ${attemptLabel}）首轮请求尚未产出，正在重发原始任务…`;
      appendUser(client, run, meta, notice);
      client.tracker.lastKind = null;
      run.lastKind = null;
      client.tracker.textMark = client.tracker.streamedText.length;
      currentPrompt = hadProgress ? NET_CONTINUE : promptText;
      continue;
    }
    const failure = !run.cancelRequested && result?.stopReason !== 'cancelled' && client.spec.driver?.promptError?.(result);
    if (failure) throw Object.assign(new Error(failure), { source: 'cli' });
    return result;
  }
}

// Some CLIs reply without stopReason while tools are still executing; wait until stream and open tools go quiet.
export async function waitUntilQuiet(client, run, idleMs, { toolLimitMs = null, hardCapMs = MAX_RUN_MS } = {}) {
  const started = Date.now();
  const toolWait = Math.min(hardCapMs, toolLimitMs ?? idleMs);
  while (client.child && client.run === run && !run.cancelRequested && Date.now() - started < hardCapMs) {
    const q = client.tracker.quiet();
    if (q.forMs >= (q.waitingOnTool ? toolWait : QUIET_MS)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function sendTurn(client, run, text, { timeoutMs, toolLimitMs = null, hardCapMs = MAX_RUN_MS, meta, display }) {
  run.promptSent = true;
  appendUser(client, run, meta, display ?? text);
  let res = await promptWithRecovery(client, run, text, { timeoutMs, toolLimitMs, hardCapMs, meta });
  recordMaxTokensHit(run, res);
  if (!res?.stopReason) await waitUntilQuiet(client, run, timeoutMs, { toolLimitMs, hardCapMs });
  client.tracker.settleText({ allowUnclosedThink: canSettleUnclosedThink(res, run) });
  if (!client.tracker.streamedText.trim() && client.spec.driver?.turnError) {
    const cliErr = client.spec.driver.turnError({ sessionId: client.sessionId, env: client.spawnedEnv, sinceMs: run.startedAt });
    if (cliErr) {
      const err = new Error(cliErr);
      err.source = 'cli';
      throw err;
    }
  }

  // Skip auto-nudge for slash commands (e.g. /compact legitimately ends without text).
  const nudgeable = client.spec.driver?.capabilities?.replayPrompt !== false && !isCompactCommand(client.type, text) && !String(text).trim().startsWith('/');
  let hadOpenTools = false;
  let openToolDetail = '';
  let detachedTurn = null;
  let nudgesAttempted = 0;
  let nudgeMadeProgress = false;
  const noteOpenTools = () => {
    if (client.openTools.size > 0) {
      hadOpenTools = true;
      if (!openToolDetail) openToolDetail = client.tracker.openToolText();
    }
  };
  const checkDetachedTurn = () =>
    client.spec.driver?.activeTurn?.({ sessionId: client.sessionId, env: client.spawnedEnv }) ?? null;

  for (let n = 0; n < MAX_NUDGES; n += 1) {
    const why = nudgeable && client.child && client.run === run && !run.cancelRequested && res?.stopReason !== 'cancelled' ? classifyUnfinished(client, res) : null;
    if (!why) break;
    const settleDeadline = Date.now() + (res?.stopReason ? 250 : Math.min(3000, Math.max(100, Math.floor(timeoutMs / 2))));
    while (client.openTools.size > 0 && client.child && client.run === run && !run.cancelRequested && Date.now() < settleDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    noteOpenTools();
    client.tracker.clearOpenTools(run);
    const settleMs = Number(process.env.AGENTD_NUDGE_SETTLE_MS ?? Math.min(600, Math.max(20, Math.floor(timeoutMs / 30))));
    if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
    if (!client.child || client.run !== run || run.cancelRequested) break;
    const whyAfterSettle = classifyUnfinished(client, res);
    if (!whyAfterSettle) break;
    if (whyAfterSettle === 'no_final') {
      detachedTurn = checkDetachedTurn();
      if (detachedTurn?.active) {
        log(
          `[${client.name}] detected detached active turn${detachedTurn.promptId ? ` (${detachedTurn.promptId})` : ''} after no_final; aborting nudges and stopping process`,
        );
        break;
      }
    }
    const progressBefore = (run.toolCalls ?? 0) + (run.text?.length ?? 0) + (run.thoughtChars ?? 0);
    nudgesAttempted += 1;
    run.nudges = n + 1;
    log(`[${client.name}] the turn ended without a result (${whyAfterSettle}); asking it to go on (${n + 1}/${MAX_NUDGES})`);
    appendUser(client, run, meta, `（自动提醒）${NUDGE[whyAfterSettle].replace(/^【系统提示】/, '')}`);
    client.tracker.lastKind = null;
    run.lastKind = null;
    client.tracker.textMark = client.tracker.streamedText.length;
    try {
      res = await promptWithRecovery(client, run, NUDGE[whyAfterSettle], { timeoutMs, toolLimitMs, hardCapMs, meta });
    } catch (err) {
      if (BUSY_CONFLICT_RE.test(err.message) && (run.toolCalls > 0 || run.text.length > 0 || run.thoughtChars > 0)) {
        log(`[${client.name}] session stayed busy on nudge (${err.message}); preserving partial work`);
        break;
      }
      throw err;
    }
    const progressAfter = (run.toolCalls ?? 0) + (run.text?.length ?? 0) + (run.thoughtChars ?? 0);
    if (progressAfter > progressBefore) nudgeMadeProgress = true;
    noteOpenTools();
    recordMaxTokensHit(run, res);
    if (!res?.stopReason) await waitUntilQuiet(client, run, timeoutMs, { toolLimitMs, hardCapMs });
  }
  run.unfinished = nudgeable && client.child && client.run === run && res?.stopReason !== 'cancelled' ? classifyUnfinished(client, res) : null;
  if (run.unfinished === 'no_final' && !run.cancelRequested && !client._disposed) {
    noteOpenTools();
    if (!detachedTurn?.active) detachedTurn = checkDetachedTurn();
    const zeroProgressNudges = nudgesAttempted >= MAX_NUDGES && !nudgeMadeProgress;
    if (detachedTurn?.active || hadOpenTools || zeroProgressNudges) {
      const reason = detachedTurn?.active
        ? `底层进程在返回 no_final 后仍在后台脱管运行${detachedTurn.promptId ? ` (${detachedTurn.promptId})` : ''}`
        : hadOpenTools
          ? `会话以 no_final 结束时仍有未完成工具调用${openToolDetail ? ` (${openToolDetail})` : ''}`
          : `会话在 no_final 后连续 ${nudgesAttempted} 次自动续推均无任何进展（疑似底层协议失步或后台脱管）`;
      log(`[${client.name}] ${reason}; terminating child process tree to prevent orphaned writes`);
      await stopProcessCleanly(client);
      const err = new Error(`${reason}，已强行终止并回收底层子进程树以防并发改写目录；请检查工作目录现状后重试或另开会话`);
      err.kind = 'failed';
      err.source = 'cli';
      err.detachedProcessStopped = true;
      throw err;
    }
  }
  return res;
}

function completeTurn(client, run, text, res, meta) {
  client._syncDriverUsage();
  const jobId = run.jobId;
  const normalizedStop = res?.stopReason === 'length' ? 'max_tokens' : (res?.stopReason ?? null);
  run.stopReason = run.cancelRequested ? 'cancelled' : normalizedStop;
  noteSession(client.name, client.sessionId, { updatedAt: new Date().toISOString() });
  client.tracker.settleText({ allowUnclosedThink: canSettleUnclosedThink(res, run) });
  const restThought = run.thought.slice(run.flushedThought).trim();
  if (restThought) {
    appendEntry(client.name, client.sessionId, {
      role: 'thought',
      jobId,
      ...meta,
      text: restThought.slice(0, 12_000),
      chars: restThought.length,
      startedAt: run.thoughtAt ? new Date(run.thoughtAt).toISOString() : undefined,
    });
  }
  appendEntry(client.name, client.sessionId, {
    role: 'assistant',
    jobId,
    ...meta,
    text: run.text.slice(run.flushed).trim(),
    startedAt: run.segAt ? new Date(run.segAt).toISOString() : undefined,
    stopReason: run.stopReason,
    model: run.model,
  });
  const out = {
    text: client.tracker.streamedText.trim(),
    stopReason: run.stopReason,
    sessionId: client.sessionId,
    metrics: client._finishRun(run),
  };
  if (isCompactCommand(client.type, text) && client.sessionId) {
    client.primed.delete(client.sessionId);
  }
  return out;
}

function failTurn(client, run, err, meta) {
  client._syncDriverUsage();
  if (err.stopped || run.cancelRequested) {
    err.kind = 'cancelled';
    if (!run.promptSent) err.neverStarted = true;
  }
  run.error = err.message;
  run.errorKind = err.kind ?? null;
  run.errorSource = err.source ?? 'agentd';
  run.forced = Boolean(err.forced);
  client.tracker.flushPieces(run);
  client.tracker.closeOpenTools(run, err.message);
  if (!err.neverStarted) {
    appendEntry(client.name, run.sessionId, {
      role: 'error',
      jobId: run.jobId,
      ...meta,
      text: null,
      error: err.message,
    });
  }
  err.metrics = client._finishRun(run);
  err.sessionId = run.sessionId;
  return err;
}

const refusedWhileStopping = (jobId) =>
  refusedRun(jobId, 'cancelled', 'cancelled before it started', { health: 'warn', text: 'the run was cancelled while stopping the process', neverStarted: true });

export async function executeTurn(client, jobId, text, opts) {
  if (client._cancelledStartingJobs?.delete(jobId)) {
    throw refusedRun(jobId, 'cancelled', 'cancelled before it started', { health: 'warn', text: 'the run was cancelled before it started', neverStarted: true });
  }
  if (client._disposed || client._hardStopping || (client._shuttingDown && !client._stopPromise)) {
    if (!client._disposed) noteFinishedJob(jobId, client.name, 'cancelled');
    throw refusedWhileStopping(jobId);
  }
  if (client._stopPromise) {
    await client._stopPromise.catch(() => {});
    if (client._cancelledStartingJobs?.delete(jobId)) {
      throw refusedRun(jobId, 'cancelled', 'cancelled before it started', { health: 'warn', text: 'the run was cancelled before it started', neverStarted: true });
    }
    if (client._disposed || client._hardStopping || client._shuttingDown) {
      if (!client._disposed) noteFinishedJob(jobId, client.name, 'cancelled');
      throw refusedWhileStopping(jobId);
    }
  }
  if (client.unstable) {
    const message =
      `${client.name} is marked unstable: its process had to be killed ${client.health.count} times in the last ${client.health.windowMinutes} min. ` +
      'It gets no more tasks until a person has looked at it and recovered it.';
    noteFinishedJob(jobId, client.name, 'unstable');
    throw refusedRun(jobId, 'unstable', message, { health: 'error', text: message });
  }
  const run = client._beginRun(jobId, opts);
  try {
    client.onRunStart?.({ jobId });
    await prepareTurn(client, run, opts);
    assertNotCancelled(client, run);
    const res = await sendTurn(client, run, text, opts);
    return completeTurn(client, run, text, res, opts.meta);
  } catch (err) {
    throw failTurn(client, run, err, opts.meta);
  }
}
