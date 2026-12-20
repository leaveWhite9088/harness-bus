import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, enc } from '@/lib/api';
import {
  applyTranscriptEntries,
  createSingleFlightDrain,
  dropTransientErrors,
  rebuildToolIndex,
  reconcileJobDone,
  settleOrphanedTools,
  type PendingOptimistic,
  type TranscriptState,
} from '@/lib/conversation';
import { onLive } from '@/lib/events';
import { threadDisplayName } from '@/lib/format';
import type { Item, ThreadItem, TranscriptEntry, Turn } from '@/lib/types';
import { useUi } from '@/store';

export function useConversation(thread: ThreadItem | undefined) {
  const qc = useQueryClient();
  const version = useUi((s) => s.conversationVersion);
  const conn = useUi((s) => s.conn);
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [turnError, setTurnError] = useState<{ key: string; message: string; sid: string | null } | null>(null);
  const [turn, setTurn] = useState<Turn | null>(null);
  const st = useRef({
    items: [] as Item[],
    gen: 0,
    counter: 0,
    lastSeq: 0,
    lastErrorSeq: 0,
    sessionId: null as string | null,
    echoed: [] as string[],
    pendingOptimistic: [] as PendingOptimistic[],
    starts: new Map() as TranscriptState['starts'],
    toolIndex: new Map<string, number>(),
    toolKeys: new Map<string, string>(),
    liveAt: null as number | null,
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

  const dropLive = () => {
    const s = st.current;
    const before = s.items.length;
    s.items = s.items.filter((i) => !((i.kind === 'assistant' || i.kind === 'thought') && i.live));
    if (s.items.length !== before) {
      rebuildToolIndex(s);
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
          rebuildToolIndex(st.current);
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

    const { addedOrUpdated } = applyTranscriptEntries(s, entries, threadDisplayName(cur), next);
    if (addedOrUpdated) setTurnError(null);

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

  const pullPageRef = useRef(pullPage);
  useLayoutEffect(() => {
    pullPageRef.current = pullPage;
  });
  const pullDrainRef = useRef<ReturnType<typeof createSingleFlightDrain> | null>(null);
  const pull = useCallback((): Promise<void> => {
    pullDrainRef.current ??= createSingleFlightDrain(() => pullPageRef.current());
    return pullDrainRef.current.run();
  }, []);

  const resetRefs = useCallback((cur: ThreadItem | undefined) => {
    const s = st.current;
    const g = ++s.gen;
    pullDrainRef.current?.reset();
    Object.assign(s, {
      items: [],
      lastSeq: 0,
      lastErrorSeq: 0,
      echoed: [],
      pendingOptimistic: [],
      liveAt: null,
      sessionId: cur?.sessionId || null,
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
    setTurnError(null);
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
      if (conn !== 'off') {
        s.sessionId = activeSid;
        void pull().catch(() => {});
      }
    } else if (s.sessionId !== activeSid) {
      return scheduleLoad();
    }
  }, [load, pull, resetRefs, version, threadKey, activeSid, conn]);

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
    if (conn !== 'off') return;
    if (st.current.turn) putTurn(null);
  }, [conn]);

  useEffect(() => {
    if (!busy || !threadKey || conn === 'off') return;
    let active = true;
    const refreshLive = async () => {
      const s = st.current;
      const cur = threadRef.current;
      if (!active || s.liveInflight || !cur || useUi.getState().conn === 'off') return;
      s.liveInflight = true;
      const g = s.gen;
      const epoch = s.doneEpoch;
      try {
        await pull();
        if (!active || g !== s.gen || epoch !== s.doneEpoch || useUi.getState().conn === 'off') return;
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
  }, [busy, threadKey, conn, pull]);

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
        if (ev.name === 'job.interrupted') {
          const s = st.current;
          const g = s.gen;
          s.doneEpoch += 1;
          putTurn(null);
          void pull()
            .catch(() => {})
            .finally(() => {
              if (g !== s.gen) return;
              const settled = settleOrphanedTools(s.items);
              if (settled.changed) {
                s.items = settled.items;
                commit();
              }
            });
          return;
        }
        if (ev.name === 'job.done') {
          const s = st.current;
          const g = s.gen;
          const seqBefore = s.lastSeq;
          s.doneEpoch += 1;
          putTurn(null);
          const dropped = dropLive();
          void pull()
            .catch(() => {})
            .finally(() => {
              if (g !== s.gen) return;
              const pulledNew = s.lastSeq > seqBefore;
              const pulledError = s.lastErrorSeq > seqBefore;
              const outcome = reconcileJobDone(s, ev, { pulledNew, pulledError }, next);
              if (dropped || outcome.changed) commit();
              if (outcome.turnError) {
                setTurnError({ key: threadKey, message: outcome.turnError, sid: threadRef.current?.sessionId ?? null });
              }
              if (outcome.shouldRefreshThreads) {
                void qc.invalidateQueries({ queryKey: ['threads'] });
              }
            });
        }
      }),
    [threadKey, pull, qc],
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
      setTurnError(null);
      const clearedErr = dropTransientErrors(s);
      if (mine) {
        s.items.push({ id: mine, kind: 'user', text, at: Date.now() });
        s.echoed.push(trimmed);
        s.pendingOptimistic.push({ id: mine, text, trimmed, jobId: null, seqAtSend: s.lastSeq });
        commit();
      } else if (clearedErr) {
        commit();
      }
      if (startedHere) putTurn({ startedAt: Date.now(), phase: '正在发送' });
      const rollbackOptimistic = () => {
        if (!mine) return;
        s.items = s.items.filter((i) => i.id !== mine);
        rebuildToolIndex(s);
        const idx = s.echoed.lastIndexOf(trimmed);
        if (idx >= 0) s.echoed.splice(idx, 1);
        const optIdx = s.pendingOptimistic.findIndex((o) => o.id === mine);
        if (optIdx >= 0) s.pendingOptimistic.splice(optIdx, 1);
        commit();
      };
      try {
        const res = await api<{ queued?: boolean; jobId?: string }>('POST', `/api/threads/${enc(cur.key)}/run`, { prompt: text });
        if (s.gen === sendGen) {
          if (res?.queued) {
            rollbackOptimistic();
            if (startedHere) putTurn(null);
          } else if (mine) {
            const pending = s.pendingOptimistic.find((o) => o.id === mine);
            if (pending) {
              pending.jobId = res?.jobId ?? null;
              s.items = s.items.map((i) => (i.id === mine ? ({ ...i, ack: true } as Item) : i));
              commit();
              if (startedHere && s.turn?.phase === '正在发送') phaseOf('已收到，开始处理');
            }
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

  const clearTurnError =
    turnError !== null &&
    (turnError.key !== threadKey ||
      (Boolean(activeSid) && activeSid !== turnError.sid) ||
      (Boolean(thread?.alive) && !thread?.lastError));
  if (clearTurnError) setTurnError(null);

  return {
    items,
    loading,
    loadError,
    turnError: clearTurnError ? null : (turnError?.message ?? null),
    retry: load,
    send,
    turn,
  };
}
