import '../lib/isolate.mjs';
import { check } from '../lib/scheduler.mjs';
import { sleep, throwsMatch, withTmp } from '../lib/helpers.mjs';

const { resolveThread } = await import('../../core/threads/index.mjs');
const { pool } = await import('../../core/pool/index.mjs');
const { systemOps } = await import('../../daemon/ops/system.mjs');

console.log('\n=== stop guard ===\n');

await withTmp('stop-guard-ws-', async (wsDir) => {
  const th = await resolveThread({ cwd: wsDir, topic: 'active-worker', cli: 'codex' });
  const agent = pool.get(th.key);
  let shutdownCalls = 0;
  let lastCode = null;
  const sys = systemOps({
    protocol: 3,
    startedAt: 'now',
    idleInstanceMs: 60_000,
    shutdown: (code) => { shutdownCalls += 1; lastCode = code; },
  });

  Object.defineProperty(agent, 'run', { value: { jobId: 'busy-job-1' }, configurable: true });
  const busyRefused = throwsMatch(() => sys['daemon.shutdown'](), new RegExp(`not stopping: still working.*${th.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  delete agent.run;
  check('daemon.shutdown refuses to stop while a thread has an active run', busyRefused && shutdownCalls === 0);

  Object.defineProperty(agent, 'inflight', { value: 2, configurable: true });
  const inflightRefused = throwsMatch(() => sys['daemon.shutdown'](), /not stopping: still working/);
  delete agent.inflight;
  check('daemon.shutdown refuses to stop while a thread has inflight/queued work', inflightRefused && shutdownCalls === 0);

  const res = sys['daemon.shutdown']();
  await sleep(260);
  check('daemon.shutdown schedules clean exit with code 0 when all threads are idle', res.stopping === true && res.pid === process.pid && shutdownCalls === 1 && lastCode === 0);
});

console.log(process.exitCode ? '\n=> ✗ STOP GUARD BROKEN' : '\n=> ✓ STOP GUARD OK');
process.exit(process.exitCode ?? 0);
