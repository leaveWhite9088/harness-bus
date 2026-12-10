import { useQueryClient } from '@tanstack/react-query';
import { GitBranch, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { useConfirm } from '@/components/ui/confirm';
import { ContextRing } from '@/components/ui/context-ring';
import { Button, IconButton, Spinner, Tag } from '@/components/ui/primitives';
import { toast } from '@/components/ui/toast';
import { useCatalog, useProviderName, useSelectedThread } from '@/hooks/queries';
import { useActivity } from '@/hooks/useActivity';
import { api, enc } from '@/lib/api';
import { formatIsolationBadge, threadLlm, took, type IsolationTone } from '@/lib/format';
import type { ThreadAbsorbResponse, ThreadDiscardResponse } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useUi } from '@/store';
import { IsolationDialog } from './IsolationDialog';

const ISO_TONE_CLASSES: Record<IsolationTone, string> = {
  accent: 'border-accent-line bg-accent-soft text-accent',
  warn: 'border-warn-line bg-warn-bg text-warn',
  danger: 'border-bad-line bg-bad-bg text-danger',
  muted: 'border-line-2/90 bg-bg/80 text-muted',
};

export function ChatHeader() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { thread } = useSelectedThread();
  const { data: catalog } = useCatalog(thread?.type);
  const providerName = useProviderName();
  const drawer = useUi((s) => s.drawer);
  const setDrawer = useUi((s) => s.setDrawer);
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [clearingKey, setClearingKey] = useState<string | null>(null);
  const [isoAct, setIsoAct] = useState<{ key: string; kind: 'absorb' | 'discard' } | null>(null);
  const [diffDialogKey, setDiffDialogKey] = useState<string | null>(null);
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

  const runAction = async (fn: () => Promise<void>, setPending?: (updater: (cur: string | null) => string | null) => void, okMsg?: string) => {
    const key = thread.key;
    setPending?.(() => key);
    try {
      await fn();
      if (okMsg) toast(okMsg);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setPending?.((cur) => (cur === key ? null : cur));
      await qc.invalidateQueries({ queryKey: ['threads'] });
    }
  };

  const clearQueue = () => runAction(() => api('POST', `/api/threads/${enc(thread.key)}/queue/clear`).then(() => undefined), setClearingKey, '已清空排队任务');
  const retry = () => runAction(() => api('POST', `/api/threads/${enc(thread.key)}/start`).then(() => undefined), setStartingKey);
  const recover = () => runAction(() => api('POST', `/api/threads/${enc(thread.key)}/recover`).then(() => undefined));

  const isoBadge = formatIsolationBadge(thread.isolation);
  const isoActing = isoAct?.key === thread.key ? isoAct.kind : null;
  const isoDisabled = Boolean(thread.busy || waitingCount > 0 || isoActing !== null);
  const diffOpen = diffDialogKey === thread.key;

  const absorbIsolation = async (): Promise<boolean> => {
    const key = thread.key;
    const label = thread.topic || thread.id;
    const ok = await confirm({
      title: `收编隔离改动「${label}」？`,
      description: '将通过三方融合把隔离房间的净改动无痕回流到主目录当前分支，成功后自动拆除隔离房间；如遇行级冲突将交回主目录处理。',
      confirmText: '确认收编',
    });
    if (!ok) return false;
    setIsoAct({ key, kind: 'absorb' });
    try {
      const res = await api<ThreadAbsorbResponse>('POST', `/api/threads/${enc(key)}/absorb`);
      if (res.absorbed) {
        if (!res.changed) toast('隔离房间无净改动，已自动拆除房间');
        else if (res.dependencyNotice) toast(`已收编回主目录并拆房（${res.dependencyNotice}）`);
        else toast(`已收编 ${res.diff?.changedFiles ?? 0} 个文件回主目录并拆房`);
        return true;
      }
      toast(`收编遇到冲突（${res.conflicts.length} 个文件已交回主目录），请在主目录解决后再放弃清理房间`);
      return false;
    } catch (e) {
      toast((e as Error).message);
      return false;
    } finally {
      setIsoAct((cur) => (cur?.key === key ? null : cur));
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['threads'] }),
        qc.invalidateQueries({ queryKey: ['thread-diff', key] }),
      ]);
    }
  };

  const discardIsolation = async (): Promise<boolean> => {
    const key = thread.key;
    const label = thread.topic || thread.id;
    const ok = await confirm({
      title: `放弃隔离房间「${label}」？`,
      description: '隔离房间内所有未收编的改动将被彻底丢弃并拆除房间，主目录不会受到任何影响；会话上下文记忆仍保留，下次发消息会自动重铺。',
      confirmText: '放弃并拆房',
      danger: true,
    });
    if (!ok) return false;
    setIsoAct({ key, kind: 'discard' });
    try {
      const res = await api<ThreadDiscardResponse>('POST', `/api/threads/${enc(key)}/discard`, {});
      toast(res.warnings?.length ? `已放弃并拆除隔离房间（${res.warnings[0]}）` : '已放弃并拆除隔离房间');
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    } finally {
      setIsoAct((cur) => (cur?.key === key ? null : cur));
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['threads'] }),
        qc.invalidateQueries({ queryKey: ['thread-diff', key] }),
      ]);
    }
  };

  return (
    <header className="border-b border-line bg-bg/92 backdrop-blur-[2px]">
      <div className="flex min-h-[52px] flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-6 py-2.5 max-[620px]:px-3.5">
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
      </div>

      {isoBadge ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-line/70 bg-raised/55 px-6 py-1.5 text-[12px] max-[620px]:px-3.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <GitBranch className="size-3.5 shrink-0 text-accent" />
            <span
              title={isoBadge.title}
              className={cn(
                'inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[11px] leading-none font-medium',
                ISO_TONE_CLASSES[isoBadge.tone],
              )}
            >
              {isoBadge.label}
            </span>
            {isoBadge.diffText ? (
              <span className="font-mono text-[11.5px] text-ink-2 tabular-nums">净改动 {isoBadge.diffText}</span>
            ) : null}
            {isoBadge.portText ? (
              <span
                title={`独占端口段 ${isoBadge.portText}`}
                className="rounded border border-line-2/80 bg-bg px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted tabular-nums"
              >
                {isoBadge.portText}
              </span>
            ) : null}
            {thread.isolation?.linkedDirs && thread.isolation.linkedDirs.length > 0 ? (
              <span
                title={`共享只读快捷链接：${thread.isolation.linkedDirs.join(', ')}`}
                className="truncate text-[11.5px] text-muted"
              >
                共享链接 {thread.isolation.linkedDirs.length} 项
              </span>
            ) : null}
          </div>
          {isoBadge.hasActiveRoom ? (
            <div className="flex shrink-0 items-center gap-1.5">
              <Button size="sm" onClick={() => setDiffDialogKey(thread.key)}>
                查看改动
              </Button>
              <Button size="sm" variant="primary" disabled={isoDisabled} onClick={() => void absorbIsolation()}>
                {isoActing === 'absorb' ? <Spinner /> : null}
                收编
              </Button>
              <Button size="sm" disabled={isoDisabled} onClick={() => void discardIsolation()}>
                {isoActing === 'discard' ? <Spinner /> : null}
                放弃
              </Button>
            </div>
          ) : null}
          <IsolationDialog
            thread={thread}
            open={diffOpen}
            onOpenChange={(o) => setDiffDialogKey(o ? thread.key : null)}
            acting={isoActing}
            onAbsorb={absorbIsolation}
            onDiscard={discardIsolation}
          />
        </div>
      ) : null}
    </header>
  );
}
