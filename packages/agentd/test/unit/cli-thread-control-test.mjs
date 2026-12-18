import '../lib/isolate.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../../cli/index.mjs';
import { managedBlockedLabel } from '../../cli/common.mjs';
import { pool, trackInflightJob, untrackInflightJob } from '../../core/pool/index.mjs';
import { initThreads, listWorkspaces, removeThread, resetThreadsForTest, resolveThread } from '../../core/threads/index.mjs';
import { publish } from '../../daemon/events.mjs';
import { runOps } from '../../daemon/ops/run.mjs';
import { withEnv, withTmp } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== cli thread control enhancements (wait <topic> & thread remove) ===\n');

await withTmp('hbus-thread-ctrl-', async (tmp) => {
  const wsDir = join(tmp, 'proj');
  mkdirSync(wsDir, { recursive: true });

  resetThreadsForTest();
  initThreads();

  const normalTh = await resolveThread({ cwd: wsDir, topic: 'auth-flow', cli: 'codex', role: 'reviewer' });
  const tildeTh = await resolveThread({ cwd: wsDir, topic: 'v1~compat', cli: 'codex', role: 'reviewer' });

  const rOps = runOps({});
  const idleRes = await rOps.wait({ jobIds: ['auth-flow'], cwd: wsDir, timeoutMs: 50 });
  const tildeIdleRes = await rOps.wait({ jobIds: ['v1~compat'], cwd: wsDir, timeoutMs: 50 });
  const unknownRes = await rOps.wait({ jobIds: ['no-such-topic'], cwd: wsDir, timeoutMs: 50 });
  check(
    'wait by topic resolves idle threads (including topics with "~") with accurate thread/topic metadata and keeps unknown for missing names',
    idleRes.reason === 'idle' &&
      idleRes.threads?.[0]?.thread === normalTh.key &&
      idleRes.threads?.[0]?.topic === 'auth-flow' &&
      tildeIdleRes.reason === 'idle' &&
      tildeIdleRes.threads?.[0]?.thread === tildeTh.key &&
      tildeIdleRes.threads?.[0]?.topic === 'v1~compat' &&
      unknownRes.reason === 'unknown',
    JSON.stringify({ idleRes, tildeIdleRes, unknownRes }),
  );

  const jobId = `${normalTh.key}-inflight-1`;
  trackInflightJob(jobId, normalTh.key);
  const waitP = rOps.wait({ jobIds: ['auth-flow'], cwd: wsDir, timeoutMs: 2000 });
  await new Promise((r) => setTimeout(r, 20));
  const agent = pool.get(normalTh.key);
  const run = agent.runs.begin(jobId, { sessionId: 's-1', model: 'm-1', providerId: null });
  run.text = 'done-ok';
  agent.runs.finish(run, () => ({ durationMs: 10, outcome: 'done' }));
  untrackInflightJob(jobId);
  publish({ event: 'job.done', jobId, agent: normalTh.key, cli: 'codex', topic: 'auth-flow', result: { stopReason: 'end_turn' } });
  const doneRes = await waitP;
  check(
    'wait by topic watches inflight jobs in the launch window and resolves when job.done fires',
    doneRes.reason === 'done' && doneRes.jobId === jobId && doneRes.thread === normalTh.key,
    JSON.stringify({ reason: doneRes.reason, jobId: doneRes.jobId, thread: doneRes.thread }),
  );

  let managedErr = '';
  const managedCode = await withEnv({ HARNESS_BUS_MANAGED_AGENT: normalTh.key }, () =>
    runCli(['thread', 'remove', 'auth-flow'], {
      out: () => {},
      err: (s) => {
        managedErr += `${s}\n`;
      },
    }),
  );
  let extraPosErr = '';
  const extraPosCode = await withEnv({ HARNESS_BUS_MANAGED_AGENT: '', HARNESS_BUS_MANAGED_TOKEN: '' }, () =>
    runCli(['thread', 'remove', 'auth-flow', 'extra-arg'], {
      out: () => {},
      err: (s) => {
        extraPosErr += `${s}\n`;
      },
    }),
  );
  check(
    'hbus thread remove blocks managed child agents at CLI layer and rejects extra positionals',
    managedBlockedLabel('thread', ['remove', 'auth-flow']) === 'hbus thread remove' &&
      managedCode === 1 &&
      managedErr.includes('受管子代理不允许执行') &&
      extraPosCode === 2 &&
      extraPosErr.includes('extra-arg'),
    JSON.stringify({ managedCode, managedErr: managedErr.trim(), extraPosCode, extraPosErr: extraPosErr.trim() }),
  );

  for (const ws of listWorkspaces({ cwd: wsDir })) {
    for (const th of ws.threads) await removeThread(th.key);
  }
});

console.log(process.exitCode ? '\n=> ✗ CLI THREAD CONTROL TESTS FAILED' : '\n=> ✓ CLI THREAD CONTROL TESTS OK');
process.exit(process.exitCode ?? 0);
