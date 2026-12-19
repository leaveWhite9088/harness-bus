import { RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/primitives';
import { CopyButton } from '@/components/ui/copy-button';
import { clock, took } from '@/lib/format';
import type { Item } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Markdown } from './Markdown';

type Say = Extract<Item, { kind: 'user' | 'assistant' | 'error' }>;
const STREAM_DROP_RE = /upstream error|terminated|fetch failed|ECONNRESET|socket hang up|network error|connection reset|Transport channel closed|50[234]/i;

export function Message({
  item,
  assistantLabel,
  onRetry,
  retrying = false,
}: {
  item: Say;
  assistantLabel?: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const user = item.kind === 'user';
  const error = item.kind === 'error';
  const speaker = item.kind === 'assistant' ? (assistantLabel || item.who) : item.who;
  const streamDropped = error && STREAM_DROP_RE.test(item.text);
  return (
    <div className={cn('group grid gap-[3px]', user && 'justify-items-end')}>
      {!user && (speaker || item.at) ? (
        <div className="flex items-baseline gap-2 text-[11.5px] text-muted">
          {speaker ? <span className={cn(error && 'text-danger')}>{speaker}</span> : null}
          {item.at ? <span title="开始的时刻">{clock(item.at)}</span> : null}
        </div>
      ) : null}
      <div
        className={cn(
          'text-sm leading-[1.6] wrap-anywhere text-ink',
          user && 'chat-bubble max-w-[85%] whitespace-pre-wrap',
          error && 'whitespace-pre-wrap text-danger',
        )}
      >
        {item.kind === 'assistant' ? <Markdown text={item.text} /> : item.text}
      </div>
      {streamDropped ? (
        <div className="text-[12px] text-muted">上游模型流连接意外断开，已完成的文件改动仍保留在工作区，可直接重试继续完成。</div>
      ) : null}
      {item.kind === 'user' ? (
        <div className="flex items-center gap-2 text-[11.5px] text-muted">
          <CopyButton text={item.text} className="opacity-0 group-hover:opacity-100" />
          {item.note ? <span className="text-warn">{item.note}</span> : null}
          {item.ack ? <span>已收到</span> : null}
          {item.at ? <span title="发送的时刻">{clock(item.at)}</span> : null}
        </div>
      ) : item.tookMs != null || onRetry ? (
        <div className="flex items-center gap-2.5 text-[11.5px] text-muted">
          {item.tookMs != null ? <span>{item.tookLabel ?? '用时'} {took(item.tookMs)}</span> : null}
          {onRetry ? (
            <Button size="sm" className="h-6 gap-1 px-2 text-[12px]" disabled={retrying} onClick={onRetry}>
              <RotateCcw className="size-3" />
              {retrying ? '重试中…' : '重试上一轮'}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
