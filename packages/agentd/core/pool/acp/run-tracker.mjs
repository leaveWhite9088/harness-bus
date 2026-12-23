import { InlineThinkSplitter } from './inline-think.mjs';
import { appendLog } from './log-writer.mjs';
import { TOOL_CALL_AS_TEXT } from '../../base/index.mjs';
import { log } from '../../env/index.mjs';
import { appendEntry } from '../../records/index.mjs';
import { entry, inputText, noteSession, outputText, saved } from '../support/index.mjs';

const finished = (status) =>
  status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'canceled' || status === 'error' || status === 'done';

function isMeaningfulActivity(u) {
  if (!u || typeof u !== 'object') return false;
  if (u.sessionUpdate === 'session_info_update') return u._meta?.hbus?.modelProgress === true;
  if (u.sessionUpdate === 'agent_message_chunk') return Boolean(u.content?.text);
  if (u.sessionUpdate === 'agent_thought_chunk') return Boolean(u.content?.text);
  if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') return true;
  return false;
}

function extractUpstreamWarning(u, parseSessionWarning = null) {
  if (!u || typeof u !== 'object' || u.sessionUpdate !== 'session_info_update') return null;
  const meta = u._meta;
  if (!meta || typeof meta !== 'object') return null;
  const driverWarn = parseSessionWarning?.(meta);
  if (driverWarn) return driverWarn.willRetry ? driverWarn : null;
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

export function summarizeOpenTools(run, openToolIds = null, { now = Date.now(), preferLatest = false } = {}) {
  if (!run || run.endedAt) return { count: 0, openToolMs: 0, openToolSummary: null };
  const openRecs = [];
  if (openToolIds) {
    for (const id of openToolIds) {
      const rec = run.tools?.get(id);
      if (rec && !rec.endedAt) openRecs.push(rec);
    }
  } else if ((run.openToolCount ?? 0) > 0 && run.tools) {
    for (const rec of run.tools.values()) if (!rec.endedAt) openRecs.push(rec);
  }
  const count = openToolIds ? openToolIds.size : openRecs.length || (run.openToolCount ?? 0);
  const activeOpen = openRecs.length ? (preferLatest ? openRecs.at(-1) : openRecs[0]) : null;
  const openToolMs = activeOpen?.startedAt ? Math.max(0, now - activeOpen.startedAt) : 0;
  const openToolSummary = activeOpen
    ? `${activeOpen.title || activeOpen.kind || activeOpen.id}${activeOpen.input ? `: ${String(activeOpen.input).slice(0, 80)}` : ''}`
    : null;
  return { count, openToolMs, openToolSummary };
}

export class RunTracker {
  constructor({ name, getRun, getContextSize = null, isCompacting = null, onAutoCompact = null, parseSessionWarning = null, implicitToolCompletion = false }) {
    this.name = name;
    this.getRun = getRun;
    this.getContextSize = getContextSize;
    this.isCompacting = isCompacting;
    this.onAutoCompact = onAutoCompact;
    this.parseSessionWarning = parseSessionWarning;
    this.implicitToolCompletion = Boolean(implicitToolCompletion);
    this.sink = null;
    this.lastSignal = Date.now();
    this.hasSignal = false;
    this.openTools = new Set();
    this.lastProgressAt = 0;
    this.streamedText = '';
    this.inlineThink = new InlineThinkSplitter();
    this._inlineBlock = null;
    this.lastKind = null;
    this.textMark = 0;
    this.lastUsage = null;
    this.upstreamRetries = 0;
    this.lastUpstreamWarning = null;
  }

  begin() {
    this.lastSignal = Date.now();
    this.hasSignal = false;
    this.inlineThink.reset();
    this._inlineBlock = null;
    this.openTools.clear();
    const run = this.getRun();
    if (run) run.openToolCount = 0;
    this.upstreamRetries = 0;
    this.lastUpstreamWarning = null;
  }

  quiet() {
    return {
      forMs: Date.now() - this.lastSignal,
      hasSignal: this.hasSignal,
      waitingOnTool: this.openTools.size > 0,
      upstreamRetries: this.upstreamRetries,
      upstreamRetryMessage: this.lastUpstreamWarning,
    };
  }

  openToolMetrics(now = Date.now()) {
    return summarizeOpenTools(this.getRun(), this.openTools, { now, preferLatest: this.implicitToolCompletion });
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
    this.hasSignal = true;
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

  unfinished({ allowUnclosedThink = true } = {}) {
    this.settleText({ allowUnclosedThink });
    if (this.lastKind === 'text') {
      const prose = stripClosedCodeSpans(this.streamedText.slice(this.textMark));
      return TOOL_CALL_AS_TEXT.test(prose.slice(-600)) ? 'tool_as_text' : null;
    }
    return 'no_final';
  }

  onUpdate(u, sessionId = null) {
    if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
      const pieces = this.inlineThink.push(u.content.text);
      if (!pieces.length) this._noteSignal(u);
      const run = this.getRun();
      for (const { kind, text, blockId } of pieces) {
        if (kind === 'thought' && blockId != null && this._inlineBlock?.id !== blockId) {
          this._inlineBlock = {
            id: blockId,
            thoughtLen: run ? run.thought.length : 0,
            thoughtChars: run ? run.thoughtChars : 0,
            thoughtAt: run ? run.thoughtAt : null,
            lastThoughtAt: run ? run.lastThoughtAt : null,
            thoughtTailBuf: run ? (run.thoughtTailBuf ?? '') : '',
          };
        } else if (kind !== 'thought') {
          this._inlineBlock = null;
        }
        this._applyUpdate({ ...u, sessionUpdate: kind === 'thought' ? 'agent_thought_chunk' : 'agent_message_chunk', content: { ...u.content, text } }, sessionId);
      }
      if (this.inlineThink.state !== 'think') this._inlineBlock = null;
      return;
    }
    if (u?.sessionUpdate === 'tool_call' || (u?.sessionUpdate === 'agent_thought_chunk' && u.content?.text)) {
      this.settleText({ allowUnclosedThink: false });
    }
    this._applyUpdate(u, sessionId);
  }

  _rollbackInlineThought(blockId, rollbackChars) {
    const mark = this._inlineBlock;
    this._inlineBlock = null;
    const run = this.getRun();
    if (!run || !mark || mark.id !== blockId) return;
    const cutAt = Math.max(run.flushedThought ?? 0, mark.thoughtLen);
    run.thought = run.thought.slice(0, cutAt);
    run.thoughtChars = Math.max(0, mark.thoughtChars);
    if (run.thought.length <= (run.flushedThought ?? 0)) run.thoughtAt = mark.thoughtAt;
    run.lastThoughtAt = mark.lastThoughtAt;
    run.thoughtTailBuf = mark.thoughtTailBuf;
    let rem = rollbackChars;
    while (rem > 0 && run.thoughtEvents?.length > 0) {
      const last = run.thoughtEvents[run.thoughtEvents.length - 1];
      if (last.chars <= rem) {
        rem -= last.chars;
        run.thoughtEvents.pop();
      } else {
        last.chars -= rem;
        rem = 0;
      }
    }
  }

  settleText({ allowUnclosedThink = false } = {}) {
    const { text, thought, rollbackBlockId, rollbackChars } = this.inlineThink.settle({ allowUnclosedAsText: allowUnclosedThink });
    if (rollbackBlockId != null) this._rollbackInlineThought(rollbackBlockId, rollbackChars);
    else this._inlineBlock = null;
    if (thought) this._applyUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: thought } });
    if (text.trim()) this._applyUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  }

  _applyUpdate(u, sessionId = null) {
    const meaningful = isMeaningfulActivity(u);
    this._noteSignal(u);
    const prevKind = this.lastKind;
    const isTextChunk = u.sessionUpdate === 'agent_message_chunk' && Boolean(u.content?.text);
    const isThoughtChunk = u.sessionUpdate === 'agent_thought_chunk' && Boolean(u.content?.text);
    if (isTextChunk) this.lastKind = 'text';
    else if (isThoughtChunk) this.lastKind = 'thought';
    else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') this.lastKind = 'tool';
    const run = this.getRun();
    const retiredTools = Boolean(this.implicitToolCompletion && run && (isTextChunk || isThoughtChunk) && this.openTools.size > 0);
    if (retiredTools) this._retireOpenTools(run);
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
    const upstreamWarn = extractUpstreamWarning(u, this.parseSessionWarning);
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
      this._recordTool(run, u);
      return;
    }

    if (isTextChunk) {
      const sep = prevKind !== 'text' ? paragraphSeparator(this.streamedText, u.content.text) : '';
      this.streamedText += sep + u.content.text;
      this._text(u.content.text, sep, retiredTools);
      return;
    }
    if (isThoughtChunk) {
      this._thought(u.content.text, retiredTools);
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
      const used = hasPositiveUsed ? rawUsed : prev?.used > 0 ? prev.used : null;
      if (used === null) return;
      const size = configuredSize ?? u.size ?? prev?.size ?? null;
      const ctx = { used, size, percent: size ? +((used / size) * 100).toFixed(1) : hasPositiveUsed ? null : (prev?.percent ?? null) };
      if (
        hasPositiveUsed &&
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
      this.lastUsage = {
        ...ctx,
        cost: hasPositiveUsed ? (u.cost ?? null) : (u.cost ?? this.lastUsage?.cost ?? null),
        tokens: hasPositiveUsed ? (u.tokens ?? null) : (u.tokens ?? this.lastUsage?.tokens ?? null),
        sessionId: sid,
      };
      // Kept at once, not only when a run ends: a run that never ends well (stopped, failed) would leave an idle executor with no figure.
      if (hasPositiveUsed && sid && ctx.percent != null) noteSession(this.name, sid, { context: ctx });
    }
  }

  _noteSignal(u) {
    if (isMeaningfulActivity(u)) {
      this.lastSignal = Date.now();
      this.hasSignal = true;
    }
    const id = u.toolCallId ?? null;
    if (u.sessionUpdate === 'tool_call' && id && !finished(u.status)) this.openTools.add(id);
    else if (u.sessionUpdate === 'tool_call_update' && id) {
      if (finished(u.status)) this.openTools.delete(id);
      else if (u.status === 'in_progress' || u.status === 'pending') this.openTools.add(id);
    }
  }

  _recordTool(run, u) {
    const done = finished(u.status);
    const fullIn = inputText(u.rawInput);
    const clippedIn = fullIn ? String(fullIn).replace(/\s+/g, ' ').trim().slice(0, 160) : null;
    let rec = null;
    if (u.toolCallId) {
      rec = run.tools.get(u.toolCallId);
      if (!rec) {
        const now = Date.now();
        rec = { id: u.toolCallId, title: u.title ?? u.kind ?? null, kind: u.kind ?? null, status: u.status ?? 'in_progress', input: clippedIn, startedAt: now, endedAt: done ? now : null };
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
        else if (!done && (u.sessionUpdate === 'tool_call' || u.status === 'in_progress' || u.status === 'pending')) rec.endedAt = null;
      }
      if (rec.input) run.lastToolInput = rec.input;
      if (run.sessionId && fullIn) rec.input = fullIn;
    } else if (u.sessionUpdate === 'tool_call') {
      run.anonToolCalls = (run.anonToolCalls ?? 0) + 1;
      const now = Date.now();
      run.toolTrace ??= [];
      run.toolTrace.push({ id: `anon-${run.anonToolCalls}`, title: u.title ?? u.kind ?? null, kind: u.kind ?? null, status: u.status ?? 'started', input: clippedIn, startedAt: now, endedAt: done ? now : null });
      if (run.toolTrace.length > 40) run.toolTrace.shift();
      if (clippedIn) run.lastToolInput = clippedIn;
    }
    run.toolCalls = run.tools.size + (run.anonToolCalls ?? 0);
    if (u.sessionUpdate === 'tool_call' || (!run.lastTool && (u.title || u.kind))) run.lastTool = u.title ?? u.kind ?? null;
    this.progress(run, u.sessionUpdate === 'tool_call');
    if (!run.sessionId) return;
    if (u.sessionUpdate === 'tool_call') {
      this.flushPieces(run);
      appendEntry(this.name, run.sessionId, {
        role: 'tool', jobId: run.jobId, toolCallId: u.toolCallId ?? null,
        title: rec?.title ?? u.title ?? null, kind: u.kind ?? null, status: u.status ?? 'started', input: rec?.input ?? null,
      });
    } else if (done) {
      appendEntry(this.name, run.sessionId, {
        role: 'tool', jobId: run.jobId, toolCallId: u.toolCallId ?? null,
        title: rec?.title ?? null, kind: u.kind ?? null, status: u.status, input: rec?.input ?? null, output: outputText(u),
      });
    }
  }

  _text(text, sep = '', forceProgress = false) {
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
    this.progress(run, forceProgress);
  }

  _thought(text, forceProgress = false) {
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
    this.progress(run, forceProgress);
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
    this.settleText({ allowUnclosedThink: false });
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

  // For drivers declaring `implicitToolCompletion`, retire orphaned open tools once fresh thought/text arrives.
  _retireOpenTools(run) {
    const now = Date.now();
    for (const id of this.openTools) {
      const rec = run?.tools?.get(id);
      if (rec) {
        if (!rec.endedAt) rec.endedAt = now;
        if (!finished(rec.status)) rec.status = 'completed';
      }
    }
    this.openTools.clear();
    if (run) run.openToolCount = 0;
  }

  clearOpenTools(run) {
    const now = Date.now();
    if (run) {
      for (const rec of run.toolTrace ?? []) {
        if (!rec.endedAt) rec.endedAt = now;
      }
      for (const rec of run.tools?.values() ?? []) {
        if (!rec.endedAt) rec.endedAt = now;
      }
      run.openToolCount = 0;
    }
    this.openTools.clear();
  }

  closeOpenTools(run, detail = null) {
    const now = Date.now();
    if (run?.sessionId && this.openTools.size) {
      for (const toolCallId of [...this.openTools]) {
        const tool = run.tools?.get(toolCallId);
        if (tool && !tool.endedAt) tool.endedAt = now;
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
    }
    this.clearOpenTools(run);
  }
}
