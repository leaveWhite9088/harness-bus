import assert from 'node:assert/strict';
import test from 'node:test';
import { api } from '../src/lib/api.ts';
import {
  DEFAULT_VISIBLE_BLOCKS,
  createDebouncedTask,
  formatEndpointHint,
  groupBlocks,
  settleOrphanedTools,
  sliceVisibleBlocks,
} from '../src/lib/conversation.ts';
import { emitLive, onLive } from '../src/lib/events.ts';
import { effortOptions, modelLabel, modelName, parseSize, sizeText, slug, threadLlm, took } from '../src/lib/format.ts';
import { classifyMarkdownHref, transformMarkdownUrl } from '../src/lib/links.ts';
import { readStorage, removeStorage, writeStorage, type StorageLike } from '../src/lib/storage.ts';
import { nextToggledTheme, parseThemeMode, resolveTheme } from '../src/lib/theme.ts';
import type { Item, ModelCatalog, ThreadItem } from '../src/lib/types.ts';

test('storage helpers safely read, write, remove, and survive throwing storage backends', () => {
  const backing = new Map<string, string>();
  const mock: StorageLike = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
  };
  assert.equal(readStorage('missing', 'fallback', mock), 'fallback');
  assert.equal(writeStorage('k', 'v', mock), true);
  assert.equal(readStorage('k', '', mock), 'v');
  assert.equal(removeStorage('k', mock), true);
  assert.equal(readStorage('k', 'gone', mock), 'gone');

  const broken: StorageLike = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('SecurityError');
    },
  };
  assert.equal(readStorage('k', 'safe', broken), 'safe');
  assert.equal(writeStorage('k', 'v', broken), false);
  assert.equal(removeStorage('k', broken), false);
  assert.equal(readStorage('k', 'none', null), 'none');
});

test('groupBlocks coalesces adjacent tool calls and sliceVisibleBlocks windows long histories', () => {
  const items: Item[] = [
    { id: '1', kind: 'user', text: 'hi' },
    { id: '2', kind: 'thought', text: 'thinking' },
    { id: '3', kind: 'tool', name: 'read', detail: 'a.ts', result: false, state: 'done' },
    { id: '4', kind: 'tool', name: 'edit', detail: 'a.ts', result: false, state: 'run', startedAt: 100 },
    { id: '5', kind: 'assistant', text: 'done' },
  ];
  const grouped = groupBlocks(items);
  assert.equal(grouped.length, 4);
  assert.equal(grouped[2].kind, 'tools');
  if (grouped[2].kind === 'tools') assert.equal(grouped[2].tools.length, 2);

  const many = Array.from({ length: 150 }, (_, idx) => ({
    kind: 'say' as const,
    item: { id: String(idx), kind: 'assistant' as const, text: `msg ${idx}` },
  }));
  const sliced = sliceVisibleBlocks(many, DEFAULT_VISIBLE_BLOCKS);
  assert.equal(sliced.visible.length, 120);
  assert.equal(sliced.hiddenCount, 30);
  assert.equal(sliced.visible[0].kind === 'say' && sliced.visible[0].item.id, '30');

  const settled = settleOrphanedTools(items);
  assert.equal(settled.changed, true);
  const t4 = settled.items[3];
  assert.equal(t4.kind === 'tool' && t4.state, 'done');
  assert.equal(settleOrphanedTools(settled.items).changed, false);
});

test('createDebouncedTask coalesces burst triggers and supports cancellation', async () => {
  let runs = 0;
  const task = createDebouncedTask(() => {
    runs += 1;
  }, 30);
  task.trigger();
  task.trigger();
  task.trigger();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(runs, 1);

  task.trigger();
  task.cancel();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(runs, 1);
});

test('formatEndpointHint formats official and custom endpoints cleanly', () => {
  assert.equal(formatEndpointHint(undefined), null);
  assert.deepEqual(formatEndpointHint({ mode: 'official' }), {
    label: '官方默认端点',
    detail: null,
    isCustom: false,
  });
  const custom = formatEndpointHint({
    mode: 'custom',
    baseUrl: 'https://relay.example.test/v1',
    models: { default: 'deepseek-r1' },
  });
  assert.equal(custom?.isCustom, true);
  assert.equal(custom?.detail, 'https://relay.example.test/v1 · 默认模型 deepseek-r1');
});

test('format helpers normalize durations, sizes, model labels, and effort options', () => {
  assert.equal(took(500), '0.5 秒');
  assert.equal(took(59_600), '1 分 0 秒');
  assert.equal(took(75_000), '1 分 15 秒');
  assert.equal(took(119_600), '2 分 0 秒');
  assert.equal(parseSize('256K'), 256_000);
  assert.equal(parseSize('1.5M'), 1_500_000);
  assert.equal(sizeText(1_000_000), '1M');
  assert.equal(sizeText(200_000), '200K');
  assert.equal(slug('My Relay', ['my-relay']), 'my-relay-2');
  assert.equal(modelLabel('openai/gpt-5', 'GPT-5'), 'openai · GPT-5');

  const catalog: ModelCatalog = {
    default: 'm1',
    models: [{ value: 'm1', name: 'Model One' }],
  };
  assert.equal(modelName(catalog, 'm1'), 'Model One');
  const thread = {
    key: 'ws~t1',
    id: 't1',
    workspaceId: 'ws',
    workspaceRoot: '/repo',
    workspaceLabel: 'repo',
    topic: 't1',
    ephemeral: false,
    type: 'codex',
    dir: '.',
    cwd: '/repo',
    role: null,
    model: null,
    preferModel: null,
    sessionId: null,
    alive: false,
    busy: false,
    waiting: 0,
  } satisfies ThreadItem;
  assert.deepEqual(threadLlm(thread, catalog), { text: 'Model One', faint: true });

  const opts = effortOptions([{ value: 'high', name: '高' }], 'medium', 'custom');
  assert.deepEqual(
    opts.map((o) => o.value),
    ['', 'high', 'custom'],
  );
});

test('live event bus dispatches reconnected and thread events and unsubscribes cleanly', () => {
  const seen: string[] = [];
  const off = onLive((ev) => seen.push(ev.name));
  emitLive({ name: 'reconnected' });
  emitLive({ name: 'job.done', thread: 'ws~t1' });
  off();
  emitLive({ name: 'threads.changed' });
  assert.deepEqual(seen, ['reconnected', 'job.done']);
});

test('api helper sends X-Harness-Bus on every call and JSON content-type on POST/PUT/PATCH', async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    await api('GET', '/api/health');
    await api('POST', '/api/threads/k/start');
    await api('PATCH', '/api/threads/k', { role: 'coder' });
    await api('PUT', '/api/roles/r1', { name: 'R1' });
    await api('DELETE', '/api/threads/k');
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.equal(calls.length, 5);
  assert.deepEqual(calls[0].init?.headers, { 'X-Harness-Bus': '1' });
  assert.equal(calls[0].init?.body, undefined);

  assert.deepEqual(calls[1].init?.headers, { 'X-Harness-Bus': '1', 'Content-Type': 'application/json' });
  assert.equal(calls[1].init?.body, '{}');

  assert.deepEqual(calls[2].init?.headers, { 'X-Harness-Bus': '1', 'Content-Type': 'application/json' });
  assert.equal(calls[2].init?.body, JSON.stringify({ role: 'coder' }));

  assert.deepEqual(calls[3].init?.headers, { 'X-Harness-Bus': '1', 'Content-Type': 'application/json' });
  assert.equal(calls[3].init?.body, JSON.stringify({ name: 'R1' }));

  assert.deepEqual(calls[4].init?.headers, { 'X-Harness-Bus': '1' });
  assert.equal(calls[4].init?.body, undefined);
});

test('theme helpers parse saved mode, resolve system preference, and flip immediately on toggle', () => {
  assert.equal(parseThemeMode(undefined), 'system');
  assert.equal(parseThemeMode('invalid-value'), 'system');
  assert.equal(parseThemeMode('dark'), 'dark');
  assert.equal(parseThemeMode('light'), 'light');

  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');

  assert.equal(nextToggledTheme('system', false), 'dark');
  assert.equal(nextToggledTheme('system', true), 'light');
  assert.equal(nextToggledTheme('light', false), 'dark');
  assert.equal(nextToggledTheme('dark', true), 'light');
});

test('markdown link helpers separate external URLs, normalize local file refs, and block XSS schemes', () => {
  assert.deepEqual(classifyMarkdownHref('https://example.com/docs'), { kind: 'external', href: 'https://example.com/docs' });
  assert.deepEqual(classifyMarkdownHref('mailto:a@b.test'), { kind: 'external', href: 'mailto:a@b.test' });
  assert.deepEqual(classifyMarkdownHref('#section-1'), { kind: 'anchor', href: '#section-1' });
  assert.deepEqual(classifyMarkdownHref('packages/web/src/App.tsx#L12'), { kind: 'file', path: 'packages/web/src/App.tsx#L12' });
  assert.deepEqual(classifyMarkdownHref('file:///e:/Project/app.ts#L10-L20'), { kind: 'file', path: 'e:/Project/app.ts#L10-L20' });
  assert.deepEqual(classifyMarkdownHref('file:///Users/dev/my%20file.md'), { kind: 'file', path: '/Users/dev/my file.md' });
  assert.deepEqual(classifyMarkdownHref('E:\\repo\\README.md'), { kind: 'file', path: 'E:\\repo\\README.md' });
  assert.deepEqual(classifyMarkdownHref('javascript:alert(1)'), { kind: 'blocked' });
  assert.deepEqual(classifyMarkdownHref('data:text/html,<h1>x</h1>'), { kind: 'blocked' });
  assert.equal(transformMarkdownUrl('javascript:alert(1)'), '');
  assert.equal(transformMarkdownUrl('file:///e:/a.ts'), 'file:///e:/a.ts');
});
