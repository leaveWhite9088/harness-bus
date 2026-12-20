import { useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUpToLine, ChevronRight, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Logo } from '@/components/ui/logo';
import { Button, Dot } from '@/components/ui/primitives';
import { toast } from '@/components/ui/toast';
import { useSelectedThread, useThreadsQuery } from '@/hooks/queries';
import { useClock } from '@/hooks/useClock';
import { useConversation } from '@/hooks/useConversation';
import { api, enc } from '@/lib/api';
import { DEFAULT_VISIBLE_BLOCKS, groupBlocks, sliceVisibleBlocks } from '@/lib/conversation';
import { middleEllipsis, threadDisplayName, took } from '@/lib/format';
import type { Item, Turn } from '@/lib/types';
import { useUi } from '@/store';
import { Composer } from './Composer';
import { Message } from './Message';
import { ToolGroup } from './ToolGroup';

function ThoughtBlock({ item }: { item: Extract<Item, { kind: 'thought' }> }) {
  return (
    <details className="group -my-1 text-[12.5px] text-muted">
      <summary className="trace-summary flex w-fit max-w-full items-center gap-1.5">
        <ChevronRight className="size-3 shrink-0 transition-transform group-open:rotate-90" />
        <span className="whitespace-nowrap">{item.live ? '思考中…' : '思考过程'}{item.chars ? ` · ${item.chars} 字` : item.live ? ` · ${item.text.length} 字` : ''}</span>
      </summary>
      <pre className="trace-panel m-0 max-h-72 overflow-auto py-2 pr-3 pl-3 font-sans text-[12.5px] leading-[1.6] wrap-anywhere whitespace-pre-wrap">{item.text}</pre>
    </details>
  );
}

function TurnStatus({ turn }: { turn: Turn }) {
  const now = useClock(true);
  return (
    <div role="status" className="mx-auto flex max-w-[740px] items-center gap-2 px-6 pb-3 text-[12.5px] text-muted">
      <Dot state="busy" />
      <span>{turn.phase} · 已用 {took(Math.max(0, now - turn.startedAt))}</span>
    </div>
  );
}

function NoticeCard({ title, detail, actionLabel, onAction }: { title: string; detail: string; actionLabel: string; onAction: () => void }) {
  return (
    <div className="mx-auto mt-[14vh] max-w-[520px] px-6">
      <div className="notebook-card grid gap-2.5">
        <h2 className="m-0 text-[16px] font-semibold text-ink">{title}</h2>
        <p className="m-0 text-[13px] text-muted">{detail}</p>
        <div>
          <Button size="sm" onClick={onAction}>
            {actionLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

function EmptyState({ hasThread, startError }: { hasThread: boolean; startError: string | null }) {
  return (
    <div className="mx-auto mt-[14vh] max-w-[560px] px-6">
      <div className="notebook-card">
        <div className="flex items-center gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-line-2 bg-bg shadow-card">
            <Logo state="on" className="size-5" />
          </span>
          <h2 className="m-0 text-[16px] font-semibold tracking-tight text-ink">
            {startError ? '上次任务没有启动成功' : hasThread ? '这个会话还没有对话记录' : '欢迎使用 Harness Bus 仪表盘'}
          </h2>
        </div>
        {startError ? <p className="mt-3 mb-0 text-[13px] leading-[1.65] break-words whitespace-pre-line text-danger">{startError}</p> : null}
        <p className="mt-3 mb-0 text-[13px] leading-[1.65] text-muted">
          {startError
            ? '处理好上面的问题后，重新派发任务，或直接在下方输入框发送消息即可。'
            : hasThread
              ? '可以直接在下方输入框向当前执行者发消息接管对话，或在你的原生客户端中通过 hbus 派发任务。'
              : '日常派活请留在你最顺手的原生客户端中运行 hbus run / hbus fanout；会话会自动出现在左侧目录树，随时可在此围观实时进展、配置第三方渠道或人工接管对话。'}
        </p>
      </div>
    </div>
  );
}

const SYNTHETIC_NOTICE_RE = /^（(?:网络闪断自动续接|网络闪断自动重试|上游重连熔断自愈|静默卡死自愈|自动提醒)/;

export function Chat() {
  const { thread } = useSelectedThread();
  const threadsQuery = useThreadsQuery();
  const { items, loading, loadError, turnError, retry, send, turn } = useConversation(thread);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const jumping = useRef(false);
  const lastScrollTop = useRef(0);
  const jumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearJump = () => {
    jumping.current = false;
    if (jumpTimer.current) {
      clearTimeout(jumpTimer.current);
      jumpTimer.current = null;
    }
  };
  const threadKey = thread?.key ?? '';
  const [view, setView] = useState<{ key: string; away: boolean; retrying: boolean; visibleCount: number }>({
    key: threadKey,
    away: false,
    retrying: false,
    visibleCount: DEFAULT_VISIBLE_BLOCKS,
  });
  const away = view.key === threadKey ? view.away : false;
  const retrying = view.key === threadKey ? view.retrying : false;
  const visibleCount = view.key === threadKey ? view.visibleCount : DEFAULT_VISIBLE_BLOCKS;
  const patchView = (patch: Partial<{ away: boolean; retrying: boolean; visibleCount: number }>) =>
    setView((prev) => {
      const base =
        prev.key === threadKey
          ? prev
          : { key: threadKey, away: false, retrying: false, visibleCount: DEFAULT_VISIBLE_BLOCKS };
      const next = { ...base, ...patch };
      if (
        prev.key === next.key &&
        prev.away === next.away &&
        prev.retrying === next.retrying &&
        prev.visibleCount === next.visibleCount
      ) {
        return prev;
      }
      return next;
    });
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const qc = useQueryClient();
  const setDrawer = useUi((s) => s.setDrawer);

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
    clearJump();
    lastScrollTop.current = scroller.current?.scrollTop ?? 0;
  }, [threadKey]);

  useEffect(() => clearJump, []);

  const onScroll = () => {
    const s = scroller.current;
    if (!s) return;
    const prevTop = lastScrollTop.current;
    const curTop = s.scrollTop;
    lastScrollTop.current = curTop;
    const far = s.scrollHeight - curTop - s.clientHeight;
    if (jumping.current) {
      if (curTop < prevTop - 2) {
        clearJump();
      } else {
        if (far < 80) {
          clearJump();
          stick.current = true;
          patchView({ away: false });
        }
        return;
      }
    }
    stick.current = far < 80;
    patchView({ away: far > 160 });
  };

  const jump = () => {
    const s = scroller.current;
    if (!s) return;
    clearJump();
    stick.current = true;
    jumping.current = true;
    lastScrollTop.current = s.scrollTop;
    jumpTimer.current = setTimeout(() => {
      clearJump();
    }, 800);
    patchView({ away: false });
    s.scrollTo({ top: s.scrollHeight, behavior: 'smooth' });
  };

  const showOlder = () => {
    const s = scroller.current;
    const prevHeight = s?.scrollHeight ?? 0;
    const prevTop = s?.scrollTop ?? 0;
    stick.current = false;
    setView((prev) => {
      const base =
        prev.key === threadKey
          ? prev
          : { key: threadKey, away: false, retrying: false, visibleCount: DEFAULT_VISIBLE_BLOCKS };
      return { ...base, visibleCount: base.visibleCount + DEFAULT_VISIBLE_BLOCKS };
    });
    if (s) {
      requestAnimationFrame(() => {
        s.scrollTop = prevTop + (s.scrollHeight - prevHeight);
      });
    }
  };

  const list = useMemo(() => groupBlocks(items), [items]);
  const { visible, hiddenCount } = sliceVisibleBlocks(list, visibleCount);
  const waitingJobs = thread?.waitingJobs ?? [];
  const isBusy = Boolean(thread?.busy);
  const creating = useUi((s) => Boolean(thread && s.creatingSession[thread.key]));
  const idle = !isBusy && !creating && !turn && !retrying;
  const lastBlock = list.at(-1);
  const lastErrorId = idle && lastBlock?.kind === 'say' && lastBlock.item.kind === 'error' ? lastBlock.item.id : null;
  const lastUserItem =
    lastErrorId || (idle && thread?.lastError)
      ? [...items].reverse().find((i) => i.kind === 'user' && !SYNTHETIC_NOTICE_RE.test(i.text.trim()))
      : undefined;
  const lastUserBeforeError = lastUserItem && lastUserItem.kind === 'user' ? lastUserItem.text.trim() : '';
  const retryFailedTurn = async (isInterrupted: boolean, explicitPrompt?: string) => {
    if (retrying) return;
    const originKey = threadKey;
    const fallbackPrompt = explicitPrompt?.trim() || lastUserBeforeError;
    const prompt = isInterrupted || !fallbackPrompt
      ? '请接着刚才中断的位置继续完成当前任务，不要重复已完成的修改。'
      : fallbackPrompt;
    patchView({ retrying: true });
    try {
      await send(prompt);
    } catch (err) {
      toast((err as Error).message || '重试发送失败');
    } finally {
      setView((prev) => (prev.key === originKey && prev.retrying ? { ...prev, retrying: false } : prev));
    }
  };

  const runJobAction = async (jobId: string, fn: () => Promise<void>) => {
    if (busyJobId) return;
    setBusyJobId(jobId);
    try {
      await fn();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyJobId(null);
      await qc.invalidateQueries({ queryKey: ['threads'] });
    }
  };

  const cancelJob = (key: string, jobId: string) =>
    runJobAction(jobId, async () => {
      await api('POST', `/api/threads/${enc(key)}/cancel`, { jobId });
    });

  const promoteJob = (key: string, jobId: string) =>
    runJobAction(jobId, async () => {
      const res = await api<{ moved?: boolean; detail?: { reason?: string } }>('POST', `/api/threads/${enc(key)}/promote`, { jobId });
      if (res?.moved === false) toast(res.detail?.reason || '该任务已在最前或已开始执行');
    });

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
        <div
          ref={scroller}
          onScroll={onScroll}
          onWheel={clearJump}
          onTouchStart={clearJump}
          tabIndex={-1}
          className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-1"
        >
          <div ref={content}>
            {!thread && threadsQuery.isError ? (
              <NoticeCard
                title="无法连接到 Harness Bus 后台"
                detail={(threadsQuery.error as Error)?.message || '请确认本地守护进程或网关正在运行。'}
                actionLabel="重新连接"
                onAction={() => void threadsQuery.refetch()}
              />
            ) : list.length === 0 ? (
              loading ? null : loadError ? (
                <NoticeCard title="加载对话记录失败" detail={loadError} actionLabel="重新加载" onAction={() => void retry()} />
              ) : (
                <EmptyState hasThread={Boolean(thread)} startError={thread && idle ? (thread.lastError ?? turnError ?? null) : null} />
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
                      assistantLabel={thread ? threadDisplayName(thread) : undefined}
                      retrying={retrying}
                      onRetry={
                        b.item.id === lastErrorId
                          ? () => void retryFailedTurn(b.item.who === '被中断', b.item.retryPrompt)
                          : undefined
                      }
                    />
                  ) : b.kind === 'thought' ? (
                    <ThoughtBlock key={b.item.id} item={b.item} />
                  ) : (
                    <ToolGroup key={b.id} tools={b.tools} />
                  ),
                )}
                {idle && !lastErrorId && thread?.lastError ? (
                  <Message
                    item={{ id: 'thread-last-error', kind: 'error', text: thread.lastError, who: '出错' }}
                    retrying={retrying}
                    onRetry={() => void retryFailedTurn(false)}
                  />
                ) : null}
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
                    <span className="shrink-0">{j.priority ? '优先排队' : '排队中'}</span>
                    <span title={j.text} className="chat-bubble-queued max-w-[70%] truncate">{j.text}</span>
                    {i > 0 && !j.priority ? (
                      <button type="button" disabled={Boolean(busyJobId)} aria-label="插队" title="插队：排到下一个" className="shrink-0 rounded p-1 hover:bg-hover hover:text-ink disabled:opacity-45" onClick={() => void promoteJob(thread.key, j.jobId)}>
                        <ArrowUpToLine className="size-3.5" />
                      </button>
                    ) : null}
                    <button type="button" disabled={Boolean(busyJobId)} aria-label="取消排队" title="取消排队" className="shrink-0 rounded p-1 hover:bg-hover hover:text-ink disabled:opacity-45" onClick={() => void cancelJob(thread.key, j.jobId)}>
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
            className="absolute right-8 bottom-4 flex size-9 items-center justify-center rounded-full border border-line-2 bg-raised text-ink-2 shadow-card hover:bg-hover hover:text-ink"
          >
            <ArrowDown className="size-4" />
          </button>
        ) : null}
      </div>
      {thread?.providerDetached ? (
        <div className="notice-warn mx-auto mb-2 flex w-[calc(100%-48px)] max-w-[740px] flex-wrap items-center justify-between gap-2 px-4 py-2 text-[12.5px] shadow-card">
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
          placeholder={`直接对「${middleEllipsis(threadDisplayName(thread), 30)}」插话接管（Enter 发送，Shift+Enter 换行）`}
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
