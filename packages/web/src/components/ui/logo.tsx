import { cn } from '@/lib/utils';

export type LogoState = 'on' | 'connecting' | 'off';

/**
 * Hand-drawn Harness Bus mark: two sketched native-harness rails bridged by a blueprint-ink signal bus
 * with two socket rings. The bus stroke doubles as the live connection indicator.
 */
export function Logo({ state = 'on', className }: { state?: LogoState; className?: string }) {
  const busStroke = cn(
    state === 'on' && 'stroke-accent',
    state === 'connecting' && 'animate-pulse stroke-muted motion-reduce:animate-none',
    state === 'off' && 'stroke-muted',
  );
  const busFill = cn(
    state === 'on' && 'fill-accent',
    state === 'connecting' && 'animate-pulse fill-muted motion-reduce:animate-none',
    state === 'off' && 'fill-muted',
  );

  return (
    <svg viewBox="0 0 64 64" fill="none" aria-hidden="true" className={cn('size-5 shrink-0', className)}>
      <g className="stroke-ink fill-ink/15" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12.5 25.5 C12.2 19 12.6 13.5 13 10.2 C13.2 8.4 14.8 7.5 17 7.6 C19.4 7.7 21.8 7.5 22.8 9.8 C23.4 13.4 23.2 19.5 23 25.2 Z" />
        <path d="M12.8 38.8 C12.5 44.6 12.6 50.4 13.1 54 C13.5 55.8 15.2 56.5 17.5 56.4 C19.8 56.3 21.9 56 22.8 53.8 C23.3 50 23.2 44.2 23 38.6 Z" />
        <path d="M41.2 25.4 C41 19.2 41.3 13.4 41.8 10.1 C42.2 8.3 43.9 7.6 46.2 7.6 C48.5 7.7 50.6 8 51.4 10.1 C51.8 13.8 51.7 19.4 51.5 25.2 Z" />
        <path d="M41.3 38.6 C41.1 44.8 41.4 50.5 41.9 53.9 C42.3 55.7 44.1 56.4 46.4 56.4 C48.6 56.3 50.7 55.8 51.4 53.7 C51.8 49.8 51.6 44.1 51.4 38.7 Z" />
      </g>
      <path
        className={busStroke}
        d="M5 32.3 C10 31.8 12.5 32.1 13.5 32 M22.5 32 C30 31.6 35.5 32.4 41.5 31.9 M50.5 32 C54 31.8 56.5 32.2 59.5 32 M54.5 27.2 L59.8 32 L54.6 36.8"
        strokeWidth="4.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="18" cy="32" r="4.6" className={cn('fill-side', busStroke)} strokeWidth="3.2" />
      <circle cx="18" cy="32" r="1.5" className={busFill} />
      <circle cx="46.2" cy="32" r="4.6" className={cn('fill-side', busStroke)} strokeWidth="3.2" />
      <circle cx="46.2" cy="32" r="1.5" className={busFill} />
    </svg>
  );
}
