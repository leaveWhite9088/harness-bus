import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { createDebouncedTask } from '@/lib/conversation';
import { emitLive, type LiveEvent, type LiveName } from '@/lib/events';
import { useUi } from '@/store';

export function useLiveEvents() {
  const qc = useQueryClient();
  const setConn = useUi((s) => s.setConn);
  const setActivity = useUi((s) => s.setActivity);

  useEffect(() => {
    const es = new EventSource('/api/events');
    let openedOnce = false;
    const refreshNow = () => void qc.invalidateQueries({ queryKey: ['threads'] });
    const debouncedRefresh = createDebouncedTask(refreshNow, 200);

    es.onopen = () => {
      setConn('on');
      if (openedOnce) {
        refreshNow();
        emitLive({ name: 'reconnected' });
      }
      openedOnce = true;
    };
    es.onerror = () => setConn('off');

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
    for (const name of names) {
      es.addEventListener(name, (m) => {
        let payload: Omit<LiveEvent, 'name'>;
        try {
          payload = JSON.parse((m as MessageEvent<string>).data) as Omit<LiveEvent, 'name'>;
        } catch {
          return;
        }
        if (name === 'daemon.disconnected') {
          setConn('off');
          return;
        }
        if (name === 'reconnected') {
          setConn('on');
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
    return () => {
      debouncedRefresh.cancel();
      es.close();
    };
  }, [qc, setConn, setActivity]);
}
