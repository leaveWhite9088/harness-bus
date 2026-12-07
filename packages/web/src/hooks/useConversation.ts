import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, enc } from '@/lib/api';
import { settleOrphanedTools } from '@/lib/conversation';
import { onLive } from '@/lib/events';
import type { Item, ThreadItem, TranscriptEntry, Turn } from '@/lib/types';
import { useUi } from '@/store';

export function useConversation(thread: ThreadItem | undefined) {
  const qc = useQueryClient();
  const version = useUi((s) => s.conversationVersion);
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [turn, setTurn] = useState<Turn | null>(null);
  const turnRef = useRef<Turn | null>(null);
  const putTurn = (t: Turn | null) => {
    turnRef.current = t;
    setTurn(t);
  };
  const phaseOf = (phase: string) => {
    if (turnRef.current && turnRef.current.phase !== phase) putTurn({ ...turnRef.current, phase });
  };

  const itemsRef = useRef<Item[]>([]);
  const gen = useRef(0);
  const counter = useRef(0);
  const lastSeq = useRef(0);
  const sessionId = useRef<string | null>(null);
  const echoed = useRef<string[]>([]);
  const starts = useRef(new Map<string, number>());
  const liveAt = useRef<number | null>(null);
  const pullInflight = useRef(false);
  const pullQueued = useRef(false);
  const liveInflight = useRef(false);
  const threadRef = useRef(thread);
  threadRef.current = thread;

  const next = () => `i${++counter.current}`;
  const commit = () => setItems([...itemsRef.current]);
  const dropLive = () => {
    itemsRef.current = itemsRef.current.filter((i) => !((i.kind === 'assistant' || i.kind === 'thought') && i.live));
  };
  const syncLive = (thought: string, text: string, who: string) => {
    const upsert = (id: string, item: Item | null) => {
      const idx = itemsRef.current.findIndex((i) => i.id === id);
      if (!item) {
        if (idx >= 0) itemsRef.current.splice(idx, 1);
        return;
      }
      if (idx >= 0) itemsRef.current[idx] = item;
      else itemsRef.current.push(item);
    };
    upsert('live-thought', thought ? { id: 'live-thought', kind: 'thought', text: thought, live: true } : null);
    if (text) {
      liveAt.current ??= Date.now();
      upsert('live-assistant', { id: 'live-assistant', kind: 'assistant', text, who, live: true, at: liveAt.current });
    } else {
      liveAt.current = null;
      upsert('live-assistant', null);
    }
  };

  const threadKey = thread?.key ?? '';

  const pullPage = useCallback(async (): Promise<boolean> => {
    const cur = threadRef.current;
    if (!cur) return false;
    if (!sessionId.current && cur.sessionId) {
      sessionId.current = cur.sessionId;
    }
    const sid = sessionId.current;
    const g = gen.current;
    if (!sid) return false;
    const r = await api<{ entries: TranscriptEntry[]; hasMore?: boolean }>(
      'GET',
      `/api/threads/${enc(cur.key)}/transcript?limit=1000${lastSeq.current ? `&afterSeq=${lastSeq.current}` : ''}`,
    );
    if (g !== gen.current) return false;
    setLoadError(null);
    const entries = r.entries ?? [];
    if (entries.some((e) => e.role === 'assistant' || e.role === 'thought' || e.role === 'error')) dropLive();

    const who = cur.topic || cur.id;
    for (const e of entries) {
      if (e.seq <= lastSeq.current) continue;
      lastSeq.current = e.seq;
      const at0 = e.ts ? Date.parse(e.ts) : NaN;
      if (e.role === 'user' && e.jobId && Number.isFinite(at0)) starts.current.set(e.jobId, at0);
      const tookMs = e.jobId && starts.current.has(e.jobId) && Number.isFinite(at0) ? at0 - (starts.current.get(e.jobId) as number) : undefined;

      if (e.role === 'user') {
        const trimmed = (e.text ?? '').trim();
        const at = echoed.current.indexOf(trimmed);
        if (at >= 0) {
          echoed.current.splice(at, 1);
        } else {
          itemsRef.current.push({
            id: next(),
            kind: 'user',
            text: e.text ?? '',
            at: Number.isFinite(at0) ? at0 : undefined,
            note: (e.attempt ?? 1) > 1 ? `第 ${e.attempt} 次尝试` : undefined,
          });
        }
      } else if (e.role === 'tool') {
        const done = e.status === 'completed' || e.status === 'failed';
        const state: 'run' | 'done' | 'fail' = !done ? 'run' : e.status === 'failed' ? 'fail' : 'done';
        const at = e.toolCallId ? itemsRef.current.findIndex((i) => i.kind === 'tool' && i.toolCallId === e.toolCallId) : -1;
        const output = e.output ? `${e.output}` : '';
        if (at >= 0) {
          const old = itemsRef.current[at] as Extract<Item, { kind: 'tool' }>;
          const base = e.input && (!old.detail || old.detail === '{}') ? e.input : old.detail;
          itemsRef.current[at] = {
            ...old,
            state,
            endedAt: done && Number.isFinite(at0) ? at0 : old.endedAt,
            name: e.title || old.name,
            detail: output ? `${base}${base ? '\n\n' : ''}— 输出 —\n${output}` : base,
          };
        } else if (e.title || !done) {
          itemsRef.current.push({
            id: next(),
            kind: 'tool',
            name: e.title || e.kind || '工具',
            detail: e.input ?? output,
            result: false,
            toolCallId: e.toolCallId,
            state,
            startedAt: Number.isFinite(at0) ? at0 : undefined,
            endedAt: done && Number.isFinite(at0) ? at0 : undefined,
          });
        }
      } else if (e.role === 'thought') {
        itemsRef.current.push({ id: next(), kind: 'thought', text: e.text ?? '', chars: e.chars });
      } else if (e.role === 'error') {
        itemsRef.current.push({
          id: next(),
          kind: 'error',
          text: e.error || e.text || '出错了',
          who: e.interrupted ? '被中断' : '出错',
          tookMs: e.interrupted ? undefined : tookMs,
        });
      } else if (!(e.text ?? '').trim() && itemsRef.current.some((i) => i.kind === 'assistant')) {
        const idx = itemsRef.current.map((i) => i.kind).lastIndexOf('assistant');
        const was = itemsRef.current[idx] as Extract<Item, { kind: 'user' | 'assistant' | 'error' }>;
        itemsRef.current[idx] = { ...was, tookMs: was.tookMs ?? tookMs };
      } else {
        const began = e.startedAt ? Date.parse(e.startedAt) : NaN;
        const startAt = Number.isFinite(began) ? began : e.jobId ? starts.current.get(e.jobId) : undefined;
        itemsRef.current.push({
          id: next(),
          kind: 'assistant',
          text: e.text ?? '',
          who,
          tookMs: e.piece ? undefined : (e.durationMs ?? tookMs),
          at: startAt ?? (Number.isFinite(at0) ? at0 : undefined),
        });
      }
    }

    if (!cur.busy) {
      const settled = settleOrphanedTools(itemsRef.current);
      if (settled.changed) itemsRef.current = settled.items;
    }

    commit();
    return Boolean(r.hasMore) && entries.length > 0;
  }, []);

  const pull = useCallback(async () => {
    if (pullInflight.current) {
      pullQueued.current = true;
      return;
    }
    pullInflight.current = true;
    const g = gen.current;
    try {
      do {
        pullQueued.current = false;
        while (await pullPage()) {
          if (g !== gen.current) return;
        }
      } while (pullQueued.current && g === gen.current);
    } finally {
      pullInflight.current = false;
    }
  }, [pullPage]);

  const load = useCallback(async () => {
    const cur = threadRef.current;
    const g = ++gen.current;
    itemsRef.current = [];
    lastSeq.current = 0;
    echoed.current = [];
    starts.current.clear();
    liveAt.current = null;
    sessionId.current = null;
    pullInflight.current = false;
    pullQueued.current = false;
    liveInflight.current = false;
    setItems([]);
    setLoadError(null);
    putTurn(null);
    if (!cur) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const sid = cur.sessionId || null;
      sessionId.current = sid;
      if (!sid) return;
      await pull();
    } catch (e) {
      if (g === gen.current) setLoadError((e as Error).message || '加载对话记录失败');
    } finally {
      if (g === gen.current) setLoading(false);
    }
  }, [pull]);

  useEffect(() => {
    void load();
  }, [load, version, threadKey]);

  const activeSid = thread?.sessionId ?? null;
  useEffect(() => {
    if (!threadKey) return;
    if (!activeSid) {
      if (sessionId.current) void load();
      return;
    }
    if (!sessionId.current) {
      sessionId.current = activeSid;
      void pull().catch(() => {});
    } else if (sessionId.current !== activeSid) {
      void load();
    }
  }, [threadKey, activeSid, pull, load]);

  const busy = Boolean(thread?.busy);
  useEffect(() => {
    if (busy) return;
    const settled = settleOrphanedTools(itemsRef.current);
    if (settled.changed) {
      itemsRef.current = settled.items;
      commit();
    }
  }, [busy]);

  useEffect(() => {
    if (!busy || !threadKey) return;
    const refreshLive = async () => {
      if (liveInflight.current) return;
      const cur = threadRef.current;
      if (!cur) return;
      liveInflight.current = true;
      const g = gen.current;
      try {
        await pull();
        const tail = await api<{
          running?: boolean;
          pendingText?: string;
          text?: string;
          pendingThought?: string;
          upstreamRetry?: { count: number; message: string } | null;
        }>('GET', `/api/threads/${enc(cur.key)}/tail`);
        if (g !== gen.current) return;
        if (tail.running && tail.upstreamRetry) {
          phaseOf(`上游重连中 (${tail.upstreamRetry.count})：${tail.upstreamRetry.message.slice(0, 60)}`);
        } else if (tail.running && turnRef.current?.phase.startsWith('上游重连中')) {
          phaseOf('处理中');
        }
        const thought = tail.running ? (tail.pendingThought ?? '').trim() : '';
        const text = tail.running ? (tail.pendingText ?? tail.text ?? '').trim() : '';
        syncLive(thought, text, cur.topic || cur.id);
        commit();
      } finally {
        liveInflight.current = false;
      }
    };
    void refreshLive().catch(() => {});
    const t = setInterval(() => void refreshLive().catch(() => {}), 1500);
    return () => clearInterval(t);
  }, [busy, threadKey, pull]);

  useEffect(() => {
    const t = turnRef.current;
    if (!t || t.phase === '正在发送' || Date.now() - t.startedAt < 3000) return;
    if (!busy) putTurn(null);
  }, [busy]);

  useEffect(
    () =>
      onLive((ev) => {
        if (ev.name === 'reconnected') {
          if (threadKey) void pull().catch(() => {});
          return;
        }
        const target = ev.thread ?? ev.agent;
        if (!threadKey || target !== threadKey) return;
        if (ev.name === 'job.started') phaseOf('处理中');
        if (ev.name === 'job.done' || ev.name === 'job.interrupted') {
          putTurn(null);
          void pull().catch(() => {});
        }
      }),
    [threadKey, pull],
  );

  const send = useCallback(
    async (text: string) => {
      const cur = threadRef.current;
      if (!cur) return;
      const sendGen = gen.current;
      const mine = next();
      itemsRef.current.push({ id: mine, kind: 'user', text, at: Date.now() });
      commit();
      const startedHere = !turnRef.current;
      if (startedHere) putTurn({ startedAt: Date.now(), phase: '正在发送' });
      try {
        echoed.current.push(text.trim());
        await api('POST', `/api/threads/${enc(cur.key)}/run`, { prompt: text });
        if (gen.current === sendGen) {
          itemsRef.current = itemsRef.current.map((i) => (i.id === mine ? ({ ...i, ack: true } as Item) : i));
          commit();
          if (startedHere) phaseOf('已收到，开始处理');
        }
      } catch (e) {
        if (gen.current === sendGen) {
          itemsRef.current = itemsRef.current.filter((i) => i.id !== mine);
          const idx = echoed.current.lastIndexOf(text.trim());
          if (idx >= 0) echoed.current.splice(idx, 1);
          commit();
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
