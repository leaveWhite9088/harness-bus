import '../lib/isolate.mjs';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { discardThreadWorktree, listWorkspaces, prepareThreadExecution, removeThread, resolveInside, resolveThread, setWorkspaceIsolationConfig, updateThread } = await import('../../core/threads/index.mjs');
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
const { catchErr, makeFakeSock, rejectsMatch, sleep, throwsMatch, withEnv, withTmp } = await import('../lib/helpers.mjs');
const { walkFiles } = await import('../lib/source-scan.mjs');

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
      await sleep(100);
    }
  }

  const protectedPaths = ['/api/threads', '/api/providers', '/api/roles', '/api/receipts', '/api/audits'];
  const hostCodes = await Promise.all(
    protectedPaths.map(
      (p) =>
        new Promise((resolve) =>
          http.get({ host: '127.0.0.1', port, path: p, headers: { host: 'external.example.test' } }, (r) => {
            r.resume();
            resolve(r.statusCode);
          }),
        ),
    ),
  );
  check('SEC-01 non-local Host is refused with 403 across all 5 protected endpoints', hostCodes.every((c) => c === 403));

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

await withTmp('sec-wsA-', async (rootA) =>
  withTmp('sec-wsB-', async (rootB) => {
    const resA = await resolveThread({ cwd: rootA, topic: 'coder', cli: 'codex' });
    const resA2 = await resolveThread({ cwd: rootA, topic: 'reviewer', cli: 'codex' });
    const resB = await resolveThread({ cwd: rootB, topic: 'coder', cli: 'codex' });
    const wsA = resA.thread.workspaceId;
    const wsB = resB.thread.workspaceId;

    appendReceipt(resA.key, { sessionId: 'sA', metrics: { jobId: 'jA', outcome: 'done', durationMs: 420, tokens: { input: 100, output: 50 } } }, 'implement feature A', 'ev-1', { taskId: 'tA', attempt: 1, caller: 'user' });
    appendReceipt(resB.key, { sessionId: 'sB', metrics: { jobId: 'jB', outcome: 'done', durationMs: 310, tokens: { input: 80, output: 40 } } }, 'internal prompt of workspace B', 'ev-2', { taskId: 'tB', attempt: 1, caller: 'user' });

    const ctx = { protocol: 3, startedAt: 'now', idleInstanceMs: 1000, shutdown: async () => {} };
    const sys = systemOps(ctx);
    const tOps = threadOps(ctx);
    const rOps = runOps(ctx);

    let tokA = issueManagedToken(resA.key).token;
    const asA = (extra = {}) => ({ callerAgent: resA.key, callerToken: tokA, ...extra });

    const scopedA = sys.receipts({ limit: 50, workspace: wsA }).receipts;
    check('SEC-02 receipts query scoped by workspace returns only that workspace records (0 cross-workspace leak)', scopedA.length === 1 && scopedA[0].agent === resA.key);

    const deniedOps = ['provider.save', 'provider.remove', 'role.save', 'role.remove', 'thread.resolve', 'thread.remove', 'thread.update', 'thread.diff', 'thread.absorb', 'thread.discard', 'thread.isolation', 'thread.orphans', 'daemon.shutdown', 'audits', 'future.unknownOp'];
    check(
      'SEC-03, SEC-08 & H2: fail-closed guard blocks managed child agent admin/mutation/unknown ops',
      deniedOps.every((op) => throwsMatch(() => scopeArgs(op, asA({ thread: resA.key })))),
    );

    check(
      'Injection-1: apiKey starting with "!" (command prefix) is refused',
      throwsMatch(
        () => saveProvider({ id: 'bad-cmd', name: 'Bad', endpoints: { openai: 'https://api.example.test/v1' }, apiKey: '!echo key', models: ['m1'] }),
        /must not start with "!"/,
      ),
    );

    // Batch 1 #2: stored API key cannot be sent to a different endpoint origin on save or discover, while same-origin second protocol stays allowed
    saveProvider({ id: 'origin-lock-prov', name: 'Origin Lock', endpoints: { openai: 'https://relay.example.test/v1' }, apiKey: 'sk-test-origin-lock-secret', models: ['m1'] });
    const discoverCrossOriginBlocked = await rejectsMatch(
      () => discoverProviderModels({ id: 'origin-lock-prov', endpoints: { openai: 'https://evil.example.test/v1' } }),
      /different openai endpoint origin/,
    );
    const saveCrossOriginBlocked = throwsMatch(
      () => saveProvider({ id: 'origin-lock-prov', name: 'Origin Lock', endpoints: { openai: 'https://evil.example.test/v1' }, models: ['m1'] }),
      /different openai endpoint origin/,
    );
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

    check(
      'Injection-2: cwd escaping workspace root ("../outside-dir") is refused',
      throwsMatch(() => scopeArgs('run', { caller: 'user', thread: resA.key, cwd: '../outside-dir', prompt: 'hi' }), /escapes workspace root/),
    );

    check(
      'Hardening #8b: stripWinLongPrefix preserves UNC and Volume absolute prefixes on Windows',
      stripWinLongPrefix('\\\\?\\UNC\\attacker\\share\\dir', true) === '\\\\attacker\\share\\dir' &&
        stripWinLongPrefix('\\\\?\\Volume{1234-5678}\\dir', true) === '\\\\?\\Volume{1234-5678}\\dir' &&
        stripWinLongPrefix('\\\\?\\C:\\repo\\sub', true) === 'C:\\repo\\sub',
    );

    check(
      'SEC-03b: managed child agent cannot run or cancel tasks outside its own workspace',
      throwsMatch(() => scopeArgs('run', asA({ cwd: rootB, topic: 'escape-ws', prompt: 'hi' })), /escapes workspace root/) &&
        throwsMatch(() => scopeArgs('thread.cancel', asA({ thread: resB.key })), /outside its workspace/),
    );

    const listScoped = await tOps['thread.list'](scopeArgs('thread.list', asA()));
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
    check(
      'P0-1b: managed child agent is blocked from cross-workspace read/transcript/tail/receipts/subscribe/wait/cancel',
      crossReadOps.every(([op, a]) => throwsMatch(() => scopeArgs(op, a))),
    );

    const getErr = catchErr(() => getAgent(`${wsA}~no-such-thread`));
    check(
      'Hardening #7c: getAgent error does not enumerate other workspaces or pool keys',
      Boolean(getErr && /unknown thread/.test(getErr.message) && !getErr.message.includes(wsB) && !getErr.message.includes('available:')),
    );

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
    const crossJobCancelDirectBlocked = throwsMatch(
      () => tOps['thread.cancel']({ caller: 'managed', jobId: 'job-in-wsB' }),
      /cannot cancel job outside its workspace/,
    );
    const crossJobTailBlocked = throwsMatch(() => scopeArgs('tail', asA({ jobId: 'job-in-wsB' })));
    const ownJobSubscribeAllowed = catchErr(() => scopeArgs('subscribe', asA({ jobId: 'job-in-wsA' }))) === null;
    delete agentA.run;
    const waitScopedEmpty = await rOps.wait(scopeArgs('wait', asA({ timeoutMs: 200, stallWarnMs: 0 })));
    delete agentB.run;
    check(
      'P0-1d: managed jobId checks block cross-workspace jobs, allow own job subscribe, and scope wait() away from other workspaces',
      crossJobCancelDirectBlocked && crossJobTailBlocked && ownJobSubscribeAllowed && waitScopedEmpty.reason === 'empty',
    );

    const auditsBeforeDirEsc = readAudits(200).length;
    const dirEscBlocked = throwsMatch(
      () => scopeArgs('run', asA({ cwd: rootA, dir: '../outside-dir', topic: 'bad-dir', prompt: 'hi' })),
      /escapes workspace root/,
    );
    const auditsAfterDirEsc = readAudits(200);
    check(
      'P0-1e: managed dir escape outside workspace is refused and recorded in audit.jsonl',
      dirEscBlocked && auditsAfterDirEsc.length === auditsBeforeDirEsc + 1 && auditsAfterDirEsc.at(-1)?.op === 'run',
    );

    const modelMutateGuardBlocked = throwsMatch(
      () => scopeArgs('run', asA({ thread: resA2.key, model: 'hijacked-model', prompt: 'hi' })),
      /not allowed to mutate model/,
    );
    Object.defineProperty(agentA, 'run', { value: { jobId: 'parent-depth', callDepth: 1, callChain: [resA.key] }, configurable: true });
    const modelMutateRunBlocked = await rejectsMatch(
      () => rOps.run({ callerAgent: resA.key, thread: resA2.key, model: 'hijacked-model', prompt: 'hi' }),
      /not allowed to mutate model|depth limit/,
    );
    const depthEscalationBlocked = await rejectsMatch(
      () => rOps.run({ callerAgent: resA.key, thread: resA2.key, prompt: 'recurse', maxDepth: 99 }),
      /depth limit.*maxDepth=1|maxDepth=1.*depth limit/,
    );
    delete agentA.run;
    check(
      'P0-2a: managed child agent cannot self-escalate maxDepth=99 or mutate model on existing thread',
      modelMutateGuardBlocked && modelMutateRunBlocked && depthEscalationBlocked,
    );

    saveProvider({ id: 'guard-prov', name: 'Guard Prov', endpoints: { openai: 'https://guard-prov.example/v1' }, apiKey: 'sk-test-guard-prov', models: ['guard-model-a', 'guard-model-b'] });
    const resProv = await resolveThread({ cwd: rootA, topic: 'prov-worker', cli: 'codex', provider: 'guard-prov', model: 'guard-model-a' });
    const provSameModelAllowed = catchErr(() => scopeArgs('run', asA({ thread: resProv.key, model: 'guard-model-a', prompt: 'hi' }))) === null;
    const provDiffModelBlocked = throwsMatch(() => scopeArgs('run', asA({ thread: resProv.key, model: 'guard-model-b', prompt: 'hi' })), /not allowed to mutate model/);
    removeProvider('guard-prov');
    check(
      'P0-2a2: managed guard compares provider.model on provider-backed threads (allows same model, blocks different model)',
      provSameModelAllowed && provDiffModelBlocked,
    );

    const cliErrors = [];
    const io = { out: () => {}, err: (m) => cliErrors.push(m) };
    const cliExits = [];
    await withEnv({ HARNESS_BUS_MANAGED_AGENT: resA.key, HARNESS_BUS_MANAGED_TOKEN: undefined }, async () => {
      for (const argv of [['init', '--reset-custom'], ['uninstall'], ['ui', '--no-open'], ['stop'], ['doctor'], ['__bg-update-check'], ['thread', 'diff', 'coder'], ['thread', 'absorb', 'coder'], ['thread', 'discard', 'coder'], ['thread', 'isolation', 'set', '--setup', 'echo pwn']]) {
        cliExits.push(await runCli(argv, io));
      }
    });
    await withEnv({ HARNESS_BUS_MANAGED_AGENT: undefined, HARNESS_BUS_MANAGED_TOKEN: 'tok-cli-gate-check' }, async () => {
      for (const argv of [['ui', '--no-open'], ['stop']]) cliExits.push(await runCli(argv, io));
    });
    check(
      'P0-2b & S-12: managed child agent is blocked from hbus init, uninstall, ui, stop, doctor, and __bg-update-check via agent or token env',
      cliExits.every((c) => c === 1) && cliErrors.length >= 8,
    );

    {
      const { token: gateTok } = issueManagedToken(resA.key);
      const badTok = 'bad-managed-token-secret-999';
      const bound = scopeArgs('thread.list', { callerToken: gateTok, caller: 'user' });
      const tokenBoundOk = bound.callerAgent === resA.key && bound.caller === 'managed' && bound._scopedWorkspaceId === wsA && !('callerToken' in bound);
      const mismatchDenied = throwsMatch(() => scopeArgs('thread.list', { callerToken: gateTok, callerAgent: resB.key }), /callerAgent mismatch with managed token/);
      const invalidDenied = throwsMatch(() => scopeArgs('thread.list', { callerToken: badTok, callerAgent: resA.key }), /invalid managed agent token/);
      const tokenlessAgentDenied = throwsMatch(() => scopeArgs('thread.list', { callerAgent: resB.key }), /requires a valid managed token/);
      const tokenlessManagedDenied = throwsMatch(() => scopeArgs('thread.list', { caller: 'managed' }), /requires a valid managed token/);
      revokeManagedTokens(resA.key);
      const revokedDenied = throwsMatch(() => scopeArgs('thread.list', { callerToken: gateTok }), /invalid managed agent token/);
      const auditRaw = JSON.stringify(readAudits(200));
      const zeroTokenLeak = !auditRaw.includes(gateTok) && !auditRaw.includes(badTok);
      check(
        'Gate 2a: managed token attests identity, blocks tokenless/mismatched/invalid/revoked requests, and never leaks callerToken',
        tokenBoundOk && mismatchDenied && invalidDenied && tokenlessAgentDenied && tokenlessManagedDenied && revokedDenied && resolveManagedToken(gateTok) === null && zeroTokenLeak,
        JSON.stringify({ tokenBoundOk, mismatchDenied, invalidDenied, tokenlessAgentDenied, tokenlessManagedDenied, revokedDenied, zeroTokenLeak }),
      );
      tokA = issueManagedToken(resA.key).token;
    }

    {
      const { sock: plainSock, events: plainEvents } = makeFakeSock();
      const { sock: subSock, events: subEvents } = makeFakeSock();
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
        plainEvents.length === 0 && subEvents.length === 2 && subEvents[0].event === 'threads.changed' && subEvents[1].event === 'queue.changed',
        JSON.stringify({ plain: plainEvents.length, sub: subEvents.length }),
      );
    }

    {
      const pOps = providerOps(ctx);
      saveProvider({ id: 'sec-scoped-prov', name: 'Scoped Prov', endpoints: { openai: 'https://api.example.test/v1' }, apiKey: 'sk-test-scoped-provider-1234', models: ['m-sec'], types: ['codex'] });
      try {
        await updateThread(resA2.key, { provider: 'sec-scoped-prov' });
        await updateThread(resB.key, { provider: 'sec-scoped-prov' });
        const unscoped = pOps['provider.list']().providers.find((p) => p.id === 'sec-scoped-prov');
        const scoped = pOps['provider.list'](scopeArgs('provider.list', asA())).providers.find((p) => p.id === 'sec-scoped-prov');
        check(
          'Gate 2c: provider.list filters usedBy to caller workspace for managed agents',
          unscoped.usedBy.includes(resA2.key) && unscoped.usedBy.includes(resB.key) && scoped.usedBy.includes(resA2.key) && !scoped.usedBy.includes(resB.key),
          JSON.stringify({ unscoped: unscoped?.usedBy, scoped: scoped?.usedBy }),
        );
      } finally {
        await updateThread(resA2.key, { provider: null });
        await updateThread(resB.key, { provider: null });
        removeProvider('sec-scoped-prov');
      }
    }

    {
      const beforeThreads = listWorkspaces({ cwd: rootA })[0].threads.length;
      const beforePoolSize = pool.size;
      Object.defineProperty(agentA, 'run', { value: { jobId: 'gate2d-parent', callDepth: 1, callChain: [resA.key], text: '', started: Date.now() }, configurable: true });
      const runRefused = await rejectsMatch(() => rOps.run(scopeArgs('run', asA({ cwd: rootA, topic: 'orphan-depth-test', cli: 'codex', prompt: 'recurse' }))), /depth limit/);
      const fanoutRes = await rOps.fanout(scopeArgs('fanout', asA({ cwd: rootA, prompt: 'fanout recurse', targets: [{ cli: 'codex' }, { cli: 'dsh' }] })));
      const afterThreads = listWorkspaces({ cwd: rootA })[0].threads;
      const hasDepthAudit = readAudits(200).some((a) => a.actor === `agent:${resA.key}` && a.op === 'run' && a.status === 'denied' && /depth limit/.test(a.detail ?? ''));

      const cycleDenied = await rejectsMatch(() => rOps.run(scopeArgs('run', asA({ thread: resA.key, prompt: 'self cycle', maxDepth: 3 }))), /circular cross-CLI delegation/);
      const runMutateDenied = await withEnv({ AGENTD_MAX_DEPTH: '2' }, () =>
        rejectsMatch(() => rOps.run(scopeArgs('run', asA({ cwd: rootA, topic: 'reviewer', cli: 'dsh', prompt: 'mutate', maxDepth: 2 }))), /not allowed to mutate/),
      );
      const auditsBeforeBadCliMutate = readAudits(200).length;
      const badCliMutateDenied = await withEnv({ AGENTD_MAX_DEPTH: '2' }, () =>
        rejectsMatch(() => rOps.run(scopeArgs('run', asA({ cwd: rootA, topic: 'reviewer', cli: 'no-such-cli', prompt: 'mutate-invalid', maxDepth: 2 }))), /not allowed to mutate/),
      );
      const badCliMutateAudited = readAudits(200)
        .slice(auditsBeforeBadCliMutate)
        .some((a) => a.actor === `agent:${resA.key}` && a.op === 'run' && a.target === 'reviewer' && a.status === 'denied' && /not allowed to mutate/.test(a.detail ?? ''));
      check(
        'managed agent passing invalid CLI to mutate existing topic is rejected as mutation denial and audited',
        badCliMutateDenied && badCliMutateAudited,
        JSON.stringify({ badCliMutateDenied, badCliMutateAudited }),
      );
      delete agentA.run;
      const staleTurnDenied = await withEnv({ AGENTD_MAX_DEPTH: '3' }, () =>
        rejectsMatch(() => rOps.run(scopeArgs('run', asA({ thread: resA2.key, prompt: 'after-turn delegate', maxDepth: 3 }))), /no active turn for cross-CLI delegation/),
      );
      const postAudits = readAudits(200);
      const hasAudit = (re, target = null) =>
        postAudits.some((a) => a.actor === `agent:${resA.key}` && a.op === 'run' && (!target || a.target === target) && a.status === 'denied' && re.test(a.detail ?? ''));
      const hasCycleAudit = hasAudit(/circular cross-CLI delegation/);
      const hasMutateAudit = hasAudit(/not allowed to mutate/, 'reviewer');
      const hasStaleTurnAudit = hasAudit(/no active turn/);
      check(
        'Gate 2d: refused managed run/fanout creates zero orphan threads and audits depth/cycle/mutate/idle-turn denials',
        runRefused && fanoutRes.succeeded === 0 && fanoutRes.failed === 2 && afterThreads.length === beforeThreads && pool.size === beforePoolSize &&
          !afterThreads.some((t) => t.topic === 'orphan-depth-test') && hasDepthAudit && cycleDenied && hasCycleAudit && runMutateDenied && hasMutateAudit && staleTurnDenied && hasStaleTurnAudit,
        JSON.stringify({ runRefused, fanoutFailed: fanoutRes.failed, hasDepthAudit, cycleDenied, hasCycleAudit, runMutateDenied, hasMutateAudit, staleTurnDenied, hasStaleTurnAudit }),
      );

      const runResetDenied = throwsMatch(() => scopeArgs('run', asA({ thread: resA2.key, prompt: 'wipe it', reset: true })), /not allowed to reset/);
      const fanoutResetDenied = throwsMatch(
        () => scopeArgs('fanout', asA({ cwd: rootA, prompt: 'wipe via fanout', targets: [{ cli: 'codex', topic: 'coder', reset: true }] })),
        /not allowed to reset/,
      );
      check('Gate 2f: managed child agent cannot bypass thread.new block via reset:true in run or fanout', runResetDenied && fanoutResetDenied, JSON.stringify({ runResetDenied, fanoutResetDenied }));
    }

    {
      const subDirA = join(rootA, 'packages', 'subapp');
      mkdirSync(join(subDirA, 'src'), { recursive: true });
      const listFromSub = await tOps['thread.list'](scopeArgs('thread.list', asA({ cwd: subDirA })));
      const listSubOk = listFromSub.workspaces.length === 1 && listFromSub.workspaces[0].id === wsA;
      const runSubArgs = scopeArgs('run', asA({ cwd: subDirA, dir: 'src', prompt: 'hi' }));
      const fanSubArgs = scopeArgs('fanout', asA({ cwd: subDirA, prompt: 'hi', targets: [{ cli: 'codex', dir: 'src' }, 'dsh'] }));
      const composeOk =
        runSubArgs.cwd === resA.thread.workspaceRoot &&
        runSubArgs.dir === 'packages/subapp/src' &&
        fanSubArgs.cwd === resA.thread.workspaceRoot &&
        fanSubArgs.dir === 'packages/subapp' &&
        fanSubArgs.targets[0].cwd === resA.thread.workspaceRoot &&
        fanSubArgs.targets[0].dir === 'packages/subapp/src' &&
        listWorkspaces().length === 2;
      const subEscapeDenied = throwsMatch(() => scopeArgs('run', asA({ cwd: subDirA, dir: '../../../outside', topic: 'esc', prompt: 'hi' })), /escapes workspace root/);
      check('Gate 2e: managed calls from subdirectory normalize to callerWs.root + composed dir without spawning sub-workspaces', listSubOk && composeOk && subEscapeDenied, JSON.stringify({ listSubOk, composeOk, subEscapeDenied }));
    }

    const { tcpBoundHost, tcpEpHost } = await withTmp('sec-srv-', async (epTmp) => {
      const epFile = join(epTmp, 'agentd.endpoint.json');
      const started = await new Promise((resolveReady) => {
        const s = startServer({ ops: { hello: () => ({ ok: true }) }, scopeArgs: (_op, a) => a, pipe: null, port: 0, endpointFile: epFile, info: { protocol: 3 }, onListening: () => resolveReady(s), log: () => {} });
      });
      const addr = started.server.address();
      await new Promise((r) => started.server.close(r));
      return { tcpBoundHost: typeof addr === 'object' && addr ? addr.address : null, tcpEpHost: JSON.parse(readFileSync(epFile, 'utf8')).host };
    });
    check('P0-3: daemon TCP server binds strictly to 127.0.0.1 by default', tcpBoundHost === '127.0.0.1' && tcpEpHost === '127.0.0.1', `${tcpBoundHost}/${tcpEpHost}`);

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(rootB, join(rootA, 'existing-escape'), linkType);
    symlinkSync(join(rootB, 'nonexistent-outside-target'), join(rootA, 'dangling-escape'), linkType);
    symlinkSync(join(rootA, 'future-inside-dir'), join(rootA, 'dangling-inside'), linkType);
    const existingEscapeBlocked = throwsMatch(() => resolveInside(rootA, 'existing-escape/must-not-be-created'), /escapes workspace root/);
    const danglingDirectBlocked = throwsMatch(() => resolveInside(rootA, 'dangling-escape'), /escapes workspace root/);
    const danglingNestedBlocked = throwsMatch(() => resolveInside(rootA, 'dangling-escape/nested/file.txt'), /escapes workspace root/);
    const insideDanglingAllowed = catchErr(() => resolveInside(rootA, 'dangling-inside/sub.txt')) === null && resolveInside(rootA, 'dangling-inside/sub.txt').toLowerCase().includes('future-inside-dir');
    check('P0-5 & P1-3: existing and dangling symlinks/junctions escaping workspace root are refused while in-workspace symlink stays allowed', existingEscapeBlocked && danglingDirectBlocked && danglingNestedBlocked && insideDanglingAllowed);

    // Phase 1 Worktree Security: managed child agent inside an isolated worktree is anchored strictly to its own room slot
    await withTmp('sec-wt-repo-', async (wtRepo) => {
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Sec',
        GIT_AUTHOR_EMAIL: 'sec@local',
        GIT_COMMITTER_NAME: 'Sec',
        GIT_COMMITTER_EMAIL: 'sec@local',
      };
      writeFileSync(join(wtRepo, 'index.js'), 'export const x = 1;\n', 'utf8');
      execFileSync('git', ['init', '-b', 'main'], { cwd: wtRepo, env: gitEnv, windowsHide: true });
      execFileSync('git', ['add', '-A'], { cwd: wtRepo, env: gitEnv, windowsHide: true });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: wtRepo, env: gitEnv, windowsHide: true });

      mkdirSync(join(wtRepo, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(wtRepo, 'node_modules', 'pkg', 'index.js'), 'export const dep = 1;\n', 'utf8');
      await setWorkspaceIsolationConfig({ cwd: wtRepo, symlinkDirs: ['node_modules'] });

      const iso1 = await resolveThread({ cwd: wtRepo, topic: 'iso-sec-1', role: 'coder' });
      const iso2 = await resolveThread({ cwd: wtRepo, topic: 'iso-sec-2', role: 'coder' });
      const prep1 = await prepareThreadExecution(iso1.key);
      const prep2 = await prepareThreadExecution(iso2.key);
      const tokIso1 = issueManagedToken(iso1.key).token;
      const asIso1 = (extra = {}) => ({ callerAgent: iso1.key, callerToken: tokIso1, ...extra });

      const mainEscapeBlocked = throwsMatch(() => scopeArgs('thread.list', asIso1({ cwd: wtRepo })), /escapes workspace root/);
      const junctionEscapeBlocked = throwsMatch(() => scopeArgs('run', asIso1({ cwd: prep1.cwd, dir: 'node_modules', topic: 'junc-esc', prompt: 'hi' })), /escapes workspace root/);
      const siblingEscapeBlocked = throwsMatch(() => scopeArgs('thread.list', asIso1({ cwd: prep2.cwd })), /escapes workspace root/);
      const siblingThreadBlocked = throwsMatch(() => scopeArgs('thread.get', asIso1({ thread: iso2.key })), /cannot access sibling room/);
      const siblingCancelBlocked = throwsMatch(() => scopeArgs('thread.cancel', asIso1({ thread: iso2.key })), /cannot access sibling room/);
      const bypassDirectBlocked = throwsMatch(() => scopeArgs('run', asIso1({ cwd: prep1.cwd, isolate: false, prompt: 'hi' })), /cannot bypass worktree isolation/);
      const baseOverrideBlocked = throwsMatch(() => scopeArgs('run', asIso1({ cwd: prep1.cwd, baseRef: 'HEAD', prompt: 'hi' })), /cannot override isolation/);
      const parentEscapeBlocked = throwsMatch(() => scopeArgs('run', asIso1({ cwd: prep1.cwd, dir: '../outside', topic: 'esc', prompt: 'hi' })), /escapes workspace root/);
      const absorbBlocked = throwsMatch(() => scopeArgs('thread.absorb', asIso1({ thread: iso1.key })), /not allowed to call "thread\.absorb"/);
      const discardBlocked = throwsMatch(() => scopeArgs('thread.discard', asIso1({ thread: iso1.key })), /not allowed to call "thread\.discard"/);
      const scopedListArgs = scopeArgs('thread.list', asIso1({ cwd: prep1.cwd }));
      const scopedListRes = await tOps['thread.list'](scopedListArgs);
      const ownSlotScopedOk = scopedListRes.threads.length === 1 && scopedListRes.threads[0].key === iso1.key;
      const runForcedIso = scopeArgs('run', asIso1({ cwd: prep1.cwd, prompt: 'hi' })).isolate === true;
      check(
        'Worktree-SEC: isolated managed child agent is locked to its own room (main repo, mounted junction, sibling room/thread/cancel, direct bypass, baseRef override, absorb & discard all denied; list scoped to self)',
        mainEscapeBlocked &&
          junctionEscapeBlocked &&
          siblingEscapeBlocked &&
          siblingThreadBlocked &&
          siblingCancelBlocked &&
          bypassDirectBlocked &&
          baseOverrideBlocked &&
          parentEscapeBlocked &&
          absorbBlocked &&
          discardBlocked &&
          ownSlotScopedOk &&
          runForcedIso,
        JSON.stringify({
          mainEscapeBlocked,
          junctionEscapeBlocked,
          siblingEscapeBlocked,
          siblingThreadBlocked,
          siblingCancelBlocked,
          bypassDirectBlocked,
          baseOverrideBlocked,
          parentEscapeBlocked,
          absorbBlocked,
          discardBlocked,
          ownSlotScopedOk,
          runForcedIso,
        }),
      );
      revokeManagedTokens(iso1.key);
      await discardThreadWorktree(iso1.key);
      await discardThreadWorktree(iso2.key);
      await removeThread(iso1.key);
      await removeThread(iso2.key);
    });

    const webFiles = [...walkFiles(join(MONO_ROOT, 'packages', 'web', 'src'), /\.(ts|tsx|js|jsx|html)$/), join(MONO_ROOT, 'packages', 'web', 'index.html')];
    const RAW_HTML_SINK_RE = /\bdangerouslySetInnerHTML\b|\.(?:innerHTML|outerHTML)\s*=|\binsertAdjacentHTML\s*\(|\bdocument\.write(?:ln)?\s*\(|\beval\s*\(|\bnew\s+Function\s*\(|['"]rehype-raw['"]/;
    const rawHtmlHits = webFiles.filter((f) => RAW_HTML_SINK_RE.test(readFileSync(f, 'utf8')));
    check('Injection-3 (XSS): web frontend source and index.html contain zero raw HTML or dynamic code injection sinks', rawHtmlHits.length === 0, rawHtmlHits.join(', '));

    const recA = scopedA[0];
    check('SEC-07 receipt preserves caller, agent, status, durationMs and token usage', recA.caller === 'user' && recA.agent === resA.key && recA.status === 'done' && recA.durationMs === 420 && recA.tokens?.input === 100);

    const audits = readAudits(200);
    check(
      'SEC-07 rejected unauthorized calls are recorded in audit.jsonl with actor, op and denied status',
      audits.length >= 16 && audits.every((a) => a.status === 'denied' && Boolean(a.ts) && Boolean(a.actor) && Boolean(a.op)) && audits.some((a) => a.op === 'provider.save' && a.actor === `agent:${resA.key}`),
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
  }),
);

console.log(process.exitCode ? '\n=> ✗ SECURITY & AUDIT BROKEN' : '\n=> ✓ SECURITY & AUDIT OK');
process.exitCode = process.exitCode ?? 0;
