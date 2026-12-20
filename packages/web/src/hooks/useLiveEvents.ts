import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { createDebouncedTask } from '@/lib/conversation';
import { LIVE_NAMES, emitLive, type LiveEvent, type LiveName } from '@/lib/events';
import { useUi } from '@/store';

const STOP_EVENTS = new Set<LiveName>(['job.done', 'job.interrupted', 'agent.exit', 'agent.forced-stop']);
const ACTIVITY_EVENTS = new Set<LiveName>(['progress', 'job.started', 'job.running', ...STOP_EVENTS]);
const DIFF_REFRESH_EVENTS = new Set<LiveName>(['threads.changed', ...STOP_EVENTS]);

export function useLiveEvents() {
  const qc = useQueryClient();
  const setConn = useUi((s) => s.setConn);
  const setActivity = useUi((s) => s.setActivity);
  const clearActivity = useUi((s) => s.clearActivity);

  useEffect(() => {
    let disposed = false;
    let connectedOnce = false;
    let backoffMs = 1000;
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const refreshThreads = () => void qc.invalidateQueries({ queryKey: ['threads'] });
    const refreshAll = () => {
      void qc.invalidateQueries({ queryKey: ['threads'] });
      void qc.invalidateQueries({ queryKey: ['thread-diff'] });
    };
    const debouncedRefresh = createDebouncedTask(refreshThreads, 200);

    const scheduleReconnect = () => {
      if (disposed || retryTimer) return;
      const wait = backoffMs;
      backoffMs = Math.min(10_000, Math.round(backoffMs * 1.6));
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!disposed) connect();
      }, wait);
    };

    const markDaemonConnected = (payload: Omit<LiveEvent, 'name'>, forceReconnectNotice: boolean) => {
      backoffMs = 1000;
      const wasConnectedBefore = connectedOnce;
      connectedOnce = true;
      setConn('on');
      if (forceReconnectNotice || wasConnectedBefore) {
        clearActivity();
        refreshAll();
        emitLive({ name: 'reconnected', ...payload });
      } else if (qc.getQueryState(['threads'])?.status === 'error') {
        refreshThreads();
      }
    };

    const connect = () => {
      if (disposed) return;
      es?.close();
      const source = new EventSource('/api/events');
      es = source;

      source.onopen = () => {
        if (disposed || es !== source) return;
        backoffMs = 1000;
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

      for (const name of LIVE_NAMES) {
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
          if (name === 'daemon.connected') {
            markDaemonConnected(payload, false);
            return;
          }
          if (name === 'reconnected') {
            markDaemonConnected(payload, true);
            return;
          }
          if (useUi.getState().conn !== 'on') {
            connectedOnce = true;
            setConn('on');
          }
          const key = payload.thread ?? payload.agent;
          if (ACTIVITY_EVENTS.has(name)) {
            if (key) {
              const cur = useUi.getState().activity[key];
              if (STOP_EVENTS.has(name)) setActivity(key, null);
              else if (name === 'job.running') setActivity(key, { startedAt: Date.now(), upstreamRetry: null });
              else if (name === 'job.started' && payload.queued) {
                // Queued jobs wait for job.running before starting active timing.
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
          if (DIFF_REFRESH_EVENTS.has(name)) {
            if (key) void qc.invalidateQueries({ queryKey: ['thread-diff', key] });
            else void qc.invalidateQueries({ queryKey: ['thread-diff'] });
          }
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
