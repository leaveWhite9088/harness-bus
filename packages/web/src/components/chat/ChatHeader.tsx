import { useQueryClient } from '@tanstack/react-query';
import { Check, GitBranch, Pencil, SlidersHorizontal, X } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { useConfirm } from '@/components/ui/confirm';
import { ContextRing } from '@/components/ui/context-ring';
import { Button, IconButton, MiddleTruncate, Spinner, Tag } from '@/components/ui/primitives';
import { toast } from '@/components/ui/toast';
import { useCatalog, useProviderName, useSelectedThread } from '@/hooks/queries';
import { useActivity } from '@/hooks/useActivity';
import { api, enc } from '@/lib/api';
import {
  threadDisplayName,
  threadEffort,
  threadHasCustomTitle,
  threadIdLabel,
  threadLlm,
  took,
} from '@/lib/format';
import {
  ISOLATION_TONE_CLASSES,
  comparisonPeers,
  formatIsolationBadge,
  sameRoom,
} from '@/lib/worktree-ui';
import type { ThreadAbsorbResponse, ThreadDiscardResponse, ThreadItem, ThreadsResponse } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useUi } from '@/store';
import { IsolationDialog } from './IsolationDialog';

export function ChatHeader() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { thread, threads } = useSelectedThread();
  const { data: catalog } = useCatalog(thread?.type);
  const providerName = useProviderName();
  const drawer = useUi((s) => s.drawer);
  const setDrawer = useUi((s) => s.setDrawer);
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [clearingKey, setClearingKey] = useState<string | null>(null);
  const [recoveringKey, setRecoveringKey] = useState<string | null>(null);
  const [isoActs, setIsoActs] = useState<Record<string, 'absorb' | 'discard'>>({});
  const isoInFlight = useRef<Set<string>>(new Set());
  const [diffDialog, setDiffDialog] = useState<{ current: ThreadItem; peer?: ThreadItem } | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const creating = useUi((s) => Boolean(thread && s.creatingSession[thread.key]));
  const live = useActivity(thread?.busy ? thread.key : undefined);
  if (diffDialog && !sameRoom(diffDialog.current, thread)) {
    setDiffDialog(null);
  }

  if (!thread) {
    return (
      <header className="flex min-h-[52px] items-center justify-between border-b border-line bg-bg/92 px-6 py-2.5 backdrop-blur-[2px]">
        <h1 className="m-0 text-[15px] font-semibold">Harness Bus 实时仪表盘</h1>
      </header>
    );
  }

  const starting = startingKey === thread.key;
  const clearingQueue = clearingKey === thread.key;
  const recovering = recoveringKey === thread.key;

  const llm = threadLlm(thread, catalog, providerName);
  const effort = threadEffort(thread);
  const waitingCount = thread.waiting ?? 0;

  const retryInfo = thread.busy ? (live?.upstreamRetry ?? thread.activity?.upstreamRetry ?? null) : null;
  const stateTone = creating
    ? 'text-muted'
    : thread.providerDetached || thread.unstable || (thread.busy && retryInfo)
      ? 'text-warn'
      : !thread.busy && !thread.interrupted && thread.lastError
        ? 'text-danger'
        : 'text-muted';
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
            : thread.lastError
              ? `启动失败：${thread.lastError.split('\n', 1)[0].slice(0, 80)}`
              : thread.alive
                ? '待命'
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
  const recover = () => runAction(() => api('POST', `/api/threads/${enc(thread.key)}/recover`).then(() => undefined), setRecoveringKey);

  const isoBadge = formatIsolationBadge(thread.isolation);
  const isoActing = isoActs[thread.key] ?? null;
  const isConflicted = thread.isolation?.state === 'conflicted';
  const skippedLargeCount = thread.isolation?.lastDiff?.skippedLargeFiles?.length ?? 0;
  const isKnownClean = Boolean(thread.isolation?.lastDiff && !thread.isolation.lastDiff.hasChanges);
  const busyOrLocked = Boolean(thread.busy || waitingCount > 0 || creating || isoActing !== null);
  const absorbDisabled = busyOrLocked || isConflicted || isKnownClean;
  const peers = comparisonPeers(thread, threads);
  const peer = peers.find((t) => diffDialog?.peer && sameRoom(diffDialog.peer, t));

  const absorbHint = busyOrLocked
    ? '会话正在运行、排队或处理中，结束后方可操作'
    : isConflicted
      ? '冲突已交回主目录，请在主目录解决并验证后点击「放弃」清理房间'
      : isKnownClean
        ? skippedLargeCount > 0
          ? '仅有超过 5 MiB 未纳入快照的大文件，请先从工作树目录手动取出后再点击「放弃」拆房'
          : '当前无净改动，可直接点击「放弃」拆房'
        : skippedLargeCount > 0
          ? '收编快照内净改动回主目录，并保留隔离房间以便手动取出大文件'
          : '将隔离房间净改动无痕收编回主目录并自动拆房';
  const discardHint = busyOrLocked
    ? '会话正在运行、排队或处理中，结束后方可操作'
    : '放弃隔离房间改动并拆除房间（主目录零污染）';

  const setThreadIsoAct = (key: string, kind: 'absorb' | 'discard' | null) =>
    setIsoActs((prev) => {
      if (kind === null) {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      return { ...prev, [key]: kind };
    });

  const canApply = async (target: ThreadItem, absorb: boolean) => {
    try {
      await qc.refetchQueries({ queryKey: ['threads'], exact: true }, { throwOnError: true });
    } catch (error) {
      toast((error as Error).message);
      return false;
    }
    const latest = qc.getQueryData<ThreadsResponse>(['threads'])?.threads.find((t) => t.key === target.key);
    if (!latest || !sameRoom(target, latest) || latest.lastActiveAt !== target.lastActiveAt ||
      latest.busy || latest.waiting > 0 || useUi.getState().creatingSession[target.key] ||
      (absorb && latest.isolation?.state === 'conflicted')) {
      toast('会话状态已变化，请重新查看改动');
      return false;
    }
    return !isoInFlight.current.has(target.key);
  };

  const absorbIsolation = async (target: ThreadItem): Promise<boolean> => {
    const key = target.key;
    const label = threadDisplayName(target);
    if (isoInFlight.current.has(key) || target.isolation?.state === 'conflicted') return false;
    const ok = await confirm({
      title: `收编隔离改动「${label}」？`,
      description: `${target.type} · ${target.workspaceRoot}\n只将「${label}」的改动合入当前分支；通常在收编成功后拆除工作树，未纳入快照的大文件会保留，冲突需在主目录解决。`,
      confirmText: '确认收编',
    });
    if (!ok || !(await canApply(target, true))) return false;
    isoInFlight.current.add(key);
    setThreadIsoAct(key, 'absorb');
    let tornDown = false;
    try {
      const res = await api<ThreadAbsorbResponse>('POST', `/api/threads/${enc(key)}/absorb`);
      if (res.absorbed) {
        tornDown = Boolean(res.tornDown);
        const suffix = [res.dependencyNotice, res.warnings?.[0]].filter(Boolean).join('；');
        if (tornDown) {
          setDiffDialog((cur) => {
            if (!cur) return null;
            if (cur.current.key === key) return null;
            if (cur.peer?.key === key) return { current: cur.current };
            return cur;
          });
          if (!res.changed) toast(suffix ? `隔离房间无净改动，已自动拆房（${suffix}）` : '隔离房间无净改动，已自动拆除房间');
          else toast(suffix ? `已收编 ${res.diff?.changedFiles ?? 0} 个文件回主目录并拆房（${suffix}）` : `已收编 ${res.diff?.changedFiles ?? 0} 个文件回主目录并拆房`);
        } else {
          const skipped = res.skippedLargeFiles?.length ?? res.diff?.skippedLargeFiles?.length ?? 0;
          if (skipped > 0) {
            const base = res.changed
              ? `已收编 ${res.diff?.changedFiles ?? 0} 个文件回主目录，因含 ${skipped} 个超过 5 MiB 的未追踪大文件已保留隔离房间，请手动取出后再放弃清理`
              : `隔离房间含 ${skipped} 个超过 5 MiB 的未追踪大文件，已保留房间目录，请手动取出后再放弃清理`;
            toast(suffix ? `${base}（${suffix}）` : base);
          } else {
            const base = res.changed ? `已收编 ${res.diff?.changedFiles ?? 0} 个文件回主目录，但拆房未彻底完成` : '隔离房间无净改动，但拆房未彻底完成';
            toast(suffix ? `${base}（${suffix}）` : res.hint || base);
          }
        }
        return true;
      }
      toast(`收编遇到冲突（${res.conflicts.length} 个文件已交回主目录），请在主目录解决后再放弃清理房间`);
      return false;
    } catch (e) {
      toast((e as Error).message);
      return false;
    } finally {
      if (tornDown) {
        qc.removeQueries({ queryKey: ['thread-diff', key] });
        await qc.invalidateQueries({ queryKey: ['threads'] });
      } else {
        await Promise.all([
          qc.invalidateQueries({ queryKey: ['threads'] }),
          qc.invalidateQueries({ queryKey: ['thread-diff', key] }),
        ]);
      }
      isoInFlight.current.delete(key);
      setThreadIsoAct(key, null);
    }
  };

  const discardIsolation = async (target: ThreadItem): Promise<boolean> => {
    const key = target.key;
    const label = threadDisplayName(target);
    if (isoInFlight.current.has(key)) return false;
    const ok = await confirm({
      title: `放弃隔离房间「${label}」？`,
      description: `${target.type} · ${target.workspaceRoot}\n「${label}」中未收编的改动将被永久丢弃。主目录和其他工作树不受影响，会话上下文保留。`,
      confirmText: '放弃并拆房',
      danger: true,
    });
    if (!ok || !(await canApply(target, false))) return false;
    isoInFlight.current.add(key);
    setThreadIsoAct(key, 'discard');
    let done = false;
    try {
      const res = await api<ThreadDiscardResponse>('POST', `/api/threads/${enc(key)}/discard`, {});
      done = true;
      setDiffDialog((cur) => {
        if (!cur) return null;
        if (cur.current.key === key) return null;
        if (cur.peer?.key === key) return { current: cur.current };
        return cur;
      });
      toast(res.warnings?.length ? `已放弃并拆除隔离房间（${res.warnings[0]}）` : '已放弃并拆除隔离房间');
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    } finally {
      if (done) {
        qc.removeQueries({ queryKey: ['thread-diff', key] });
        await qc.invalidateQueries({ queryKey: ['threads'] });
      } else {
        await Promise.all([
          qc.invalidateQueries({ queryKey: ['threads'] }),
          qc.invalidateQueries({ queryKey: ['thread-diff', key] }),
        ]);
      }
      isoInFlight.current.delete(key);
      setThreadIsoAct(key, null);
    }
  };

  const displayName = threadDisplayName(thread);
  const idLabel = threadIdLabel(thread);
  const hasCustomTitle = threadHasCustomTitle(thread);
  const isEditingTitle = editingKey === thread.key;

  const startRename = () => {
    setEditingKey(thread.key);
    setTitleDraft(thread.title ?? '');
    requestAnimationFrame(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    });
  };

  const cancelRename = () => {
    if (renaming) return;
    setEditingKey(null);
  };

  const saveRename = async (e?: FormEvent) => {
    e?.preventDefault();
    if (renaming) return;
    const targetKey = thread.key;
    const trimmed = titleDraft.trim().slice(0, 80);
    const current = (thread.title ?? '').trim();
    if (trimmed === current) {
      setEditingKey((cur) => (cur === targetKey ? null : cur));
      return;
    }
    setRenaming(true);
    try {
      await api('PATCH', `/api/threads/${enc(targetKey)}`, { title: trimmed || null });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['threads'] }),
        qc.invalidateQueries({ queryKey: ['stats'] }),
      ]);
      setEditingKey((cur) => (cur === targetKey ? null : cur));
      toast(trimmed ? '已更新会话标题' : '已恢复显示程序标识');
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setRenaming(false);
    }
  };

  return (
    <header className="border-b border-line bg-bg/92 backdrop-blur-[2px]">
      <div className="flex min-h-[52px] flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-6 py-2.5 max-[620px]:px-3.5">
        <div className="flex min-w-[min(240px,100%)] flex-1 items-center gap-2.5 overflow-hidden">
          {isEditingTitle ? (
            <form
              onSubmit={(e) => void saveRename(e)}
              className="flex min-w-0 max-w-[min(380px,62%)] flex-1 items-center gap-1"
            >
              <input
                ref={titleInputRef}
                type="text"
                value={titleDraft}
                maxLength={80}
                disabled={renaming}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
                    if (e.key === 'Enter') e.preventDefault();
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelRename();
                  }
                }}
                placeholder={`给会话起个好认的标题（留空恢复 ${idLabel}）`}
                aria-label="会话标题"
                className="field h-7 min-w-0 flex-1 px-2 text-[13.5px] font-medium text-ink"
              />
              <button
                type="submit"
                disabled={renaming}
                aria-label="保存标题"
                title="保存（Enter）"
                className="inline-flex size-6.5 shrink-0 items-center justify-center rounded border border-accent/40 bg-accent-soft text-accent transition-colors hover:bg-accent hover:text-accent-ink disabled:opacity-50"
              >
                <Check className="size-3.5" />
              </button>
              <button
                type="button"
                disabled={renaming}
                onClick={cancelRename}
                aria-label="取消修改"
                title="取消（Esc）"
                className="inline-flex size-6.5 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
              >
                <X className="size-3.5" />
              </button>
            </form>
          ) : (
            <div className="group/title flex min-w-[96px] max-w-[min(440px,62%)] shrink items-center gap-1.5">
              <h1 className="m-0 flex min-w-[64px] shrink items-center text-[15px] font-semibold">
                <button
                  type="button"
                  onDoubleClick={startRename}
                  className="flex min-w-0 max-w-full cursor-text items-center bg-transparent p-0 text-left font-inherit text-inherit"
                  title={hasCustomTitle ? `${displayName} · 程序标识 ${idLabel}（双击可改名）` : `${displayName}（双击可起中文标题）`}
                >
                  <MiddleTruncate
                    text={displayName}
                    title={hasCustomTitle ? `${displayName} · 程序标识 ${idLabel}` : displayName}
                  />
                </button>
              </h1>
              {hasCustomTitle ? (
                <span
                  className={cn(
                    'max-w-[136px] shrink-[2] items-center rounded border border-line/90 bg-raised/70 px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted',
                    drawer ? 'hidden min-[1440px]:inline-flex' : 'hidden min-[1040px]:inline-flex',
                  )}
                  title={`程序标识: ${idLabel}`}
                >
                  <MiddleTruncate text={idLabel} title={`程序标识: ${idLabel}`} minUnits={8} maxTailUnits={6} />
                </span>
              ) : null}
              <button
                type="button"
                onClick={startRename}
                aria-label="修改会话标题"
                title="修改会话标题（运行中也可改，不影响上下文）"
                className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted/75 opacity-70 transition-colors hover:bg-hover hover:text-ink hover:opacity-100 focus-visible:opacity-100"
              >
                <Pencil className="size-3.5" />
              </button>
            </div>
          )}
          <Tag type={thread.type} llm={llm.text} effort={effort} faint={llm.faint} className="max-w-[min(280px,48%)] shrink-0" />
          {thread.role ? (
            <span className="shrink-0 rounded-md border border-line-2/80 bg-raised px-2 py-0.5 text-[12px] text-ink-2">{thread.role}</span>
          ) : null}
          <span
            className={cn(
              'min-w-0 max-w-[160px] shrink-[2] text-[12px] text-muted',
              drawer ? 'hidden min-[1360px]:block' : 'hidden min-[900px]:block',
            )}
            title={thread.cwd}
          >
            <MiddleTruncate text={thread.workspaceLabel} title={thread.cwd} />
          </span>
        </div>
        <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2">
          <ContextRing c={thread.context} />
          <span
            className={cn('inline-flex max-w-[340px] min-w-0 items-center max-[620px]:max-w-[220px] gap-1.5 text-[12.5px]', stateTone)}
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
          {thread.unstable ? (
            <Button size="sm" disabled={recovering} onClick={() => void recover()}>
              {recovering ? <Spinner /> : null}
              {recovering ? '恢复中…' : '恢复'}
            </Button>
          ) : null}
          {!thread.busy && thread.lastError ? (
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
                ISOLATION_TONE_CLASSES[isoBadge.tone],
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
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" onClick={() => setDiffDialog({ current: thread })}>
                查看改动
              </Button>
              {peers.length > 0 ? (
                <Button size="sm" onClick={() => setDiffDialog({ current: thread, peer: peers[0] })}>对比改动</Button>
              ) : null}
              <Button
                size="sm"
                variant={isConflicted ? 'outline' : 'primary'}
                title={absorbHint}
                disabled={absorbDisabled}
                onClick={() => void absorbIsolation(thread)}
              >
                {isoActing === 'absorb' ? <Spinner /> : null}
                收编
              </Button>
              <Button
                size="sm"
                variant={isConflicted ? 'primary' : 'outline'}
                className={
                  isConflicted
                    ? 'bg-danger text-danger-ink hover:bg-danger hover:opacity-90'
                    : 'hover:border-bad-line hover:bg-bad-bg hover:text-danger'
                }
                title={discardHint}
                disabled={busyOrLocked}
                onClick={() => void discardIsolation(thread)}
              >
                {isoActing === 'discard' ? <Spinner /> : null}
                放弃
              </Button>
            </div>
          ) : null}
          {diffDialog ? (
            <IsolationDialog
              thread={thread}
              peers={peers}
              peer={peer}
              onCompare={(next) => setDiffDialog({ current: thread, peer: next })}
              onClose={() => setDiffDialog(null)}
              actions={isoActs}
              onAbsorb={absorbIsolation}
              onDiscard={discardIsolation}
            />
          ) : null}
        </div>
      ) : null}
    </header>
  );
}
