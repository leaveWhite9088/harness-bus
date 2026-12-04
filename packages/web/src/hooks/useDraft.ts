import { useCallback, useEffect, useState } from 'react';
import { readStorage, removeStorage, writeStorage } from '@/lib/storage';

export function useDraft<T extends Record<string, string>>(key: string, saved: T, secret: (keyof T)[] = []) {
  const savedSig = JSON.stringify(saved);
  const read = useCallback((): T => {
    try {
      return { ...saved, ...(JSON.parse(readStorage(key, '{}')) as Partial<T>) };
    } catch {
      return saved;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, savedSig]);

  const [values, setValues] = useState<T>(read);
  useEffect(() => setValues(read()), [read]);

  const differs = (a: string | undefined, b: string | undefined) => (a ?? '').trim() !== (b ?? '').trim();
  const dirty = (Object.keys(saved) as (keyof T)[]).some((k) => differs(values[k], saved[k]));

  const set = (patch: Partial<T>) =>
    setValues((v) => {
      const next = { ...v, ...patch };
      const keep = Object.fromEntries((Object.keys(saved) as (keyof T)[]).filter((k) => !secret.includes(k) && differs(next[k], saved[k])).map((k) => [k, next[k]]));
      if (Object.keys(keep).length) writeStorage(key, JSON.stringify(keep));
      else removeStorage(key);
      return next;
    });

  const undo = () => {
    removeStorage(key);
    setValues(saved);
  };
  const clear = () => {
    removeStorage(key);
  };

  return { values, set, dirty, undo, clear };
}
