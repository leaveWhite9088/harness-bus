import '../lib/isolate.mjs';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== boot purity ===\n');

const dataDir = process.env.AGENTD_DATA_DIR;
const demoRoot = join(dataDir, 'demo-work');
const wsDir = join(dataDir, 'workspaces', 'ws-demo');
const projDir = join(dataDir, 'projects', 'ws-demo');
mkdirSync(demoRoot, { recursive: true });
mkdirSync(wsDir, { recursive: true });
mkdirSync(projDir, { recursive: true });
writeFileSync(
  join(wsDir, 'threads.json'),
  JSON.stringify({
    id: 'ws-demo',
    label: 'demo-work',
    root: demoRoot,
    updatedAt: new Date().toISOString(),
    threads: [{ id: 'worker', topic: 'worker', type: 'dsh', dir: '.', role: null }],
  }),
);
writeFileSync(
  join(projDir, 'interrupted.json'),
  JSON.stringify({ 'ws-demo~worker': { jobId: 'lost-0', agent: 'ws-demo~worker', project: 'ws-demo', prompt: 'prev' } }),
);

const exitBefore = process.listenerCount('exit');

const base = await import('../../core/base/index.mjs');
await import('../../core/env/index.mjs');
await import('../../core/providers/index.mjs');
const poolMod = await import('../../core/pool/index.mjs');
const records = await import('../../core/records/index.mjs');
const threads = await import('../../core/threads/index.mjs');
const agentd = await import('../../daemon/agentd.mjs');

check('importing core + daemon triggers zero CONFIG disk reads', base.isConfigLoaded() === false, String(base.isConfigLoaded()));
check('importing core + daemon registers zero process exit hooks', process.listenerCount('exit') === exitBefore, `before=${exitBefore} after=${process.listenerCount('exit')}`);
check('importing core/threads does not implicitly populate pool', poolMod.pool.size === 0, String(poolMod.pool.size));
check('importing core/threads does not implicitly load workspace records', threads.listWorkspaces().length === 0, String(threads.listWorkspaces().length));
check('importing daemon/agentd does not auto-boot server or endpoint file', typeof agentd.boot === 'function' && !existsSync(base.ENDPOINT_FILE));

threads.initThreads();
check('explicit initThreads hydrates workspaces and pool threads', threads.listWorkspaces().length === 1 && poolMod.pool.has('ws-demo~worker'));
threads.initThreads();
check('initThreads is idempotent on repeat calls', threads.listWorkspaces().length === 1 && poolMod.pool.size === 1);

records.initRecords();
check('initRecords hydrates interrupted state from disk', records.interruptedOf('ws-demo~worker')?.jobId === 'lost-0');

const store = await import('../../core/pool/support/index.mjs');
const { appendLog, flushLogs } = await import('../../core/pool/acp/log-writer.mjs');
check('still zero exit listeners before first dirty write or log append', process.listenerCount('exit') === exitBefore);

store.noteSession('ws-demo~worker', 's1', { context: { used: 10, size: 100, percent: 10 } });
store.noteSession('ws-demo~worker', 's1', { context: { used: 20, size: 100, percent: 20 } });
check(
  'in-memory session store registers zero exit hooks and writes no session-labels.json',
  process.listenerCount('exit') === exitBefore && !existsSync(join(projDir, 'session-labels.json')),
);

const logFile = join(projDir, 'runs', 'test.log');
mkdirSync(join(projDir, 'runs'), { recursive: true });
appendLog(logFile, 'hello\n');
const afterLog = process.listenerCount('exit');
appendLog(logFile, 'world\n');
check('log-writer registers its exit hook lazily once on first append', afterLog === exitBefore + 1 && process.listenerCount('exit') === afterLog);
flushLogs(logFile);

console.log(process.exitCode ? '\n=> ✗ BOOT PURITY BROKEN' : '\n=> ✓ BOOT PURITY OK');
process.exit(process.exitCode ?? 0);
