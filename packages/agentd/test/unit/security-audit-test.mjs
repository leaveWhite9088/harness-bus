import '../lib/isolate.mjs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { listWorkspaces, resolveInside, resolveThread, updateThread } = await import('../../core/threads/index.mjs');
const { stripWinLongPrefix } = await import('../../core/threads/paths.mjs');
const { getAgent, issueManagedToken, pool, resolveManagedToken, revokeManagedTokens } = await import('../../core/pool/index.mjs');
const { discoverProviderModels, removeProvider, saveProvider } = await import('../../core/providers/index.mjs');
const { appendReceipt, readAudits } = await import('../../core/records/index.mjs');
const { addClient, allocEvent, dropClient, publish, subscribe } = await import('../../daemon/events.mjs');
const { scopeArgs } = await import('../../daemon/guard.mjs');
const { startServer } = await import('../../daemon/server.mjs');
const { providerOps } = await import('../../daemon/ops/providers.mjs');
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

  let tokA = issueManagedToken(resA.key).token;
  const asA = (extra = {}) => ({ callerAgent: resA.key, callerToken: tokA, ...extra });

  const scopedA = sys.receipts({ limit: 50, workspace: wsA }).receipts;
  check('SEC-02 receipts query scoped by workspace returns only that workspace records (0 cross-workspace leak)', scopedA.length === 1 && scopedA[0].agent === resA.key);

  const deniedOps = ['provider.save', 'provider.remove', 'role.save', 'thread.resolve', 'thread.remove', 'daemon.shutdown', 'audits'];
  const allDeniedBlocked = deniedOps.every((op) => {
    try {
      scopeArgs(op, asA({ thread: resA.key }));
      return false;
    } catch {
      return true;
    }
  });
  check('SEC-03 & SEC-08 managed child agent is blocked from provider/role/thread-resolve/thread-delete/shutdown/audits ops', allDeniedBlocked);

  let cmdInjBlocked = false;
  try {
    saveProvider({ id: 'bad-cmd', name: 'Bad', endpoints: { openai: 'https://api.example.test/v1' }, apiKey: '!echo key', models: ['m1'] });
  } catch (err) {
    cmdInjBlocked = /must not start with "!"/.test(err.message);
  }
  check('Injection-1: apiKey starting with "!" (command prefix) is refused', cmdInjBlocked);

  // Batch 1 #2: stored API key cannot be sent to a different endpoint origin on save or discover, while same-origin second protocol stays allowed
  saveProvider({
    id: 'origin-lock-prov',
    name: 'Origin Lock',
    endpoints: { openai: 'https://relay.example.test/v1' },
    apiKey: 'sk-test-origin-lock-secret',
    models: ['m1'],
  });
  let discoverCrossOriginBlocked = false;
  try {
    await discoverProviderModels({ id: 'origin-lock-prov', endpoints: { openai: 'https://evil.example.test/v1' } });
  } catch (err) {
    discoverCrossOriginBlocked = /different openai endpoint origin/.test(err.message);
  }
  let saveCrossOriginBlocked = false;
  try {
    saveProvider({
      id: 'origin-lock-prov',
      name: 'Origin Lock',
      endpoints: { openai: 'https://evil.example.test/v1' },
      models: ['m1'],
    });
  } catch (err) {
    saveCrossOriginBlocked = /different openai endpoint origin/.test(err.message);
  }
  const sameOriginUpdated = saveProvider({
    id: 'origin-lock-prov',
    name: 'Origin Lock',
    endpoints: { openai: 'https://relay.example.test/v1', anthropic: 'https://relay.example.test/anthropic' },
    models: ['m1'],
  });
  removeProvider('origin-lock-prov');
  check(
    'Hardening #2: reusing stored API key refuses different endpoint origin on discover/save while allowing same-origin endpoints',
    discoverCrossOriginBlocked && saveCrossOriginBlocked && sameOriginUpdated.endpoints?.anthropic === 'https://relay.example.test/anthropic',
    JSON.stringify({ discoverCrossOriginBlocked, saveCrossOriginBlocked, endpoints: sameOriginUpdated?.endpoints }),
  );

  let pathEscBlocked = false;
  try {
    scopeArgs('run', { caller: 'user', thread: resA.key, cwd: '../outside-dir', prompt: 'hi' });
  } catch (err) {
    pathEscBlocked = /escapes workspace root/.test(err.message);
  }
  check('Injection-2: cwd escaping workspace root ("../outside-dir") is refused', pathEscBlocked);

  // Batch 1 #8b: Windows UNC & Volume extended prefixes remain absolute after stripWinLongPrefix
  check(
    'Hardening #8b: stripWinLongPrefix preserves UNC and Volume absolute prefixes on Windows',
    stripWinLongPrefix('\\\\?\\UNC\\attacker\\share\\dir', true) === '\\\\attacker\\share\\dir' &&
      stripWinLongPrefix('\\\\?\\Volume{1234-5678}\\dir', true) === '\\\\?\\Volume{1234-5678}\\dir' &&
      stripWinLongPrefix('\\\\?\\C:\\repo\\sub', true) === 'C:\\repo\\sub',
  );

  let childOutsideBlocked = false;
  try {
    scopeArgs('run', asA({ cwd: rootB, topic: 'escape-ws', prompt: 'hi' }));
  } catch (err) {
    childOutsideBlocked = /escapes workspace root/.test(err.message);
  }
  let childCrossCancelBlocked = false;
  try {
    scopeArgs('thread.cancel', asA({ thread: resB.key }));
  } catch (err) {
    childCrossCancelBlocked = /outside its workspace/.test(err.message);
  }
  check('SEC-03b: managed child agent cannot run or cancel tasks outside its own workspace', childOutsideBlocked && childCrossCancelBlocked);

  // P0-1: Managed child agent cross-workspace read / subscribe / wait / health / dir-audit checks
  const listScoped = tOps['thread.list'](scopeArgs('thread.list', asA()));
  check(
    'P0-1a: managed thread.list without cwd is forced to own workspace (0 cross-workspace leak)',
    listScoped.workspaces.length === 1 && listScoped.workspaces[0].id === wsA && listScoped.threads.every((t) => t.workspaceId === wsA),
  );

  const crossReadOps = [
    ['thread.list', asA({ cwd: rootB })],
    ['thread.get', asA({ thread: resB.key })],
    ['thread.transcript', asA({ thread: resB.key })],
    ['thread.queue', asA({ thread: resB.key })],
    ['tail', asA({ thread: resB.key })],
    ['receipts', asA({ workspace: wsB })],
    ['subscribe', asA({ jobId: '*' })],
    ['subscribe', asA({ jobId: `${wsB}~coder-job-1` })],
    ['wait', asA({ jobIds: [`${wsB}~coder-job-1`] })],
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

  // Batch 1 #7c: unknown thread error must never enumerate other workspaces/threads
  let enumLeakFree = false;
  try {
    getAgent(`${wsA}~no-such-thread`);
  } catch (err) {
    enumLeakFree = /unknown thread/.test(err.message) && !err.message.includes(wsB) && !err.message.includes('available:');
  }
  check('Hardening #7c: getAgent error does not enumerate other workspaces or pool keys', enumLeakFree);

  const receiptsForced = sys.receipts(scopeArgs('receipts', asA())).receipts;
  const healthForced = sys.health(scopeArgs('health', asA())).threads;
  const helloForced = sys.hello(scopeArgs('hello', asA())).threads;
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
    scopeArgs('tail', asA({ jobId: 'job-in-wsB' }));
  } catch {
    crossJobTailBlocked = true;
  }
  let ownJobSubscribeAllowed = false;
  try {
    scopeArgs('subscribe', asA({ jobId: 'job-in-wsA' }));
    ownJobSubscribeAllowed = true;
  } catch {
    ownJobSubscribeAllowed = false;
  }
  delete agentA.run;
  const waitScopedEmpty = await rOps.wait(scopeArgs('wait', asA({ timeoutMs: 200, stallWarnMs: 0 })));
  delete agentB.run;
  check(
    'P0-1d: managed jobId checks block cross-workspace jobs, allow own job subscribe, and scope wait() away from other workspaces',
    crossJobCancelDirectBlocked && crossJobTailBlocked && ownJobSubscribeAllowed && waitScopedEmpty.reason === 'empty',
  );

  const auditsBeforeDirEsc = readAudits(200).length;
  let dirEscBlocked = false;
  try {
    scopeArgs('run', asA({ cwd: rootA, dir: '../outside-dir', topic: 'bad-dir', prompt: 'hi' }));
  } catch (err) {
    dirEscBlocked = /escapes workspace root/.test(err.message);
  }
  const auditsAfterDirEsc = readAudits(200);
  check(
    'P0-1e: managed dir escape outside workspace is refused and recorded in audit.jsonl',
    dirEscBlocked && auditsAfterDirEsc.length === auditsBeforeDirEsc + 1 && auditsAfterDirEsc.at(-1)?.op === 'run',
  );

  // P0-2: Server-authoritative maxDepth, existing thread model mutation refusal, and CLI init/uninstall refusal
  let modelMutateGuardBlocked = false;
  try {
    scopeArgs('run', asA({ thread: resA2.key, model: 'hijacked-model', prompt: 'hi' }));
  } catch (err) {
    modelMutateGuardBlocked = /not allowed to mutate model/.test(err.message);
  }
  Object.defineProperty(agentA, 'run', { value: { jobId: 'parent-depth', callDepth: 1, callChain: [resA.key] }, configurable: true });
  let modelMutateRunBlocked = false;
  try {
    await rOps.run({ callerAgent: resA.key, thread: resA2.key, model: 'hijacked-model', prompt: 'hi' });
  } catch (err) {
    modelMutateRunBlocked = /not allowed to mutate model|depth limit/.test(err.message);
  }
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

  saveProvider({
    id: 'guard-prov',
    name: 'Guard Prov',
    endpoints: { openai: 'https://guard-prov.example/v1' },
    apiKey: 'sk-test-guard-prov',
    models: ['guard-model-a', 'guard-model-b'],
  });
  const resProv = await resolveThread({
    cwd: rootA,
    topic: 'prov-worker',
    cli: 'codex',
    provider: 'guard-prov',
    model: 'guard-model-a',
  });
  let provSameModelAllowed = false;
  try {
    scopeArgs('run', asA({ thread: resProv.key, model: 'guard-model-a', prompt: 'hi' }));
    provSameModelAllowed = true;
  } catch {
    provSameModelAllowed = false;
  }
  let provDiffModelBlocked = false;
  try {
    scopeArgs('run', asA({ thread: resProv.key, model: 'guard-model-b', prompt: 'hi' }));
  } catch (err) {
    provDiffModelBlocked = /not allowed to mutate model/.test(err.message);
  }
  removeProvider('guard-prov');
  check(
    'P0-2a2: managed guard compares provider.model on provider-backed threads (allows same model, blocks different model)',
    provSameModelAllowed && provDiffModelBlocked,
  );

  const prevManagedEnv = process.env.HARNESS_BUS_MANAGED_AGENT;
  const prevManagedTok = process.env.HARNESS_BUS_MANAGED_TOKEN;
  process.env.HARNESS_BUS_MANAGED_AGENT = resA.key;
  delete process.env.HARNESS_BUS_MANAGED_TOKEN;
  const cliErrors = [];
  const io = { out: () => {}, err: (m) => cliErrors.push(m) };
  let initExit = 0;
  let uninstallExit = 0;
  let uiExitByAgent = 0;
  let stopExitByAgent = 0;
  let uiExitByToken = 0;
  let stopExitByToken = 0;
  try {
    initExit = await runCli(['init', '--reset-custom'], io);
    uninstallExit = await runCli(['uninstall'], io);
    uiExitByAgent = await runCli(['ui', '--no-open'], io);
    stopExitByAgent = await runCli(['stop'], io);
    delete process.env.HARNESS_BUS_MANAGED_AGENT;
    process.env.HARNESS_BUS_MANAGED_TOKEN = 'tok-cli-gate-check';
    uiExitByToken = await runCli(['ui', '--no-open'], io);
    stopExitByToken = await runCli(['stop'], io);
  } finally {
    if (prevManagedEnv === undefined) delete process.env.HARNESS_BUS_MANAGED_AGENT;
    else process.env.HARNESS_BUS_MANAGED_AGENT = prevManagedEnv;
    if (prevManagedTok === undefined) delete process.env.HARNESS_BUS_MANAGED_TOKEN;
    else process.env.HARNESS_BUS_MANAGED_TOKEN = prevManagedTok;
  }
  check(
    'P0-2b: managed child agent is blocked from hbus init, uninstall, ui, and stop via agent or token env',
    initExit === 1 &&
      uninstallExit === 1 &&
      uiExitByAgent === 1 &&
      stopExitByAgent === 1 &&
      uiExitByToken === 1 &&
      stopExitByToken === 1 &&
      cliErrors.length >= 6,
  );

  // Gate 2: Managed token attestation, forgery/invalid/tokenless rejection, and zero token leakage
  {
    const { token: gateTok } = issueManagedToken(resA.key);
    const badTok = 'bad-managed-token-secret-999';
    const bound = scopeArgs('thread.list', { callerToken: gateTok, caller: 'user' });
    const tokenBoundOk =
      bound.callerAgent === resA.key &&
      bound.caller === 'managed' &&
      bound._scopedWorkspaceId === wsA &&
      !('callerToken' in bound);

    let mismatchDenied = false;
    try {
      scopeArgs('thread.list', { callerToken: gateTok, callerAgent: resB.key });
    } catch (err) {
      mismatchDenied = /callerAgent mismatch with managed token/.test(err.message);
    }

    let invalidDenied = false;
    try {
      scopeArgs('thread.list', { callerToken: badTok, callerAgent: resA.key });
    } catch (err) {
      invalidDenied = /invalid managed agent token/.test(err.message);
    }

    let tokenlessAgentDenied = false;
    try {
      scopeArgs('thread.list', { callerAgent: resB.key });
    } catch (err) {
      tokenlessAgentDenied = /requires a valid managed token/.test(err.message);
    }

    let tokenlessManagedDenied = false;
    try {
      scopeArgs('thread.list', { caller: 'managed' });
    } catch (err) {
      tokenlessManagedDenied = /requires a valid managed token/.test(err.message);
    }

    revokeManagedTokens(resA.key);
    let revokedDenied = false;
    try {
      scopeArgs('thread.list', { callerToken: gateTok });
    } catch (err) {
      revokedDenied = /invalid managed agent token/.test(err.message);
    }

    const auditRaw = JSON.stringify(readAudits(200));
    const zeroTokenLeak = !auditRaw.includes(gateTok) && !auditRaw.includes(badTok);
    check(
      'Gate 2a: managed token attests identity, blocks tokenless/mismatched/invalid/revoked requests, and never leaks callerToken',
      tokenBoundOk &&
        mismatchDenied &&
        invalidDenied &&
        tokenlessAgentDenied &&
        tokenlessManagedDenied &&
        revokedDenied &&
        resolveManagedToken(gateTok) === null &&
        zeroTokenLeak,
      JSON.stringify({ tokenBoundOk, mismatchDenied, invalidDenied, tokenlessAgentDenied, tokenlessManagedDenied, revokedDenied, zeroTokenLeak }),
    );
    tokA = issueManagedToken(resA.key).token;
  }

  // Gate 2: Non-jobId events (threads.changed / queue.changed) must NOT be delivered to unsubscribed plain sockets
  {
    const plainEvents = [];
    const subEvents = [];
    const plainSock = { destroyed: false, writableLength: 0, write: (line) => plainEvents.push(JSON.parse(line)) };
    const subSock = { destroyed: false, writableLength: 0, write: (line) => subEvents.push(JSON.parse(line)) };
    addClient(plainSock);
    addClient(subSock);
    subscribe(subSock, '*');
    try {
      publish(allocEvent('threads.changed', { workspaceId: wsB, thread: resB.key }));
      publish(allocEvent('queue.changed', { thread: resB.key, waiting: [{ jobId: 'jb1', text: 'secret wsB prompt' }] }));
    } finally {
      dropClient(plainSock);
      dropClient(subSock);
    }
    check(
      'Gate 2b: non-jobId events are delivered only to global subscribers, never unsubscribed plain sockets',
      plainEvents.length === 0 &&
        subEvents.length === 2 &&
        subEvents[0].event === 'threads.changed' &&
        subEvents[1].event === 'queue.changed',
      JSON.stringify({ plain: plainEvents.length, sub: subEvents.length }),
    );
  }

  // Gate 2: provider.list filters usedBy strictly to caller's workspace when called by a managed agent
  {
    const pOps = providerOps(ctx);
    saveProvider({
      id: 'sec-scoped-prov',
      name: 'Scoped Prov',
      endpoints: { openai: 'https://api.example.test/v1' },
      apiKey: 'sk-test-scoped-provider-1234',
      models: ['m-sec'],
      types: ['codex'],
    });
    try {
      await updateThread(resA2.key, { provider: 'sec-scoped-prov' });
      await updateThread(resB.key, { provider: 'sec-scoped-prov' });
      const unscoped = pOps['provider.list']().providers.find((p) => p.id === 'sec-scoped-prov');
      const scoped = pOps['provider.list'](scopeArgs('provider.list', asA())).providers.find((p) => p.id === 'sec-scoped-prov');
      check(
        'Gate 2c: provider.list filters usedBy to caller workspace for managed agents',
        unscoped.usedBy.includes(resA2.key) &&
          unscoped.usedBy.includes(resB.key) &&
          scoped.usedBy.includes(resA2.key) &&
          !scoped.usedBy.includes(resB.key),
        JSON.stringify({ unscoped: unscoped?.usedBy, scoped: scoped?.usedBy }),
      );
    } finally {
      await updateThread(resA2.key, { provider: null });
      await updateThread(resB.key, { provider: null });
      removeProvider('sec-scoped-prov');
    }
  }

  // Gate 2: Refused managed run/fanout at maxDepth=1 must NOT create/persist an orphan thread; idle warm-pool token cannot delegate
  {
    const beforeThreads = listWorkspaces({ cwd: rootA })[0].threads.length;
    const beforePoolSize = pool.size;
    Object.defineProperty(agentA, 'run', {
      value: { jobId: 'gate2d-parent', callDepth: 1, callChain: [resA.key], text: '', started: Date.now() },
      configurable: true,
    });
    let runRefused = false;
    try {
      await rOps.run(scopeArgs('run', asA({ cwd: rootA, topic: 'orphan-depth-test', cli: 'codex', prompt: 'recurse' })));
    } catch (err) {
      runRefused = /depth limit/.test(err.message);
    }
    const fanoutRes = await rOps.fanout(
      scopeArgs(
        'fanout',
        asA({
          cwd: rootA,
          prompt: 'fanout recurse',
          targets: [{ cli: 'codex' }, { cli: 'dsh' }],
        }),
      ),
    );
    const afterThreads = listWorkspaces({ cwd: rootA })[0].threads;
    const depthAudits = readAudits(200);
    const hasDepthAudit = depthAudits.some((a) => a.actor === `agent:${resA.key}` && a.op === 'run' && a.status === 'denied' && /depth limit/.test(a.detail ?? ''));

    // Circular delegation and managed run mutation denials are recorded in audit.jsonl
    let cycleDenied = false;
    try {
      await rOps.run(scopeArgs('run', asA({ thread: resA.key, prompt: 'self cycle', maxDepth: 3 })));
    } catch (err) {
      cycleDenied = /circular cross-CLI delegation/.test(err.message);
    }
    const prevDepth = process.env.AGENTD_MAX_DEPTH;
    process.env.AGENTD_MAX_DEPTH = '2';
    let runMutateDenied = false;
    try {
      await rOps.run(scopeArgs('run', asA({ cwd: rootA, topic: 'reviewer', cli: 'dsh', prompt: 'mutate', maxDepth: 2 })));
    } catch (err) {
      runMutateDenied = /not allowed to mutate/.test(err.message);
    }
    // Batch 1 #7a: once parent turn ends (warm-pool idle), even valid token + AGENTD_MAX_DEPTH=3 cannot delegate
    delete agentA.run;
    process.env.AGENTD_MAX_DEPTH = '3';
    let staleTurnDenied = false;
    try {
      await rOps.run(scopeArgs('run', asA({ thread: resA2.key, prompt: 'after-turn delegate', maxDepth: 3 })));
    } catch (err) {
      staleTurnDenied = /no active turn for cross-CLI delegation/.test(err.message);
    } finally {
      if (prevDepth === undefined) delete process.env.AGENTD_MAX_DEPTH;
      else process.env.AGENTD_MAX_DEPTH = prevDepth;
    }
    const postAudits = readAudits(200);
    const hasCycleAudit = postAudits.some((a) => a.actor === `agent:${resA.key}` && a.op === 'run' && a.status === 'denied' && /circular cross-CLI delegation/.test(a.detail ?? ''));
    const hasMutateAudit = postAudits.some(
      (a) => a.actor === `agent:${resA.key}` && a.op === 'run' && a.target === 'reviewer' && a.status === 'denied' && /not allowed to mutate/.test(a.detail ?? ''),
    );
    const hasStaleTurnAudit = postAudits.some(
      (a) => a.actor === `agent:${resA.key}` && a.op === 'run' && a.status === 'denied' && /no active turn/.test(a.detail ?? ''),
    );
    check(
      'Gate 2d: refused managed run/fanout creates zero orphan threads and audits depth/cycle/mutate/idle-turn denials',
      runRefused &&
        fanoutRes.succeeded === 0 &&
        fanoutRes.failed === 2 &&
        afterThreads.length === beforeThreads &&
        pool.size === beforePoolSize &&
        !afterThreads.some((t) => t.topic === 'orphan-depth-test') &&
        hasDepthAudit &&
        cycleDenied &&
        hasCycleAudit &&
        runMutateDenied &&
        hasMutateAudit &&
        staleTurnDenied &&
        hasStaleTurnAudit,
      JSON.stringify({ runRefused, fanoutFailed: fanoutRes.failed, hasDepthAudit, cycleDenied, hasCycleAudit, runMutateDenied, hasMutateAudit, staleTurnDenied, hasStaleTurnAudit }),
    );

    // Managed child agents cannot bypass thread.new prohibition via reset:true on run or fanout
    let runResetDenied = false;
    try {
      scopeArgs('run', asA({ thread: resA2.key, prompt: 'wipe it', reset: true }));
    } catch (err) {
      runResetDenied = /not allowed to reset/.test(err.message);
    }
    let fanoutResetDenied = false;
    try {
      scopeArgs(
        'fanout',
        asA({
          cwd: rootA,
          prompt: 'wipe via fanout',
          targets: [{ cli: 'codex', topic: 'coder', reset: true }],
        }),
      );
    } catch (err) {
      fanoutResetDenied = /not allowed to reset/.test(err.message);
    }
    check(
      'Gate 2f: managed child agent cannot bypass thread.new block via reset:true in run or fanout',
      runResetDenied && fanoutResetDenied,
      JSON.stringify({ runResetDenied, fanoutResetDenied }),
    );
  }

  // Gate 2: Managed agent calling thread.list / run / fanout from a subdirectory stays bound to callerWs.root
  {
    const subDirA = join(rootA, 'packages', 'subapp');
    const nestedDirA = join(subDirA, 'src');
    mkdirSync(nestedDirA, { recursive: true });

    const listFromSub = tOps['thread.list'](scopeArgs('thread.list', asA({ cwd: subDirA })));
    const listSubOk = listFromSub.workspaces.length === 1 && listFromSub.workspaces[0].id === wsA;

    const runSubArgs = scopeArgs('run', asA({ cwd: subDirA, dir: 'src', prompt: 'hi' }));
    const fanSubArgs = scopeArgs(
      'fanout',
      asA({
        cwd: subDirA,
        prompt: 'hi',
        targets: [{ cli: 'codex', dir: 'src' }, 'dsh'],
      }),
    );
    const composeOk =
      runSubArgs.cwd === resA.thread.workspaceRoot &&
      runSubArgs.dir === 'packages/subapp/src' &&
      fanSubArgs.cwd === resA.thread.workspaceRoot &&
      fanSubArgs.dir === 'packages/subapp' &&
      fanSubArgs.targets[0].cwd === resA.thread.workspaceRoot &&
      fanSubArgs.targets[0].dir === 'packages/subapp/src' &&
      listWorkspaces().length === 2;

    let subEscapeDenied = false;
    try {
      scopeArgs('run', asA({ cwd: subDirA, dir: '../../../outside', topic: 'esc', prompt: 'hi' }));
    } catch (err) {
      subEscapeDenied = /escapes workspace root/.test(err.message);
    }

    check(
      'Gate 2e: managed calls from subdirectory normalize to callerWs.root + composed dir without spawning sub-workspaces',
      listSubOk && composeOk && subEscapeDenied,
      JSON.stringify({ listSubOk, composeOk, subEscapeDenied }),
    );
  }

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
  const webFiles = [
    ...collectFiles(join(MONO_ROOT, 'packages', 'web', 'src')),
    join(MONO_ROOT, 'packages', 'web', 'index.html'),
  ];
  const RAW_HTML_SINK_RE =
    /\bdangerouslySetInnerHTML\b|\.(?:innerHTML|outerHTML)\s*=|\binsertAdjacentHTML\s*\(|\bdocument\.write(?:ln)?\s*\(|\beval\s*\(|\bnew\s+Function\s*\(|['"]rehype-raw['"]/;
  const rawHtmlHits = webFiles.filter((f) => RAW_HTML_SINK_RE.test(readFileSync(f, 'utf8')));
  check(
    'Injection-3 (XSS): web frontend source and index.html contain zero raw HTML or dynamic code injection sinks',
    rawHtmlHits.length === 0,
    rawHtmlHits.join(', '),
  );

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
