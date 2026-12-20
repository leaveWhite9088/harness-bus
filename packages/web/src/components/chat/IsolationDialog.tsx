import * as RD from '@radix-ui/react-dialog';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, GitBranch, RefreshCw, X } from 'lucide-react';
import { Button, Empty, IconButton, MiddleTruncate, RetryNotice, Spinner } from '@/components/ui/primitives';
import { Select } from '@/components/ui/select';
import { useUi } from '@/store';
import { useThreadDiff } from '@/hooks/queries';
import { formatFileBytes, middleEllipsis, threadDisplayName, threadHasCustomTitle, threadIdLabel } from '@/lib/format';
import { ISOLATION_TONE_CLASSES, formatIsolationBadge } from '@/lib/worktree-ui';
import type { ThreadItem } from '@/lib/types';
import { cn } from '@/lib/utils';

const FILE_STATUS_META: Record<string, { label: string; cls: string }> = {
  A: { label: '新增', cls: 'border-ok-line bg-ok-bg text-ok' },
  M: { label: '修改', cls: 'border-warn-line bg-warn-bg text-warn' },
  D: { label: '删除', cls: 'border-bad-line bg-bad-bg text-danger' },
  R: { label: '重命名', cls: 'border-accent-line bg-accent-soft text-accent' },
  C: { label: '复制', cls: 'border-accent-line bg-accent-soft text-accent' },
};

function fileStatusMeta(status: string) {
  return FILE_STATUS_META[status] ?? { label: status || '变更', cls: 'border-warn-line bg-warn-bg text-warn' };
}

interface Actions {
  actions: Record<string, 'absorb' | 'discard'>;
  onAbsorb: (target: ThreadItem) => Promise<boolean>;
  onDiscard: (target: ThreadItem) => Promise<boolean>;
}

export function IsolationDialog({
  thread,
  peers,
  peer,
  onCompare,
  onClose,
  ...handlers
}: Actions & {
  thread: ThreadItem;
  peers: ThreadItem[];
  peer?: ThreadItem;
  onCompare: (peer?: ThreadItem) => void;
  onClose: () => void;
}) {
  const rooms = peer ? [thread, peer] : [thread];
  const pending = rooms.some((t) => handlers.actions[t.key]);
  return (
    <RD.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-50 bg-backdrop" />
        <RD.Content className={cn(
          'surface fixed top-1/2 left-1/2 z-50 flex max-h-[92dvh] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden',
          peer ? 'w-[min(1380px,96vw)]' : 'w-[min(760px,95vw)]',
        )}>
          <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line px-4 py-3">
            <div className="min-w-0 flex-1">
              <RD.Title className="m-0 flex items-center gap-2 text-[15px] font-semibold text-ink">
                <GitBranch className="size-4 shrink-0 text-accent" />
                {peer ? '对比隔离改动' : '隔离工作树净改动'}
              </RD.Title>
              <RD.Description className="mt-1 mb-0 truncate text-xs text-muted" title={thread.isolation?.repoRoot}>
                {thread.isolation?.repoRoot}
              </RD.Description>
            </div>
            {peers.length ? (
              <div className="flex min-w-0 items-center gap-2 text-xs text-muted max-[620px]:order-last max-[620px]:w-full">
                <span className="shrink-0">同项目对比</span>
                <Select
                  className="max-w-64 min-w-0"
                  disabled={pending}
                  value={peer?.key ?? ''}
                  onChange={(key) => onCompare(peers.find((t) => t.key === key))}
                  options={[
                    { value: '', label: '只看当前会话' },
                    ...peers.map((t) => ({ value: t.key, label: `${middleEllipsis(threadDisplayName(t), 24)} · ${t.type}` })),
                  ]}
                />
              </div>
            ) : null}
            <RD.Close asChild>
              <IconButton label="关闭"><X /></IconButton>
            </RD.Close>
          </div>
          {peer ? (
            <div className="shrink-0 border-b border-line bg-raised px-4 py-2 text-xs text-ink-2">
              每份差异都相对该工作树创建时的快照。收编或放弃只处理所选会话，另一份改动会保留。
            </div>
          ) : null}
          <div className={cn('grid min-h-0 overflow-y-auto', peer && 'divide-y divide-line min-[900px]:grid-cols-2 min-[900px]:divide-x min-[900px]:divide-y-0')}>
            {rooms.map((t) => (
              <IsolationPanel key={t.key} thread={t} pending={pending} {...handlers} />
            ))}
          </div>
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

function IsolationPanel({ thread, pending, actions, onAbsorb, onDiscard }: Actions & { thread: ThreadItem; pending: boolean }) {
  const badge = formatIsolationBadge(thread.isolation);
  const creating = useUi((s) => s.creatingSession[thread.key]);
  const acting = actions[thread.key];
  const label = threadDisplayName(thread);
  const idLabel = threadIdLabel(thread);
  const hasCustomTitle = threadHasCustomTitle(thread);
  const qc = useQueryClient();
  const { data, isPending, isFetching, isError, error, refetch } = useThreadDiff(thread.key, thread.isolation?.baseCommit, true);
  const busyOrQueued = Boolean(thread.busy || thread.waiting > 0 || creating);
  const isConflicted = thread.isolation?.state === 'conflicted' || data?.state === 'conflicted';
  const conflicts = thread.isolation?.conflicts ?? [];
  const warnings = thread.isolation?.warnings ?? [];
  const skippedLargeFiles = data?.skippedLargeFiles ?? thread.isolation?.lastDiff?.skippedLargeFiles ?? [];
  const roomActive = Boolean(badge?.hasActiveRoom && data?.active && !isError);
  const actionsLocked = busyOrQueued || pending || isFetching;
  const absorbDisabled = actionsLocked || isConflicted || !data?.hasChanges;
  const absorbTitle = busyOrQueued
    ? '会话正在运行、排队或重置中，结束后方可操作'
    : isConflicted
      ? '冲突现场已交回主目录，请在主目录解决并验证后点击「放弃并拆房」清理房间'
      : isFetching
        ? '正在刷新净改动…'
        : !data?.hasChanges
          ? skippedLargeFiles.length > 0
            ? '仅有超过 5 MiB 未纳入快照的大文件，请先从工作树目录手动取出后再点击「放弃并拆房」清理房间'
            : '当前无净改动，可直接点击「放弃并拆房」清理房间'
          : skippedLargeFiles.length > 0
            ? '三方融合快照内净改动回主目录，并保留隔离房间以便手动取出大文件'
            : '三方融合净改动回主目录并自动拆房';
  const discardTitle = busyOrQueued
    ? '会话正在运行、排队或重置中，结束后方可操作'
    : isFetching
      ? '正在刷新净改动…'
      : '放弃隔离房间改动并拆除房间（主目录零污染）';

  const handleRefresh = async () => {
    const res = await refetch();
    if (!res.isError) {
      void qc.invalidateQueries({ queryKey: ['threads'] });
    }
  };

  return (
    <section aria-label={label} className="flex min-w-0 flex-col min-[900px]:min-h-0">
      <div className="flex shrink-0 items-start gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 flex min-w-0 max-w-full items-center text-sm font-semibold text-ink" title={hasCustomTitle ? `${label} · ${idLabel}` : label}>
              <MiddleTruncate text={label} title={hasCustomTitle ? `${label} · ${idLabel}` : label} />
            </h3>
            {hasCustomTitle ? <span className="truncate font-mono text-[11px] text-muted" title={`程序标识: ${idLabel}`}>{idLabel}</span> : null}
            <span className="truncate text-xs text-muted">{thread.type}{thread.model ? ` · ${thread.model}` : ''}</span>
            {badge ? (
              <span className={cn('rounded border px-1.5 py-0.5 text-[11px] font-medium', ISOLATION_TONE_CLASSES[badge.tone])}>
                {badge.shortLabel}
              </span>
            ) : null}
            {badge?.portText ? <span className="font-mono text-xs text-muted">{badge.portText}</span> : null}
          </div>
          <div className="mt-1 truncate font-mono text-[11.5px] text-muted" title={thread.isolation?.slotPath}>
            快照 {thread.isolation?.baseCommit?.slice(0, 8)} · {thread.isolation?.slotPath}
          </div>
        </div>
        <IconButton label={`刷新净改动 · ${label}`} disabled={isFetching || pending} onClick={() => void handleRefresh()}>
          {isFetching ? <Spinner /> : <RefreshCw />}
        </IconButton>
      </div>
      <div className="flex-1 px-4 py-3 min-[900px]:min-h-0 min-[900px]:overflow-y-auto">
        {isPending ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted">
            <Spinner />
            <span>正在计算隔离房间相对起点快照的净改动…</span>
          </div>
        ) : isError ? (
          <RetryNotice message={(error as Error)?.message || '读取净改动失败'} onRetry={() => void handleRefresh()} />
        ) : data?.active && data.baseCommit !== thread.isolation?.baseCommit ? (
          <RetryNotice message="工作树快照已变化，请刷新后再查看。" onRetry={() => void handleRefresh()} />
        ) : !roomActive ? (
          <Empty>当前隔离房间已拆除；下次向该会话发消息时会自动按主目录最新代码在原路径重铺。</Empty>
        ) : (
          <div className="grid min-w-0 grid-cols-1 gap-3.5">
            {conflicts.length > 0 ? (
              <div className="flex items-start gap-2 rounded-lg border border-bad-line bg-bad-bg px-3.5 py-2.5 text-[12.5px] text-danger">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium">收编冲突已交回主目录，请在主目录解决并重跑验收后再放弃清理房间</div>
                  <div className="mt-0.5 font-mono text-[11.5px] wrap-anywhere">{conflicts.join(', ')}</div>
                </div>
              </div>
            ) : null}

            {data?.dependencyNotice ? (
              <div className="notice-warn px-3.5 py-2.5 text-[12.5px] leading-relaxed">{data.dependencyNotice}</div>
            ) : null}

            {warnings.length > 0 ? (
              <div className="notice-warn px-3.5 py-2 text-[12px] leading-relaxed">
                {warnings.map((w, idx) => (
                  <div key={idx}>{w}</div>
                ))}
              </div>
            ) : null}

            {data?.linkedDirs && data.linkedDirs.length > 0 ? (
              <div className="text-[12px] text-muted">
                共享只读快捷链接（已自动排除出净改动）：<span className="font-mono text-ink-2">{data.linkedDirs.join(', ')}</span>
              </div>
            ) : null}

            {skippedLargeFiles.length > 0 ? (
              <div className="notice-warn grid gap-1.5 px-3.5 py-2.5 text-[12px] leading-relaxed">
                <div className="font-medium">
                  已跳过 {skippedLargeFiles.length} 个超过 5 MiB 未纳入 Git 快照的新文件（收编后将保留房间不自动拆除）
                </div>
                <ul className="m-0 list-none space-y-0.5 p-0 font-mono text-[11.5px]">
                  {skippedLargeFiles.map((f) => (
                    <li key={f.path} className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate" title={f.path}>{f.path}</span>
                      <span className="shrink-0 tabular-nums">{formatFileBytes(f.bytes)}</span>
                    </li>
                  ))}
                </ul>
                <div className="text-[11.5px]">
                  请先从隔离房间目录（<span className="font-mono break-all">{data?.slotPath || thread.isolation?.slotPath}</span>）手动取出所需文件，再点击「放弃并拆房」清理房间。
                </div>
              </div>
            ) : null}

            {!data?.hasChanges ? (
              <Empty>
                {skippedLargeFiles.length > 0
                  ? '当前隔离房间相对起点快照无代码净改动；请按上方提示手动取出超过 5 MiB 的大文件后再清理房间。'
                  : '当前隔离房间相对起点快照无净改动。'}
              </Empty>
            ) : (
              <>
                <div className="card overflow-hidden">
                  <div className="flex items-center justify-between border-b border-line px-3.5 py-2 text-[12px] text-muted">
                    <span className="font-medium text-ink-2">
                      变更文件（{data.changedFiles}）{isFetching ? ' · 刷新中…' : ''}
                    </span>
                    <span className="font-mono tabular-nums">
                      <span className="text-ok">+{data.addedLines}</span> / <span className="text-danger">-{data.deletedLines}</span>
                    </span>
                  </div>
                  <ul className="m-0 max-h-44 list-none divide-y divide-line/70 overflow-y-auto p-0">
                    {data.files.map((f) => {
                      const meta = fileStatusMeta(f.status);
                      return (
                        <li key={`${f.status}:${f.oldPath ?? ''}:${f.path}`} className="flex items-center gap-2 px-3.5 py-1.5 text-[12px]">
                          <span
                            title={meta.label}
                            aria-label={meta.label}
                            className={cn(
                              'grid size-5 shrink-0 place-items-center rounded border font-mono text-[10.5px] font-semibold',
                              meta.cls,
                            )}
                          >
                            {f.status}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-ink" title={f.oldPath ? `${f.oldPath} -> ${f.path}` : f.path}>
                            {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                          </span>
                          <span className="shrink-0 font-mono text-[11.5px] text-muted tabular-nums">
                            {f.binary ? '二进制' : `+${f.added ?? 0} / -${f.deleted ?? 0}`}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>

                {data.patch ? (
                  <div className="grid min-w-0 grid-cols-1 gap-1.5">
                    <div className="flex items-center justify-between text-[12px] text-muted">
                      <span className="font-medium text-ink-2">差异预览</span>
                      {data.patchTruncated ? <span>差异较长，已截断展示</span> : null}
                    </div>
                    <pre className="tint-block max-h-[38vh] overflow-x-auto break-normal whitespace-pre">{data.patch}</pre>
                  </div>
                ) : null}
                <div className="text-[11.5px] text-muted">
                  说明：.gitignore 忽略的构建或数据产物不会随代码自动收编，如需保留请从隔离房间目录手动取出。
                </div>
              </>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0 border-t border-line bg-bg/80 px-4 py-3">
        <span className="min-w-0 flex-1 text-[12px] text-muted" title={label}>
          {busyOrQueued ? (
            <span className="block truncate">会话正在运行、排队或重置中，结束后方可收编或放弃</span>
          ) : isConflicted ? (
            <span className="block truncate">冲突现场已交回主目录，解决并验证后请点击「放弃并拆房」清理该房间</span>
          ) : (
            <MiddleTruncate text={label} title={label} />
          )}
        </span>
        <div className="flex items-center gap-2">
          {roomActive && data?.baseCommit === thread.isolation?.baseCommit ? (
            <>
              <Button
                size="sm"
                variant={isConflicted ? 'primary' : 'outline'}
                className={
                  isConflicted
                    ? 'bg-danger text-danger-ink hover:bg-danger hover:opacity-90'
                    : 'hover:border-bad-line hover:bg-bad-bg hover:text-danger'
                }
                aria-label={`放弃并拆房 · ${label}`}
                title={discardTitle}
                disabled={actionsLocked}
                onClick={() => void onDiscard(thread)}
              >
                {acting === 'discard' ? <Spinner /> : null}
                放弃并拆房
              </Button>
              <Button
                size="sm"
                variant={isConflicted ? 'outline' : 'primary'}
                aria-label={`收编回主目录 · ${label}`}
                title={absorbTitle}
                disabled={absorbDisabled}
                onClick={() => void onAbsorb(thread)}
              >
                {acting === 'absorb' ? <Spinner /> : null}
                收编回主目录
              </Button>
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}
