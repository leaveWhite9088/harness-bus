import type { LiveEvent } from './events';
import type { EndpointInfo, Item, TranscriptEntry } from './types';

export type Block =
  | { kind: 'say'; item: Extract<Item, { kind: 'user' | 'assistant' | 'error' }> }
  | { kind: 'thought'; item: Extract<Item, { kind: 'thought' }> }
  | { kind: 'tools'; id: string; tools: Extract<Item, { kind: 'tool' }>[] };

export interface PendingOptimistic {
  id: string;
  text: string;
  trimmed: string;
  jobId: string | null;
  seqAtSend: number;
}

export interface TranscriptState {
  items: Item[];
  lastSeq: number;
  lastErrorSeq: number;
  echoed: string[];
  pendingOptimistic: PendingOptimistic[];
  starts: Map<string, { at?: number; prompt?: string }>;
  toolIndex: Map<string, number>;
  toolKeys: Map<string, string>;
}

export function createSingleFlightDrain(step: () => Promise<boolean>): { run: () => Promise<void>; reset: () => void } {
  let inflight: Promise<void> | null = null;
  let queued = false;
  let epoch = 0;
  return {
    run(): Promise<void> {
      if (inflight) {
        queued = true;
        return inflight;
      }
      const myEpoch = epoch;
      const promise = (async () => {
        try {
          do {
            queued = false;
            while (await step()) {
              if (myEpoch !== epoch) return;
            }
          } while (queued && myEpoch === epoch);
        } finally {
          if (myEpoch === epoch) inflight = null;
        }
      })();
      inflight = promise;
      return promise;
    },
    reset() {
      epoch += 1;
      inflight = null;
      queued = false;
    },
  };
}

export const DEFAULT_VISIBLE_BLOCKS = 120;

const SYNTHETIC_NOTICE_RE = /^（(?:网络闪断自动续接|网络闪断自动重试|上游重连熔断自愈|静默卡死自愈|自动提醒)/;
const FAILED_TOOL_STATUS = new Set(['failed', 'error', 'cancelled', 'canceled']);
const DONE_TOOL_STATUS = new Set(['completed', 'done', ...FAILED_TOOL_STATUS]);

export function groupBlocks(items: Item[]): Block[] {
  const out: Block[] = [];
  for (const item of items) {
    if (item.kind === 'thought') out.push({ kind: 'thought', item });
    else if (item.kind !== 'tool') out.push({ kind: 'say', item });
    else {
      const last = out.at(-1);
      if (last?.kind === 'tools') last.tools.push(item);
      else out.push({ kind: 'tools', id: item.id, tools: [item] });
    }
  }
  return out;
}

export function sliceVisibleBlocks(list: Block[], visibleCount: number): { visible: Block[]; hiddenCount: number } {
  const cap = Math.max(1, Math.floor(visibleCount));
  if (list.length <= cap) return { visible: list, hiddenCount: 0 };
  const hiddenCount = list.length - cap;
  return { visible: list.slice(hiddenCount), hiddenCount };
}

export function rebuildToolIndex(state: Pick<TranscriptState, 'items' | 'toolIndex' | 'toolKeys'>): void {
  state.toolIndex.clear();
  for (let i = 0; i < state.items.length; i += 1) {
    const it = state.items[i];
    if (it.kind === 'tool') {
      const key = state.toolKeys.get(it.id);
      if (key) state.toolIndex.set(key, i);
    }
  }
}

export function dropTransientErrors(state: Pick<TranscriptState, 'items' | 'toolIndex' | 'toolKeys'>): boolean {
  const before = state.items.length;
  state.items = state.items.filter((i) => !(i.kind === 'error' && i.transient));
  if (state.items.length !== before) {
    rebuildToolIndex(state);
    return true;
  }
  return false;
}

export function settleOrphanedTools(items: Item[]): { items: Item[]; changed: boolean } {
  let changed = false;
  const next = items.map((it) => {
    if (it.kind === 'tool' && it.state === 'run') {
      changed = true;
      return { ...it, state: 'done' as const, result: true, endedAt: it.endedAt ?? it.startedAt };
    }
    return it;
  });
  return { items: changed ? next : items, changed };
}

export function applyTranscriptEntries(
  state: TranscriptState,
  entries: readonly TranscriptEntry[],
  who: string,
  nextId: () => string,
): { addedOrUpdated: boolean } {
  let addedOrUpdated = false;
  const hasNew = entries.some((e) => e.seq > state.lastSeq);
  if (hasNew && dropTransientErrors(state)) addedOrUpdated = true;

  for (const e of entries) {
    if (e.seq <= state.lastSeq) continue;
    state.lastSeq = e.seq;
    addedOrUpdated = true;
    const at0 = e.ts ? Date.parse(e.ts) : NaN;
    const start = e.jobId ? state.starts.get(e.jobId) : undefined;
    const tookMs = start?.at != null && Number.isFinite(at0) ? at0 - start.at : undefined;

    if (e.role === 'user') {
      const trimmed = (e.text ?? '').trim();
      if (e.jobId && trimmed && !SYNTHETIC_NOTICE_RE.test(trimmed)) {
        state.starts.set(e.jobId, { at: Number.isFinite(at0) ? at0 : undefined, prompt: e.text });
      }
      const at = state.echoed.indexOf(trimmed);
      if (at >= 0) {
        state.echoed.splice(at, 1);
        const optIdx = state.pendingOptimistic.findIndex((o) => (e.jobId && o.jobId === e.jobId) || o.trimmed === trimmed);
        if (optIdx >= 0) state.pendingOptimistic.splice(optIdx, 1);
      } else {
        state.items.push({
          id: nextId(),
          kind: 'user',
          text: e.text ?? '',
          at: Number.isFinite(at0) ? at0 : undefined,
          note: (e.attempt ?? 1) > 1 ? `第 ${e.attempt} 次尝试` : undefined,
        });
      }
    } else if (e.role === 'tool') {
      const rawStatus = String(e.status ?? '').toLowerCase();
      const done = DONE_TOOL_STATUS.has(rawStatus);
      const toolState: 'run' | 'done' | 'fail' = !done ? 'run' : FAILED_TOOL_STATUS.has(rawStatus) ? 'fail' : 'done';
      const succeeded = toolState === 'done';
      const toolKey = e.toolCallId ? `${e.jobId ?? ''}\0${e.toolCallId}` : '';
      const cachedAt = toolKey ? (state.toolIndex.get(toolKey) ?? -1) : -1;
      const at =
        cachedAt >= 0 && state.items[cachedAt]?.kind === 'tool' && state.toolKeys.get(state.items[cachedAt].id) === toolKey
          ? cachedAt
          : -1;
      const output = e.output ? `${e.output}` : '';
      const fmtDetail = (base: string, out: string) => (out ? `${base}${base ? '\n\n' : ''}— 输出 —\n${out}` : base);
      if (at >= 0) {
        const old = state.items[at] as Extract<Item, { kind: 'tool' }>;
        const nextInput = e.input && (!old.input || old.input === '{}') ? e.input : (old.input ?? '');
        const nextOutput = output || old.output || '';
        state.items[at] = {
          ...old,
          state: toolState,
          result: succeeded,
          endedAt: done && Number.isFinite(at0) ? at0 : old.endedAt,
          name: e.title || old.name,
          input: nextInput,
          output: nextOutput,
          detail: fmtDetail(nextInput, nextOutput),
        };
      } else if (e.title || !done || e.input || output) {
        const itemId = nextId();
        const inputText = e.input ?? '';
        const idx =
          state.items.push({
            id: itemId,
            kind: 'tool',
            name: e.title || e.kind || '工具',
            input: inputText,
            output,
            detail: fmtDetail(inputText, output),
            result: succeeded,
            toolCallId: e.toolCallId,
            state: toolState,
            startedAt: Number.isFinite(at0) ? at0 : undefined,
            endedAt: done && Number.isFinite(at0) ? at0 : undefined,
          }) - 1;
        if (toolKey) {
          state.toolIndex.set(toolKey, idx);
          state.toolKeys.set(itemId, toolKey);
        }
      }
    } else if (e.role === 'thought') {
      state.items.push({ id: nextId(), kind: 'thought', text: e.text ?? '', chars: e.chars });
    } else if (e.role === 'error') {
      if (e.seq > state.lastErrorSeq) state.lastErrorSeq = e.seq;
      state.items.push({
        id: nextId(),
        kind: 'error',
        text: e.error || e.text || '出错了',
        who: e.interrupted ? '被中断' : '出错',
        jobId: e.jobId,
        retryPrompt: e.interrupted ? '请接着刚才中断的位置继续完成当前任务，不要重复已完成的修改。' : start?.prompt,
        tookMs: e.interrupted ? undefined : (e.durationMs ?? tookMs),
      });
    } else if (!(e.text ?? '').trim()) {
      let idx = -1;
      for (let i = state.items.length - 1; i >= 0; i -= 1) {
        if (state.items[i].kind === 'user') break;
        if (state.items[i].kind === 'assistant') {
          idx = i;
          break;
        }
      }
      const duration = e.durationMs ?? tookMs;
      if (idx >= 0) {
        const was = state.items[idx] as Extract<Item, { kind: 'user' | 'assistant' | 'error' }>;
        state.items[idx] = { ...was, tookMs: was.tookMs ?? duration };
      } else {
        const began = e.startedAt ? Date.parse(e.startedAt) : NaN;
        const startAt = Number.isFinite(began) ? began : start?.at;
        state.items.push({
          id: nextId(),
          kind: 'assistant',
          text: e.text ?? '',
          who,
          tookMs: e.piece ? undefined : duration,
          at: startAt ?? (Number.isFinite(at0) ? at0 : undefined),
        });
      }
    } else {
      const began = e.startedAt ? Date.parse(e.startedAt) : NaN;
      const startAt = Number.isFinite(began) ? began : start?.at;
      state.items.push({
        id: nextId(),
        kind: 'assistant',
        text: e.text ?? '',
        who,
        tookMs: e.piece ? undefined : (e.durationMs ?? tookMs),
        at: startAt ?? (Number.isFinite(at0) ? at0 : undefined),
      });
    }
  }

  return { addedOrUpdated };
}

function isCancelledJobEvent(ev: Pick<LiveEvent, 'error' | 'metrics' | 'result'>): boolean {
  return Boolean(
    ev.metrics?.outcome === 'cancelled' ||
      ev.metrics?.stopReason === 'cancelled' ||
      ev.result?.stopReason === 'cancelled' ||
      ev.result?.metrics?.outcome === 'cancelled' ||
      /cancelled before it started/i.test(ev.error ?? ''),
  );
}

export function reconcileJobDone(
  state: TranscriptState,
  ev: Pick<LiveEvent, 'jobId' | 'error' | 'metrics' | 'result'>,
  opts: { pulledNew: boolean; pulledError: boolean },
  nextId: () => string,
): { changed: boolean; turnError: string | null; shouldRefreshThreads: boolean } {
  let changed = false;
  const settled = settleOrphanedTools(state.items);
  if (settled.changed) {
    state.items = settled.items;
    changed = true;
  }

  const cancelled = isCancelledJobEvent(ev);
  let stranded: PendingOptimistic | null = null;
  if (!opts.pulledNew && (cancelled || Boolean(ev.error)) && state.pendingOptimistic.length > 0) {
    let idx = ev.jobId ? state.pendingOptimistic.findIndex((o) => o.jobId === ev.jobId) : -1;
    if (idx < 0) {
      idx = state.pendingOptimistic.findIndex((o) => !o.jobId || !ev.jobId);
    }
    if (idx >= 0) {
      stranded = state.pendingOptimistic.splice(idx, 1)[0];
      const beforeLen = state.items.length;
      state.items = state.items.filter((i) => i.id !== stranded!.id);
      if (state.items.length !== beforeLen) {
        rebuildToolIndex(state);
        changed = true;
      }
      const echoIdx = state.echoed.indexOf(stranded.trimmed);
      if (echoIdx >= 0) state.echoed.splice(echoIdx, 1);
    }
  }

  let turnError: string | null = null;
  if (ev.error && !cancelled && !opts.pulledError) {
    if (state.items.length > 0) {
      const last = state.items.at(-1);
      if (!(last?.kind === 'error' && ev.jobId && last.jobId === ev.jobId && last.text === ev.error)) {
        state.items.push({
          id: nextId(),
          kind: 'error',
          text: ev.error,
          who: '出错',
          transient: true,
          jobId: ev.jobId,
          retryPrompt: ev.jobId
            ? (stranded?.jobId === ev.jobId ? stranded.text : state.starts.get(ev.jobId)?.prompt)
            : undefined,
        });
        changed = true;
      }
    } else {
      turnError = ev.error;
    }
  }

  return {
    changed,
    turnError,
    shouldRefreshThreads: Boolean(ev.error || cancelled || stranded),
  };
}

export function createDebouncedTask(fn: () => void, delayMs: number): { trigger: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    trigger() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, delayMs);
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export function formatEndpointHint(endpoint: EndpointInfo | null | undefined): { label: string; detail: string | null; isCustom: boolean } | null {
  if (!endpoint) return null;
  if (endpoint.mode === 'custom') {
    const mapped = endpoint.models?.default;
    const parts = [endpoint.baseUrl, mapped ? `默认模型 ${mapped}` : null].filter(Boolean);
    return {
      label: '本机自定义中转',
      detail: parts.length ? parts.join(' · ') : '已启用本机自定义端点',
      isCustom: true,
    };
  }
  return {
    label: '官方默认端点',
    detail: null,
    isCustom: false,
  };
}
