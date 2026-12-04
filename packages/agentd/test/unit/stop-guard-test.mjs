import '../lib/isolate.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check } from '../lib/scheduler.mjs';

const { resolveThread } = await import('../../core/threads/index.mjs');
const { pool } = await import('../../core/pool/index.mjs');
const { systemOps } = await import('../../daemon/ops/system.mjs');

console.log('\n=== stop guard ===\n');

const wsDir = mkdtempSync(join(tmpdir(), 'stop-guard-ws-'));
try {
  const th = await resolveThread({ cwd: wsDir, topic: 'active-worker', cli: 'codex' });
  const agent = pool.get(th.key);

  let shutdownCalls = 0;
  let lastCode = null;
  const sys = systemOps({
    protocol: 3,
    startedAt: 'now',
    idleInstanceMs: 60_000,
    shutdown: (code) => {
      shutdownCalls += 1;
      lastCode = code;
    },
  });

  // 1. Refuse shutdown when a thread is actively running (busy)
  Object.defineProperty(agent, 'run', { value: { jobId: 'busy-job-1' }, configurable: true });
  let busyRefused = false;
  try {
    sys['daemon.shutdown']();
  } catch (err) {
    busyRefused = /not stopping: still working/.test(err.message) && err.message.includes(th.key);
  }
  delete agent.run;
  check('daemon.shutdown refuses to stop while a thread has an active run', busyRefused && shutdownCalls === 0);

  // 2. Refuse shutdown when a thread has inflight/queued work
  Object.defineProperty(agent, 'inflight', { value: 2, configurable: true });
  let inflightRefused = false;
  try {
    sys['daemon.shutdown']();
  } catch (err) {
    inflightRefused = /not stopping: still working/.test(err.message);
  }
  delete agent.inflight;
  check('daemon.shutdown refuses to stop while a thread has inflight/queued work', inflightRefused && shutdownCalls === 0);

  // 3. Succeed and schedule shutdown once all threads are idle
  const res = sys['daemon.shutdown']();
  await new Promise((r) => setTimeout(r, 260));
  check(
    'daemon.shutdown schedules clean exit with code 0 when all threads are idle',
    res.stopping === true && res.pid === process.pid && shutdownCalls === 1 && lastCode === 0,
  );
} finally {
  rmSync(wsDir, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ STOP GUARD BROKEN' : '\n=> ✓ STOP GUARD OK');
process.exit(process.exitCode ?? 0);
