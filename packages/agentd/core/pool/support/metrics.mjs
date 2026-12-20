import { flattenOptions } from '../../env/index.mjs';
import { noteSession } from './store.mjs';

function formatDriverModelLabel(driver, raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof driver?.formatModelLabel === 'function') return driver.formatModelLabel(raw);
  const s = String(raw).trim();
  return s || null;
}

export function cleanEffortLabel(raw) {
  const s = String(raw ?? '').trim();
  return s && s !== 'default' ? s : null;
}

function agentProviderModel(agent, provider = null) {
  const specChoice = typeof agent?.spec?.provider === 'function' ? agent.spec.provider() : agent?.spec?.provider;
  for (const raw of [provider, specChoice]) {
    const m = raw && typeof raw === 'object' && raw.model ? String(raw.model).trim() : '';
    if (m) return m;
  }
  return null;
}

export function effectiveModelOf(agent, { fallback = null, metrics = null, provider = null, preferModelName = false } = {}) {
  const provModel = agentProviderModel(agent, provider);
  if (provModel) return provModel;
  const driver = agent?.spec?.driver ?? null;
  const candidates = preferModelName
    ? [metrics?.modelName, metrics?.model, agent?.currentModel?.(), fallback]
    : [metrics?.model, agent?.currentModel?.(), fallback];
  for (const c of candidates) {
    const label = formatDriverModelLabel(driver, c);
    if (label) return label;
  }
  return null;
}

export function effectiveEffortOf(agent, { fallback = null, metrics = null } = {}) {
  for (const c of [metrics?.effort, agent?.currentEffort?.(), fallback, agent?.preferEffort]) {
    const cleaned = cleanEffortLabel(c);
    if (cleaned) return cleaned;
  }
  return null;
}

export function runMetrics(agent, run) {
  const ended = run.endedAt ?? Date.now();
  const durationMs = ended - run.startedAt;
  const seconds = durationMs / 1000;
  const ttftMs = run.firstChunkAt ? run.firstChunkAt - run.startedAt : null;

  const tokens = run.tokens ?? null;
  const outputTokens = tokens?.output ?? null;
  const tps = outputTokens != null && seconds > 0 ? +(outputTokens / seconds).toFixed(1) : null;
  const charsPerSecond = run.text.length && seconds > 0 ? +(run.text.length / seconds).toFixed(1) : null;

  const outcome = outcomeOf(run);
  const toolCalls = run.tools instanceof Map ? run.tools.size + (run.anonToolCalls ?? 0) : (run.toolCalls ?? 0);
  const normalizedStop = run.stopReason === 'length' ? 'max_tokens' : run.stopReason;
  const stopReason =
    outcome === 'cancelled'
      ? 'cancelled'
      : outcome === 'timeout'
        ? 'timeout'
        : run.error
          ? run.errorSource === 'cli'
            ? 'upstream_error'
            : 'error'
          : (normalizedStop || 'end_turn');

  const effectiveModel = effectiveModelOf(agent, { metrics: { model: run.model } });
  const effectiveEffort = effectiveEffortOf(agent, { metrics: { effort: run.effort } });
  const metrics = {
    jobId: run.jobId,
    durationMs,
    timeToFirstTokenMs: ttftMs,
    chars: run.text.length,
    chunks: run.chunks,
    thinkingChars: run.thoughtChars,
    toolCalls,
    stopReason,
    model: effectiveModel,
    modelName: agentProviderModel(agent) ? effectiveModel : modelName(agent, run.model),
    effort: effectiveEffort,
    tokens,
    tokensSource: tokens ? 'agent' : 'unavailable',
    tokensPerSecond: tps,
    charsPerSecond,
    context: run.context,
    cost: run.cost,
    logFile: run.logFile,
    error: run.error,
    outcome,
    failureSource: run.error ? (run.errorSource ?? 'agentd') : null,
    forced: Boolean(run.forced),
  };

  if (run.context && run.sessionId) noteSession(agent.name, run.sessionId, { context: run.context });

  const attention = deriveAttention(agent, run, metrics);
  metrics.attention = attention;
  metrics.health = attention.some((a) => a.severity === 'error')
    ? 'error'
    : attention.some((a) => a.severity === 'warn')
      ? 'warn'
      : 'ok';

  return metrics;
}

function outcomeOf(run) {
  if (run.error) return run.errorKind ?? (/timed out|did not finish within/i.test(run.error) ? 'timeout' : 'failed');
  return run.stopReason === 'cancelled' ? 'cancelled' : 'done';
}

function deriveAttention(agent, run, m) {
  const out = [];
  const add = (code, severity, text) => out.push({ code, severity, source: 'system', text });

  if (run.error) {
    if (run.errorKind === 'timeout' || /timed out|did not finish within/i.test(run.error)) {
      add('timeout', 'error', `run did not finish in time: ${run.error}`);
    } else {
      add('run_failed', 'error', run.error);
    }
  }

  if (run.forced) add('forced_stop', 'error', 'the agent ignored the cancel; its process was stopped and restarts with the next task');
  if (m.stopReason === 'refusal') add('refused', 'error', 'agent refused the task');
  if (m.stopReason === 'cancelled') add('cancelled', 'warn', 'run was cancelled before finishing');

  const truncTokensPart = run.truncatedOutputTokens
    ? ` (${run.truncatedOutputTokens} output tokens${run.truncatedReasoningTokens ? `, ${run.truncatedReasoningTokens} reasoning` : ''})`
    : '';
  if (run.unfinished === 'max_tokens') {
    add(
      'max_tokens_truncated',
      'warn',
      `the model hit its single-turn max output token limit${truncTokensPart} and was truncated before producing a result${run.nudges ? `, even after ${run.nudges} auto-continue attempt(s)` : ''}: raise the output limit with "hbus provider update <id> --max-outputs <model>=<limit>" or lower the thinking effort`,
    );
  } else if (run.unfinished) {
    add('ended_without_result', 'warn', run.unfinished === 'tool_as_text'
      ? `the agent ended on a tool call written out as text (nothing ran)${run.nudges ? `, even after being asked ${run.nudges} time(s) to make the call` : ''}: the task is probably unfinished`
      : `the agent stopped on a thought or a tool result without giving a result${run.nudges ? `, even after being asked ${run.nudges} time(s) to go on` : ''}: the task is probably unfinished`);
  } else if (run.nudges) {
    add(
      'auto_continued',
      'warn',
      run.maxTokensHits > 0
        ? `the agent hit the max output token limit${truncTokensPart} (${run.maxTokensHits} time(s)) and stopped halfway ${run.nudges} time(s); agentd asked it to compress thinking and continue, and it finished`
        : `the agent stopped halfway ${run.nudges} time(s); agentd asked it to go on and it did`,
    );
  }

  if (!run.error && m.stopReason === 'max_tokens' && run.unfinished !== 'max_tokens') {
    add(
      'max_tokens_truncated',
      'warn',
      `the reply was truncated because the model hit its single-turn max output token limit${truncTokensPart}: raise the output limit with "hbus provider update <id> --max-outputs <model>=<limit>" or lower the thinking effort`,
    );
  }

  if (!run.error && !run.stopReason) {
    add('no_stop_reason', 'warn', 'the CLI ended the run without saying why (no stop reason): it may not have finished, so check the files rather than the reply');
  }

  if (!run.error && run.stopReason !== 'cancelled' && !run.text.trim()) {
    add(
      'empty_output',
      'warn',
      run.thoughtChars > 0
        ? `agent produced no answer text (${run.thoughtChars} chars of reasoning only)`
        : 'agent produced no output at all',
    );
  }

  if (m.context?.percent != null && m.context.percent >= 80) {
    add(
      'context_pressure',
      m.context.percent >= 95 ? 'error' : 'warn',
      `context window ${m.context.percent}% full (${m.context.used}/${m.context.size}); compaction is near`,
    );
  }

  if (run.spawnsAtStart != null && agent.spawnCount > run.spawnsAtStart) {
    if (!run.error && (run.netRetried || run.lockRecovered)) {
      add('agent_restarted', 'warn', 'the agent process restarted and recovered during this run');
    } else {
      add('agent_restarted', 'error', 'the agent process restarted during this run');
    }
  }

  if (m.durationMs > 30_000 && agent.durationHistory.length >= 5) {
    const sorted = [...agent.durationHistory].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    if (p95 > 0 && m.durationMs > p95 * 2) {
      add('slow_run', 'info', `took ${(m.durationMs / 1000).toFixed(1)}s, more than twice the p95 (${(p95 / 1000).toFixed(1)}s)`);
    }
  }

  return out;
}

export function modelName(agent, value) {
  if (!value) return null;
  const opt = agent.configOptions?.find((o) => o.id === 'model');
  return flattenOptions(opt?.options).find((o) => o.value === value)?.name ?? null;
}
