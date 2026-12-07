import { appendLog } from './log-writer.mjs';
import { TOOL_CALL_AS_TEXT } from '../../base/index.mjs';
import { log } from '../../env/index.mjs';
import { appendEntry } from '../../records/index.mjs';
import { entry, inputText, noteSession, outputText, saved } from '../support/index.mjs';

const finished = (status) =>
  status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'canceled' || status === 'error' || status === 'done';

function isMeaningfulActivity(u) {
  if (!u || typeof u !== 'object') return false;
  if (u.sessionUpdate === 'agent_message_chunk') return Boolean(u.content?.text);
  if (u.sessionUpdate === 'agent_thought_chunk') return Boolean(u.content?.text);
  if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') return true;
  return false;
}

function extractUpstreamWarning(u) {
  if (!u || typeof u !== 'object' || u.sessionUpdate !== 'session_info_update') return null;
  const meta = u._meta;
  if (!meta || typeof meta !== 'object') return null;
  const codexErr = meta.codex?.error;
  if (codexErr && typeof codexErr === 'object' && codexErr.willRetry) {
    const raw = [codexErr.message, codexErr.additionalDetails].filter(Boolean).join(' — ').replace(/\s+/g, ' ').trim();
    return { message: (raw || 'upstream reconnecting').slice(0, 240), willRetry: true };
  }
  const jbFail = meta.jetbrains?.air?.sessionFailure;
  if (jbFail && typeof jbFail === 'object' && jbFail.severity === 'warning' && (jbFail.title || jbFail.details)) {
    const raw = [jbFail.title, jbFail.details].filter(Boolean).join(' — ').replace(/\s+/g, ' ').trim();
    return { message: raw.slice(0, 240), willRetry: true };
  }
  const genericErr = meta.error;
  if (genericErr && typeof genericErr === 'object' && genericErr.willRetry) {
    const raw = String(genericErr.message || genericErr.detail || 'upstream reconnecting').replace(/\s+/g, ' ').trim();
    return { message: raw.slice(0, 240), willRetry: true };
  }
  return null;
}

function stripClosedCodeSpans(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');
}

function paragraphSeparator(prev, next) {
  if (!prev || !next) return '';
  const trailing = prev.endsWith('\n\n') ? 2 : prev.endsWith('\n') ? 1 : 0;
  const leading = next.startsWith('\n\n') ? 2 : next.startsWith('\n') ? 1 : 0;
  const need = 2 - (trailing + leading);
  return need > 0 ? '\n'.repeat(need) : '';
}

export class RunTracker {
  constructor({ name, getRun, getContextSize = null, isCompacting = null, onAutoCompact = null }) {
    this.name = name;
    this.getRun = getRun;
    this.getContextSize = getContextSize;
    this.isCompacting = isCompacting;
    this.onAutoCompact = onAutoCompact;
    this.sink = null;
    this.lastSignal = Date.now();
    this.openTools = new Set();
    this.lastProgressAt = 0;
    this.streamedText = '';
    this.lastKind = null;
    this.textMark = 0;
    this.lastUsage = null;
    this.upstreamRetries = 0;
    this.lastUpstreamWarning = null;
  }

  begin() {
    this.lastSignal = Date.now();
    this.openTools.clear();
    this.upstreamRetries = 0;
    this.lastUpstreamWarning = null;
  }

  quiet() {
    return {
      forMs: Date.now() - this.lastSignal,
      waitingOnTool: this.openTools.size > 0,
      upstreamRetries: this.upstreamRetries,
      upstreamRetryMessage: this.lastUpstreamWarning,
    };
  }

  openToolText() {
    const run = this.getRun();
    return [...this.openTools]
      .map((id) => {
        const t = run?.tools?.get(id);
        return String(t?.input || t?.title || id).replace(/\s+/g, ' ').slice(0, 160);
      })
      .join('; ');
  }

  onPermission({ toolCallId = null, optionId = null, outcome = 'selected' } = {}) {
    this.lastSignal = Date.now();
    const run = this.getRun();
    if (!run) return;
    run.lastSignalAt = this.lastSignal;
    run.permissionsGranted = (run.permissionsGranted ?? 0) + (outcome === 'selected' ? 1 : 0);
    if (toolCallId) {
      const rec = run.tools?.get(toolCallId);
      if (rec) {
        rec.permission = optionId ?? outcome;
        rec.approvedAt = this.lastSignal;
      }
    }
  }

  unfinished() {
    if (this.lastKind === 'text') {
      const prose = stripClosedCodeSpans(this.streamedText.slice(this.textMark));
      return TOOL_CALL_AS_TEXT.test(prose.slice(-600)) ? 'tool_as_text' : null;
    }
    return 'no_final';
  }

  onUpdate(u, sessionId = null) {
    const meaningful = isMeaningfulActivity(u);
    this._noteSignal(u);
    const prevKind = this.lastKind;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.text) this.lastKind = 'text';
    else if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.text) this.lastKind = 'thought';
    else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') this.lastKind = 'tool';
    const run = this.getRun();
    if (meaningful) {
      const hadRetry = Boolean(this.upstreamRetries || run?.upstreamRetry);
      this.upstreamRetries = 0;
      this.lastUpstreamWarning = null;
      if (run) {
        run.upstreamRetries = 0;
        run.upstreamRetry = null;
      }
      if (hadRetry && run) this.progress(run, true);
    }
    if (run) {
      run.lastSignalAt = this.lastSignal;
      run.lastKind = this.lastKind;
      run.openToolCount = this.openTools.size;
    }
    const upstreamWarn = extractUpstreamWarning(u);
    if (upstreamWarn) {
      this.upstreamRetries += 1;
      this.lastUpstreamWarning = upstreamWarn.message;
      log(`[${this.name}] upstream reconnect (#${this.upstreamRetries}): ${upstreamWarn.message}`);
      if (run) {
        run.upstreamRetries = this.upstreamRetries;
        run.upstreamRetry = {
          count: this.upstreamRetries,
          at: Date.now(),
          message: upstreamWarn.message,
          willRetry: upstreamWarn.willRetry,
        };
        this.progress(run, true);
      }
      return;
    }
    const isTool = u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update';
    if (run && isTool) {
      const done = finished(u.status);
      const shortIn = inputText(u.rawInput);
      const clippedIn = shortIn ? String(shortIn).replace(/\s+/g, ' ').trim().slice(0, 160) : null;
      if (u.toolCallId) {
        let rec = run.tools.get(u.toolCallId);
        if (!rec) {
          rec = { id: u.toolCallId, title: u.title ?? u.kind ?? null, kind: u.kind ?? null, status: u.status ?? 'in_progress', input: clippedIn, startedAt: Date.now(), endedAt: null };
          run.tools.set(u.toolCallId, rec);
          run.toolTrace ??= [];
          run.toolTrace.push(rec);
          if (run.toolTrace.length > 40) run.toolTrace.shift();
        } else {
          if (u.title && !done && !u.title.endsWith('…')) rec.title = u.title;
          else if (!rec.title && u.title) rec.title = u.title;
          if (u.kind && !rec.kind) rec.kind = u.kind;
          if (clippedIn && !rec.input) rec.input = clippedIn;
          if (u.status) rec.status = u.status;
          if (done && !rec.endedAt) rec.endedAt = Date.now();
        }
        if (rec.input) run.lastToolInput = rec.input;
      } else if (u.sessionUpdate === 'tool_call') {
        run.anonToolCalls = (run.anonToolCalls ?? 0) + 1;
        const rec = { id: `anon-${run.anonToolCalls}`, title: u.title ?? u.kind ?? null, kind: u.kind ?? null, status: u.status ?? 'started', input: clippedIn, startedAt: Date.now(), endedAt: done ? Date.now() : null };
        run.toolTrace ??= [];
        run.toolTrace.push(rec);
        if (run.toolTrace.length > 40) run.toolTrace.shift();
        if (clippedIn) run.lastToolInput = clippedIn;
      }
      run.toolCalls = run.tools.size + (run.anonToolCalls ?? 0);
      if (u.sessionUpdate === 'tool_call' || (!run.lastTool && (u.title || u.kind))) {
        run.lastTool = u.title ?? u.kind ?? null;
      }
      this.progress(run, u.sessionUpdate === 'tool_call');
    }

    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
      const sep = prevKind !== 'text' ? paragraphSeparator(this.streamedText, u.content.text) : '';
      this.streamedText += sep + u.content.text;
      this._text(u.content.text, sep);
      return;
    }
    if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.text) {
      this._thought(u.content.text);
      return;
    }
    if (u.sessionUpdate === 'usage_update') {
      const sid = sessionId ?? run?.sessionId ?? null;
      const configuredSize = this.getContextSize?.() ?? null;
      const prev =
        (sid && this.lastUsage?.sessionId === sid ? this.lastUsage : null) ??
        (sid ? saved(this.name, sid)?.context : null) ??
        (!sid ? run?.context : null);
      if (run) {
        if (u.cost) run.cost = u.cost;
        if (u.tokens) run.tokens = u.tokens;
      }
      const rawUsed = u.used != null ? Number(u.used) : null;
      const hasPositiveUsed = Number.isFinite(rawUsed) && rawUsed > 0;
      if (!hasPositiveUsed) {
        if (prev?.used > 0) {
          const size = configuredSize ?? u.size ?? prev.size ?? null;
          const ctx = {
            used: prev.used,
            size,
            percent: size ? +((prev.used / size) * 100).toFixed(1) : prev.percent ?? null,
          };
          if (run) run.context = ctx;
          this.lastUsage = { ...ctx, cost: u.cost ?? this.lastUsage?.cost ?? null, tokens: u.tokens ?? this.lastUsage?.tokens ?? null, sessionId: sid };
        }
        return;
      }
      const size = configuredSize ?? u.size ?? prev?.size ?? null;
      const ctx = {
        used: rawUsed,
        size,
        percent: size ? +((rawUsed / size) * 100).toFixed(1) : null,
      };
      if (
        sid &&
        !this.isCompacting?.() &&
        prev?.used >= 40_000 &&
        rawUsed <= prev.used * 0.65 &&
        prev.used - rawUsed >= 25_000
      ) {
        const e = entry(this.name, sid);
        if (!(e.compactedAt && Date.now() - e.compactedAt < 10_000)) {
          const compactions = (e.compactions ?? 0) + 1;
          noteSession(this.name, sid, { compactions, compactedAt: Date.now(), lastCompactUsed: prev.used });
          this.onAutoCompact?.({ agent: this.name, sessionId: sid, before: prev, after: ctx, threshold: null, compactions });
        }
      }
      if (run) run.context = ctx;
      this.lastUsage = { ...ctx, cost: u.cost ?? null, tokens: u.tokens ?? null, sessionId: sid };
      // Kept at once, not only when a run ends: a run that never ends well (stopped, failed) would leave an idle executor with no figure.
      if (sid && ctx.percent != null) noteSession(this.name, sid, { context: ctx });
      return;
    }
    if (run?.sessionId && isTool) this._tool(run, u);
  }

  _noteSignal(u) {
    if (isMeaningfulActivity(u)) this.lastSignal = Date.now();
    const id = u.toolCallId ?? null;
    if (u.sessionUpdate === 'tool_call' && id && !finished(u.status)) this.openTools.add(id);
    else if (u.sessionUpdate === 'tool_call_update' && id) {
      if (finished(u.status)) this.openTools.delete(id);
      else if (u.status === 'in_progress' || u.status === 'pending') this.openTools.add(id);
    }
  }

  _tool(run, u) {
    const done = finished(u.status);
    let tool = null;
    if (u.toolCallId) {
      tool = run.tools.get(u.toolCallId) ?? {};
      if (u.title && !done && !u.title.endsWith('…')) tool.title = u.title;
      else if (!tool.title && u.title && u.sessionUpdate === 'tool_call') tool.title = u.title;
      const input = inputText(u.rawInput);
      if (input) tool.input = input;
      run.tools.set(u.toolCallId, tool);
    }
    if (u.sessionUpdate === 'tool_call') {
      this.flushPieces(run);
      appendEntry(this.name, run.sessionId, {
        role: 'tool',
        jobId: run.jobId,
        toolCallId: u.toolCallId ?? null,
        title: tool?.title ?? u.title ?? null,
        kind: u.kind ?? null,
        status: u.status ?? 'started',
        input: tool?.input ?? null,
      });
    } else if (done) {
      appendEntry(this.name, run.sessionId, {
        role: 'tool',
        jobId: run.jobId,
        toolCallId: u.toolCallId ?? null,
        title: tool?.title ?? null,
        kind: u.kind ?? null,
        status: u.status,
        input: tool?.input ?? null,
        output: outputText(u),
      });
    }
  }

  _text(text, sep = '') {
    const run = this.getRun();
    if (!run) return;
    if (run.firstChunkAt == null) run.firstChunkAt = Date.now();
    if (run.segAt == null) run.segAt = Date.now();
    if (sep && run.text.length > 0) {
      const runSep = paragraphSeparator(run.text, text);
      if (runSep) {
        const wasFlushed = run.flushed === run.text.length;
        run.text += runSep;
        if (wasFlushed) run.flushed = run.text.length;
        if (run.logFile) appendLog(run.logFile, runSep);
      }
    }
    run.text += text;
    run.chunks += 1;
    if (run.logFile) appendLog(run.logFile, text);
    this.progress(run);
  }

  _thought(text) {
    const run = this.getRun();
    if (!run) return;
    const now = Date.now();
    if (run.firstChunkAt == null) run.firstChunkAt = now;
    if (run.thoughtAt == null) run.thoughtAt = now;
    run.thoughtChars += text.length;
    run.lastThoughtAt = now;
    run.thoughtEvents ??= [];
    run.thoughtEvents.push({ at: now, chars: text.length });
    const cutoff = now - 60_000;
    while (run.thoughtEvents.length > 0 && run.thoughtEvents[0].at < cutoff) {
      run.thoughtEvents.shift();
    }
    run.thoughtTailBuf = `${run.thoughtTailBuf ?? ''}${text}`.slice(-512);
    if (run.thought.length < 20_000) run.thought += text;
    this.progress(run);
  }

  progress(run, force = false) {
    const now = Date.now();
    if (!this.sink || (!force && now - this.lastProgressAt < 500)) return;
    this.lastProgressAt = now;
    this.sink(run.jobId, {
      agent: this.name,
      chars: run.text.length,
      thinkingChars: run.thoughtChars,
      elapsedMs: now - run.startedAt,
      tool: run.lastTool ?? null,
      toolCalls: run.toolCalls ?? 0,
      openTools: this.openTools.size,
      upstreamRetry: run.upstreamRetry ?? null,
    });
  }

  flushPieces(run, extra = {}) {
    if (!run?.sessionId) return;
    const iso = (ms) => (ms ? new Date(ms).toISOString() : undefined);
    const thought = run.thought.slice(run.flushedThought).trim();
    if (thought) {
      appendEntry(this.name, run.sessionId, { role: 'thought', jobId: run.jobId, text: thought.slice(0, 12_000), chars: thought.length, startedAt: iso(run.thoughtAt) });
    }
    run.flushedThought = run.thought.length;
    run.thoughtAt = null;
    const text = run.text.slice(run.flushed).trim();
    if (text) {
      appendEntry(this.name, run.sessionId, { role: 'assistant', jobId: run.jobId, piece: true, text, startedAt: iso(run.segAt), ...extra });
    }
    run.flushed = run.text.length;
    run.segAt = null;
  }

  closeOpenTools(run, detail = null) {
    if (!run?.sessionId || !this.openTools.size) return;
    for (const toolCallId of [...this.openTools]) {
      const tool = run.tools?.get(toolCallId);
      appendEntry(this.name, run.sessionId, {
        role: 'tool',
        jobId: run.jobId,
        toolCallId,
        title: tool?.title ?? null,
        kind: null,
        status: 'failed',
        input: tool?.input ?? null,
        output: detail ? `中断：${String(detail).slice(0, 240)}` : '中断',
      });
    }
    this.openTools.clear();
  }
}
