import '../lib/isolate.mjs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { resolveInside, resolveThread } = await import('../../core/threads/index.mjs');
const { pool } = await import('../../core/pool/index.mjs');
const { saveProvider } = await import('../../core/providers/index.mjs');
const { appendReceipt, readAudits } = await import('../../core/records/index.mjs');
const { scopeArgs } = await import('../../daemon/guard.mjs');
const { startServer } = await import('../../daemon/server.mjs');
const { systemOps } = await import('../../daemon/ops/system.mjs');
const { threadOps } = await import('../../daemon/ops/threads.mjs');
const { runOps } = await import('../../daemon/ops/run.mjs');
const { runCli } = await import('../../cli/index.mjs');
const { check } = await import('../lib/scheduler.mjs');

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const MONO_ROOT = dirname(dirname(ROOT));

console.log('\n=== security & audit ===\n');

const port = 19000 + Math.floor(Math.random() * 900);
const gw = spawn(process.execPath, [join(MONO_ROOT, 'packages', 'backend', 'src', 'server.mjs')], {
  env: { ...process.env, BACKEND_PORT: String(port) },
  stdio: ['ignore', 'ignore', 'ignore'],
});

try {
  for (let i = 0; i < 30; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/nope`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const protectedPaths = ['/api/threads', '/api/providers', '/api/roles', '/api/receipts', '/api/audits'];
  let hostRejectedAll = true;
  for (const p of protectedPaths) {
    const code = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port, path: p, headers: { host: 'external.example.test' } }, (r) => {
        r.resume();
        resolve(r.statusCode);
      });
    });
    if (code !== 403) hostRejectedAll = false;
  }
  check('SEC-01 non-local Host is refused with 403 across all 5 protected endpoints', hostRejectedAll);

  const csrfRes = await fetch(`http://127.0.0.1:${port}/api/providers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://external.example.test' },
    body: JSON.stringify({ id: 'csrf' }),
  });
  check('CSRF cross-site Origin write is refused with 403', csrfRes.status === 403);
  check('gateway responses enforce application/json; charset=utf-8', /application\/json;\s*charset=utf-8/i.test(csrfRes.headers.get('content-type') ?? ''));
} finally {
  gw.kill();
  await new Promise((r) => gw.once('exit', r));
}

const rootA = mkdtempSync(join(tmpdir(), 'sec-wsA-'));
const rootB = mkdtempSync(join(tmpdir(), 'sec-wsB-'));
try {
  const resA = await resolveThread({ cwd: rootA, topic: 'coder', cli: 'codex' });
  const resA2 = await resolveThread({ cwd: rootA, topic: 'reviewer', cli: 'codex' });
  const resB = await resolveThread({ cwd: rootB, topic: 'coder', cli: 'codex' });
  const wsA = resA.thread.workspaceId;
  const wsB = resB.thread.workspaceId;

  appendReceipt(
    resA.key,
    { sessionId: 'sA', metrics: { jobId: 'jA', outcome: 'done', durationMs: 420, tokens: { input: 100, output: 50 } } },
    'implement feature A',
    'ev-1',
    { taskId: 'tA', attempt: 1, caller: 'user' },
  );
  appendReceipt(
    resB.key,
    { sessionId: 'sB', metrics: { jobId: 'jB', outcome: 'done', durationMs: 310, tokens: { input: 80, output: 40 } } },
    'internal prompt of workspace B',
    'ev-2',
    { taskId: 'tB', attempt: 1, caller: 'user' },
  );

  const ctx = { protocol: 3, startedAt: 'now', idleInstanceMs: 1000, shutdown: async () => {} };
  const sys = systemOps(ctx);
  const tOps = threadOps(ctx);
  const rOps = runOps(ctx);

  const scopedA = sys.receipts({ limit: 50, workspace: wsA }).receipts;
  check('SEC-02 receipts query scoped by workspace returns only that workspace records (0 cross-workspace leak)', scopedA.length === 1 && scopedA[0].agent === resA.key);

  const deniedOps = ['provider.save', 'provider.remove', 'role.save', 'thread.remove', 'daemon.shutdown', 'audits'];
  const allDeniedBlocked = deniedOps.every((op) => {
    try {
      scopeArgs(op, { callerAgent: resA.key, thread: resA.key });
      return false;
    } catch {
      return true;
    }
  });
  check('SEC-03 & SEC-08 managed child agent is blocked from provider/role/thread-delete/shutdown/audits ops', allDeniedBlocked);

  let cmdInjBlocked = false;
  try {
    saveProvider({ id: 'bad-cmd', name: 'Bad', endpoints: { openai: 'https://api.example.test/v1' }, apiKey: '!echo key', models: ['m1'] });
  } catch (err) {
    cmdInjBlocked = /must not start with "!"/.test(err.message);
  }
  check('Injection-1: apiKey starting with "!" (command prefix) is refused', cmdInjBlocked);

  let pathEscBlocked = false;
  try {
    scopeArgs('run', { caller: 'user', thread: resA.key, cwd: '../outside-dir', prompt: 'hi' });
  } catch (err) {
    pathEscBlocked = /escapes workspace root/.test(err.message);
  }
  check('Injection-2: cwd escaping workspace root ("../outside-dir") is refused', pathEscBlocked);

  let childOutsideBlocked = false;
  try {
    scopeArgs('thread.resolve', { callerAgent: resA.key, cwd: rootB, topic: 'escape-ws' });
  } catch (err) {
    childOutsideBlocked = /escapes workspace root/.test(err.message);
  }
  let childCrossCancelBlocked = false;
  try {
    scopeArgs('thread.cancel', { callerAgent: resA.key, thread: resB.key });
  } catch (err) {
    childCrossCancelBlocked = /outside its workspace/.test(err.message);
  }
  check('SEC-03b: managed child agent cannot create threads or cancel tasks outside its own workspace', childOutsideBlocked && childCrossCancelBlocked);

  // P0-1: Managed child agent cross-workspace read / subscribe / wait / health / dir-audit checks
  const listScoped = tOps['thread.list'](scopeArgs('thread.list', { callerAgent: resA.key }));
  check(
    'P0-1a: managed thread.list without cwd is forced to own workspace (0 cross-workspace leak)',
    listScoped.workspaces.length === 1 && listScoped.workspaces[0].id === wsA && listScoped.threads.every((t) => t.workspaceId === wsA),
  );

  const crossReadOps = [
    ['thread.list', { callerAgent: resA.key, cwd: rootB }],
    ['thread.get', { callerAgent: resA.key, thread: resB.key }],
    ['thread.transcript', { callerAgent: resA.key, thread: resB.key }],
    ['thread.queue', { callerAgent: resA.key, thread: resB.key }],
    ['tail', { callerAgent: resA.key, thread: resB.key }],
    ['receipts', { callerAgent: resA.key, workspace: wsB }],
    ['subscribe', { callerAgent: resA.key, jobId: '*' }],
    ['subscribe', { callerAgent: resA.key, jobId: `${wsB}~coder-job-1` }],
    ['wait', { callerAgent: resA.key, jobIds: [`${wsB}~coder-job-1`] }],
    ['thread.cancel', { caller: 'managed', jobId: `${wsB}~coder-job-1` }],
  ];
  const allCrossReadsBlocked = crossReadOps.every(([op, a]) => {
    try {
      scopeArgs(op, a);
      return false;
    } catch {
      return true;
    }
  });
  check('P0-1b: managed child agent is blocked from cross-workspace read/transcript/tail/receipts/subscribe/wait/cancel', allCrossReadsBlocked);

  const receiptsForced = sys.receipts(scopeArgs('receipts', { callerAgent: resA.key })).receipts;
  const healthForced = sys.health(scopeArgs('health', { callerAgent: resA.key })).threads;
  const helloForced = sys.hello(scopeArgs('hello', { callerAgent: resA.key })).threads;
  check(
    'P0-1c: managed receipts/health/hello are strictly filtered to caller workspace',
    receiptsForced.length === 1 &&
      receiptsForced[0].agent === resA.key &&
      healthForced.length === 2 &&
      healthForced.every((t) => t.agent.startsWith(`${wsA}~`)) &&
      helloForced.length === 2 &&
      helloForced.every((k) => k.startsWith(`${wsA}~`)),
  );

  const agentB = pool.get(resB.key);
  const agentA = pool.get(resA.key);
  Object.defineProperty(agentB, 'run', { value: { jobId: 'job-in-wsB' }, configurable: true });
  Object.defineProperty(agentA, 'run', { value: { jobId: 'job-in-wsA' }, configurable: true });
  let crossJobCancelDirectBlocked = false;
  try {
    tOps['thread.cancel']({ caller: 'managed', jobId: 'job-in-wsB' });
  } catch (err) {
    crossJobCancelDirectBlocked = /cannot cancel job outside its workspace/.test(err.message);
  }
  let crossJobTailBlocked = false;
  try {
    scopeArgs('tail', { callerAgent: resA.key, jobId: 'job-in-wsB' });
  } catch {
    crossJobTailBlocked = true;
  }
  let ownJobSubscribeAllowed = false;
  try {
    scopeArgs('subscribe', { callerAgent: resA.key, jobId: 'job-in-wsA' });
    ownJobSubscribeAllowed = true;
  } catch {
    ownJobSubscribeAllowed = false;
  }
  delete agentA.run;
  const waitScopedEmpty = await rOps.wait(scopeArgs('wait', { callerAgent: resA.key, timeoutMs: 200, stallWarnMs: 0 }));
  delete agentB.run;
  check(
    'P0-1d: managed jobId checks block cross-workspace jobs, allow own job subscribe, and scope wait() away from other workspaces',
    crossJobCancelDirectBlocked && crossJobTailBlocked && ownJobSubscribeAllowed && waitScopedEmpty.reason === 'empty',
  );

  const auditsBeforeDirEsc = readAudits(200).length;
  let dirEscBlocked = false;
  try {
    scopeArgs('thread.resolve', { callerAgent: resA.key, cwd: rootA, dir: '../outside-dir', topic: 'bad-dir' });
  } catch (err) {
    dirEscBlocked = /escapes workspace root/.test(err.message);
  }
  const auditsAfterDirEsc = readAudits(200);
  check(
    'P0-1e: managed dir escape outside workspace is refused and recorded in audit.jsonl',
    dirEscBlocked && auditsAfterDirEsc.length === auditsBeforeDirEsc + 1 && auditsAfterDirEsc.at(-1)?.op === 'thread.resolve',
  );

  // P0-2: Server-authoritative maxDepth, existing thread model mutation refusal, and CLI init/uninstall refusal
  let modelMutateGuardBlocked = false;
  try {
    scopeArgs('run', { callerAgent: resA.key, thread: resA2.key, model: 'hijacked-model', prompt: 'hi' });
  } catch (err) {
    modelMutateGuardBlocked = /not allowed to mutate model/.test(err.message);
  }
  let modelMutateRunBlocked = false;
  try {
    await rOps.run({ callerAgent: resA.key, thread: resA2.key, model: 'hijacked-model', prompt: 'hi' });
  } catch (err) {
    modelMutateRunBlocked = /not allowed to mutate model|depth limit/.test(err.message);
  }
  Object.defineProperty(agentA, 'run', { value: { jobId: 'parent-depth', callDepth: 1, callChain: [resA.key] }, configurable: true });
  let depthEscalationBlocked = false;
  try {
    await rOps.run({ callerAgent: resA.key, thread: resA2.key, prompt: 'recurse', maxDepth: 99 });
  } catch (err) {
    depthEscalationBlocked = /depth limit/.test(err.message) && /maxDepth=1/.test(err.message);
  }
  delete agentA.run;
  check(
    'P0-2a: managed child agent cannot self-escalate maxDepth=99 or mutate model on existing thread',
    modelMutateGuardBlocked && modelMutateRunBlocked && depthEscalationBlocked,
  );

  const prevManagedEnv = process.env.HARNESS_BUS_MANAGED_AGENT;
  process.env.HARNESS_BUS_MANAGED_AGENT = resA.key;
  const cliErrors = [];
  const io = { out: () => {}, err: (m) => cliErrors.push(m) };
  let initExit = 0;
  let uninstallExit = 0;
  try {
    initExit = await runCli(['init', '--reset-custom'], io);
    uninstallExit = await runCli(['uninstall'], io);
  } finally {
    if (prevManagedEnv === undefined) delete process.env.HARNESS_BUS_MANAGED_AGENT;
    else process.env.HARNESS_BUS_MANAGED_AGENT = prevManagedEnv;
  }
  check(
    'P0-2b: managed child agent is blocked from hbus init and hbus uninstall',
    initExit === 1 && uninstallExit === 1 && cliErrors.length >= 2,
  );

  // P0-3: TCP mode binds strictly to 127.0.0.1 by default (never 0.0.0.0)
  const epTmp = mkdtempSync(join(tmpdir(), 'sec-srv-'));
  let tcpBoundHost = null;
  let tcpEpHost = null;
  try {
    const epFile = join(epTmp, 'agentd.endpoint.json');
    const started = await new Promise((resolveReady) => {
      const s = startServer({
        ops: { hello: () => ({ ok: true }) },
        scopeArgs: (_op, a) => a,
        pipe: null,
        port: 0,
        endpointFile: epFile,
        info: { protocol: 3 },
        onListening: () => resolveReady(s),
        log: () => {},
      });
    });
    const addr = started.server.address();
    tcpBoundHost = typeof addr === 'object' && addr ? addr.address : null;
    tcpEpHost = JSON.parse(readFileSync(epFile, 'utf8')).host;
    await new Promise((r) => started.server.close(r));
  } finally {
    rmSync(epTmp, { recursive: true, force: true });
  }
  check('P0-3: daemon TCP server binds strictly to 127.0.0.1 by default', tcpBoundHost === '127.0.0.1' && tcpEpHost === '127.0.0.1', `${tcpBoundHost}/${tcpEpHost}`);

  // P0-5: Dangling symlink / junction pointing outside workspace is refused
  const danglingTarget = join(rootB, 'nonexistent-outside-target');
  const danglingLink = join(rootA, 'dangling-escape');
  symlinkSync(danglingTarget, danglingLink, process.platform === 'win32' ? 'junction' : 'dir');
  let danglingDirectBlocked = false;
  let danglingNestedBlocked = false;
  try {
    resolveInside(rootA, 'dangling-escape');
  } catch (err) {
    danglingDirectBlocked = /escapes workspace root/.test(err.message);
  }
  try {
    resolveInside(rootA, 'dangling-escape/nested/file.txt');
  } catch (err) {
    danglingNestedBlocked = /escapes workspace root/.test(err.message);
  }
  const insideTarget = join(rootA, 'future-inside-dir');
  const insideLink = join(rootA, 'dangling-inside');
  symlinkSync(insideTarget, insideLink, process.platform === 'win32' ? 'junction' : 'dir');
  let insideDanglingAllowed = false;
  try {
    const resolvedIn = resolveInside(rootA, 'dangling-inside/sub.txt');
    insideDanglingAllowed = resolvedIn.toLowerCase().includes('future-inside-dir');
  } catch {
    insideDanglingAllowed = false;
  }
  check(
    'P0-5: dangling symlink/junction escaping workspace root is refused while in-workspace symlink stays allowed',
    danglingDirectBlocked && danglingNestedBlocked && insideDanglingAllowed,
  );

  function collectFiles(dir) {
    const out = [];
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) out.push(...collectFiles(p));
      else if (/\.(ts|tsx|js|jsx|html)$/.test(name)) out.push(p);
    }
    return out;
  }
  const webFiles = collectFiles(join(MONO_ROOT, 'packages', 'web', 'src'));
  const rawHtmlHits = webFiles.filter((f) => /dangerouslySetInnerHTML|\.innerHTML\s*=/.test(readFileSync(f, 'utf8')));
  check('Injection-3 (XSS): web frontend source contains zero raw HTML injection sinks', rawHtmlHits.length === 0);

  const recA = scopedA[0];
  check(
    'SEC-07 receipt preserves caller, agent, status, durationMs and token usage',
    recA.caller === 'user' && recA.agent === resA.key && recA.status === 'done' && recA.durationMs === 420 && recA.tokens?.input === 100,
  );

  const audits = readAudits(200);
  check(
    'SEC-07 rejected unauthorized calls are recorded in audit.jsonl with actor, op and denied status',
    audits.length >= 16 &&
      audits.every((a) => a.status === 'denied' && Boolean(a.ts) && Boolean(a.actor) && Boolean(a.op)) &&
      audits.some((a) => a.op === 'provider.save' && a.actor === `agent:${resA.key}`),
  );

  const m = sys.metrics({ windowSec: 300 });
  check(
    'Observability: metrics expose invocation counters by agent/status, P95 duration and Prometheus format',
    m.invocations[`${resA.key}|done`] === 1 && m.p95DurationMs >= 310 && new RegExp(`agent_invocations_total\\{agent="${resA.key}",status="done"\\} 1`).test(m.prometheus),
  );
  check(
    'Alerting: repeated unauthorized calls trigger 3-part alert into FIRING state with action',
    m.alert.state === 'FIRING' && m.alert.recentDenied >= 6 && /notify-maintainer/.test(m.alert.action) && /system_alert_firing 1/.test(m.prometheus),
  );
} finally {
  rmSync(rootA, { recursive: true, force: true });
  rmSync(rootB, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ SECURITY & AUDIT BROKEN' : '\n=> ✓ SECURITY & AUDIT OK');
process.exitCode = process.exitCode ?? 0;
