import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useConfirm } from '@/components/ui/confirm';
import { Button } from '@/components/ui/primitives';
import { toast } from '@/components/ui/toast';
import { api, enc } from '@/lib/api';
import { middleEllipsis, threadDisplayName } from '@/lib/format';
import type { ThreadItem } from '@/lib/types';

export function ClearQueueButton({ thread, compact = false }: { thread: ThreadItem; compact?: boolean }) {
  const confirm = useConfirm();
  const qc = useQueryClient();
  const mutationKey = ['clear-queue', thread.key];
  const pending = useIsMutating({ mutationKey }) > 0;
  const { mutate } = useMutation({
    mutationKey,
    mutationFn: (key: string) => api<{ removed: { cleared: number } }>('POST', `/api/threads/${enc(key)}/queue/clear`),
    onSuccess: ({ removed }) => toast(removed.cleared ? `已取消 ${removed.cleared} 个排队任务` : '队列已为空'),
    onError: (err) => toast(err.message),
    onSettled: () => qc.invalidateQueries({ queryKey: ['threads'] }),
  });
  const clear = async () => {
    const approved = await confirm({
      title: '清空全部排队任务？',
      description: `将取消“${middleEllipsis(threadDisplayName(thread), 36)}”中所有还在排队的任务。正在执行的任务不受影响。此操作无法撤销。`,
      confirmText: '清空队列',
      danger: true,
    });
    if (approved) mutate(thread.key);
  };
  return compact ? (
    <button type="button" disabled={pending} className="text-[12px] text-muted hover:text-danger hover:underline" onClick={clear}>
      清空全部排队（{thread.waiting}）
    </button>
  ) : (
    <Button size="sm" disabled={pending} onClick={clear}>清空排队（{thread.waiting}）</Button>
  );
}
