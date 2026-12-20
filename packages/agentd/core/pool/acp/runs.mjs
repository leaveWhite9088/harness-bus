import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { workspacePath } from '../../base/index.mjs';
import { noteFinishedJob } from '../support/index.mjs';
import { flushLogs } from './log-writer.mjs';
import { summarizeOpenTools } from './run-tracker.mjs';

const KEEP_RUNS = 30;
const KEEP_DURATIONS = 20;

export function refusedRun(jobId, kind, message, { health, text, neverStarted = false }) {
  const err = new Error(message);
  err.kind = kind;
  err.neverStarted = Boolean(neverStarted);
  err.metrics = {
    jobId,
    error: message,
    outcome: kind,
    stopReason: kind === 'cancelled' ? 'cancelled' : 'error',
    toolCalls: 0,
    forced: false,
    failureSource: 'agentd',
    health,
    attention: [{ code: kind, severity: health === 'error' ? 'error' : 'warn', source: 'system', text }],
  };
  return err;
}

export class RunLog {
  constructor({ name, probe = false, ephemeral = false }) {
    this.name = name;
    this.probe = Boolean(probe);
    this.ephemeral = Boolean(ephemeral);
    this.run = null;
    this.jobs = new Map();
    this.durationHistory = [];
  }

  _runsDir() {
    return this.probe ? null : workspacePath(this.name, 'runs');
  }

  begin(jobId, { sessionId, model, effort = null, providerId = null, callDepth = 1, callChain = null }) {
    const runsDir = this._runsDir();
    const run = {
      jobId,
      agent: this.name,
      callDepth,
      callChain: Array.isArray(callChain) && callChain.length ? callChain : [this.name],
      startedAt: Date.now(),
      firstChunkAt: null,
      endedAt: null,
      text: '',
      chunks: 0,
      thoughtChars: 0,
      thought: '',
      thoughtTailBuf: '',
      lastThoughtAt: null,
      thoughtEvents: [],
      tools: new Map(),
      toolTrace: [],
      toolCalls: 0,
      anonToolCalls: 0,
      lastSignalAt: Date.now(),
      lastKind: null,
      openToolCount: 0,
      lastTool: null,
      lastToolInput: null,
      upstreamRetries: 0,
      upstreamRetry: null,
      flushed: 0,
      flushedThought: 0,
      segAt: null,
      thoughtAt: null,
      sessionId,
      model,
      effort,
      providerId: providerId ?? null,
      context: null,
      cost: null,
      tokens: null,
      stopReason: null,
      maxTokensHits: 0,
      truncatedOutputTokens: null,
      truncatedReasoningTokens: null,
      error: null,
      spawnsAtStart: null,
      logFile: runsDir ? join(runsDir, `${jobId}.log`) : null,
    };
    if (run.logFile) {
      try {
        mkdirSync(runsDir, { recursive: true });
        writeFileSync(run.logFile, '', 'utf8');
      } catch {
        run.logFile = null;
      }
    }
    this.run = run;
    this.jobs.set(jobId, run);
    while (this.jobs.size > KEEP_RUNS) this.jobs.delete(this.jobs.keys().next().value);
    return run;
  }

  finish(run, metricsOf, { recordRecent = true } = {}) {
    run.endedAt = Date.now();
    this.run = null;
    if (run.logFile) flushLogs(run.logFile);
    const metrics = metricsOf(run);
    const outcome = metrics.outcome ?? (run.error ? 'error' : 'done');
    if (recordRecent) noteFinishedJob(run.jobId, this.name, outcome);
    // Fed only once per finished run, so a run is never its own baseline and repeated metric reads do not skew it.
    if (outcome === 'done') {
      this.durationHistory.push(metrics.durationMs);
      while (this.durationHistory.length > KEEP_DURATIONS) this.durationHistory.shift();
    }
    return metrics;
  }

  tail(jobId, metricsOf, { openTools = null, preferLatest = false } = {}) {
    const run = jobId ? this.jobs.get(jobId) : this.run ?? [...this.jobs.values()].pop();
    if (!run) return null;
    const now = Date.now();
    const openInfo = summarizeOpenTools(run, run === this.run ? openTools : null, { now, preferLatest });
    const { openToolMs, openToolSummary } = openInfo;
    const cutoff = now - 60_000;
    const thinkingRecent60s = (run.thoughtEvents ?? []).reduce((sum, e) => (e.at >= cutoff ? sum + e.chars : sum), 0);
    const lastThoughtMs = run.lastThoughtAt != null ? Math.max(0, now - run.lastThoughtAt) : null;
    const rawThoughtTail = String(run.thoughtTailBuf || run.thought || '');
    const thoughtLines = rawThoughtTail
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const thoughtTail = thoughtLines.length ? thoughtLines.at(-1).slice(0, 120) : null;
    return {
      jobId: run.jobId,
      agent: run.agent,
      model: run.model ?? null,
      effort: run.effort ?? null,
      providerId: run.providerId ?? null,
      running: !run.endedAt,
      elapsedMs: (run.endedAt ?? now) - run.startedAt,
      idleMs: !run.endedAt ? Math.max(0, now - (run.lastSignalAt ?? run.startedAt)) : 0,
      phase: !run.endedAt
        ? run.upstreamRetry
          ? 'reconnecting'
          : openInfo.count > 0
            ? 'tool'
            : run.lastKind || 'starting'
        : 'finished',
      upstreamRetry: !run.endedAt ? (run.upstreamRetry ?? null) : null,
      lastTool: run.lastTool ?? null,
      lastToolInput: run.lastToolInput ?? null,
      toolCalls: run.toolCalls ?? 0,
      openTools: openInfo.count,
      openToolMs,
      openToolSummary,
      permissionsGranted: run.permissionsGranted ?? 0,
      recentTools: (run.toolTrace ?? []).slice(-15),
      chars: run.text.length,
      chunks: run.chunks,
      thinkingChars: run.thoughtChars,
      thinkingRecent60s,
      lastThoughtMs,
      thoughtTail,
      ...(run.endedAt ? { text: run.text, ...(run.reply ? { reply: run.reply } : {}) } : run.text ? { textTail: run.text.slice(-1200) } : {}),
      pendingText: run.text.slice(run.flushed),
      pendingThought: run.thought.slice(run.flushedThought).slice(-3000),
      sessionId: run.sessionId,
      logFile: run.logFile,
      metrics: metricsOf(run),
    };
  }
}
