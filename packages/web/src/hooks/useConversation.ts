import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, enc } from '@/lib/api';
import { settleOrphanedTools } from '@/lib/conversation';
import { onLive } from '@/lib/events';
import { threadDisplayName } from '@/lib/format';
import type { Item, ThreadItem, TranscriptEntry, Turn } from '@/lib/types';
import { useUi } from '@/store';

const FAILED_TOOL_STATUS = new Set(['failed', 'error', 'cancelled', 'canceled']);
const DONE_TOOL_STATUS = new Set(['completed', 'done', ...FAILED_TOOL_STATUS]);

export function useConversation(thread: ThreadItem | undefined) {
  const qc = useQueryClient();
  const version = useUi((s) => s.conversationVersion);
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [turn, setTurn] = useState<Turn | null>(null);
  const st = useRef({
    items: [] as Item[],
    gen: 0,
    counter: 0,
    lastSeq: 0,
    sessionId: null as string | null,
    echoed: [] as string[],
    starts: new Map<string, number>(),
    toolIndex: new Map<string, number>(),
    toolKeys: new Map<string, string>(),
    liveAt: null as number | null,
    pullInflight: false,
    pullQueued: false,
    liveInflight: false,
    doneEpoch: 0,
    turn: null as Turn | null,
  });
  const threadRef = useRef(thread);
  useLayoutEffect(() => {
    threadRef.current = thread;
  });

  const putTurn = (t: Turn | null) => {
    st.current.turn = t;
    setTurn(t);
  };
  const phaseOf = (phase: string) => {
    if (st.current.turn && st.current.turn.phase !== phase) putTurn({ ...st.current.turn, phase });
  };
  const next = () => `i${++st.current.counter}`;
  const commit = () => setItems([...st.current.items]);
  const rebuildToolIndex = () => {
    const s = st.current;
    s.toolIndex.clear();
    for (let i = 0; i < s.items.length; i += 1) {
      const it = s.items[i];
      if (it.kind === 'tool') {
        const key = s.toolKeys.get(it.id);
        if (key) s.toolIndex.set(key, i);
      }
    }
  };
  const dropLive = () => {
    const s = st.current;
    const before = s.items.length;
    s.items = s.items.filter((i) => !((i.kind === 'assistant' || i.kind === 'thought') && i.live));
    if (s.items.length !== before) {
      rebuildToolIndex();
      return true;
    }
    return false;
  };
  const syncLive = (thought: string, text: string, who: string): boolean => {
    let changed = false;
    const upsert = (id: string, item: Extract<Item, { text: string }> | null) => {
      const idx = st.current.items.findIndex((i) => i.id === id);
      if (!item) {
        if (idx >= 0) {
          st.current.items.splice(idx, 1);
          rebuildToolIndex();
          changed = true;
        }
      } else if (idx >= 0) {
        const prev = st.current.items[idx];
        const same =
          prev.kind !== 'tool' &&
          prev.kind === item.kind &&
          prev.text === item.text &&
          (prev.kind !== 'assistant' || (item.kind === 'assistant' && prev.who === item.who));
        if (!same) {
          st.current.items[idx] = item;
          changed = true;
        }
      } else {
        st.current.items.push(item);
        changed = true;
      }
    };
    upsert('live-thought', thought ? { id: 'live-thought', kind: 'thought', text: thought, live: true } : null);
    if (text) {
      st.current.liveAt ??= Date.now();
      upsert('live-assistant', { id: 'live-assistant', kind: 'assistant', text, who, live: true, at: st.current.liveAt });
    } else {
      st.current.liveAt = null;
      upsert('live-assistant', null);
    }
    return changed;
  };

  const threadKey = thread?.key ?? '';

  const pullPage = useCallback(async (): Promise<boolean> => {
    const s = st.current;
    const cur = threadRef.current;
    if (!cur) return false;
    if (!s.sessionId && cur.sessionId) s.sessionId = cur.sessionId;
    const sid = s.sessionId;
    const g = s.gen;
    if (!sid) return false;
    const r = await api<{ entries: TranscriptEntry[]; hasMore?: boolean }>(
      'GET',
      `/api/threads/${enc(cur.key)}/transcript?limit=1000${s.lastSeq ? `&afterSeq=${s.lastSeq}` : ''}`,
    );
    if (g !== s.gen) return false;
    setLoadError(null);
    const entries = r.entries ?? [];
    const droppedLive = entries.some((e) => e.role === 'assistant' || e.role === 'thought' || e.role === 'error')
      ? dropLive()
      : false;

    let addedOrUpdated = false;
    const who = threadDisplayName(cur);
    for (const e of entries) {
      if (e.seq <= s.lastSeq) continue;
      s.lastSeq = e.seq;
      addedOrUpdated = true;
      const at0 = e.ts ? Date.parse(e.ts) : NaN;
      if (e.role === 'user' && e.jobId && Number.isFinite(at0)) s.starts.set(e.jobId, at0);
      const tookMs = e.jobId && s.starts.has(e.jobId) && Number.isFinite(at0) ? at0 - (s.starts.get(e.jobId) as number) : undefined;

      if (e.role === 'user') {
        const at = s.echoed.indexOf((e.text ?? '').trim());
        if (at >= 0) s.echoed.splice(at, 1);
        else {
          s.items.push({
            id: next(),
            kind: 'user',
            text: e.text ?? '',
            at: Number.isFinite(at0) ? at0 : undefined,
            note: (e.attempt ?? 1) > 1 ? `第 ${e.attempt} 次尝试` : undefined,
          });
        }
      } else if (e.role === 'tool') {
        const rawStatus = String(e.status ?? '').toLowerCase();
        const done = DONE_TOOL_STATUS.has(rawStatus);
        const state: 'run' | 'done' | 'fail' = !done ? 'run' : FAILED_TOOL_STATUS.has(rawStatus) ? 'fail' : 'done';
        const toolKey = e.toolCallId ? `${e.jobId ?? ''}\0${e.toolCallId}` : '';
        const cachedAt = toolKey ? (s.toolIndex.get(toolKey) ?? -1) : -1;
        const at =
          cachedAt >= 0 && s.items[cachedAt]?.kind === 'tool' && s.toolKeys.get(s.items[cachedAt].id) === toolKey
            ? cachedAt
            : -1;
        const output = e.output ? `${e.output}` : '';
        const fmtDetail = (base: string, out: string) => (out ? `${base}${base ? '\n\n' : ''}— 输出 —\n${out}` : base);
        if (at >= 0) {
          const old = s.items[at] as Extract<Item, { kind: 'tool' }>;
          const nextInput = e.input && (!old.input || old.input === '{}') ? e.input : (old.input ?? '');
          const nextOutput = output || old.output || '';
          s.items[at] = {
            ...old,
            state,
            endedAt: done && Number.isFinite(at0) ? at0 : old.endedAt,
            name: e.title || old.name,
            input: nextInput,
            output: nextOutput,
            detail: fmtDetail(nextInput, nextOutput),
          };
        } else if (e.title || !done || e.input || output) {
          const itemId = next();
          const inputText = e.input ?? '';
          const idx = s.items.push({
            id: itemId,
            kind: 'tool',
            name: e.title || e.kind || '工具',
            input: inputText,
            output,
            detail: fmtDetail(inputText, output),
            result: false,
            toolCallId: e.toolCallId,
            state,
            startedAt: Number.isFinite(at0) ? at0 : undefined,
            endedAt: done && Number.isFinite(at0) ? at0 : undefined,
          }) - 1;
          if (toolKey) {
            s.toolIndex.set(toolKey, idx);
            s.toolKeys.set(itemId, toolKey);
          }
        }
      } else if (e.role === 'thought') {
        s.items.push({ id: next(), kind: 'thought', text: e.text ?? '', chars: e.chars });
      } else if (e.role === 'error') {
        s.items.push({
          id: next(),
          kind: 'error',
          text: e.error || e.text || '出错了',
          who: e.interrupted ? '被中断' : '出错',
          tookMs: e.interrupted ? undefined : tookMs,
        });
      } else if (!(e.text ?? '').trim()) {
        let idx = -1;
        for (let i = s.items.length - 1; i >= 0; i -= 1) {
          if (s.items[i].kind === 'assistant') {
            idx = i;
            break;
          }
        }
        if (idx >= 0) {
          const was = s.items[idx] as Extract<Item, { kind: 'user' | 'assistant' | 'error' }>;
          s.items[idx] = { ...was, tookMs: was.tookMs ?? tookMs };
        } else {
          const began = e.startedAt ? Date.parse(e.startedAt) : NaN;
          const startAt = Number.isFinite(began) ? began : e.jobId ? s.starts.get(e.jobId) : undefined;
          s.items.push({
            id: next(),
            kind: 'assistant',
            text: e.text ?? '',
            who,
            tookMs: e.piece ? undefined : (e.durationMs ?? tookMs),
            at: startAt ?? (Number.isFinite(at0) ? at0 : undefined),
          });
        }
      } else {
        const began = e.startedAt ? Date.parse(e.startedAt) : NaN;
        const startAt = Number.isFinite(began) ? began : e.jobId ? s.starts.get(e.jobId) : undefined;
        s.items.push({
          id: next(),
          kind: 'assistant',
          text: e.text ?? '',
          who,
          tookMs: e.piece ? undefined : (e.durationMs ?? tookMs),
          at: startAt ?? (Number.isFinite(at0) ? at0 : undefined),
        });
      }
    }

    let settledChanged = false;
    if (!cur.busy) {
      const settled = settleOrphanedTools(s.items);
      if (settled.changed) {
        s.items = settled.items;
        settledChanged = true;
      }
    }

    if (addedOrUpdated || droppedLive || settledChanged) commit();
    return Boolean(r.hasMore) && entries.length > 0;
  }, []);

  const pull = useCallback(async () => {
    const s = st.current;
    if (s.pullInflight) {
      s.pullQueued = true;
      return;
    }
    s.pullInflight = true;
    const g = s.gen;
    try {
      do {
        s.pullQueued = false;
        while (await pullPage()) {
          if (g !== s.gen) return;
        }
      } while (s.pullQueued && g === s.gen);
    } finally {
      if (g === s.gen) s.pullInflight = false;
    }
  }, [pullPage]);

  const resetRefs = useCallback((cur: ThreadItem | undefined) => {
    const s = st.current;
    const g = ++s.gen;
    Object.assign(s, {
      items: [],
      lastSeq: 0,
      echoed: [],
      liveAt: null,
      sessionId: cur?.sessionId || null,
      pullInflight: false,
      pullQueued: false,
      liveInflight: false,
      turn: null,
    });
    s.starts.clear();
    s.toolIndex.clear();
    s.toolKeys.clear();
    return g;
  }, []);

  const load = useCallback(async (preGen?: number) => {
    const s = st.current;
    const cur = threadRef.current;
    const g = preGen ?? resetRefs(cur);
    if (g !== s.gen) return;
    setItems([...s.items]);
    setLoadError(null);
    setTurn(null);
    if (!cur) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      s.sessionId = cur.sessionId || null;
      if (!s.sessionId) return;
      await pull();
    } catch (e) {
      if (g === s.gen) setLoadError((e as Error).message || '加载对话记录失败');
    } finally {
      if (g === s.gen) setLoading(false);
    }
  }, [pull, resetRefs]);

  const loadedRef = useRef<{ key: string; version: number } | null>(null);
  const activeSid = thread?.sessionId ?? null;
  useEffect(() => {
    const s = st.current;
    const needFullLoad = !loadedRef.current || loadedRef.current.key !== threadKey || loadedRef.current.version !== version;

    const scheduleLoad = () => {
      let cancelled = false;
      let started = false;
      loadedRef.current = { key: threadKey, version };
      const g = resetRefs(threadRef.current);
      void Promise.resolve().then(() => {
        if (cancelled) return;
        started = true;
        void load(g);
      });
      return () => {
        cancelled = true;
        if (!started) loadedRef.current = null;
      };
    };

    if (needFullLoad) return scheduleLoad();
    if (!threadKey) return;
    if (!activeSid) return s.sessionId ? scheduleLoad() : undefined;
    if (!s.sessionId) {
      s.sessionId = activeSid;
      void pull().catch(() => {});
    } else if (s.sessionId !== activeSid) {
      return scheduleLoad();
    }
  }, [load, pull, resetRefs, version, threadKey, activeSid]);

  const busy = Boolean(thread?.busy);
  useEffect(() => {
    if (busy) return;
    const s = st.current;
    const dropped = dropLive();
    const settled = settleOrphanedTools(s.items);
    if (settled.changed) s.items = settled.items;
    if (dropped || settled.changed) commit();
  }, [busy]);

  useEffect(() => {
    if (!busy || !threadKey) return;
    let active = true;
    const refreshLive = async () => {
      const s = st.current;
      const cur = threadRef.current;
      if (!active || s.liveInflight || !cur) return;
      s.liveInflight = true;
      const g = s.gen;
      const epoch = s.doneEpoch;
      try {
        await pull();
        if (!active || g !== s.gen || epoch !== s.doneEpoch) return;
        const tail = await api<{
          running?: boolean;
          pendingText?: string;
          text?: string;
          pendingThought?: string;
          upstreamRetry?: { count: number; message: string } | null;
        }>('GET', `/api/threads/${enc(cur.key)}/tail`);
        if (!active || g !== s.gen || epoch !== s.doneEpoch) return;
        if (tail.running && tail.upstreamRetry) phaseOf(`上游重连中 (${tail.upstreamRetry.count})：${tail.upstreamRetry.message.slice(0, 60)}`);
        else if (tail.running && s.turn?.phase.startsWith('上游重连中')) phaseOf('处理中');
        const liveChanged = syncLive(
          tail.running ? (tail.pendingThought ?? '').trim() : '',
          tail.running ? (tail.pendingText ?? tail.text ?? '').trim() : '',
          threadDisplayName(cur),
        );
        if (liveChanged) commit();
      } finally {
        if (g === s.gen) s.liveInflight = false;
      }
    };
    void Promise.resolve().then(() => {
      if (active) void refreshLive().catch(() => {});
    });
    const t = setInterval(() => void refreshLive().catch(() => {}), 1500);
    return () => {
      active = false;
      clearInterval(t);
    };
  }, [busy, threadKey, pull]);

  useEffect(() => {
    const t = st.current.turn;
    if (!t || t.phase === '正在发送' || busy) return;
    const timer = setTimeout(() => {
      if (!threadRef.current?.busy && st.current.turn && st.current.turn.phase !== '正在发送') putTurn(null);
    }, 3000);
    return () => clearTimeout(timer);
  }, [busy, turn?.startedAt, turn?.phase]);

  useEffect(
    () =>
      onLive((ev) => {
        if (ev.name === 'reconnected') {
          if (threadKey) {
            if (!threadRef.current?.busy) {
              dropLive();
              commit();
            }
            void pull().catch(() => {});
          }
          return;
        }
        const target = ev.thread ?? ev.agent;
        if (!threadKey || target !== threadKey) return;
        if (ev.name === 'job.started') phaseOf('处理中');
        if (ev.name === 'job.done' || ev.name === 'job.interrupted') {
          st.current.doneEpoch += 1;
          putTurn(null);
          void pull().catch(() => {});
        }
      }),
    [threadKey, pull],
  );

  const send = useCallback(
    async (text: string) => {
      const s = st.current;
      const cur = threadRef.current;
      if (!cur) return;
      const sendGen = s.gen;
      const trimmed = text.trim();
      const willQueue = Boolean(cur.busy);
      const mine = willQueue ? null : next();
      const startedHere = !willQueue && !s.turn;
      if (mine) {
        s.items.push({ id: mine, kind: 'user', text, at: Date.now() });
        commit();
        s.echoed.push(trimmed);
      }
      if (startedHere) putTurn({ startedAt: Date.now(), phase: '正在发送' });
      const rollbackOptimistic = () => {
        if (!mine) return;
        s.items = s.items.filter((i) => i.id !== mine);
        rebuildToolIndex();
        const idx = s.echoed.lastIndexOf(trimmed);
        if (idx >= 0) s.echoed.splice(idx, 1);
        commit();
      };
      try {
        const res = await api<{ queued?: boolean }>('POST', `/api/threads/${enc(cur.key)}/run`, { prompt: text });
        if (s.gen === sendGen) {
          if (res?.queued) {
            rollbackOptimistic();
            if (startedHere) putTurn(null);
          } else if (mine) {
            s.items = s.items.map((i) => (i.id === mine ? ({ ...i, ack: true } as Item) : i));
            commit();
            if (startedHere && s.turn?.phase === '正在发送') phaseOf('已收到，开始处理');
          }
        }
      } catch (e) {
        if (s.gen === sendGen) {
          rollbackOptimistic();
          if (startedHere) putTurn(null);
        }
        throw e;
      }
      await qc.invalidateQueries({ queryKey: ['threads'] });
    },
    [qc],
  );

  return { items, loading, loadError, retry: load, send, turn };
}
