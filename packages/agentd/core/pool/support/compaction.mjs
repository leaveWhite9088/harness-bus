import { driverTypes, getDriver } from '@harness-bus/drivers';
import { saved } from './store.mjs';

export const COMPACT_PROMPT = Object.fromEntries(driverTypes.map((t) => [t, getDriver(t).capabilities.compact]).filter(([, c]) => c));
export const canCompact = (type) => Boolean(COMPACT_PROMPT[type]);
export const isCompactCommand = (type, text) => Boolean(COMPACT_PROMPT[type] && String(text ?? '').trim() === COMPACT_PROMPT[type]);

export function contextOf(a) {
  const now = a.sessionId ?? a.preferSession;
  const live = a.child && a.lastUsage?.percent != null && (!a.lastUsage.sessionId || a.lastUsage.sessionId === now) ? a.lastUsage : null;
  const c = live ?? saved(a.name, now)?.context ?? null;
  if (!c || c.percent == null) return null;
  const configuredSize = a.configuredContextSize?.() ?? null;
  const size = configuredSize ?? c.size ?? null;
  const percent = c.used != null && size ? +((c.used / size) * 100).toFixed(1) : c.percent;
  return { used: c.used, size, percent };
}
