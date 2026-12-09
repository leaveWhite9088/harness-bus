import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { createDebouncedTask } from '@/lib/conversation';
import { emitLive, type LiveEvent, type LiveName } from '@/lib/events';
import { useUi } from '@/store';

export function useLiveEvents() {
  const qc = useQueryClient();
  const setConn = useUi((s) => s.setConn);
  const setActivity = useUi((s) => s.setActivity);
  const clearActivity = useUi((s) => s.clearActivity);

  useEffect(() => {
    let disposed = false;
    let openedOnce = false;
    let backoffMs = 1000;
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const refreshNow = () => void qc.invalidateQueries({ queryKey: ['threads'] });
    const debouncedRefresh = createDebouncedTask(refreshNow, 200);

    const names: LiveName[] = [
      'threads.changed',
      'queue.changed',
      'job.started',
      'job.running',
      'job.done',
      'job.interrupted',
      'agent.exit',
      'agent.forced-stop',
      'agent.recovered',
      'agent.compacted',
      'progress',
      'daemon.disconnected',
      'reconnected',
    ];

    const scheduleReconnect = () => {
      if (disposed || retryTimer) return;
      const wait = backoffMs;
      backoffMs = Math.min(10_000, Math.round(backoffMs * 1.6));
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!disposed) connect();
      }, wait);
    };

    const connect = () => {
      if (disposed) return;
      es?.close();
      const source = new EventSource('/api/events');
      es = source;

      source.onopen = () => {
        if (disposed || es !== source) return;
        backoffMs = 1000;
        setConn('on');
        const threadsErrored = qc.getQueryState(['threads'])?.status === 'error';
        if (openedOnce) {
          clearActivity();
          refreshNow();
          emitLive({ name: 'reconnected' });
        } else if (threadsErrored) {
          refreshNow();
        }
        openedOnce = true;
      };

      source.onerror = () => {
        if (disposed || es !== source) return;
        setConn('off');
        clearActivity();
        if (source.readyState === EventSource.CLOSED) {
          source.close();
          if (es === source) es = null;
          scheduleReconnect();
        }
      };

      for (const name of names) {
        source.addEventListener(name, (m) => {
          if (disposed || es !== source) return;
          let payload: Omit<LiveEvent, 'name'>;
          try {
            payload = JSON.parse((m as MessageEvent<string>).data) as Omit<LiveEvent, 'name'>;
          } catch {
            return;
          }
          if (name === 'daemon.disconnected') {
            setConn('off');
            clearActivity();
            return;
          }
          if (name === 'reconnected') {
            setConn('on');
            clearActivity();
            refreshNow();
            emitLive({ name: 'reconnected', ...payload });
            return;
          }
          const key = payload.thread ?? payload.agent;
          if (
            name === 'progress' ||
            name === 'job.started' ||
            name === 'job.running' ||
            name === 'job.done' ||
            name === 'job.interrupted' ||
            name === 'agent.exit' ||
            name === 'agent.forced-stop'
          ) {
            if (key) {
              const cur = useUi.getState().activity[key];
              if (name === 'job.done' || name === 'job.interrupted' || name === 'agent.exit' || name === 'agent.forced-stop') {
                setActivity(key, null);
              } else if (name === 'job.running') {
                setActivity(key, { startedAt: Date.now(), upstreamRetry: null });
              } else if (name === 'job.started' && payload.queued) {
                // Queued jobs do not start active timing until job.running arrives.
              } else if (name === 'progress') {
                const startedAt = cur?.startedAt ?? Date.now() - (payload.elapsedMs ?? 0);
                const nextRetry = payload.upstreamRetry ?? null;
                if (!cur || cur.upstreamRetry?.count !== nextRetry?.count || cur.upstreamRetry?.message !== nextRetry?.message) {
                  setActivity(key, { startedAt, upstreamRetry: nextRetry });
                }
              } else if (!cur) {
                setActivity(key, { startedAt: Date.now() - (payload.elapsedMs ?? 0) });
              }
            }
            if (name === 'progress') return;
          }
          emitLive({ name, ...payload });
          debouncedRefresh.trigger();
        });
      }
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      debouncedRefresh.cancel();
      es?.close();
    };
  }, [qc, setConn, setActivity, clearActivity]);
}
