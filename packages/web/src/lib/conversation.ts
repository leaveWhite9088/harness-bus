import type { EndpointInfo, Item } from './types';

export type Block =
  | { kind: 'say'; item: Extract<Item, { kind: 'user' | 'assistant' | 'error' }> }
  | { kind: 'thought'; item: Extract<Item, { kind: 'thought' }> }
  | { kind: 'tools'; id: string; tools: Extract<Item, { kind: 'tool' }>[] };

export const DEFAULT_VISIBLE_BLOCKS = 120;

export function groupBlocks(items: Item[]): Block[] {
  const out: Block[] = [];
  for (const item of items) {
    if (item.kind === 'thought') out.push({ kind: 'thought', item });
    else if (item.kind !== 'tool') out.push({ kind: 'say', item });
    else {
      const last = out.at(-1);
      if (last?.kind === 'tools') last.tools.push(item);
      else out.push({ kind: 'tools', id: item.id, tools: [item] });
    }
  }
  return out;
}

export function sliceVisibleBlocks(list: Block[], visibleCount: number): { visible: Block[]; hiddenCount: number } {
  const cap = Math.max(1, Math.floor(visibleCount));
  if (list.length <= cap) return { visible: list, hiddenCount: 0 };
  const hiddenCount = list.length - cap;
  return { visible: list.slice(hiddenCount), hiddenCount };
}

export function settleOrphanedTools(items: Item[]): { items: Item[]; changed: boolean } {
  let changed = false;
  const next = items.map((it) => {
    if (it.kind === 'tool' && it.state === 'run') {
      changed = true;
      return { ...it, state: 'done' as const, endedAt: it.endedAt ?? it.startedAt };
    }
    return it;
  });
  return { items: changed ? next : items, changed };
}

export function createDebouncedTask(fn: () => void, delayMs: number): { trigger: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    trigger() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, delayMs);
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export function formatEndpointHint(endpoint: EndpointInfo | null | undefined): { label: string; detail: string | null; isCustom: boolean } | null {
  if (!endpoint) return null;
  if (endpoint.mode === 'custom') {
    const mapped = endpoint.models?.default;
    const parts = [endpoint.baseUrl, mapped ? `默认模型 ${mapped}` : null].filter(Boolean);
    return {
      label: '本机自定义中转',
      detail: parts.length ? parts.join(' · ') : '已启用本机自定义端点',
      isCustom: true,
    };
  }
  return {
    label: '官方默认端点',
    detail: null,
    isCustom: false,
  };
}
