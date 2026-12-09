import { Dot } from '@/components/ui/dot';
import { useClock } from '@/hooks/useClock';
import { took } from '@/lib/format';
import type { Turn } from '@/lib/types';

export function TurnStatus({ turn }: { turn: Turn }) {
  const now = useClock(true);
  return (
    <div role="status" className="mx-auto flex max-w-[740px] items-center gap-2 px-6 pb-3 text-[12.5px] text-muted">
      <Dot state="busy" />
      <span>
        {turn.phase} · 已用 {took(Math.max(0, now - turn.startedAt))}
      </span>
    </div>
  );
}
