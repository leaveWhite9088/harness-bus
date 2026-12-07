import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div role="group" className={cn('grid grid-cols-[5.5em_minmax(0,1fr)] items-center gap-x-2 text-[13px] text-muted', className)}>
      <span className="select-none">{label}</span>
      {children}
    </div>
  );
}
