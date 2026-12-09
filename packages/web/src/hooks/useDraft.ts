import { useMemo, useState } from 'react';
import { readStorage, removeStorage, writeStorage } from '@/lib/storage';

function readDraft<T extends Record<string, string>>(key: string, saved: T): T {
  try {
    return { ...saved, ...(JSON.parse(readStorage(key, '{}')) as Partial<T>) };
  } catch {
    return saved;
  }
}

export function useDraft<T extends Record<string, string>>(key: string, saved: T, secret: (keyof T)[] = []) {
  const savedSig = JSON.stringify(saved);
  const scope = `${key}\0${savedSig}`;
  const baseValues = useMemo(() => readDraft(key, JSON.parse(savedSig) as T), [key, savedSig]);
  const [edited, setEdited] = useState<{ scope: string; values: T } | null>(null);
  const values = edited?.scope === scope ? edited.values : baseValues;

  const differs = (a: string | undefined, b: string | undefined) => (a ?? '').trim() !== (b ?? '').trim();
  const dirty = (Object.keys(saved) as (keyof T)[]).some((k) => differs(values[k], saved[k]));

  const set = (patch: Partial<T>) => {
    const next = { ...values, ...patch };
    const keep = Object.fromEntries(
      (Object.keys(saved) as (keyof T)[])
        .filter((k) => !secret.includes(k) && differs(next[k], saved[k]))
        .map((k) => [k, next[k]]),
    );
    if (Object.keys(keep).length) writeStorage(key, JSON.stringify(keep));
    else removeStorage(key);
    setEdited({ scope, values: next });
  };

  const undo = () => {
    removeStorage(key);
    setEdited({ scope, values: saved });
  };
  const clear = () => {
    removeStorage(key);
    setEdited({ scope, values: saved });
  };

  return { values, set, dirty, undo, clear };
}
