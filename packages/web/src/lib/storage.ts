export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function readStorage(key: string, fallback = '', storage: StorageLike | null = defaultStorage()): string {
  if (!storage) return fallback;
  try {
    return storage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export function writeStorage(key: string, value: string, storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeStorage(key: string, storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export const WS_EXPANDED_KEY = 'wsExpanded';

function sanitizeBooleanMap(input: unknown): Record<string, boolean> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, boolean> = {};
  for (const [id, val] of Object.entries(input)) {
    if (id && id !== '__proto__' && typeof val === 'boolean') out[id] = val;
  }
  return out;
}

export function readWorkspaceExpanded(storage?: StorageLike | null): Record<string, boolean> {
  const raw = readStorage(WS_EXPANDED_KEY, '', storage);
  if (!raw) return {};
  try {
    return sanitizeBooleanMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeWorkspaceExpanded(saved: Record<string, boolean>, storage?: StorageLike | null): boolean {
  return writeStorage(WS_EXPANDED_KEY, JSON.stringify(sanitizeBooleanMap(saved)), storage);
}
