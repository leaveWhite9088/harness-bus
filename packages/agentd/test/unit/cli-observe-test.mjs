import '../lib/isolate.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { formatPs, formatTail } from '../../cli/index.mjs';
import { pool } from '../../core/pool/index.mjs';
import { removeProvider, saveProvider } from '../../core/providers/index.mjs';
import { initThreads, listWorkspaces, removeThread, resetThreadsForTest, resolveThread } from '../../core/threads/index.mjs';
import { runOps } from '../../daemon/ops/run.mjs';
import { threadOps } from '../../daemon/ops/threads.mjs';
import { withTmp } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== cli observation enhancements (ps --active & running tail preview) ===\n');

await withTmp('hbus-cli-observe-', async (tmp) => {
  const wsDir = join(tmp, 'proj');
  mkdirSync(wsDir, { recursive: true });

  resetThreadsForTest();
  initThreads();

  saveProvider({
    id: 'obs-relay',
    name: 'Obs Relay',
    endpoints: { openai: 'https://obs.example.test/v1' },
    apiKey: 'sk-test-obs-relay',
    models: ['obs-m1'],
    types: ['codex'],
  });

  const idleTh = await resolveThread({ cwd: wsDir, topic: 'idle-topic', cli: 'codex', role: 'reviewer' });
  const busyTh = await resolveThread({ cwd: wsDir, topic: 'busy-topic', cli: 'codex', provider: 'obs-relay', model: 'obs-m1', role: 'reviewer' });
  const busyAgent = pool.get(busyTh.key);
  const run = busyAgent.runs.begin('job-live-preview', { sessionId: 's-live', model: 'obs-m1', providerId: 'obs-relay' });
  run.text = `${'A'.repeat(200)}LIVE_PREVIEW_TAIL_MARKER`;
  run.chunks = 3;

  const tOps = threadOps({ idleInstanceMs: 60_000 });
  const activeRes = await tOps['thread.list']({ cwd: wsDir, onlyBusy: true });
  const activePsText = formatPs({ daemonRunning: true, ...activeRes }, { active: true });
  check(
    'thread.list(onlyBusy:true) + formatPs(active:true) returns only active sessions without idle rows',
    activeRes.threads.length === 1 &&
      activeRes.threads[0].topic === 'busy-topic' &&
      activePsText.includes('Harness Bus 活跃任务: 1 个运行/排队中') &&
      activePsText.includes('busy-topic') &&
      !activePsText.includes('idle-topic'),
    JSON.stringify({ count: activeRes.threads.length, first: activeRes.threads[0]?.topic, text: activePsText }),
  );

  const rOps = runOps({});
  const toolsSnap = await rOps.tail({ jobId: 'job-live-preview', mode: 'tools' });
  const summarySnap = await rOps.tail({ jobId: 'job-live-preview', mode: 'summary' });
  const toolsText = formatTail(toolsSnap, 'tools');
  const summaryText = formatTail(summarySnap, 'summary');
  check(
    'running tail exposes chars + providerId in tools mode and live textTail preview in summary mode',
    toolsSnap.running === true &&
      toolsSnap.providerId === 'obs-relay' &&
      toolsSnap.chars === run.text.length &&
      summarySnap.running === true &&
      summarySnap.providerId === 'obs-relay' &&
      summarySnap.preview.includes('LIVE_PREVIEW_TAIL_MARKER') &&
      toolsText.includes('@obs-relay') &&
      toolsText.includes(`输出=${run.text.length}字`) &&
      summaryText.includes('LIVE_PREVIEW_TAIL_MARKER'),
    JSON.stringify({
      toolsProv: toolsSnap.providerId,
      toolsChars: toolsSnap.chars,
      hasPreview: summarySnap.preview.includes('LIVE_PREVIEW_TAIL_MARKER'),
      toolsHead: toolsText.split('\n')[0],
    }),
  );

  busyAgent.runs.run = null;
  const emptyActiveRes = await tOps['thread.list']({ cwd: wsDir, onlyBusy: true });
  const emptyActiveText = formatPs({ daemonRunning: true, ...emptyActiveRes }, { active: true });
  check(
    'ps --active renders clear empty-state message when no tasks are running or queued',
    emptyActiveRes.threads.length === 0 && emptyActiveText.includes('当前无运行或排队中的任务'),
    emptyActiveText,
  );

  removeProvider('obs-relay');
  for (const ws of listWorkspaces({ cwd: wsDir })) {
    for (const th of ws.threads) await removeThread(th.key);
  }
  check('idle thread cleaned cleanly', Boolean(idleTh.key));
});

console.log(process.exitCode ? '\n=> ✗ CLI OBSERVE TESTS FAILED' : '\n=> ✓ CLI OBSERVE TESTS OK');
process.exit(process.exitCode ?? 0);
