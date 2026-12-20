import type { UpstreamRetryInfo } from '@/lib/types';

export const LIVE_NAMES = [
  'threads.changed',
  'queue.changed',
  'job.started',
  'job.done',
  'job.running',
  'job.interrupted',
  'agent.exit',
  'agent.forced-stop',
  'agent.recovered',
  'agent.compacted',
  'progress',
  'daemon.connected',
  'daemon.disconnected',
  'reconnected',
] as const;

export type LiveName = (typeof LIVE_NAMES)[number];

export interface LiveEvent {
  name: LiveName;
  workspaceId?: string;
  thread?: string;
  agent?: string;
  elapsedMs?: number;
  tool?: string | null;
  toolCalls?: number;
  openTools?: number;
  thinkingChars?: number;
  upstreamRetry?: UpstreamRetryInfo | null;
  queued?: boolean;
  ahead?: number;
  jobId?: string;
  result?: { text?: string; stopReason?: string; metrics?: { outcome?: string; durationMs?: number; stopReason?: string } };
  error?: string;
  metrics?: { outcome?: string; durationMs?: number; stopReason?: string };
}

type Handler = (e: LiveEvent) => void;
const handlers = new Set<Handler>();

export function onLive(h: Handler): () => void {
  handlers.add(h);
  return () => handlers.delete(h);
}
export const emitLive = (e: LiveEvent) => handlers.forEach((h) => h(e));
