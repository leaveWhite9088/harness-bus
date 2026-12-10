import { useQueryClient } from '@tanstack/react-query';
import { SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { ContextRing } from '@/components/ui/context-ring';
import { IconButton } from '@/components/ui/icon-button';
import { Spinner } from '@/components/ui/spinner';
import { Tag } from '@/components/ui/tag';
import { toast } from '@/components/ui/toast';
import { useCatalog, useProviderName, useSelectedThread } from '@/hooks/queries';
import { useActivity } from '@/hooks/useActivity';
import { api, enc } from '@/lib/api';
import { threadLlm, took } from '@/lib/format';
import { useUi } from '@/store';

export function ChatHeader() {
  const qc = useQueryClient();
  const { thread } = useSelectedThread();
  const { data: catalog } = useCatalog(thread?.type);
  const providerName = useProviderName();
  const drawer = useUi((s) => s.drawer);
  const setDrawer = useUi((s) => s.setDrawer);
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [clearingKey, setClearingKey] = useState<string | null>(null);
  const creating = useUi((s) => Boolean(thread && s.creatingSession[thread.key]));
  const live = useActivity(thread?.busy ? thread.key : undefined);

  if (!thread) {
    return (
      <header className="flex min-h-[52px] items-center justify-between border-b border-line bg-bg/92 px-6 py-2.5 backdrop-blur-[2px]">
        <h1 className="m-0 text-[15px] font-semibold">Harness Bus 实时仪表盘</h1>
      </header>
    );
  }

  const starting = startingKey === thread.key;
  const clearingQueue = clearingKey === thread.key;

  const llm = threadLlm(thread, catalog, providerName);
  const waitingCount = thread.waiting ?? 0;

  const retryInfo = thread.busy ? (live?.upstreamRetry ?? thread.activity?.upstreamRetry ?? null) : null;
  const state = creating
    ? '正在重置上下文…'
    : thread.providerDetached
      ? `原渠道「${thread.providerDetached.providerId}」已失效，请重选供应商和模型`
      : thread.unstable
        ? '不稳定：多次强制中断已熔断，可点击恢复'
        : thread.busy
          ? retryInfo
            ? `上游重连中 (${retryInfo.count})${live ? ` · 已用时 ${took(live.elapsedMs)}` : ''}`
            : live
              ? `工作中 · 已用时 ${took(live.elapsedMs)}`
              : '工作中'
          : thread.interrupted
            ? '上次任务因服务重启中断，请检查文件状态'
            : thread.alive
              ? '待命'
              : thread.lastError
                ? `启动失败：${thread.lastError.slice(0, 80)}`
                : '未启动，发消息时自动拉起';

  const clearQueue = async () => {
    const key = thread.key;
    setClearingKey(key);
    try {
      await api('POST', `/api/threads/${enc(key)}/queue/clear`);
      toast('已清空排队任务');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setClearingKey((cur) => (cur === key ? null : cur));
      await qc.invalidateQueries({ queryKey: ['threads'] });
    }
  };

  const retry = async () => {
    const key = thread.key;
    setStartingKey(key);
    try {
      await api('POST', `/api/threads/${enc(key)}/start`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setStartingKey((cur) => (cur === key ? null : cur));
      await qc.invalidateQueries({ queryKey: ['threads'] });
    }
  };

  const recover = async () => {
    try {
      await api('POST', `/api/threads/${enc(thread.key)}/recover`);
    } catch (e) {
      toast((e as Error).message);
    }
    await qc.invalidateQueries({ queryKey: ['threads'] });
  };

  return (
    <header className="flex min-h-[52px] flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-line bg-bg/92 px-6 py-2.5 backdrop-blur-[2px] max-[620px]:px-3.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <h1 className="m-0 truncate text-[15px] font-semibold">{thread.topic || thread.id}</h1>
        <Tag type={thread.type} llm={llm.text} faint={llm.faint} />
        {thread.role ? (
          <span className="shrink-0 rounded-md border border-line-2/80 bg-raised px-2 py-0.5 text-[12px] text-ink-2">{thread.role}</span>
        ) : null}
        <span className="min-w-0 truncate text-[12px] text-muted" title={thread.cwd}>
          {thread.workspaceLabel}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ContextRing c={thread.context} />
        <span
          className={`inline-flex max-w-[340px] min-w-0 items-center gap-1.5 text-[12.5px] ${thread.providerDetached || retryInfo ? 'text-warn' : 'text-muted'}`}
          title={retryInfo?.message ?? thread.lastError ?? state}
        >
          {creating || starting ? <Spinner /> : null}
          <span className="min-w-0 truncate">{starting ? '正在启动…' : state}</span>
        </span>
        {thread.providerDetached ? (
          <Button size="sm" onClick={() => setDrawer(true)}>
            重新配置
          </Button>
        ) : null}
        {waitingCount > 0 ? (
          <Button size="sm" disabled={clearingQueue} onClick={() => void clearQueue()}>
            清空排队（{waitingCount}）
          </Button>
        ) : null}
        {thread.unstable ? <Button onClick={() => void recover()}>恢复</Button> : null}
        {!thread.alive && thread.lastError ? (
          <Button size="sm" disabled={starting} onClick={() => void retry()}>
            重试启动
          </Button>
        ) : null}
        <IconButton label="会话配置" size="icon" aria-pressed={drawer} className={drawer ? 'bg-hover text-ink' : undefined} onClick={() => setDrawer(!drawer)}>
          <SlidersHorizontal className="size-4" />
        </IconButton>
      </div>
    </header>
  );
}
