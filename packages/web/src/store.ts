import { create } from 'zustand';
import { readStorage, writeStorage } from '@/lib/storage';
import type { UpstreamRetryInfo } from '@/lib/types';

export interface Activity {
  startedAt: number;
  upstreamRetry?: UpstreamRetryInfo | null;
}

export interface Widths {
  side: number;
  settings: number;
}

export const DEFAULT_WIDTHS: Widths = { side: 272, settings: 340 };
export const WIDTH_LIMITS: Record<keyof Widths, [number, number]> = { side: [200, 440], settings: [280, 620] };

function loadWidths(): Widths {
  try {
    const saved = JSON.parse(readStorage('widths', '{}')) as Partial<Widths>;
    const w = { ...DEFAULT_WIDTHS };
    for (const k of Object.keys(w) as (keyof Widths)[]) {
      const v = Number(saved[k]);
      if (Number.isFinite(v) && v >= WIDTH_LIMITS[k][0] && v <= WIDTH_LIMITS[k][1]) w[k] = v;
    }
    return w;
  } catch {
    return { ...DEFAULT_WIDTHS };
  }
}

interface UiState {
  widths: Widths;
  setWidth: (k: keyof Widths, v: number | null) => void;
  activity: Record<string, Activity>;
  setActivity: (key: string, a: Activity | null) => void;
  sel: string;
  drawer: boolean;
  conn: 'connecting' | 'on' | 'off';
  conversationVersion: number;
  creatingSession: Record<string, boolean>;
  setCreatingSession: (key: string, busy: boolean) => void;
  select: (key: string) => void;
  setDrawer: (open: boolean) => void;
  setConn: (c: UiState['conn']) => void;
  reloadConversation: () => void;
}

export const useUi = create<UiState>((set) => ({
  widths: loadWidths(),
  setWidth: (k, v) =>
    set((s) => {
      const widths = { ...s.widths, [k]: v ?? DEFAULT_WIDTHS[k] };
      writeStorage('widths', JSON.stringify(widths));
      return { widths };
    }),
  activity: {},
  setActivity: (key, a) =>
    set((s) => {
      const next = { ...s.activity };
      if (a) next[key] = a;
      else delete next[key];
      return { activity: next };
    }),
  sel: readStorage('selectedThread', ''),
  drawer: false,
  conn: 'connecting',
  conversationVersion: 0,
  creatingSession: {},
  setCreatingSession: (key, busy) =>
    set((s) => {
      const creatingSession = { ...s.creatingSession };
      if (busy) creatingSession[key] = true;
      else delete creatingSession[key];
      return { creatingSession };
    }),
  select: (key) => {
    writeStorage('selectedThread', key);
    set({ sel: key });
  },
  setDrawer: (open) => set({ drawer: open }),
  setConn: (conn) => set({ conn }),
  reloadConversation: () => set((s) => ({ conversationVersion: s.conversationVersion + 1 })),
}));
