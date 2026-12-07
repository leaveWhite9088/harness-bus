import { useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUpToLine, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { useSelectedThread, useThreadsQuery } from '@/hooks/queries';
import { useConversation } from '@/hooks/useConversation';
import { api, enc } from '@/lib/api';
import { DEFAULT_VISIBLE_BLOCKS, groupBlocks, sliceVisibleBlocks } from '@/lib/conversation';
import { useUi } from '@/store';
import { Composer } from './Composer';
import { Message } from './Message';
import { ThoughtBlock } from './ThoughtBlock';
import { ToolGroup } from './ToolGroup';
import { TurnStatus } from './TurnStatus';

function EmptyState({ hasThread }: { hasThread: boolean }) {
  return (
    <div className="mx-auto mt-[14vh] max-w-[640px] px-6">
      <h2 className="m-0 text-[18px] font-semibold tracking-tight text-ink">
        {hasThread ? '这条工作线还没有对话记录' : '欢迎使用 Harness Bus 仪表盘'}
      </h2>
      <p className="mt-2 text-[13px] leading-relaxed text-muted">
        {hasThread
          ? '可以直接在下方输入框向当前执行者发消息接管对话，或在你的原生客户端中通过 hbus 派发任务。'
          : '日常派活请留在你最顺手的原生客户端中运行 hbus run / hbus fanout；工作线会自动出现在左侧目录树，随时可在此围观实时进展、配置第三方渠道或人工接管会话。'}
      </p>
    </div>
  );
}

export function Chat() {
  const { thread } = useSelectedThread();
  const threadsQuery = useThreadsQuery();
  const setDrawer = useUi((s) => s.setDrawer);
  const { items, loading, loadError, retry, send, turn } = useConversation(thread);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE_BLOCKS);
  const qc = useQueryClient();

  useLayoutEffect(() => {
    const s = scroller.current;
    if (s && stick.current) s.scrollTop = s.scrollHeight;
  }, [items]);

  useEffect(() => {
    const el = content.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const s = scroller.current;
      if (s && stick.current) s.scrollTop = s.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    stick.current = true;
    setVisibleCount(DEFAULT_VISIBLE_BLOCKS);
  }, [thread?.key]);

  const onScroll = () => {
    const s = scroller.current;
    if (!s) return;
    const far = s.scrollHeight - s.scrollTop - s.clientHeight;
    stick.current = far < 80;
    setAway(far > 160);
  };

  const jump = () => {
    const s = scroller.current;
    if (!s) return;
    stick.current = true;
    s.scrollTo({ top: s.scrollHeight, behavior: 'smooth' });
  };

  const showOlder = () => {
    const s = scroller.current;
    const prevHeight = s?.scrollHeight ?? 0;
    const prevTop = s?.scrollTop ?? 0;
    stick.current = false;
    setVisibleCount((n) => n + DEFAULT_VISIBLE_BLOCKS);
    if (s) {
      requestAnimationFrame(() => {
        s.scrollTop = prevTop + (s.scrollHeight - prevHeight);
      });
    }
  };

  const list = groupBlocks(items);
  const { visible, hiddenCount } = sliceVisibleBlocks(list, visibleCount);
  const waitingJobs = thread?.waitingJobs ?? [];
  const isBusy = Boolean(thread?.busy);
  const creating = useUi((s) => Boolean(thread && s.creatingSession[thread.key]));
  const lastBlock = list.at(-1);
  const lastErrorId = !isBusy && !creating && lastBlock?.kind === 'say' && lastBlock.item.kind === 'error' ? lastBlock.item.id : null;
  const lastUserItem = lastErrorId ? [...items].reverse().find((i) => i.kind === 'user') : undefined;
  const lastUserBeforeError = lastUserItem && lastUserItem.kind === 'user' ? lastUserItem.text.trim() : '';
  const retryFailedTurn = (isInterrupted: boolean) => {
    const prompt = isInterrupted || !lastUserBeforeError
      ? '请接着刚才中断的位置继续完成当前任务，不要重复已完成的修改。'
      : lastUserBeforeError;
    void send(prompt).catch((err) => toast((err as Error).message || '重试发送失败'));
  };

  const cancelJob = async (key: string, jobId: string) => {
    try {
      await api('POST', `/api/threads/${enc(key)}/cancel`, { jobId });
    } catch (e) {
      toast((e as Error).message);
    }
    await qc.invalidateQueries({ queryKey: ['threads'] });
  };

  const promoteJob = async (key: string, jobId: string) => {
    try {
      await api('POST', `/api/threads/${enc(key)}/promote`, { jobId });
    } catch (e) {
      toast((e as Error).message);
    }
    await qc.invalidateQueries({ queryKey: ['threads'] });
  };

  const clearAllWaiting = async () => {
    if (!thread) return;
    try {
      await api('POST', `/api/threads/${enc(thread.key)}/queue/clear`);
      toast('已清空排队任务');
    } catch (e) {
      toast((e as Error).message);
    }
    await qc.invalidateQueries({ queryKey: ['threads'] });
  };

  return (
    <>
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div ref={scroller} onScroll={onScroll} tabIndex={-1} aria-live="polite" className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-1">
          <div ref={content}>
            {!thread && threadsQuery.isError ? (
              <div className="mx-auto mt-[14vh] grid max-w-[520px] gap-2.5 px-6">
                <h2 className="m-0 text-[16px] font-semibold text-ink">无法连接到 Harness Bus 后台</h2>
                <p className="m-0 text-[13px] text-muted">{(threadsQuery.error as Error)?.message || '请确认本地守护进程或网关正在运行。'}</p>
                <div>
                  <Button size="sm" onClick={() => void threadsQuery.refetch()}>
                    重新连接
                  </Button>
                </div>
              </div>
            ) : list.length === 0 ? (
              loading ? null : loadError ? (
                <div className="mx-auto mt-[14vh] grid max-w-[520px] gap-2.5 px-6">
                  <h2 className="m-0 text-[16px] font-semibold text-ink">加载对话记录失败</h2>
                  <p className="m-0 text-[13px] text-muted">{loadError}</p>
                  <div>
                    <Button size="sm" onClick={() => void retry()}>
                      重新加载
                    </Button>
                  </div>
                </div>
              ) : (
                <EmptyState hasThread={Boolean(thread)} />
              )
            ) : (
              <div className="mx-auto grid max-w-[740px] grid-cols-[minmax(0,1fr)] gap-3.5 px-6 pt-1.5 pb-3 *:min-w-0">
                {hiddenCount > 0 ? (
                  <div className="flex justify-center pb-1">
                    <Button size="sm" variant="ghost" onClick={showOlder}>
                      展开更早记录（还有 {hiddenCount} 段）
                    </Button>
                  </div>
                ) : null}
                {visible.map((b) =>
                  b.kind === 'say' ? (
                    <Message
                      key={b.item.id}
                      item={b.item}
                      onRetry={
                        b.item.id === lastErrorId
                          ? () => retryFailedTurn(b.item.who === '被中断')
                          : undefined
                      }
                    />
                  ) : b.kind === 'thought' ? (
                    <ThoughtBlock key={b.item.id} item={b.item} />
                  ) : (
                    <ToolGroup key={b.id} tools={b.tools} />
                  ),
                )}
              </div>
            )}
            {waitingJobs.length && thread ? (
              <div className="mx-auto grid max-w-[740px] grid-cols-[minmax(0,1fr)] gap-2 px-6 pb-3 *:min-w-0">
                {waitingJobs.length > 1 ? (
                  <div className="flex justify-end">
                    <button type="button" className="text-[12px] text-muted hover:text-danger hover:underline" onClick={() => void clearAllWaiting()}>
                      清空全部排队（{waitingJobs.length}）
                    </button>
                  </div>
                ) : null}
                {waitingJobs.map((j, i) => (
                  <div key={j.jobId} className="flex items-center justify-end gap-2 text-[12.5px] text-muted">
                    <span className="shrink-0">排队中</span>
                    <span className="max-w-[70%] truncate rounded-lg bg-bubble px-3 py-[7px] text-sm text-ink opacity-70">{j.text}</span>
                    {i > 0 ? (
                      <button type="button" aria-label="插队" title="插队：排到下一个" className="shrink-0 rounded p-1 hover:bg-hover hover:text-ink" onClick={() => void promoteJob(thread.key, j.jobId)}>
                        <ArrowUpToLine className="size-3.5" />
                      </button>
                    ) : null}
                    <button type="button" aria-label="取消排队" title="取消排队" className="shrink-0 rounded p-1 hover:bg-hover hover:text-ink" onClick={() => void cancelJob(thread.key, j.jobId)}>
                      <X className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            {turn ? <TurnStatus turn={turn} /> : null}
            <div aria-hidden className="h-12" />
          </div>
        </div>
        {away ? (
          <button
            type="button"
            aria-label="回到最新"
            title="回到最新"
            onClick={jump}
            className="absolute right-8 bottom-4 flex size-9 items-center justify-center rounded-full border border-line bg-raised text-ink-2 shadow-md hover:bg-hover hover:text-ink"
          >
            <ArrowDown className="size-4" />
          </button>
        ) : null}
      </div>
      {thread?.providerDetached ? (
        <div className="mx-auto mb-2 flex w-full max-w-[740px] flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-[12.5px] text-amber-800 dark:text-amber-200">
          <span>
            原绑定的第三方渠道「{thread.providerDetached.providerId}」已移除或不再支持当前 CLI，请先重新选择供应商和模型（或确认切回自带登录）。
          </span>
          <Button size="sm" onClick={() => setDrawer(true)}>
            重新配置
          </Button>
        </div>
      ) : null}
      {thread ? (
        <Composer
          threadKey={thread.key}
          placeholder={`直接对「${thread.topic || thread.id}」插话接管（Enter 发送，Shift+Enter 换行）`}
          busy={isBusy}
          onSend={(text) => {
            stick.current = true;
            return send(text);
          }}
        />
      ) : null}
    </>
  );
}
