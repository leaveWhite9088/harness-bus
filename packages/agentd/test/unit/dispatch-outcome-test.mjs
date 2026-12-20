import '../lib/isolate.mjs';
import { formatFanoutResult, runCli } from '../../cli/index.mjs';
import { ENDPOINT_FILE, PROTOCOL } from '../../client/index.mjs';
import { lookupJobOwner, pool } from '../../core/pool/index.mjs';
import { initThreads, removeThread, resolveThread } from '../../core/threads/index.mjs';
import { onEvent } from '../../daemon/events.mjs';
import { scopeArgs } from '../../daemon/guard.mjs';
import { runOps } from '../../daemon/ops/run.mjs';
import { startServer } from '../../daemon/server.mjs';
import { writeFakeAcp } from '../lib/fake-acp.mjs';
import { withEnv, withTmp } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

async function cli(...args) {
  const lines = [];
  const write = (s) => lines.push(s);
  const code = await withEnv({ HARNESS_BUS_MANAGED_AGENT: undefined, HARNESS_BUS_MANAGED_TOKEN: undefined },
    () => runCli(args, { out: write, err: write }));
  return { code, text: lines.join('\n') };
}

await withTmp('hbus-dispatch-', async (cwd) => {
  initThreads();
  const { key } = await resolveThread({ cwd, topic: 'review', cli: 'dsh', isolate: false });
  const agent = pool.get(key);
  const script = writeFakeAcp(cwd, {
    setup: 'let hold;',
    onPrompt: `
      if (text.endsWith('hold')) { hold = m.id; say('working'); }
      else if (text.endsWith('cancel')) { say('partial'); endTurn(m.id, 'cancelled'); }
      else { say('ok'); endTurn(m.id); }`,
    onCancel: 'endTurn(hold, "cancelled");',
  });
  agent.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });
  const ops = runOps({});
  const { server } = await new Promise((onReady) => {
    const srv = startServer({
      ops: { ...ops, hello: () => ({ protocol: PROTOCOL }) },
      scopeArgs,
      port: 0,
      host: '127.0.0.1',
      endpointFile: ENDPOINT_FILE,
      onListening: () => onReady(srv),
      log: console.error,
    });
  });
  try {
    const cancelled = await cli('run', '--thread', key, 'cancel');
    check('a cooperative cancellation does not print success or exit zero and preserves partial text',
      cancelled.code === 1 && cancelled.text.includes('已取消') && !cancelled.text.includes('完成') && cancelled.text.includes('partial'),
      JSON.stringify(cancelled));

    const fan = await ops.fanout({ targets: [{ thread: key, prompt: 'cancel' }, { thread: key, prompt: 'ok' }] });
    const [failed, success] = fan.results;
    const rendered = formatFanoutResult(fan);
    check('fanout counts cancelled targets as unsuccessful and retains their job IDs and partial replies',
      fan.succeeded === 1 && fan.failed === 1 && !failed.ok && failed.text === 'partial' && failed.error === 'cancelled' &&
      rendered.includes('已取消') && rendered.includes('partial') && agent.durationHistory.length === 1 &&
      lookupJobOwner(failed.jobId)?.outcome === 'cancelled' && success.ok && success.text === 'ok',
      JSON.stringify({ succeeded: fan.succeeded, failed: fan.failed, outcome: lookupJobOwner(failed.jobId)?.outcome }));

    const running = await ops.run({ thread: key, prompt: 'hold', async: true });
    const queued = await ops.run({ thread: key, prompt: 'queued', async: true });
    const byId = await ops.wait({ jobIds: [queued.jobId], timeoutMs: 0 });
    const byTopic = await ops.wait({ cwd, jobIds: ['review'], timeoutMs: 0 });
    const timeout = await cli('wait', queued.jobId, '--timeout', '0');
    const tail = await cli('tail', queued.jobId, '--mode', 'tools');
    check('waiting for a queued job keeps its ID and position without including unrelated work',
      byId.reason === 'timeout' && byId.active.length === 1 && byId.active[0].jobId === queued.jobId &&
      byId.active[0].queued && byId.active[0].ahead === 1 && !byId.active[0].running &&
      byTopic.active?.length === 2 && byTopic.active[0].jobId === running.jobId &&
      tail.code === 0 && tail.text.includes('正在排队') && !tail.text.includes('已结束') &&
      timeout.code === 0 && timeout.text.includes('排队') && timeout.text.includes(`hbus wait --timeout 300 ${queued.jobId}`),
      JSON.stringify({ active: byId.active, timeout }));

    const waiting = ops.wait({ jobIds: [queued.jobId], timeoutMs: 2000 });
    agent.cancel(queued.jobId);
    const immediate = await waiting;
    const later = await ops.wait({ jobIds: [queued.jobId, running.jobId], timeoutMs: 0 });
    const scoped = await ops.wait({ jobIds: [queued.jobId], timeoutMs: 0, _scopedThreadKey: 'another-thread' });
    const afterCancel = await cli('wait', queued.jobId, '--timeout', '0');
    check('waiting before or after a queued cancellation returns the cancellation only within its scope',
      immediate.reason === 'error' && immediate.cancelled && later.reason === 'error' && later.cancelled &&
      afterCancel.code === 1 && afterCancel.text.includes('任务已取消') && !afterCancel.text.includes('未找到') &&
      later.jobId === queued.jobId && later.remaining?.[0] === running.jobId && scoped.reason === 'empty',
      JSON.stringify({ immediate: immediate.reason, later: later.reason, scoped: scoped.reason }));

    let droppedId;
    const off = onEvent((ev) => {
      if (ev.event === 'job.started' && ev.agent === key && ev.queued) {
        droppedId = ev.jobId;
        agent.cancel(droppedId);
      }
    });
    const dropped = await cli('run', '--thread', key, '--wait', '2', 'queued').finally(off);
    check('a synchronous run cancelled before starting reports its own job ID and cancellation',
      dropped.code === 1 && droppedId && dropped.text.includes(droppedId) && dropped.text.includes('已取消，任务尚未开始执行') &&
        !dropped.text.includes('执行失败') && agent.run?.jobId === running.jobId, JSON.stringify(dropped));

    const stop = ops.wait({ jobIds: [running.jobId], timeoutMs: 2000 });
    agent.cancel(running.jobId);
    const stopped = await stop;
    check('cancelling the queue leaves the running job available to stop separately',
      stopped.jobId === running.jobId && stopped.reason === 'error' && stopped.cancelled);
  } finally {
    server.close();
    await removeThread(key);
  }
});
