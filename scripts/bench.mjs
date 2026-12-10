import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { defaultPosixPipe } from '../packages/agentd/core/base/index.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const VUS = Math.max(1, Number(process.env.VUS) || 20);
const DURATION_MS = Math.max(1, Number(process.env.DURATION_SEC) || 4) * 1000;
const SEED_COUNT = Math.max(100, Number(process.env.SEED_RECEIPTS) || 1200);

const dataDir = mkdtempSync(join(tmpdir(), 'hbus-bench-data-'));
const projRoot = mkdtempSync(join(tmpdir(), 'hbus-bench-proj-'));
const daemonPort = 21000 + Math.floor(Math.random() * 1000);
const gwPort = 22000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${gwPort}`;

const wsDir = join(dataDir, 'workspaces', 'bench');
mkdirSync(wsDir, { recursive: true });
writeFileSync(
  join(wsDir, 'threads.json'),
  JSON.stringify({ id: 'bench', label: 'Bench Workspace', root: projRoot, updatedAt: new Date().toISOString(), threads: [] }, null, 2),
);

const lines = [];
for (let i = 0; i < SEED_COUNT; i++) {
  lines.push(
    JSON.stringify({
      ts: new Date(Date.now() - (SEED_COUNT - i) * 1000).toISOString(),
      eventId: `ev-${i}`,
      jobId: `bench~coder-${i}`,
      taskId: `task-${i}`,
      attempt: 1,
      caller: i % 3 === 0 ? 'user' : 'dispatcher',
      agent: i % 2 === 0 ? 'bench~coder' : 'bench~tester',
      sessionId: `sess-${i % 10}`,
      status: i % 25 === 0 ? 'failed' : 'done',
      durationMs: 200 + (i % 900),
      tokens: { input: 500 + i, output: 200 + (i % 100) },
      prompt: `Verify acceptance condition AC-${(i % 12) + 1} for module payment-settlement iteration ${i}`,
    }),
  );
}
writeFileSync(join(wsDir, 'receipts.jsonl'), lines.join('\n') + '\n', 'utf8');

const pipePath =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\hbus-bench-${process.pid}-${daemonPort}`
    : defaultPosixPipe(dataDir);

const env = {
  ...process.env,
  AGENTD_DATA_DIR: dataDir,
  AGENTD_PORT: String(daemonPort),
  AGENTD_PIPE: pipePath,
  BACKEND_PORT: String(gwPort),
};

const daemon = spawn(process.execPath, [join(ROOT, 'packages', 'agentd', 'daemon', 'agentd.mjs')], {
  env,
  stdio: ['ignore', 'ignore', 'ignore'],
});
const gw = spawn(process.execPath, [join(ROOT, 'packages', 'backend', 'src', 'server.mjs')], {
  env,
  stdio: ['ignore', 'ignore', 'ignore'],
});

async function runStage(name, makeReq) {
  const latencies = [];
  let total = 0;
  let errors = 0;
  const deadline = performance.now() + DURATION_MS;

  const worker = async () => {
    while (performance.now() < deadline) {
      const t0 = performance.now();
      try {
        const ok = await makeReq();
        latencies.push(performance.now() - t0);
        total++;
        if (!ok) errors++;
      } catch {
        latencies.push(performance.now() - t0);
        total++;
        errors++;
      }
    }
  };

  const start = performance.now();
  await Promise.all(Array.from({ length: VUS }, () => worker()));
  const elapsedSec = (performance.now() - start) / 1000;
  latencies.sort((a, b) => a - b);
  const pct = (p) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] : 0);

  return {
    name,
    vus: VUS,
    total,
    qps: (total / elapsedSec).toFixed(1),
    p50: pct(0.5).toFixed(2),
    p95: pct(0.95).toFixed(2),
    errRate: total ? ((errors / total) * 100).toFixed(2) + '%' : '0.00%',
  };
}

try {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.status === 200) break;
    } catch {
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  for (let i = 0; i < 30; i++) {
    await fetch(`${base}/api/threads`);
    await fetch(`${base}/api/receipts?workspace=bench&limit=50`);
  }

  console.log(`\n=== Load Benchmark (VUS=${VUS}, duration=${DURATION_MS / 1000}s/endpoint, seededReceipts=${SEED_COUNT}) ===\n`);

  const hit = (path, init) => async () => {
    const res = await fetch(`${base}${path}`, init);
    await res.arrayBuffer();
    return res.status === 200;
  };
  const stages = [
    ['POST /api/threads (会话解析)', '/api/threads', { method: 'POST', headers: { 'content-type': 'application/json', 'x-harness-bus': '1' }, body: JSON.stringify({ cwd: projRoot, topic: 'bench-topic', cli: 'dsh' }) }],
    ['GET /api/threads (会话池查询)', '/api/threads'],
    ['GET /api/receipts?workspace=bench (回执检索)', '/api/receipts?workspace=bench&limit=50'],
  ];
  const results = [];
  for (const [name, path, init] of stages) results.push(await runStage(name, hit(path, init)));

  console.log('| 接口场景 | 并发 VUS | 完成请求数 | 吞吐 (QPS) | P50 (ms) | P95 (ms) | 错误率 |');
  console.log('| --- | --- | --- | --- | --- | --- | --- |');
  for (const r of results) {
    console.log(`| ${r.name} | ${r.vus} | ${r.total} | ${r.qps} | ${r.p50} | ${r.p95} | ${r.errRate} |`);
  }
} finally {
  gw.kill();
  daemon.kill();
  await Promise.all([new Promise((r) => gw.once('exit', r)), new Promise((r) => daemon.once('exit', r))]);
  try {
    if (process.platform !== 'win32') rmSync(pipePath, { force: true });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(projRoot, { recursive: true, force: true });
  } catch {
  }
}
