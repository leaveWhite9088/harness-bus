import assert from 'node:assert/strict';
import test from 'node:test';
import { api, cancelThreadJob } from '../src/lib/api.ts';
import {
  DEFAULT_VISIBLE_BLOCKS,
  applyTranscriptEntries,
  createDebouncedTask,
  createSingleFlightDrain,
  dropTransientErrors,
  formatEndpointHint,
  groupBlocks,
  reconcileJobDone,
  settleOrphanedTools,
  sliceVisibleBlocks,
  type TranscriptState,
} from '../src/lib/conversation.ts';
import { LIVE_NAMES, emitLive, onLive } from '../src/lib/events.ts';
import {
  buildDailyTrendChart,
  buildMonotoneAreaPath,
  buildMonotoneLinePath,
  mergeStatsWorkspaceOptions,
  niceChartScale,
  shouldShowDailyLabel,
} from '../src/lib/chart.ts';
import {
  buildSelectedModelLimits,
  cliOption,
  compactNumber,
  effortOptions,
  formatFileBytes,
  formatModelWithEffort,
  formatPercent,
  middleEllipsis,
  modelLabel,
  modelName,
  parseModelIds,
  parseSize,
  shortAgo,
  sizeText,
  slug,
  splitMiddleText,
  threadDisplayName,
  threadEffort,
  threadHasCustomTitle,
  threadIdLabel,
  threadLlm,
  took,
  validateModelContext,
  validateModelMaxOutput,
} from '../src/lib/format.ts';
import {
  filterWorkspaceGroups,
  isFinishedEphemeral,
  resolveWorkspaceExpandedMap,
} from '../src/lib/sidebar-tree.ts';
import {
  comparisonPeers,
  formatIsolationBadge,
  sameRoom,
} from '../src/lib/worktree-ui.ts';
import { classifyMarkdownHref, transformMarkdownUrl } from '../src/lib/links.ts';
import { WS_EXPANDED_KEY, readStorage, readWorkspaceExpanded, removeStorage, writeStorage, writeWorkspaceExpanded, type StorageLike } from '../src/lib/storage.ts';
import { nextToggledTheme, parseThemeMode, resolveTheme, type ThemeMode } from '../src/lib/theme.ts';
import type { Item, ModelCatalog, ThreadItem } from '../src/lib/types.ts';

test('worktree comparison only offers other live rooms from the same project and repository', () => {
  const room = (key: string, changes = {}) => ({
    key, workspaceId: 'project',
    isolation: { mode: 'worktree', state: 'pending_review', repoRoot: '/repo', baseCommit: key, createdAt: 'first', ...changes },
  } as ThreadItem);
  const current = room('a');
  const other = room('b');
  const conflict = room('c', { state: 'conflicted' });
  const peers = comparisonPeers(current, [
    current, other, conflict, room('d', { repoRoot: '/repo/child' }), room('e', { baseCommit: null }),
    room('f', { state: 'removed' }), { ...room('g'), workspaceId: 'unrelated' }, { ...room('h'), isolation: null },
  ]);
  assert.deepEqual(peers, [other, conflict]);
  assert.deepEqual(comparisonPeers({ ...current, isolation: null }, [other]), []);
  assert.equal(sameRoom(other, { ...other, busy: true }), true);
  assert.equal(sameRoom(other, room('b', { createdAt: 'rebuilt' })), false);
  assert.equal(sameRoom(other, room('b', { baseCommit: 'changed' })), false);
  assert.equal(sameRoom(other, room('b', { state: 'removed' })), false);
  assert.equal(sameRoom(other, room('a', { baseCommit: 'b' })), false);
  assert.equal(sameRoom(other, undefined), false);
});

test('comparisonPeers prioritizes same-race peers by overlapping files, shared parent dirs, and session dir', () => {
  const diff = (files: Array<string | { path: string; oldPath?: string }>) => ({
    hasChanges: files.length > 0,
    changedFiles: files.length,
    addedLines: files.length,
    deletedLines: 0,
    hasUntracked: false,
    dependencyManifests: [],
    files: files.map((f) => (typeof f === 'string' ? { status: 'M', path: f } : { status: 'R', ...f })),
  });
  const room = (key: string, dir: string, files: Array<string | { path: string; oldPath?: string }> = []) => ({
    key,
    workspaceId: 'project',
    dir,
    isolation: {
      mode: 'worktree',
      state: 'pending_review',
      repoRoot: '/repo',
      baseCommit: key,
      createdAt: 'first',
      lastDiff: files.length ? diff(files) : null,
    },
  } as ThreadItem);

  const authA = room('auth-a', '.', ['src/auth/session.js', 'src/auth/token.js', 'package.json']);
  const authB = room('auth-b', '.', ['src\\auth\\session.js', 'src/auth/token.js']);
  const authSingle = room('auth-single', '.', [{ oldPath: 'src/auth/session.js', path: 'src/auth/jwt.js' }]);
  const authSibling = room('auth-sibling', '.', ['src/auth/guard.js']);
  const payA = room('pay-a', '.', ['src/billing/invoice.js']);
  const payB = room('pay-b', '.', ['src/billing/invoice.js', 'README.md']);

  assert.deepEqual(
    comparisonPeers(authA, [payB, payA, authSibling, authSingle, authB, authA]).map((t) => t.key),
    ['auth-b', 'auth-single', 'auth-sibling', 'pay-b', 'pay-a'],
  );

  const payPeers = comparisonPeers(payA, [payB, payA, authB, authA]).map((t) => t.key);
  assert.deepEqual(payPeers, ['pay-b', 'auth-b', 'auth-a']);

  const scopedCurrent = room('scoped-auth-1', 'packages/auth');
  const scopedPay = room('scoped-pay-1', 'packages/billing');
  const scopedAuthPeer = room('scoped-auth-2', './packages/auth/');
  const rootUnrelated = room('root-other', '.');
  assert.deepEqual(
    comparisonPeers(scopedCurrent, [scopedPay, rootUnrelated, scopedAuthPeer, scopedCurrent]).map((t) => t.key),
    ['scoped-auth-2', 'scoped-pay-1', 'root-other'],
  );
});

test('storage helpers safely read, write, remove, and survive throwing storage backends', () => {
  const backing = new Map<string, string>();
  const mock: StorageLike = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => { backing.set(k, v); },
    removeItem: (k) => { backing.delete(k); },
  };
  assert.equal(readStorage('missing', 'fallback', mock), 'fallback');
  assert.equal(writeStorage('k', 'v', mock), true);
  assert.equal(readStorage('k', '', mock), 'v');
  assert.equal(removeStorage('k', mock), true);
  assert.equal(readStorage('k', 'gone', mock), 'gone');

  const broken: StorageLike = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('QuotaExceededError'); },
    removeItem: () => { throw new Error('SecurityError'); },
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

  const many = Array.from({ length: 150 }, (_, idx) => ({ kind: 'say' as const, item: { id: String(idx), kind: 'assistant' as const, text: `msg ${idx}` } }));
  const sliced = sliceVisibleBlocks(many, DEFAULT_VISIBLE_BLOCKS);
  assert.equal(sliced.visible.length, 120);
  assert.equal(sliced.hiddenCount, 30);
  assert.equal(sliced.visible[0].kind === 'say' && sliced.visible[0].item.id, '30');

  const settled = settleOrphanedTools(items);
  assert.equal(settled.changed, true);
  assert.equal(settled.items[3].kind === 'tool' && settled.items[3].state, 'done');
  assert.equal(settled.items[3].kind === 'tool' && settled.items[3].result, true);
  assert.equal(settleOrphanedTools(settled.items).changed, false);
});

test('createDebouncedTask coalesces burst triggers and supports cancellation', async () => {
  let runs = 0;
  const task = createDebouncedTask(() => { runs += 1; }, 30);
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
  assert.deepEqual(formatEndpointHint({ mode: 'official' }), { label: '官方默认端点', detail: null, isCustom: false });
  const custom = formatEndpointHint({ mode: 'custom', baseUrl: 'https://relay.example.test/v1', models: { default: 'deepseek-r1' } });
  assert.equal(custom?.isCustom, true);
  assert.equal(custom?.detail, 'https://relay.example.test/v1 · 默认模型 deepseek-r1');
});

test('service choices retain Core identity and state without a model or effort query target', () => {
  for (const [state, label] of [['unconfigured', '未配置'], ['offline', '离线'], ['online', '在线']] as const) {
    const serviceStatus = { state, detail: 'identity check', version: state === 'online' ? '1.2.3' : undefined };
    const cli = { type: 'local', label: 'OmicOS', service: true, serviceStatus, installed: state !== 'unconfigured', authHint: null };
    const choice = cliOption('local', [cli]);
    assert.equal(choice.value, 'local');
    assert.equal(choice.label, `OmicOS Core · 只读 · ${label}`);
    assert.equal(choice.modelType, undefined);
    assert.deepEqual(choice.service, { ...serviceStatus, state: label });
    assert.equal(cliOption('local', [{ ...cli, service: false }]).modelType, 'local');
  }
  const configured = { type: 'local', label: 'OmicOS', service: true, installed: true, authHint: null };
  assert.equal(cliOption('local', [configured]).service?.state, '已配置，未探测');
  assert.equal(cliOption('codex').modelType, 'codex');
});

test('format helpers normalize durations, sizes, model labels, and effort options', () => {
  for (const [ms, expected] of [[500, '0.5 秒'], [59_600, '1 分 0 秒'], [75_000, '1 分 15 秒'], [119_600, '2 分 0 秒']] as const) assert.equal(took(ms), expected);
  assert.equal(parseSize('256K'), 256_000);
  assert.equal(parseSize('1.5M'), 1_500_000);
  assert.equal(parseSize('256'), 256);
  assert.equal(parseSize('64K'), 64_000);
  assert.equal(parseSize('65536'), 65_536);
  assert.equal(sizeText(1_000_000), '1M');
  assert.equal(sizeText(200_000), '200K');
  assert.equal(sizeText(64_000), '64K');
  assert.equal(sizeText(65_536), '65536');
  assert.equal(sizeText(256), '256');
  assert.equal(compactNumber(0), '0');
  assert.equal(compactNumber(850), '850');
  assert.equal(compactNumber(1_250), '1.3K');
  assert.equal(compactNumber(1_500_000), '1.50M');
  assert.equal(formatPercent(0.952), '95.2%');
  assert.equal(formatPercent(null), '0.0%');
  assert.equal(slug('My Relay', ['my-relay']), 'my-relay-2');
  assert.equal(modelLabel('openai/gpt-5', 'GPT-5'), 'openai · GPT-5');

  const catalog: ModelCatalog = { default: 'm1', models: [{ value: 'm1', name: 'Model One' }] };
  assert.equal(modelName(catalog, 'm1'), 'Model One');
  const thread = {
    key: 'ws~t1', id: 't1', workspaceId: 'ws', workspaceRoot: '/repo', workspaceLabel: 'repo', topic: 't1', ephemeral: false,
    type: 'codex', dir: '.', cwd: '/repo', role: null, model: null, preferModel: null, sessionId: null, alive: false, busy: false, waiting: 0,
  } satisfies ThreadItem;
  assert.deepEqual(threadLlm(thread, catalog), { text: 'Model One', faint: true });
  assert.deepEqual(effortOptions([{ value: 'high', name: '高' }], 'medium', 'custom').map((o) => o.value), ['', 'high', 'custom']);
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
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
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

  const baseH = { 'X-Harness-Bus': '1' };
  const jsonH = { 'X-Harness-Bus': '1', 'Content-Type': 'application/json' };
  const expected: Array<[Record<string, string>, string | undefined]> = [
    [baseH, undefined],
    [jsonH, '{}'],
    [jsonH, JSON.stringify({ role: 'coder' })],
    [jsonH, JSON.stringify({ name: 'R1' })],
    [baseH, undefined],
  ];
  assert.equal(calls.length, expected.length);
  expected.forEach(([headers, body], i) => {
    assert.deepEqual(calls[i].init?.headers, headers);
    assert.equal(calls[i].init?.body, body);
  });

  const origFetch2 = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: 'blocked', code: 'WORKTREE_UNABSORBED' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  try {
    let caught: (Error & { code?: string }) | null = null;
    try {
      await api('DELETE', '/api/threads/k');
    } catch (e) {
      caught = e as Error & { code?: string };
    }
    assert.equal(caught?.message, 'blocked');
    assert.equal(caught?.code, 'WORKTREE_UNABSORBED');
  } finally {
    globalThis.fetch = origFetch2;
  }
});

test('cancelThreadJob targets the displayed job and reports a stale target without cancelling its successor', async (t) => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push([url, init.method, body]);
    return Response.json(body.jobId === 'a' ? { cancelled: false, reason: '原任务已结束' } : { cancelled: true });
  });
  await assert.rejects(cancelThreadJob('ws/a', ' '), /任务编号/);
  await assert.rejects(cancelThreadJob('ws/a', 'a'), /原任务已结束/);
  assert.deepEqual(calls, [['/api/threads/ws%2Fa/cancel', 'POST', { jobId: 'a' }]]);
  await cancelThreadJob('ws/a', 'b');
  assert.equal(calls.length, 2);
});

test('theme helpers parse saved mode, resolve system preference, and flip immediately on toggle', () => {
  for (const [raw, want] of [[undefined, 'system'], ['invalid-value', 'system'], ['dark', 'dark'], ['light', 'light']] as const) assert.equal(parseThemeMode(raw), want);
  for (const [mode, dark, res, next] of [
    ['system', false, 'light', 'dark'],
    ['system', true, 'dark', 'light'],
    ['light', true, 'light', 'dark'],
    ['dark', false, 'dark', 'light'],
  ] as Array<[ThemeMode, boolean, string, string]>) {
    assert.equal(resolveTheme(mode, dark), res);
    assert.equal(nextToggledTheme(mode, dark), next);
  }
  assert.equal(nextToggledTheme('light', false), 'dark');
  assert.equal(nextToggledTheme('dark', true), 'light');
});

test('markdown link helpers separate external URLs, normalize local file refs, and block XSS schemes', () => {
  const cases: Array<[string, ReturnType<typeof classifyMarkdownHref>]> = [
    ['https://example.com/docs', { kind: 'external', href: 'https://example.com/docs' }],
    ['mailto:a@b.test', { kind: 'external', href: 'mailto:a@b.test' }],
    ['#section-1', { kind: 'anchor', href: '#section-1' }],
    ['packages/web/src/App.tsx#L12', { kind: 'file', path: 'packages/web/src/App.tsx#L12' }],
    ['file:///e:/Project/app.ts#L10-L20', { kind: 'file', path: 'e:/Project/app.ts#L10-L20' }],
    ['file:///Users/dev/my%20file.md', { kind: 'file', path: '/Users/dev/my file.md' }],
    ['E:\\repo\\README.md', { kind: 'file', path: 'E:\\repo\\README.md' }],
    ['javascript:alert(1)', { kind: 'blocked' }],
    ['data:text/html,<h1>x</h1>', { kind: 'blocked' }],
  ];
  for (const [href, want] of cases) assert.deepEqual(classifyMarkdownHref(href), want);
  assert.equal(transformMarkdownUrl('javascript:alert(1)'), '');
  assert.equal(transformMarkdownUrl('file:///e:/a.ts'), 'file:///e:/a.ts');
});

test('formatIsolationBadge formats all worktree isolation states, ports, and diff summaries cleanly', () => {
  assert.equal(formatIsolationBadge(null), null);
  assert.equal(formatIsolationBadge(undefined), null);

  const active = formatIsolationBadge({
    mode: 'worktree',
    state: 'active',
    repoRoot: '/repo',
    slotPath: '/data/worktrees/t1',
    baseCommit: 'abc123',
    baseRef: null,
    ports: { start: 19100, end: 19109 },
    linkedDirs: ['node_modules'],
  });
  assert.equal(active?.tone, 'accent');
  assert.equal(active?.shortLabel, '隔离');
  assert.equal(active?.label, '隔离 · 施工中');
  assert.equal(active?.portText, ':19100-19109');
  assert.equal(active?.hasActiveRoom, true);
  assert.equal(active?.title.includes('共享链接 1 项'), true);

  const pendingDirty = formatIsolationBadge({
    mode: 'worktree',
    state: 'pending_review',
    repoRoot: '/repo',
    slotPath: '/data/worktrees/t1',
    baseCommit: 'abc123',
    baseRef: null,
    lastDiff: { hasChanges: true, changedFiles: 3, addedLines: 42, deletedLines: 7, hasUntracked: true, dependencyManifests: [], files: [] },
  });
  assert.equal(pendingDirty?.tone, 'warn');
  assert.equal(pendingDirty?.shortLabel, '待收编');
  assert.equal(pendingDirty?.diffText, '3 文件 (+42/-7)');
  assert.equal(pendingDirty?.hasActiveRoom, true);

  const pendingClean = formatIsolationBadge({
    mode: 'worktree',
    state: 'pending_review',
    repoRoot: '/repo',
    slotPath: '/data/worktrees/t1',
    baseCommit: 'abc123',
    baseRef: null,
    lastDiff: { hasChanges: false, changedFiles: 0, addedLines: 0, deletedLines: 0, hasUntracked: false, dependencyManifests: [], files: [] },
  });
  assert.equal(pendingClean?.tone, 'muted');
  assert.equal(pendingClean?.shortLabel, '隔离');
  assert.equal(pendingClean?.label, '隔离 · 待验收');
  assert.equal(pendingClean?.diffText, '无净改动');
  assert.equal(pendingClean?.hasActiveRoom, true);

  const conflicted = formatIsolationBadge({
    mode: 'worktree',
    state: 'conflicted',
    repoRoot: '/repo',
    slotPath: '/data/worktrees/t1',
    baseCommit: 'abc123',
    baseRef: null,
    conflicts: ['src/a.ts', 'src/b.ts'],
  });
  assert.equal(conflicted?.tone, 'danger');
  assert.equal(conflicted?.shortLabel, '冲突');
  assert.equal(conflicted?.label, '隔离 · 冲突 (2)');
  assert.equal(conflicted?.hasActiveRoom, true);

  const conflictedNoList = formatIsolationBadge({
    mode: 'worktree',
    state: 'conflicted',
    repoRoot: '/repo',
    slotPath: '/data/worktrees/t1',
    baseCommit: 'abc123',
    baseRef: null,
    conflicts: [],
  });
  assert.equal(conflictedNoList?.label, '隔离 · 冲突');

  const futureState = formatIsolationBadge({
    mode: 'worktree',
    state: 'unknown_future_state',
    repoRoot: '/repo',
    slotPath: '/data/worktrees/t1',
    baseCommit: 'abc123',
    baseRef: null,
  });
  assert.equal(futureState?.hasActiveRoom, true);
  assert.equal(futureState?.label, '隔离 · 运行中');

  const removed = formatIsolationBadge({
    mode: 'worktree',
    state: 'removed',
    repoRoot: '/repo',
    slotPath: '/data/worktrees/t1',
    baseCommit: null,
    baseRef: null,
  });
  assert.equal(removed?.tone, 'muted');
  assert.equal(removed?.label, '隔离 · 已拆待重铺');
  assert.equal(removed?.hasActiveRoom, false);

  assert.equal(formatFileBytes(512), '512 B');
  assert.equal(formatFileBytes(2048), '2 KiB');
  assert.equal(formatFileBytes(5 * 1024 * 1024 + 512 * 1024), '5.5 MiB');

  const pendingLargeOnly = formatIsolationBadge({
    mode: 'worktree',
    state: 'pending_review',
    repoRoot: '/repo',
    slotPath: '/data/worktrees/t1',
    baseCommit: 'abc123',
    baseRef: null,
    lastDiff: {
      hasChanges: false,
      changedFiles: 0,
      addedLines: 0,
      deletedLines: 0,
      hasUntracked: false,
      dependencyManifests: [],
      files: [],
      skippedLargeFiles: [{ path: 'artifacts/weights.bin', bytes: 6 * 1024 * 1024 }],
    },
  });
  assert.equal(pendingLargeOnly?.tone, 'warn');
  assert.equal(pendingLargeOnly?.shortLabel, '大文件');
  assert.equal(pendingLargeOnly?.label, '隔离 · 含大文件 (1)');
  assert.equal(pendingLargeOnly?.diffText, '1 个大文件未入快照');

  const pendingHybrid = formatIsolationBadge({
    mode: 'worktree',
    state: 'pending_review',
    repoRoot: '/repo',
    slotPath: '/data/worktrees/t1',
    baseCommit: 'abc123',
    baseRef: null,
    lastDiff: {
      hasChanges: true,
      changedFiles: 2,
      addedLines: 10,
      deletedLines: 3,
      hasUntracked: false,
      dependencyManifests: [],
      files: [],
      skippedLargeFiles: [{ path: 'artifacts/weights.bin', bytes: 6 * 1024 * 1024 }],
    },
  });
  assert.equal(pendingHybrid?.tone, 'warn');
  assert.equal(pendingHybrid?.shortLabel, '待收编');
  assert.equal(pendingHybrid?.label, '隔离 · 待收编 (2 文件 + 1 大文件)');
  assert.equal(pendingHybrid?.diffText, '2 文件 (+10/-3) · 含 1 大文件');
});

test('splitMiddleText and middleEllipsis preserve both ends of long ASCII, CJK, and emoji labels', () => {
  assert.equal(splitMiddleText('short'), null);
  assert.equal(splitMiddleText('backend-export'), null);
  assert.equal(splitMiddleText('deepseek-flash'), null);

  const bench = 'bench-silicon-rider-ds-v41f-1214-max-1214-1945';
  const split = splitMiddleText(bench);
  assert.deepEqual(split, ['bench-silicon-rider-ds-v41f-1214-max-', '1214-1945']);
  assert.equal(split![0] + split![1], bench);

  const cjk = '核心支付结算链路重构验证会话记录';
  const cjkSplit = splitMiddleText(cjk);
  assert.ok(cjkSplit);
  assert.equal(cjkSplit[0] + cjkSplit[1], cjk);
  assert.equal(cjkSplit[1], '会话记录');

  const emoji = 'release-candidate-🚀🔥🎯-2026-1214';
  const emojiSplit = splitMiddleText(emoji);
  assert.ok(emojiSplit);
  assert.equal(emojiSplit[0] + emojiSplit[1], emoji);

  assert.equal(middleEllipsis('backend-export', 30), 'backend-export');
  const ellipsized = middleEllipsis(bench, 26);
  assert.equal(ellipsized.startsWith('bench-silicon'), true);
  assert.equal(ellipsized.endsWith('1214-1945'), true);
  assert.equal(ellipsized.includes('…'), true);
  assert.equal(ellipsized.length <= 26, true);

  const cjkEllipsized = middleEllipsis(cjk, 24);
  assert.equal(cjkEllipsized.startsWith('核心支付'), true);
  assert.equal(cjkEllipsized.endsWith('会话记录'), true);
  assert.equal(cjkEllipsized.includes('…'), true);
});

test('filterWorkspaceGroups filters active threads strictly by busy/waiting and matches provider ids', () => {
  const mk = (id: string, extra: Partial<ThreadItem> = {}): ThreadItem =>
    ({
      key: `ws~${id}`,
      id,
      workspaceId: 'ws',
      workspaceRoot: '/repo',
      workspaceLabel: 'repo',
      topic: id,
      ephemeral: false,
      type: 'codex',
      role: 'coder',
      dir: '.',
      model: 'gpt-5',
      preferModel: null,
      effort: null,
      activeEffort: null,
      busy: false,
      waiting: 0,
      alive: false,
      unstable: false,
      provider: null,
      providerDetached: null,
      isolation: null,
      lastActiveAt: '2026-12-18T00:00:00Z',
      ...extra,
    }) as ThreadItem;

  const groups = [
    {
      id: 'ws',
      root: '/repo',
      label: 'repo',
      threads: [
        mk('idle-native'),
        mk('busy-relay', { busy: true, provider: { id: 'my-relay', model: 'm1' } }),
        mk('queued-detached', { waiting: 1, providerDetached: { providerId: 'old-gw', reason: 'provider_removed', at: '2026-12-18T00:00:00Z' } }),
      ],
    },
  ];

  const activeOnly = filterWorkspaceGroups(groups, '', 'active');
  assert.deepEqual(
    activeOnly[0]?.threads.map((t) => t.id),
    ['busy-relay', 'queued-detached'],
  );

  const byProvider = filterWorkspaceGroups(groups, 'my-relay', 'all');
  assert.deepEqual(
    byProvider[0]?.threads.map((t) => t.id),
    ['busy-relay'],
  );

  const byDetachedProvider = filterWorkspaceGroups(groups, 'old-gw', 'active');
  assert.deepEqual(
    byDetachedProvider[0]?.threads.map((t) => t.id),
    ['queued-detached'],
  );

  const withEffort = [
    {
      ...groups[0],
      threads: [
        mk('eff-xhigh', { activeEffort: 'xhigh', effort: 'high' }),
        mk('eff-saved', { activeEffort: null, effort: 'low' }),
        mk('eff-default', { activeEffort: 'default', effort: null }),
      ],
    },
  ];
  assert.deepEqual(
    filterWorkspaceGroups(withEffort, 'xhigh', 'all')[0]?.threads.map((t) => t.id),
    ['eff-xhigh'],
  );
  assert.equal(threadEffort(withEffort[0].threads[0]), 'xhigh');
  assert.equal(threadEffort(withEffort[0].threads[1]), 'low');
  assert.equal(threadEffort(withEffort[0].threads[2]), null);
  assert.equal(formatModelWithEffort('gemini-4-neon', 'xhigh'), 'gemini-4-neon (xhigh)');
  assert.equal(formatModelWithEffort('gpt-5', 'medium'), 'gpt-5 (medium)');
  assert.equal(formatModelWithEffort('gpt-5', 'default'), 'gpt-5');
  assert.equal(formatModelWithEffort('', 'low'), '(low)');
});

test('splitMiddleText snaps date/timestamp and model suffixes cleanly at wide and narrow budgets', () => {
  const shortBench = 'b-sr-g4n-xhigh-1218-110143';
  assert.deepEqual(splitMiddleText(shortBench, 10, 11), ['b-sr-g4n-xhigh-', '1218-110143']);
  assert.deepEqual(splitMiddleText(shortBench, 10, 6), ['b-sr-g4n-xhigh-1218-', '110143']);

  const longJudge = 'judge-silicon-rider-3366036e48ab-g4neon-1214-2039';
  assert.deepEqual(splitMiddleText(longJudge, 10, 11), ['judge-silicon-rider-3366036e48ab-g4neon-', '1214-2039']);

  assert.deepEqual(splitMiddleText('gemini-4-neon', 10, 9), ['gemini-4-', 'neon']);
  assert.deepEqual(splitMiddleText('gemini-4-hydrogen', 10, 9), ['gemini-4-', 'hydrogen']);
});

test('isFinishedEphemeral and filterWorkspaceGroups fold finished ephemeral threads while keeping selected items and search hits visible', () => {
  const mk = (wsId: string, id: string, extra: Partial<ThreadItem> = {}): ThreadItem =>
    ({
      key: `${wsId}~${id}`,
      id,
      workspaceId: wsId,
      workspaceRoot: `/${wsId}`,
      workspaceLabel: wsId,
      topic: extra.ephemeral ? null : id,
      ephemeral: false,
      type: 'codex',
      role: 'reviewer',
      dir: '.',
      cwd: `/${wsId}`,
      model: 'gpt-5',
      preferModel: null,
      effort: null,
      activeEffort: null,
      sessionId: null,
      busy: false,
      waiting: 0,
      alive: false,
      unstable: false,
      provider: null,
      providerDetached: null,
      isolation: null,
      lastActiveAt: '2026-12-18T00:00:00Z',
      ...extra,
    }) as ThreadItem;

  const namedIdle = mk('ws1', 'auth-fix', { ephemeral: false });
  const ephFinished = mk('ws1', 'run-codex-done', { ephemeral: true, alive: true });
  const ephBusy = mk('ws1', 'run-codex-busy', { ephemeral: true, busy: true });
  const ephQueued = mk('ws1', 'run-codex-queue', { ephemeral: true, waiting: 1 });
  const ephActiveRoom = mk('ws1', 'run-codex-room', {
    ephemeral: true,
    isolation: {
      mode: 'worktree',
      state: 'pending_review',
      repoRoot: '/ws1',
      slotPath: '/data/worktrees/room',
      baseCommit: 'abc123',
      baseRef: null,
    },
  });
  const ephRemovedRoom = mk('ws1', 'run-codex-removed', {
    ephemeral: true,
    isolation: {
      mode: 'worktree',
      state: 'removed',
      repoRoot: '/ws1',
      slotPath: '/data/worktrees/removed',
      baseCommit: null,
      baseRef: null,
    },
  });
  const ephOnlyWs = mk('ws2', 'run-claude-only', { ephemeral: true, type: 'claude' });

  assert.equal(isFinishedEphemeral(namedIdle), false);
  assert.equal(isFinishedEphemeral(ephFinished), true);
  assert.equal(isFinishedEphemeral(ephBusy), false);
  assert.equal(isFinishedEphemeral(ephQueued), false);
  assert.equal(isFinishedEphemeral(ephActiveRoom), false);
  assert.equal(isFinishedEphemeral(ephRemovedRoom), true);
  assert.equal(isFinishedEphemeral(ephOnlyWs), true);

  const groups = [
    { id: 'ws1', root: '/ws1', label: 'ws1', threads: [namedIdle, ephFinished, ephBusy, ephQueued, ephActiveRoom, ephRemovedRoom] },
    { id: 'ws2', root: '/ws2', label: 'ws2', threads: [ephOnlyWs] },
  ];

  // 3-arg backward compatibility keeps everything visible in 'all' mode
  const compat = filterWorkspaceGroups(groups, '', 'all');
  assert.equal(compat, groups);

  // Default sidebar folding hides finished ephemeral threads and drops workspaces that become empty
  const folded = filterWorkspaceGroups(groups, '', 'all', { hideFinishedEphemeral: true });
  assert.deepEqual(
    folded.map((ws) => [ws.id, ws.threads.map((t) => t.id)]),
    [['ws1', ['auth-fix', 'run-codex-busy', 'run-codex-queue', 'run-codex-room']]],
  );

  // Whitespace-only query keeps finished ephemeral threads folded
  const foldedWhitespace = filterWorkspaceGroups(groups, '   ', 'all', { hideFinishedEphemeral: true });
  assert.deepEqual(
    foldedWhitespace.map((ws) => [ws.id, ws.threads.map((t) => t.id)]),
    [['ws1', ['auth-fix', 'run-codex-busy', 'run-codex-queue', 'run-codex-room']]],
  );

  // Currently selected finished ephemeral thread stays visible (along with its workspace) while others remain folded
  const keepSelected = filterWorkspaceGroups(groups, '', 'all', {
    hideFinishedEphemeral: true,
    selectedKey: ephOnlyWs.key,
  });
  assert.deepEqual(
    keepSelected.map((ws) => [ws.id, ws.threads.map((t) => t.id)]),
    [
      ['ws1', ['auth-fix', 'run-codex-busy', 'run-codex-queue', 'run-codex-room']],
      ['ws2', ['run-claude-only']],
    ],
  );

  // Typing a search query automatically searches across finished ephemeral threads even while folded
  const searchEphemeral = filterWorkspaceGroups(groups, 'run-claude-only', 'all', { hideFinishedEphemeral: true });
  assert.deepEqual(
    searchEphemeral.map((ws) => [ws.id, ws.threads.map((t) => t.id)]),
    [['ws2', ['run-claude-only']]],
  );

  // Expanding shows all threads including finished ephemeral ones
  const expanded = filterWorkspaceGroups(groups, '', 'all', { hideFinishedEphemeral: false });
  assert.equal(expanded, groups);

  // Active filter still only shows busy/waiting threads even if an idle ephemeral thread is selected
  const activeFiltered = filterWorkspaceGroups(groups, '', 'active', {
    hideFinishedEphemeral: true,
    selectedKey: ephOnlyWs.key,
  });
  assert.deepEqual(
    activeFiltered.map((ws) => [ws.id, ws.threads.map((t) => t.id)]),
    [['ws1', ['run-codex-busy', 'run-codex-queue']]],
  );
});

test('workspace expanded persistence safely handles corrupt JSON, non-boolean entries, and failing storage', () => {
  const backing = new Map<string, string>();
  const mock: StorageLike = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => { backing.set(k, v); },
    removeItem: (k) => { backing.delete(k); },
  };

  assert.deepEqual(readWorkspaceExpanded(mock), {});

  assert.equal(writeWorkspaceExpanded({ ws1: false, ws2: true }, mock), true);
  assert.equal(backing.get(WS_EXPANDED_KEY), JSON.stringify({ ws1: false, ws2: true }));
  assert.deepEqual(readWorkspaceExpanded(mock), { ws1: false, ws2: true });

  // Corrupt JSON or non-plain-object values safely fall back to {}
  for (const invalid of ['{broken', 'null', '[]', '123', '"ws1"', 'true']) {
    backing.set(WS_EXPANDED_KEY, invalid);
    assert.deepEqual(readWorkspaceExpanded(mock), {});
  }

  // Dirty entries inside an object are stripped while valid booleans survive
  backing.set(
    WS_EXPANDED_KEY,
    JSON.stringify({ ws1: true, ws2: false, ws3: 'yes', ws4: 1, ws5: null, '': true }),
  );
  assert.deepEqual(readWorkspaceExpanded(mock), { ws1: true, ws2: false });

  // Throwing or null storage never throws
  const broken: StorageLike = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('QuotaExceededError'); },
    removeItem: () => { throw new Error('SecurityError'); },
  };
  assert.deepEqual(readWorkspaceExpanded(broken), {});
  assert.equal(writeWorkspaceExpanded({ ws1: true }, broken), false);
  assert.deepEqual(readWorkspaceExpanded(null), {});
  assert.equal(writeWorkspaceExpanded({ ws1: true }, null), false);
});

test('resolveWorkspaceExpandedMap applies explicit overrides, smart defaults, first-visible fallback, and non-destructive search expansion', () => {
  const mkThread = (wsId: string, id: string, extra: Partial<ThreadItem> = {}): ThreadItem =>
    ({
      key: `${wsId}~${id}`,
      id,
      workspaceId: wsId,
      workspaceRoot: `/${wsId}`,
      workspaceLabel: wsId,
      topic: id,
      ephemeral: false,
      type: 'codex',
      dir: '.',
      cwd: `/${wsId}`,
      role: null,
      model: 'gpt-5',
      preferModel: null,
      sessionId: null,
      alive: false,
      busy: false,
      waiting: 0,
      ...extra,
    }) as ThreadItem;

  const wsIdleA = { id: 'ws-a', root: '/a', label: 'a', threads: [mkThread('ws-a', 't1')] };
  const wsIdleB = { id: 'ws-b', root: '/b', label: 'b', threads: [mkThread('ws-b', 't2')] };
  const wsIdleC = { id: 'ws-c', root: '/c', label: 'c', threads: [mkThread('ws-c', 't3')] };
  const wsBusy = { id: 'ws-busy', root: '/busy', label: 'busy', threads: [mkThread('ws-busy', 'run', { busy: true })] };
  const wsQueued = { id: 'ws-queue', root: '/queue', label: 'queue', threads: [mkThread('ws-queue', 'wait', { waiting: 2 })] };

  assert.deepEqual(resolveWorkspaceExpandedMap([]), {});

  // All idle and no selection -> only first visible workspace (index 0) defaults to expanded
  assert.deepEqual(
    resolveWorkspaceExpandedMap([wsIdleA, wsIdleB, wsIdleC], { saved: {}, selectedKey: '' }),
    { 'ws-a': true, 'ws-b': false, 'ws-c': false },
  );

  // Stale saved record for a non-visible workspace does not suppress first-visible fallback
  assert.deepEqual(
    resolveWorkspaceExpandedMap([wsIdleA, wsIdleB], { saved: { 'ws-deleted': true }, selectedKey: null }),
    { 'ws-a': true, 'ws-b': false },
  );

  // Active (busy / queued) and selected workspaces expand by default; idle index-0 stays collapsed
  assert.deepEqual(
    resolveWorkspaceExpandedMap([wsIdleA, wsBusy, wsQueued, wsIdleB, wsIdleC], {
      saved: {},
      selectedKey: 'ws-b~t2',
    }),
    { 'ws-a': false, 'ws-busy': true, 'ws-queue': true, 'ws-b': true, 'ws-c': false },
  );

  // Explicit false overrides busy, queued, selected, and index-0 fallback without popping open other idle workspaces
  assert.deepEqual(
    resolveWorkspaceExpandedMap([wsIdleA, wsBusy, wsQueued, wsIdleB], {
      saved: { 'ws-busy': false, 'ws-queue': false, 'ws-b': false },
      selectedKey: 'ws-b~t2',
    }),
    { 'ws-a': false, 'ws-busy': false, 'ws-queue': false, 'ws-b': false },
  );
  assert.deepEqual(
    resolveWorkspaceExpandedMap([wsIdleA, wsIdleB], {
      saved: { 'ws-a': false },
      selectedKey: '',
    }),
    { 'ws-a': false, 'ws-b': false },
  );

  // Explicit true keeps an idle history workspace expanded and suppresses index-0 fallback
  assert.deepEqual(
    resolveWorkspaceExpandedMap([wsIdleA, wsIdleB, wsIdleC], {
      saved: { 'ws-c': true },
      selectedKey: '',
    }),
    { 'ws-a': false, 'ws-b': false, 'ws-c': true },
  );

  // Prototype keys (e.g. toString) are never treated as saved overrides
  const wsProto = { id: 'toString', root: '/proto', label: 'proto', threads: [mkThread('toString', 't0')] };
  assert.deepEqual(
    resolveWorkspaceExpandedMap([wsProto, wsBusy], { saved: {}, selectedKey: '' }),
    { toString: false, 'ws-busy': true },
  );

  // Full lifecycle: explicit toggles persist only clicked dirs, search/filter expands transiently without polluting saved state
  const backing = new Map<string, string>();
  const mock: StorageLike = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => { backing.set(k, v); },
    removeItem: (k) => { backing.delete(k); },
  };
  const workspaces = [wsIdleA, wsBusy, wsIdleB];

  // Initial default: only ws-busy is expanded
  let saved = readWorkspaceExpanded(mock);
  let resolved = resolveWorkspaceExpandedMap(workspaces, { saved, selectedKey: '' });
  assert.deepEqual(resolved, { 'ws-a': false, 'ws-busy': true, 'ws-b': false });

  // User clicks ws-busy to collapse and ws-b to expand; ws-a remains unrecorded
  saved = { ...saved, 'ws-busy': !resolved['ws-busy'] };
  writeWorkspaceExpanded(saved, mock);
  saved = { ...saved, 'ws-b': !resolved['ws-b'] };
  writeWorkspaceExpanded(saved, mock);
  assert.deepEqual(readWorkspaceExpanded(mock), { 'ws-busy': false, 'ws-b': true });

  // Search / filter mode forces all matched workspaces open without touching saved preferences
  const savedBeforeSearch = backing.get(WS_EXPANDED_KEY);
  const frozenSaved = Object.freeze({ ...readWorkspaceExpanded(mock) });
  assert.deepEqual(
    resolveWorkspaceExpandedMap(workspaces, { saved: frozenSaved, selectedKey: '', forceExpandAll: true }),
    { 'ws-a': true, 'ws-busy': true, 'ws-b': true },
  );
  assert.equal(backing.get(WS_EXPANDED_KEY), savedBeforeSearch);

  // Clearing search / returning to 'all' immediately restores persisted preferences, while new active dirs auto-expand
  const reloaded = readWorkspaceExpanded(mock);
  assert.deepEqual(
    resolveWorkspaceExpandedMap([...workspaces, wsQueued], { saved: reloaded, selectedKey: '', forceExpandAll: false }),
    { 'ws-a': false, 'ws-busy': false, 'ws-b': true, 'ws-queue': true },
  );
});

test('niceChartScale produces clean integer ceilings and evenly spaced ticks across magnitudes', () => {
  for (const invalid of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(niceChartScale(invalid), { max: 2, step: 1, ticks: [2, 1, 0] });
  }

  const cases: Array<[number, number[]]> = [
    [1, [2, 1, 0]],
    [2, [2, 1, 0]],
    [3, [4, 2, 0]],
    [4, [4, 2, 0]],
    [5, [6, 3, 0]],
    [7, [8, 4, 0]],
    [9, [10, 5, 0]],
    [11, [12, 6, 0]],
    [13, [16, 8, 0]],
    [17, [20, 10, 0]],
    [23, [30, 15, 0]],
    [35, [40, 20, 0]],
    [43, [50, 25, 0]],
    [99, [100, 50, 0]],
    [245, [300, 150, 0]],
    [1200, [1200, 600, 0]],
  ];
  for (const [peak, ticks] of cases) {
    const scale = niceChartScale(peak);
    assert.deepEqual(scale.ticks, ticks);
    assert.equal(scale.max, ticks[0]);
    assert.equal(scale.step, ticks[0] - ticks[1]);
  }

  assert.deepEqual(niceChartScale(10, 4), { max: 12, step: 3, ticks: [12, 9, 6, 3, 0] });
  assert.deepEqual(niceChartScale(7, 1), { max: 8, step: 8, ticks: [8, 0] });

  for (let n = 0; n <= 500; n += 1) {
    const s = niceChartScale(n);
    assert.equal(s.max >= n, true);
    assert.equal(s.ticks[0], s.max);
    assert.equal(s.ticks[s.ticks.length - 1], 0);
    assert.equal(s.ticks.every((t) => Number.isInteger(t) && t >= 0), true);
    for (let i = 1; i < s.ticks.length; i += 1) {
      assert.equal(s.ticks[i - 1] - s.ticks[i], s.step);
    }
  }
});

test('buildDailyTrendChart handles single-day and multi-day data, stacked ratios, and token-free hover copy', () => {
  const empty = buildDailyTrendChart([]);
  assert.deepEqual(empty.bars, []);
  assert.equal(empty.hasOther, false);
  assert.deepEqual(empty.scale, { max: 2, step: 1, ticks: [2, 1, 0] });

  const single = buildDailyTrendChart([
    { date: '2026-12-18', total: 3, done: 2, failed: 1, durationMs: 95_000, tokens: 98_765 },
  ]);
  assert.deepEqual(single.scale, { max: 4, step: 2, ticks: [4, 2, 0] });
  assert.equal(single.hasOther, false);
  assert.equal(single.bars.length, 1);
  assert.equal(single.bars[0].shortDate, '12-18');
  assert.equal(single.bars[0].heightPct, 75);
  assert.equal(single.bars[0].donePct, 66.67);
  assert.equal(single.bars[0].failedPct, 33.33);
  assert.equal(single.bars[0].other, 0);
  assert.equal(single.bars[0].durationText, '1 分 35 秒');
  assert.equal(single.bars[0].tooltip, '2026-12-18：共 3 次（成功 2 · 失败/超时 1）· 当日总耗时 1 分 35 秒');
  assert.equal(/token|\btok\b/i.test(single.bars[0].tooltip), false);

  const multi = buildDailyTrendChart([
    { date: '2026-12-16', total: 10, done: 6, failed: 2, durationMs: 0, tokens: 12_000 },
    { date: '2026-12-17', total: 4, done: 9, failed: 5, durationMs: 12_000, tokens: 0 },
    { date: '2026-12-18', total: 0, done: 0, failed: 0, durationMs: -1, tokens: 0 },
  ]);
  assert.deepEqual(multi.scale, { max: 10, step: 5, ticks: [10, 5, 0] });
  assert.equal(multi.hasOther, true);

  assert.equal(multi.bars[0].heightPct, 100);
  assert.equal(multi.bars[0].done, 6);
  assert.equal(multi.bars[0].failed, 2);
  assert.equal(multi.bars[0].other, 2);
  assert.equal(multi.bars[0].otherPct, 20);
  assert.equal(multi.bars[0].durationText, '—');
  assert.equal(multi.bars[0].tooltip, '2026-12-16：共 10 次（成功 6 · 失败/超时 2 · 取消/中断 2）· 当日总耗时 —');
  assert.equal(/token|\btok\b/i.test(multi.bars[0].tooltip), false);

  // Dirty overflow counts clamp cleanly to total
  assert.equal(multi.bars[1].heightPct, 40);
  assert.equal(multi.bars[1].done, 4);
  assert.equal(multi.bars[1].failed, 0);
  assert.equal(multi.bars[1].other, 0);
  assert.equal(multi.bars[1].durationText, '12 秒');

  // Zero-total day stays safe at 0% height
  assert.equal(multi.bars[2].heightPct, 0);
  assert.equal(multi.bars[2].donePct, 0);
  assert.equal(multi.bars[2].failedPct, 0);
  assert.equal(multi.bars[2].durationText, '—');

  // Monotone area/line curve geometry stays bounded without overshooting
  assert.equal(multi.hasFailed, true);
  assert.equal(multi.hasGap, true);
  assert.equal(multi.totalLinePath.startsWith('M '), true);
  assert.equal(multi.totalAreaPath.endsWith(' Z'), true);
  assert.equal(multi.doneLinePath.startsWith('M '), true);
  assert.equal(single.bars[0].xPct, 50);
  assert.equal(single.totalAreaPath, '');
  assert.equal(buildMonotoneLinePath([]), '');
  assert.equal(buildMonotoneAreaPath([{ x: 50, y: 20 }]), '');
  const spikePath = buildMonotoneLinePath([
    { x: 10, y: 100 },
    { x: 30, y: 10 },
    { x: 50, y: 100 },
    { x: 70, y: 0 },
  ]);
  const yCoords = [...spikePath.matchAll(/(?:[ML]|C\s+[\d.]+\s+([\d.]+),\s+[\d.]+\s+([\d.]+),)\s*[\d.]+\s+([\d.]+)/g)]
    .flatMap((m) => m.slice(1).filter(Boolean).map(Number));
  assert.equal(yCoords.length > 0 && yCoords.every((y) => y >= 0 && y <= 100), true);
});

test('thread display title helpers and sidebar search support both human title and machine id', () => {
  const namedWithTitle = {
    key: 'ws~auth-fix',
    id: 'auth-fix',
    workspaceId: 'ws',
    workspaceRoot: '/repo',
    workspaceLabel: 'repo',
    topic: 'auth-fix',
    title: '排查登录刷新死循环',
    ephemeral: false,
    type: 'codex',
    dir: '.',
    cwd: '/repo',
    role: 'coder',
    model: 'gpt-5',
    preferModel: null,
    provider: null,
    sessionId: null,
    createdAt: '2026-12-19T00:00:00Z',
    lastActiveAt: '2026-12-19T00:00:00Z',
    alive: false,
    busy: false,
    waiting: 0,
  } as ThreadItem;
  const ephemeralWithoutTitle = {
    ...namedWithTitle,
    key: 'ws~run-pi-1b9527',
    id: 'run-pi-1b9527',
    topic: null,
    title: null,
    ephemeral: true,
    type: 'pi',
  } as ThreadItem;
  const sameAsTopic = { ...namedWithTitle, title: 'auth-fix' } as ThreadItem;

  assert.equal(threadDisplayName(namedWithTitle), '排查登录刷新死循环');
  assert.equal(threadIdLabel(namedWithTitle), 'auth-fix');
  assert.equal(threadHasCustomTitle(namedWithTitle), true);

  assert.equal(threadDisplayName(ephemeralWithoutTitle), 'run-pi-1b9527');
  assert.equal(threadIdLabel(ephemeralWithoutTitle), 'run-pi-1b9527');
  assert.equal(threadHasCustomTitle(ephemeralWithoutTitle), false);

  assert.equal(threadHasCustomTitle(sameAsTopic), false);

  const groups = [{ id: 'ws', root: '/repo', label: 'repo', updatedAt: '2026-12-19T00:00:00Z', threads: [namedWithTitle, ephemeralWithoutTitle] }];
  assert.deepEqual(filterWorkspaceGroups(groups, '死循环')[0]?.threads.map((t) => t.key), ['ws~auth-fix']);
  assert.deepEqual(filterWorkspaceGroups(groups, 'auth-fix')[0]?.threads.map((t) => t.key), ['ws~auth-fix']);
  assert.deepEqual(filterWorkspaceGroups(groups, '1b9527')[0]?.threads.map((t) => t.key), ['ws~run-pi-1b9527']);
});

test('retry requires the failing job’s original prompt and never replays an earlier turn', () => {
  const state: TranscriptState = {
    items: [], lastSeq: 0, lastErrorSeq: 0, echoed: [], pendingOptimistic: [],
    starts: new Map(), toolIndex: new Map(), toolKeys: new Map(),
  };
  let seq = 0;
  const nextId = () => `e${++seq}`;
  const retryPrompt = () => {
    const last = state.items.at(-1);
    assert.ok(last?.kind === 'error');
    return last.retryPrompt;
  };
  const fail = (jobId: string) => reconcileJobDone(
    state, { jobId, error: 'session/resume failed' }, { pulledNew: false, pulledError: false }, nextId,
  );
  applyTranscriptEntries(state, [
    { seq: 1, role: 'user', jobId: 'a', text: '已成功的任务' },
    { seq: 2, role: 'assistant', jobId: 'a', text: '完成' },
  ], 'codex', nextId);
  fail('b');
  assert.equal(retryPrompt(), undefined);

  const prompt = '完整的原指令'.repeat(1000);
  applyTranscriptEntries(state, [{ seq: 3, role: 'user', jobId: 'c', text: prompt }], 'codex', nextId);
  applyTranscriptEntries(state, [
    { seq: 4, role: 'user', jobId: 'c', text: '（自动提醒）继续' },
    { seq: 5, role: 'error', jobId: 'c', error: 'session/resume failed' },
  ], 'codex', nextId);
  assert.equal(retryPrompt(), prompt);
  fail('d');
  assert.equal(retryPrompt(), undefined);

  applyTranscriptEntries(state, [{ seq: 6, role: 'error', jobId: 'e', error: 'unknown' }], 'codex', nextId);
  assert.equal(retryPrompt(), undefined);
  applyTranscriptEntries(state, [{ seq: 7, role: 'error', jobId: 'f', interrupted: true }], 'codex', nextId);
  assert.match(retryPrompt() ?? '', /不要重复/);

  state.items.push({ id: 'unconfirmed', kind: 'user', text: '本地尚未确认的任务' });
  state.pendingOptimistic.push({ id: 'unconfirmed', text: '本地尚未确认的任务', trimmed: '本地尚未确认的任务', jobId: null, seqAtSend: 7 });
  fail('g');
  assert.equal(retryPrompt(), undefined);
});

test('P0-4: reconcileJobDone cleans stranded optimistic user bubble on pre-session failure, mid-session resume failure, and pre-start cancel', () => {
  const mkState = (): TranscriptState => ({
    items: [],
    lastSeq: 0,
    lastErrorSeq: 0,
    echoed: [],
    pendingOptimistic: [],
    starts: new Map(),
    toolIndex: new Map(),
    toolKeys: new Map(),
  });
  let seq = 0;
  const nextId = () => `t${++seq}`;

  // 1. Pre-session failure (list becomes empty so EmptyState can show thread.lastError / turnError)
  const pre = mkState();
  pre.items.push({ id: 'opt1', kind: 'user', text: 'start task', ack: true });
  pre.echoed.push('start task');
  pre.pendingOptimistic.push({ id: 'opt1', text: 'start task', trimmed: 'start task', jobId: 'j1', seqAtSend: 0 });
  const preOut = reconcileJobDone(pre, { jobId: 'j1', error: 'API key rejected' }, { pulledNew: false, pulledError: false }, nextId);
  assert.equal(preOut.changed, true);
  assert.equal(preOut.turnError, 'API key rejected');
  assert.equal(preOut.shouldRefreshThreads, true);
  assert.deepEqual(pre.items, []);
  assert.deepEqual(pre.echoed, []);
  assert.deepEqual(pre.pendingOptimistic, []);

  // 2. Mid-session resume failure (history exists -> rolls back stranded bubble and appends inline error with retryPrompt)
  const mid = mkState();
  mid.lastSeq = 2;
  mid.items.push(
    { id: 'u1', kind: 'user', text: 'first prompt' },
    { id: 'a1', kind: 'assistant', text: 'first reply', who: 'codex' },
    { id: 'opt2', kind: 'user', text: 'resume prompt', ack: true },
  );
  mid.echoed.push('resume prompt');
  mid.pendingOptimistic.push({ id: 'opt2', text: 'resume prompt', trimmed: 'resume prompt', jobId: 'j2', seqAtSend: 2 });
  const midOut = reconcileJobDone(mid, { jobId: 'j2', error: 'session/resume failed' }, { pulledNew: false, pulledError: false }, nextId);
  assert.equal(midOut.changed, true);
  assert.equal(midOut.turnError, null);
  assert.equal(midOut.shouldRefreshThreads, true);
  assert.equal(mid.items.length, 3);
  assert.equal(mid.items[2].kind, 'error');
  if (mid.items[2].kind === 'error') {
    assert.equal(mid.items[2].text, 'session/resume failed');
    assert.equal(mid.items[2].transient, true);
    assert.equal(mid.items[2].retryPrompt, 'resume prompt');
  }
  assert.deepEqual(mid.echoed, []);
  assert.equal(dropTransientErrors(mid), true);
  assert.equal(mid.items.length, 2);

  // 3. Pre-start cancellation (cleans stranded bubble without adding an error item, even before POST /run returned jobId)
  const can = mkState();
  can.items.push({ id: 'opt3', kind: 'user', text: 'cancel me' });
  can.echoed.push('cancel me');
  can.pendingOptimistic.push({ id: 'opt3', text: 'cancel me', trimmed: 'cancel me', jobId: null, seqAtSend: 0 });
  const canOut = reconcileJobDone(
    can,
    { jobId: 'j3', error: 'cancelled before it started', metrics: { outcome: 'cancelled' } },
    { pulledNew: false, pulledError: false },
    nextId,
  );
  assert.equal(canOut.changed, true);
  assert.equal(canOut.turnError, null);
  assert.deepEqual(can.items, []);
  assert.deepEqual(can.echoed, []);
  assert.deepEqual(can.pendingOptimistic, []);
});

test('P2: applyTranscriptEntries sets tool result status, settles orphaned tools on job.done, and bounds empty assistant duration to current turn', () => {
  const state: TranscriptState = {
    items: [],
    lastSeq: 0,
    lastErrorSeq: 0,
    echoed: [],
    pendingOptimistic: [],
    starts: new Map(),
    toolIndex: new Map(),
    toolKeys: new Map(),
  };
  let seq = 0;
  const nextId = () => `e${++seq}`;

  applyTranscriptEntries(
    state,
    [
      { seq: 1, role: 'user', jobId: 'j1', ts: '2026-12-19T00:00:00.000Z', text: 'turn 1' },
      { seq: 2, role: 'tool', jobId: 'j1', toolCallId: 'tc1', title: 'read', status: 'running', input: '{"path":"a.ts"}', ts: '2026-12-19T00:00:01.000Z' },
      { seq: 3, role: 'tool', jobId: 'j1', toolCallId: 'tc1', title: 'read', status: 'completed', output: 'ok', ts: '2026-12-19T00:00:02.000Z' },
      { seq: 4, role: 'tool', jobId: 'j1', toolCallId: 'tc2', title: 'bash', status: 'failed', output: 'err', ts: '2026-12-19T00:00:03.000Z' },
      { seq: 5, role: 'tool', jobId: 'j1', toolCallId: 'tc3', title: 'orphan', status: 'running', ts: '2026-12-19T00:00:04.000Z' },
      { seq: 6, role: 'assistant', jobId: 'j1', text: 'reply 1', piece: true, ts: '2026-12-19T00:00:05.000Z' },
      { seq: 7, role: 'assistant', jobId: 'j1', text: '', durationMs: 4200, ts: '2026-12-19T00:00:06.000Z' },
    ],
    'codex',
    nextId,
  );

  const tc1 = state.items.find((i) => i.kind === 'tool' && i.toolCallId === 'tc1');
  const tc2 = state.items.find((i) => i.kind === 'tool' && i.toolCallId === 'tc2');
  const tc3 = state.items.find((i) => i.kind === 'tool' && i.toolCallId === 'tc3');
  const a1 = state.items.find((i) => i.kind === 'assistant');
  assert.equal(tc1?.kind === 'tool' && tc1.state === 'done' && tc1.result, true);
  assert.equal(tc2?.kind === 'tool' && tc2.state === 'fail' && tc2.result, false);
  assert.equal(tc3?.kind === 'tool' && tc3.state === 'run' && tc3.result, false);
  assert.equal(a1?.kind === 'assistant' && a1.tookMs, 4200);

  // Settling on job.done closes orphaned tool even when another job stays queued (busy=true)
  const doneRes = reconcileJobDone(state, { jobId: 'j1' }, { pulledNew: true, pulledError: false }, nextId);
  assert.equal(doneRes.changed, true);
  const tc3After = state.items.find((i) => i.kind === 'tool' && i.toolCallId === 'tc3');
  assert.equal(tc3After?.kind === 'tool' && tc3After.state === 'done' && tc3After.result, true);

  // Turn 2: empty-text assistant entry must NOT walk backwards across turn 2's user bubble onto turn 1's assistant
  applyTranscriptEntries(
    state,
    [
      { seq: 8, role: 'user', jobId: 'j2', ts: '2026-12-19T00:01:00.000Z', text: 'turn 2' },
      { seq: 9, role: 'assistant', jobId: 'j2', text: '', durationMs: 1800, ts: '2026-12-19T00:01:02.000Z' },
    ],
    'codex',
    nextId,
  );
  const assistants = state.items.filter((i) => i.kind === 'assistant');
  assert.equal(assistants.length, 2);
  assert.equal(assistants[0].kind === 'assistant' && assistants[0].tookMs, 4200);
  assert.equal(assistants[1].kind === 'assistant' && assistants[1].tookMs, 1800);
});

test('P1-5: buildSelectedModelLimits filters strictly to selected models and validates backend ranges', () => {
  assert.deepEqual(parseModelIds('m1, m2\nm1'), ['m1', 'm2']);
  assert.equal(validateModelContext(''), null);
  assert.equal(validateModelContext('200K'), null);
  assert.ok(validateModelContext('500'));
  assert.ok(validateModelContext('abc'));
  assert.equal(validateModelMaxOutput(''), null);
  assert.equal(validateModelMaxOutput('64K'), null);
  assert.ok(validateModelMaxOutput('128'));
  assert.ok(validateModelMaxOutput('20M'));

  const res = buildSelectedModelLimits(
    'gpt-5, claude-4',
    { 'gpt-5': '200K', 'claude-4': '500', 'unchecked-1': '1M', 'unchecked-2': 'invalid' },
    { 'gpt-5': '64K', 'claude-4': '100', 'unchecked-1': '32K' },
  );
  assert.deepEqual(res.contexts, { 'gpt-5': 200_000 });
  assert.deepEqual(res.maxOutputs, { 'gpt-5': 64_000 });
  assert.ok(res.errors['claude-4']?.context);
  assert.ok(res.errors['claude-4']?.maxOutput);
  assert.equal(res.errors['unchecked-1'], undefined);
  assert.equal(res.errors['unchecked-2'], undefined);
});

test('P1-3, P1-6 & P2: daemon.connected live event, ticking shortAgo, non-colliding chart labels, and historical workspace options', () => {
  assert.equal(LIVE_NAMES.includes('daemon.connected'), true);

  const t0 = Date.parse('2026-12-19T10:00:00.000Z');
  assert.equal(shortAgo('2026-12-19T10:00:00.000Z', false, t0 + 20_000), '刚刚');
  assert.equal(shortAgo('2026-12-19T10:00:00.000Z', false, t0 + 180_000), '3m');
  assert.equal(shortAgo('2026-12-19T10:00:00.000Z', true, t0 + 180_000), 'now');

  for (const n of [15, 16, 18, 20, 25, 30]) {
    assert.equal(shouldShowDailyLabel(0, n), true);
    assert.equal(shouldShowDailyLabel(n - 1, n), true);
    assert.equal(shouldShowDailyLabel(n - 2, n), false, `n=${n} should skip n-2 to avoid colliding with n-1`);
  }
  assert.equal(shouldShowDailyLabel(12, 14), true);

  const opts = mergeStatsWorkspaceOptions(
    [{ id: 'ws-live', label: 'Live Repo' }],
    [{ workspaceId: 'ws-old', label: 'Archived Repo' }, { workspaceId: 'ws-live', label: 'Old Name' }],
    [{ workspaceId: 'ws-extra', label: 'Filtered Repo' }],
    'ws-selected',
  );
  assert.deepEqual(opts, [
    { value: '', label: '全部工作区' },
    { value: 'ws-live', label: 'Live Repo' },
    { value: 'ws-old', label: 'Archived Repo' },
    { value: 'ws-extra', label: 'Filtered Repo' },
    { value: 'ws-selected', label: 'ws-selected' },
  ]);
});

test('createSingleFlightDrain makes overlapping job.done callers await the full queued drain pass and tracks lastErrorSeq', async () => {
  let pass = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });
  const completedPasses: number[] = [];

  const drain = createSingleFlightDrain(async () => {
    pass += 1;
    const cur = pass;
    if (cur === 1) await firstGate;
    completedPasses.push(cur);
    return false;
  });

  const p1 = drain.run();
  let secondSettled = false;
  const p2 = drain.run().then(() => {
    secondSettled = true;
  });

  await Promise.resolve();
  assert.equal(secondSettled, false);
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.equal(secondSettled, true);
  assert.deepEqual(completedPasses, [1, 2]);

  const state: TranscriptState = {
    items: [],
    lastSeq: 0,
    lastErrorSeq: 0,
    echoed: [],
    pendingOptimistic: [],
    starts: new Map(),
    toolIndex: new Map(),
    toolKeys: new Map(),
  };
  let seq = 0;
  const nextId = () => `s${++seq}`;
  applyTranscriptEntries(
    state,
    [
      { seq: 1, role: 'user', jobId: 'j1', text: 'first' },
      { seq: 2, role: 'error', jobId: 'j1', error: 'boom' },
    ],
    'codex',
    nextId,
  );
  assert.equal(state.lastErrorSeq, 2);
  const seqBeforeSecondTurn = state.lastSeq;
  assert.equal(state.lastErrorSeq > seqBeforeSecondTurn, false);
  applyTranscriptEntries(
    state,
    [{ seq: 3, role: 'error', jobId: 'j2', error: 'boom2' }],
    'codex',
    nextId,
  );
  assert.equal(state.lastErrorSeq, 3);
  assert.equal(state.lastErrorSeq > seqBeforeSecondTurn, true);
});
