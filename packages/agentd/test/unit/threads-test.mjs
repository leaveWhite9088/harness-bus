import '../lib/isolate.mjs';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { GLOBAL_DIR, instanceIdOf, workspacePath } = await import('../../core/base/index.mjs');
const { buildInstance, pool } = await import('../../core/pool/index.mjs');
const { removeProvider, saveProvider } = await import('../../core/providers/index.mjs');
const { reconcileJournal } = await import('../../core/records/index.mjs');
const { findThreadByKey, initThreads, listThreads, listWorkspaces, removeThread, resetThreadsForTest, resolveThread, setThreadHooks, sweepIdle, touchThreadByKey, updateThread } = await import('../../core/threads/index.mjs');
const { addClient, allocEvent, onEvent, publish, subscribe } = await import('../../daemon/events.mjs');
const { formatList, formatThreadDetail } = await import('../../cli/format.mjs');
const { providerOps } = await import('../../daemon/ops/providers.mjs');
const { runOps } = await import('../../daemon/ops/run.mjs');
const { systemOps } = await import('../../daemon/ops/system.mjs');
const { threadOps } = await import('../../daemon/ops/threads.mjs');
const { makeFakeSock, rejectsMatch, sleep, withEnv, withTmp } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== core/threads & runOps ===\n');

const expectBusy = (fn) => rejectsMatch(fn, /busy/);

await withTmp('hbus-threads-test-', async (tmp) => {
  const ws1 = join(tmp, 'app-alpha');
  const ws2 = join(tmp, 'app-beta');
  mkdirSync(ws1, { recursive: true });
  mkdirSync(ws2, { recursive: true });

  // 1. Named thread with Chinese topic creates stably & reuses across calls (including repeated/changed effort)
  const r1 = await resolveThread({ cwd: ws1, topic: '鉴权模块', cli: 'codex', role: 'reviewer', effort: 'high' });
  const r2 = await resolveThread({ cwd: ws1, topic: '鉴权模块', effort: 'high' });
  const r3 = await resolveThread({ cwd: ws1, topic: '鉴权模块', effort: 'medium' });
  check(
    'Chinese topic creates a persistent named thread and reuses it across calls',
    r1.created && !r2.created && r1.key === r2.key && r2.thread.topic === '鉴权模块' && r2.thread.effort === 'high',
    JSON.stringify({ r1: r1.key, r2: r2.key, topic: r2.thread.topic, effort: r2.thread.effort }),
  );
  check(
    'updating effort on existing named thread succeeds without getter-only TypeError',
    r3.thread.effort === 'medium' && pool.get(r1.key).preferEffort === 'medium',
    JSON.stringify({ effort: r3.thread.effort, preferEffort: pool.get(r1.key).preferEffort }),
  );

  // H1: health must not block behind a serialized PromptQueue task
  {
    const agent = pool.get(r1.key);
    let releaseQueue;
    const hold = agent.serialized(() => new Promise((r) => (releaseQueue = r)));
    await sleep(10);
    const sys = systemOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 1000, shutdown: async () => {} });
    const t0 = Date.now();
    const healthRes = await Promise.resolve(sys.health());
    const healthMs = Date.now() - t0;
    releaseQueue();
    await hold;
    check('H1: health returns immediately while PromptQueue is busy', healthMs < 500 && healthRes.threads.some((a) => a.agent === r1.key), `${healthMs}ms`);
  }

  // 2. Concurrent resolveThread for same topic does not race or create duplicates
  const [c1, c2] = await Promise.all([
    resolveThread({ cwd: ws1, topic: 'payment-fix', cli: 'claude' }),
    resolveThread({ cwd: ws1, topic: 'payment-fix', cli: 'claude' }),
  ]);
  check('concurrent resolveThread calls serialize cleanly without duplicate threads', c1.key === c2.key && c1.created !== c2.created, JSON.stringify({ c1: [c1.key, c1.created], c2: [c2.key, c2.created] }));

  // 3. No topic creates distinct ephemeral threads
  const [e1, e2] = await Promise.all([resolveThread({ cwd: ws1, cli: 'dsh' }), resolveThread({ cwd: ws1, cli: 'dsh' })]);
  check('omitting topic creates independent ephemeral threads', e1.key !== e2.key && e1.thread.ephemeral && e2.thread.ephemeral, `${e1.key} vs ${e2.key}`);

  // 4. Role preference picks default CLI when cli is omitted (isolated from host PATH/node_modules)
  const emptyInstallDir = join(tmp, 'empty-install');
  mkdirSync(emptyInstallDir, { recursive: true });
  const byRole = await withEnv(
    { AGENTD_NODE_MODULES: emptyInstallDir, AGENTD_BIN_PATH: emptyInstallDir, AGENTD_CLIS_FILE: join(tmp, 'missing-clis.json') },
    () => resolveThread({ cwd: ws2, topic: 'arch-review', role: 'architect' }),
  );
  check('role preferred CLI is used when cli is omitted', byRole.thread.type === 'claude' && byRole.thread.role === 'architect', JSON.stringify({ type: byRole.thread.type, role: byRole.thread.role }));

  // 5. Restart persistence: named threads AND recent ephemeral threads reload for dashboard inspection
  resetThreadsForTest();
  initThreads();
  const reloaded = listWorkspaces({ cwd: ws1 });
  const names = reloaded[0]?.threads.map((t) => t.topic) ?? [];
  const epCount = reloaded[0]?.threads.filter((t) => t.ephemeral).length ?? 0;
  check('initThreads restores named threads and keeps recent ephemeral review threads for dashboard review', names.includes('鉴权模块') && names.includes('payment-fix') && epCount === 2, JSON.stringify({ names, epCount }));

  // 6 & 7. Soft waitMs timeout transitions to async without cancelling; wait() resolves immediately on job.done
  const ops = runOps({});
  const stub = pool.get(r1.key);
  let resolveRun;
  let cancelCalled = false;
  stub.startPrompt = () => ({ jobId: 'job-soft-1', ahead: 0, done: new Promise((resolve) => (resolveRun = resolve)) });
  stub.cancel = () => { cancelCalled = true; };
  stub.tail = () => ({ jobId: 'job-soft-1', running: true, phase: 'tool', elapsedMs: 50, idleMs: 10, toolCalls: 1, openTools: 1, openToolMs: 10, openToolSummary: 'read', lastTool: 'read', recentTools: [] });

  const timed = await ops.run({ thread: r1.key, prompt: 'long task', waitMs: 40 });
  check('soft waitMs timeout returns running jobId without cancelling background run', timed.timedOut === true && timed.running === true && timed.jobId === 'job-soft-1' && !cancelCalled, JSON.stringify({ timed, cancelCalled }));

  const waiting = ops.wait({ jobIds: ['job-soft-1'], timeoutMs: 2000, stallWarnMs: 0 });
  await sleep(15);
  resolveRun({ text: 'all done', sessionId: 's-new', metrics: { jobId: 'job-soft-1', outcome: 'done', durationMs: 60 } });
  const waited = await waiting;
  check('wait returns done immediately when background job finishes', waited.reason === 'done' && waited.jobId === 'job-soft-1', JSON.stringify(waited));

  // 8. Cross-CLI delegation depth limit & cycle guard
  Object.defineProperty(stub, 'run', { value: { jobId: 'parent-job', callDepth: 1, callChain: [r1.key] }, configurable: true });
  check('cross-CLI depth limit blocks recursion when maxDepth=1', await rejectsMatch(() => ops.run({ thread: c1.key, prompt: 'recurse', callerAgent: r1.key, maxDepth: 1 }), /depth limit/));
  check('cross-CLI cycle guard blocks self/ancestor delegation even with maxDepth>1', await rejectsMatch(() => ops.run({ thread: r1.key, prompt: 'cycle', callerAgent: r1.key, maxDepth: 3 }), /circular/));
  delete stub.run;

  // 9. H3 & M8: Switch CLI clears sessionId; clearing role sets agent.role to null
  await updateThread(r1.key, { type: 'kimi' });
  check('H3: updateThread switches CLI cleanly with null preferSession', pool.get(r1.key).type === 'kimi' && pool.get(r1.key).preferSession === null, JSON.stringify({ type: pool.get(r1.key).type, preferSession: pool.get(r1.key).preferSession }));
  await updateThread(r1.key, { role: '' });
  check('M8: clearing role updates in-memory agent.role to null', pool.get(r1.key).role === null, String(pool.get(r1.key).role));

  // 10. Sweep idle removes expired ephemeral threads once past retention window
  const ep = await resolveThread({ cwd: ws1, cli: 'codex' });
  pool.get(ep.key).lastActive = Date.now() - 10_000;
  await sweepIdle(1000, { ephemeralKeepMs: 5000 });
  check('sweepIdle removes expired ephemeral threads past retention window', !pool.has(ep.key), `stillInPool=${pool.has(ep.key)}`);

  // 11. allowMutateExisting: false blocks managed child agents from mutating existing named thread
  const mutateBlocked = await rejectsMatch(() => resolveThread({ cwd: ws1, topic: '鉴权模块', cli: 'dsh', role: 'coder', allowMutateExisting: false }), /not allowed to mutate/);
  check('resolveThread refuses mutating existing named thread when allowMutateExisting=false', mutateBlocked && pool.get(r1.key).type === 'kimi', JSON.stringify({ mutateBlocked, type: pool.get(r1.key).type }));

  // 12. updateThread switching CLI clears incompatible inherited provider instead of throwing
  saveProvider({ id: 'oai-retype-test', name: 'OAI Retype', endpoints: { openai: 'https://api.example.test/v1' }, apiKey: 'sk-test-1234567890abcdef', models: ['oai-m1'], types: ['codex'] });
  const provTh = await resolveThread({ cwd: ws2, topic: 'prov-switch', cli: 'codex', provider: 'oai-retype-test', model: 'oai-m1' });
  const switchedView = await updateThread(provTh.key, { type: 'claude' });
  check('updateThread switching CLI gracefully clears incompatible inherited provider', switchedView.type === 'claude' && switchedView.provider === null, JSON.stringify({ type: switchedView.type, provider: switchedView.provider }));
  await removeThread(provTh.key);
  check('removeThread cleans up thread from pool', !pool.has(provTh.key), `inPool=${pool.has(provTh.key)}`);
  removeProvider('oai-retype-test');

  // R-8 (#6): continuing a subdirectory-bound named thread via thread key keeps its bound subdir
  {
    const wsRoot = join(tmp, 'monorepo');
    const feDir = join(wsRoot, 'packages', 'web');
    mkdirSync(feDir, { recursive: true });
    const th = await resolveThread({ cwd: wsRoot, dir: 'packages/web', topic: 'fe-line', cli: 'codex' });
    const agent = pool.get(th.key);
    let capturedCwd = null;
    const origStart = agent.startPrompt.bind(agent);
    agent.startPrompt = (_text, o) => { capturedCwd = o.cwd; return { jobId: `${agent.name}-cwd-1`, done: Promise.resolve({ text: 'ok', metrics: {} }), ahead: 0 }; };
    await ops.run({ thread: th.key, cwd: wsRoot, prompt: 'continue from root', async: true });
    agent.startPrompt = origStart;
    await removeThread(th.key);
    const realPath = (p) => (realpathSync.native ?? realpathSync)(p);
    check('R-8: run by thread key keeps thread anchored to its bound subdir even when caller passes workspace root cwd', realPath(capturedCwd).toLowerCase() === realPath(feDir).toLowerCase(), `${capturedCwd} vs ${feDir}`);
  }

  // 13. wait() reports already-failed job as reason:"error" with authHint
  const failAgent = pool.get(c1.key);
  const failedJobId = `${c1.key}-mx7fail-0001`;
  const failRec = failAgent.runs.begin(failedJobId, { sessionId: 'S-FAIL', model: 'm1' });
  failRec.error = 'Authentication required';
  failAgent.runs.finish(failRec, (r) => ({ outcome: 'failed', error: r.error, durationMs: 40 }));
  const waitedFail = await ops.wait({ jobIds: [failedJobId], timeoutMs: 1000 });
  check('wait() reports already-failed job as reason:"error" with driver-specific authHint', waitedFail.reason === 'error' && /Authentication required/.test(waitedFail.error ?? '') && waitedFail.cli === 'claude' && Boolean(waitedFail.authHint?.includes('claude')), JSON.stringify(waitedFail));

  // 14 & 15. setThreadHooks, queue.changed emission, and events.mjs deduplication
  let progressHookHit = false;
  setThreadHooks({ onProgress: () => { progressHookHit = true; }, onRunStart: () => {}, onExit: () => {}, onForcedStop: () => {}, onCompact: () => {} });
  const hookedAgent = pool.get(c1.key);
  check('setThreadHooks attaches all live AcpClient callbacks', Boolean(hookedAgent.onRunStart && hookedAgent.onExit && hookedAgent.onForcedStop && hookedAgent.onCompact && hookedAgent.tracker.sink));
  hookedAgent.tracker.sink('j1', {});
  check('wired progress hook fires on tracker sink invocation', progressHookHit, `hit=${progressHookHit}`);
  setThreadHooks(null);

  const tOps = threadOps({ idleInstanceMs: 60_000 });
  const origClear = hookedAgent.clearQueue.bind(hookedAgent);
  const origPromote = hookedAgent.promote.bind(hookedAgent);
  hookedAgent.clearQueue = () => ({ agent: hookedAgent.name, cleared: 2 });
  hookedAgent.promote = () => ({ agent: hookedAgent.name, jobId: 'nope', promoted: false });
  const qEvents = [];
  const offQ = onEvent((ev) => qEvents.push(ev.event));
  tOps['thread.queue.clear']({ thread: c1.key });
  const clearFired = qEvents.includes('queue.changed');
  qEvents.length = 0;
  tOps['thread.promote']({ thread: c1.key, jobId: 'nope' });
  const promoteFalseFired = qEvents.includes('queue.changed');
  offQ();
  hookedAgent.clearQueue = origClear;
  hookedAgent.promote = origPromote;
  check('thread.queue.clear emits queue.changed when cleared>0 and promote suppresses when promoted=false', clearFired && !promoteFalseFired, JSON.stringify({ clearFired, promoteFalseFired }));

  const { sock: fakeSock, events: evDelivered } = makeFakeSock();
  addClient(fakeSock);
  subscribe(fakeSock, '*');
  subscribe(fakeSock, 'job-dedup-1');
  publish(allocEvent('job.done', { jobId: 'job-dedup-1', agent: c1.key }));
  check('events.mjs delivers once when socket subscribes to both * and jobId', evDelivered.length === 1, String(evDelivered.length));

  // 16. Pruning >20 ephemeral threads evicts dropped instances from pool
  const wsLeak = join(tmp, 'app-ephemeral-prune');
  mkdirSync(wsLeak, { recursive: true });
  const beforePool = pool.size;
  for (let i = 0; i < 24; i += 1) await resolveThread({ cwd: wsLeak, cli: 'dsh' });
  const leakThreads = listThreads({ cwd: wsLeak });
  check('pruning >20 ephemeral threads evicts dropped instances from pool', leakThreads.length === 20 && pool.size === beforePool + 20, `threads=${leakThreads.length}, poolDelta=${pool.size - beforePool}`);
  for (const t of [...leakThreads]) await removeThread(t.key);

  // 17. Named threads apply per-workspace LRU cap (15), refreshing recency on touch and never evicting busy threads
  const wsLru = join(tmp, 'app-named-lru');
  mkdirSync(wsLru, { recursive: true });
  const beforeLruPool = pool.size;
  const createdKeys = [];
  for (let i = 1; i <= 18; i += 1) createdKeys.push((await resolveThread({ cwd: wsLru, topic: `mod-${String(i).padStart(2, '0')}`, cli: 'dsh' })).key);
  const topics18 = listThreads({ cwd: wsLru }).map((t) => t.topic);
  check(
    'named threads cap at 15 per workspace (LRU) and evict oldest dropped threads from pool',
    topics18.length === 15 && pool.size === beforeLruPool + 15 && !topics18.includes('mod-01') && !topics18.includes('mod-03') && topics18.includes('mod-04') && topics18.includes('mod-18'),
    JSON.stringify({ len: topics18.length, poolDelta: pool.size - beforeLruPool, topics18 }),
  );

  touchThreadByKey(createdKeys[3]);
  await resolveThread({ cwd: wsLru, topic: 'mod-19', cli: 'dsh' });
  const topics19 = listThreads({ cwd: wsLru }).map((t) => t.topic);
  check(
    'reusing or touching a named thread refreshes its LRU position so the true oldest idle thread is evicted next',
    topics19.length === 15 && topics19.includes('mod-04') && topics19.includes('mod-19') && !topics19.includes('mod-05'),
    JSON.stringify(topics19),
  );

  const busyAgent = pool.get(listThreads({ cwd: wsLru }).find((t) => t.topic === 'mod-06').key);
  Object.defineProperty(busyAgent, 'run', { value: { jobId: 'busy-lru-guard', startedAt: Date.now(), text: '', thoughtChars: 0, toolCalls: 0, toolTrace: [] }, configurable: true });
  for (let i = 20; i <= 35; i += 1) await resolveThread({ cwd: wsLru, topic: `mod-${i}`, cli: 'dsh' });
  const topicsBusy = listThreads({ cwd: wsLru }).map((t) => t.topic);
  check('busy named thread is never evicted by LRU rollover', topicsBusy.includes('mod-06') && topicsBusy.includes('mod-35'), JSON.stringify(topicsBusy));
  delete busyAgent.run;
  for (const t of [...listThreads({ cwd: wsLru })]) await removeThread(t.key);

  // 18. thread.list exposes live cli availability metadata
  const listedWithClis = await tOps['thread.list']({ cwd: ws1 });
  const service = listedWithClis.clis.find((c) => c.type === 'omicos');
  check('thread.list distinguishes local service health from CLI installation',
    service?.service && ['unconfigured', 'offline', 'online'].includes(service.serviceStatus?.state));
  check(
    'thread.list returns clis availability array alongside types',
    Array.isArray(listedWithClis.clis) && listedWithClis.clis.length === listedWithClis.types.length && listedWithClis.clis.every((c) => typeof c.type === 'string' && typeof c.installed === 'boolean' && typeof c.authHint === 'string'),
    JSON.stringify({ clis: listedWithClis.clis?.length, types: listedWithClis.types?.length }),
  );

  const fallback = await withEnv({
    AGENTD_NODE_MODULES: emptyInstallDir, AGENTD_BIN_PATH: emptyInstallDir, AGENTD_CLIS_FILE: join(tmp, 'missing-clis.json'),
    HBUS_OMICOS_URL: 'http://127.0.0.1:1', HBUS_OMICOS_PROCESS_ID: 'local-test',
  }, () => resolveThread({ cwd: ws1, topic: 'missing-tools' }));
  check('a configured service is never picked as an implicit fallback', fallback.thread.type !== 'omicos');
  await removeThread(fallback.key);

  const pinned = { cwd: ws1, topic: 'local-service', cli: 'omicos' };
  check('service rejects per-turn model and effort overrides before thread creation',
    await rejectsMatch(() => resolveThread({ ...pinned, model: 'test-model' }), /--model/) &&
    await rejectsMatch(() => resolveThread({ ...pinned, effort: 'high' }), /--effort/) &&
    !listThreads({ cwd: ws1 }).some((t) => t.topic === pinned.topic));
  const switched = await resolveThread({ ...pinned, cli: 'codex', model: 'test-model', effort: 'high' });
  const local = await updateThread(switched.key, { type: 'omicos' });
  check('switching to a service clears old runtime overrides and blocks new ones',
    local.type === 'omicos' && !local.preferModel && !local.effort && !local.provider &&
    await rejectsMatch(() => updateThread(switched.key, { model: 'changed' }), /--model/));
  await removeThread(switched.key);

  // 19-21. sweepIdle concurrency, updateThread atomic validation, default role & role restart
  const wsRace = join(tmp, 'ws-sweep-race');
  mkdirSync(wsRace, { recursive: true });
  const idleNamed = await resolveThread({ cwd: wsRace, topic: 'idle-named', cli: 'codex' });
  const expiredEph = await resolveThread({ cwd: wsRace, cli: 'codex' });
  const idleAgent = pool.get(idleNamed.key);
  idleAgent.lastActive = Date.now() - 20_000;
  pool.get(expiredEph.key).lastActive = Date.now() - 20_000;
  const origIdleShutdown = idleAgent.shutdown.bind(idleAgent);
  let releaseSlowShutdown;
  const slowShutdownStarted = new Promise((r) => {
    Object.defineProperty(idleAgent, 'child', { value: { pid: 99999 }, configurable: true });
    idleAgent.shutdown = async () => { r(); await new Promise((done) => (releaseSlowShutdown = done)); delete idleAgent.child; };
  });
  const sweepPromise = sweepIdle(1_000, { ephemeralKeepMs: 5_000 });
  await slowShutdownStarted;
  const concurrentCreated = await resolveThread({ cwd: wsRace, topic: 'concurrent-new', cli: 'dsh' });
  releaseSlowShutdown();
  await sweepPromise;
  idleAgent.shutdown = origIdleShutdown;
  const afterRaceTopics = listThreads({ cwd: wsRace }).map((t) => t.topic);
  check(
    'P0-4a: sweepIdle preserves concurrently created thread while dropping expired ephemeral thread',
    afterRaceTopics.includes('concurrent-new') && afterRaceTopics.includes('idle-named') && !pool.has(expiredEph.key),
    JSON.stringify(afterRaceTopics),
  );

  const beforeModel = pool.get(concurrentCreated.key).preferModel;
  const invalidRoleFailed = await rejectsMatch(() => updateThread(concurrentCreated.key, { model: 'should-not-stick', role: 'nonexistent-role-xyz' }), /unknown role/);
  const afterBadUpdate = listThreads({ cwd: wsRace }).find((t) => t.key === concurrentCreated.key);
  check(
    'P0-4b: updateThread leaves thread metadata untouched when validation fails mid-call',
    invalidRoleFailed && afterBadUpdate.model === null && pool.get(concurrentCreated.key).preferModel === beforeModel,
    JSON.stringify({ invalidRoleFailed, model: afterBadUpdate.model, preferModel: pool.get(concurrentCreated.key).preferModel }),
  );

  const dshRoleAgent = pool.get(concurrentCreated.key);
  check('P1-role-default: thread without explicit role defaults to null across CLIs', dshRoleAgent.role === null, String(dshRoleAgent.role));
  dshRoleAgent.primed.add('sess-prime-1');
  await updateThread(concurrentCreated.key, { role: 'reviewer' });
  check('P1-role-primed: changing role resets primed sessions so prompt-channel CLIs inject new rules', dshRoleAgent.primed.size === 0 && dshRoleAgent.role === 'reviewer', JSON.stringify({ primed: dshRoleAgent.primed.size, role: dshRoleAgent.role }));

  const mcodeTh = await resolveThread({ cwd: wsRace, topic: 'mcode-role-restart', cli: 'mcode' });
  const mcodeAgent = pool.get(mcodeTh.key);
  let mcodeShutdownCount = 0;
  Object.defineProperty(mcodeAgent, 'child', { value: { pid: 88888 }, configurable: true });
  mcodeAgent.shutdown = async () => { mcodeShutdownCount += 1; delete mcodeAgent.child; };
  await updateThread(mcodeTh.key, { role: 'coder' });
  check('P1-role-restart: changing role shuts down idle arg-channel process so next turn spawns with updated rules', mcodeShutdownCount === 1, `shutdowns=${mcodeShutdownCount}`);

  // 22. fanout executes multiple targets in parallel and aggregates mixed results cleanly
  const fo1 = await resolveThread({ cwd: wsRace, topic: 'fan-ok', cli: 'codex' });
  const fo2 = await resolveThread({ cwd: wsRace, topic: 'fan-err', cli: 'dsh' });
  pool.get(fo1.key).startPrompt = () => ({ jobId: `${fo1.key}-j1`, ahead: 0, done: Promise.resolve({ text: 'review ok', sessionId: 's1', metrics: { jobId: `${fo1.key}-j1`, outcome: 'done', durationMs: 12 } }) });
  pool.get(fo2.key).startPrompt = () => ({ jobId: `${fo2.key}-j2`, ahead: 0, done: Promise.reject(new Error('401 unauthorized')) });
  const fanRes = await ops.fanout({ cwd: wsRace, prompt: 'review this module', targets: [{ topic: 'fan-ok', cli: 'codex' }, { topic: 'fan-err', cli: 'dsh' }] });
  check(
    'P1-fanout: aggregates parallel succeeded and failed targets with driver authHint',
    fanRes.succeeded === 1 && fanRes.failed === 1 && fanRes.results.length === 2 && fanRes.results[0].ok && !fanRes.results[1].ok && fanRes.results[1].error.includes('登录提示（dsh）'),
    JSON.stringify(fanRes),
  );

  // 23 & 24. Idle-only config updates, legacy 1:N removal, busy/queued mutation refusal, single updateThread path
  saveProvider({ id: 'cfg-restart-prov', name: 'Config Restart Prov', endpoints: { openai: 'https://api.example.test/v1' }, apiKey: 'sk-test-cfg-restart-123456', models: ['prov-m1'], types: ['codex'] });
  const cfgTh = await resolveThread({ cwd: wsRace, topic: 'cfg-lifecycle', cli: 'codex' });
  const cfgAgent = pool.get(cfgTh.key);
  cfgAgent.preferSession = 'S-KEEP-1';
  let cfgShutdowns = 0;
  const attachMockChild = (liveModel = 'gpt-5-old') => {
    Object.defineProperty(cfgAgent, 'child', { value: { pid: 77700 + cfgShutdowns }, configurable: true });
    cfgAgent.sessionId = 'S-KEEP-1';
    cfgAgent.configOptions = [{ id: 'model', currentValue: liveModel, options: [] }];
  };
  cfgAgent.shutdown = async () => { cfgShutdowns += 1; cfgAgent.sessions.forgetProcess(); delete cfgAgent.child; };

  attachMockChild('gpt-5-old');
  const afterModel = await updateThread(cfgTh.key, { model: 'o3' });
  check(
    'idle model update stops running process, preserves preferSession, and exposes new model immediately',
    cfgShutdowns === 1 && !cfgAgent.child && cfgAgent.preferModel === 'o3' && cfgAgent.preferSession === 'S-KEEP-1' && afterModel.model === 'o3',
    JSON.stringify({ cfgShutdowns, preferModel: cfgAgent.preferModel, preferSession: cfgAgent.preferSession, model: afterModel.model }),
  );

  attachMockChild('o3');
  await updateThread(cfgTh.key, { model: 'o3' });
  check('no-op updateThread does not stop an idle running process', cfgShutdowns === 1 && Boolean(cfgAgent.child), `shutdowns=${cfgShutdowns}`);

  const afterEffort = await updateThread(cfgTh.key, { effort: 'high' });
  check(
    'idle effort update stops running process and updates preferEffort',
    cfgShutdowns === 2 && !cfgAgent.child && cfgAgent.preferEffort === 'high' && afterEffort.effort === 'high' && cfgAgent.preferSession === 'S-KEEP-1',
    JSON.stringify({ cfgShutdowns, effort: afterEffort.effort }),
  );

  attachMockChild('o3');
  cfgAgent.primed.add('S-KEEP-1');
  const afterRole = await updateThread(cfgTh.key, { role: 'reviewer' });
  check(
    'idle role update stops running process, resets rules channel, and preserves preferSession',
    cfgShutdowns === 3 && !cfgAgent.child && cfgAgent.role === 'reviewer' && cfgAgent.primed.size === 0 && afterRole.role === 'reviewer',
    JSON.stringify({ cfgShutdowns, role: afterRole.role, primed: cfgAgent.primed.size }),
  );

  attachMockChild('o3');
  const afterProvSet = await updateThread(cfgTh.key, { provider: 'cfg-restart-prov' });
  check(
    'idle provider set stops process, uses provider default model, and clears native preferModel',
    cfgShutdowns === 4 && !cfgAgent.child && afterProvSet.provider?.id === 'cfg-restart-prov' && afterProvSet.provider?.model === 'prov-m1' && afterProvSet.preferModel === null && cfgAgent.preferModel === null,
    JSON.stringify({ cfgShutdowns, provider: afterProvSet.provider, preferModel: afterProvSet.preferModel }),
  );

  attachMockChild('prov-m1');
  cfgAgent.preferModel = 'prov-m1';
  const afterProvClear = await updateThread(cfgTh.key, { provider: null });
  check(
    'idle provider clear stops process and wipes stale preferModel cleanly',
    cfgShutdowns === 5 && !cfgAgent.child && afterProvClear.provider === null && afterProvClear.preferModel === null && cfgAgent.preferModel === null,
    JSON.stringify({ cfgShutdowns, provider: afterProvClear.provider, preferModel: afterProvClear.preferModel }),
  );

  check('legacy 1:N session & hot-switch daemon ops are completely removed', ['thread.use', 'thread.sessions', 'thread.renameSession', 'thread.deleteSession', 'thread.setModel', 'thread.models'].every((op) => !(op in tOps)));

  attachMockChild('o3');
  Object.defineProperty(cfgAgent, 'run', { value: { jobId: 'busy-cfg-1', startedAt: Date.now(), text: '', thoughtChars: 0, toolCalls: 0, toolTrace: [] }, configurable: true });
  const busyChecks = await Promise.all([
    expectBusy(() => updateThread(cfgTh.key, { model: 'gpt-4o' })),
    expectBusy(() => updateThread(cfgTh.key, { effort: 'low' })),
    expectBusy(() => updateThread(cfgTh.key, { role: 'coder' })),
    expectBusy(() => updateThread(cfgTh.key, { provider: 'cfg-restart-prov' })),
    expectBusy(() => updateThread(cfgTh.key, { type: 'claude' })),
    expectBusy(() => resolveThread({ cwd: wsRace, topic: 'cfg-lifecycle', model: 'gpt-4o' })),
    expectBusy(() => tOps['thread.new']({ thread: cfgTh.key })),
    expectBusy(() => ops.run({ thread: cfgTh.key, model: 'gpt-4o', prompt: 'hi', async: true })),
    expectBusy(() => ops.run({ thread: cfgTh.key, reset: true, prompt: 'hi', async: true })),
  ]);
  const foreignSessionRunErr = await rejectsMatch(() => ops.run({ thread: cfgTh.key, sessionId: 'S-FOREIGN', prompt: 'hi', async: true }), /1:1/);
  const foreignTranscriptErr = await rejectsMatch(() => Promise.resolve(tOps['thread.transcript']({ thread: cfgTh.key, sessionId: 'S-FOREIGN' })), /1:1/);
  const busyResolveNoChange = await resolveThread({ cwd: wsRace, topic: 'cfg-lifecycle', cli: 'codex' });
  const afterBusyView = listThreads({ cwd: wsRace }).find((t) => t.key === cfgTh.key);
  check(
    'busy thread rejects config mutations, run+model, run+reset, and thread.new without mutating config',
    busyChecks.every(Boolean) && cfgShutdowns === 5 && afterBusyView.type === 'codex' && afterBusyView.preferModel === null && afterBusyView.effort === 'high' && afterBusyView.role === 'reviewer' && afterBusyView.provider === null,
    JSON.stringify({ busyChecks, cfgShutdowns, afterBusyView: { type: afterBusyView.type, preferModel: afterBusyView.preferModel, effort: afterBusyView.effort, role: afterBusyView.role, provider: afterBusyView.provider } }),
  );
  check('strict 1:1 thread-session rejects arbitrary sessionId in run and foreign sessionId in thread.transcript', foreignSessionRunErr && foreignTranscriptErr, JSON.stringify({ foreignSessionRunErr, foreignTranscriptErr }));
  check('resolveThread on a busy thread with no config changes still succeeds to allow enqueuing prompts', !busyResolveNoChange.created && busyResolveNoChange.key === cfgTh.key, JSON.stringify(busyResolveNoChange));
  delete cfgAgent.run;

  const origStartPrompt = cfgAgent.startPrompt.bind(cfgAgent);
  let capturedPromptOpts = null;
  cfgAgent.startPrompt = (text, o) => { capturedPromptOpts = { text, opts: o }; return { jobId: `${cfgAgent.name}-mock-1`, done: Promise.resolve({ text: 'ok', metrics: {} }), ahead: 0 }; };
  const managedRunModelDenied = await withEnv({ AGENTD_MAX_DEPTH: '2' }, async () => {
    const peerTh = await resolveThread({ cwd: wsRace, topic: 'peer-caller', cli: 'codex' });
    const peerAgent = pool.get(peerTh.key);
    Object.defineProperty(peerAgent, 'run', { value: { jobId: 'peer-job', callDepth: 1, callChain: [peerTh.key] }, configurable: true });
    try {
      return await rejectsMatch(() => ops.run({ thread: cfgTh.key, model: 'o4-mini', prompt: 'hi', async: true, callerAgent: peerTh.key, maxDepth: 2 }), /not allowed to mutate/);
    } finally {
      delete peerAgent.run;
      await removeThread(peerTh.key);
    }
  });
  await ops.run({ thread: cfgTh.key, model: 'o4-mini', prompt: 'hi', async: true });
  cfgAgent.startPrompt = origStartPrompt;
  const afterRunModel = listThreads({ cwd: wsRace }).find((t) => t.key === cfgTh.key);
  check(
    'idle run with thread key + new model uses single updateThread path (persists, stops old child, blocks managed mutation)',
    managedRunModelDenied && cfgShutdowns === 6 && !cfgAgent.child && afterRunModel.preferModel === 'o4-mini' && capturedPromptOpts?.text === 'hi',
    JSON.stringify({ managedRunModelDenied, cfgShutdowns, preferModel: afterRunModel.preferModel }),
  );

  const origWaiting = cfgAgent.waitingJobs.bind(cfgAgent);
  cfgAgent.waitingJobs = () => [{ jobId: 'queued-1', text: 'next', at: Date.now(), priority: false }];
  const queuedChecks = await Promise.all([
    expectBusy(() => updateThread(cfgTh.key, { model: 'gpt-4o' })),
    expectBusy(() => tOps['thread.new']({ thread: cfgTh.key })),
    expectBusy(() => ops.run({ thread: cfgTh.key, reset: true, prompt: 'hi', async: true })),
    expectBusy(() => ops.run({ thread: cfgTh.key, model: 'gpt-4o', prompt: 'hi', async: true })),
  ]);
  cfgAgent.waitingJobs = origWaiting;
  check('queued waiting jobs also block config changes, thread.new, run+reset, and run+model', queuedChecks.every(Boolean), JSON.stringify(queuedChecks));
  removeProvider('cfg-restart-prov');

  // tail mode=tools & thread.remove by jobId (live + stripped prefix fallback)
  {
    const rmByJob = await resolveThread({ cwd: wsRace, cli: 'codex', model: 'gpt-6-sol', effort: 'high' });
    const liveJobId = `${rmByJob.key}-m1x2-ab34`;
    const now = Date.now();
    pool.get(rmByJob.key).jobs.set(liveJobId, {
      jobId: liveJobId, agent: rmByJob.key, model: 'gpt-6-sol', effort: 'high', startedAt: now - 2000, endedAt: null,
      text: '', chunks: 0, thoughtChars: 42, thought: 'deep checking', thoughtTailBuf: 'deep checking', lastThoughtAt: now - 500,
      thoughtEvents: [{ at: now - 500, chars: 42 }], tools: new Map(), toolTrace: [], toolCalls: 0, lastSignalAt: now - 500, lastKind: 'thought', openToolCount: 0, flushed: 0, flushedThought: 0,
    });
    const toolsSnap = ops.tail({ jobId: liveJobId, mode: 'tools' });
    check(
      'tail mode=tools surfaces cli, model, effort, and thinking activity metrics',
      toolsSnap?.cli === 'codex' && toolsSnap?.model === 'gpt-6-sol' && toolsSnap?.effort === 'high' && toolsSnap?.thinkingChars === 42 && toolsSnap?.thinkingRecent60s === 42 && toolsSnap?.thoughtTail === 'deep checking',
      JSON.stringify(toolsSnap),
    );
    const removedByJob = await tOps['thread.remove']({ jobId: liveJobId });
    check('thread.remove accepts jobId and removes owning thread cleanly', removedByJob?.removed === rmByJob.key && !findThreadByKey(rmByJob.key), JSON.stringify(removedByJob));

    const rmRecent = await resolveThread({ cwd: wsRace, cli: 'codex' });
    const recentAgent = pool.get(rmRecent.key);
    const recentJobId = `${rmRecent.key}-m9zz-9a8b`;
    const recentRun = recentAgent.runs.begin(recentJobId, { sessionId: 'S-REC', model: 'gpt-6-sol' });
    recentAgent.runs.finish(recentRun, () => ({ outcome: 'done' }));
    recentAgent.jobs.clear(); // aged out of per-agent jobs map, still in exact recentJobs index
    let fakeRejected = false;
    try {
      await tOps['thread.remove']({ jobId: `${rmRecent.key}-fake-0000` });
    } catch (err) {
      fakeRejected = /unknown job/.test(err?.message ?? '');
    }
    const removedByRecent = await tOps['thread.remove']({ jobId: recentJobId });
    check(
      'thread.remove resolves aged-out exact jobId via recentJobs and rejects unindexed fabricated jobIds without regex guessing',
      fakeRejected && removedByRecent?.removed === rmRecent.key && !findThreadByKey(rmRecent.key),
      JSON.stringify({ fakeRejected, removedByRecent }),
    );
  }

  // 25. Probe vs ephemeral user thread isolation, runtime dir cleanup, and busy removeThread journal closure
  {
    const wsIso = join(tmp, 'ws-ephemeral-iso');
    mkdirSync(wsIso, { recursive: true });
    const eph = await resolveThread({ cwd: wsIso, cli: 'pi' });
    const ephRun = pool.get(eph.key).runs.begin(`${eph.key}-j1`, { sessionId: 'S-EPH', model: null });
    const probeRun = buildInstance({ id: 'probe-pi-test', type: 'pi', cwd: wsIso, ephemeral: true, probe: true }).runs.begin('probe-pi-test-j1', { sessionId: 'S-P', model: null });
    const ephProvDir = workspacePath(eph.key, 'provider-config', instanceIdOf(eph.key));
    const ephSessDir = workspacePath(eph.key, 'pi-sessions', instanceIdOf(eph.key));
    mkdirSync(ephProvDir, { recursive: true });
    mkdirSync(ephSessDir, { recursive: true });
    writeFileSync(join(ephProvDir, 'cfg.json'), '{}', 'utf8');
    writeFileSync(join(ephSessDir, 's.jsonl'), '', 'utf8');
    await removeThread(eph.key);
    check(
      'ephemeral user threads isolate runs under workspaces/ (not global/probe/) and clean up runtime dirs on removal while probes write no run log',
      Boolean(ephRun.logFile?.includes('workspaces') && !ephRun.logFile.includes(join(GLOBAL_DIR, 'probe'))) && probeRun.logFile === null && !existsSync(ephProvDir) && !existsSync(ephSessDir),
      JSON.stringify({ ephLog: ephRun.logFile, probeLog: probeRun.logFile }),
    );

    const wsBusyRm = join(tmp, 'ws-busy-remove');
    mkdirSync(wsBusyRm, { recursive: true });
    const busyTh = await resolveThread({ cwd: wsBusyRm, topic: 'busy-rm', cli: 'codex' });
    const busyRmAgent = pool.get(busyTh.key);
    let rejectPendingRun = null;
    busyRmAgent.startPrompt = () => ({ jobId: `${busyTh.key}-busyrm-1`, ahead: 0, done: new Promise((_res, rej) => (rejectPendingRun = rej)) });
    busyRmAgent.shutdown = async () => { rejectPendingRun?.(Object.assign(new Error('cancelled during remove'), { kind: 'cancelled' })); };
    await ops.run({ thread: busyTh.key, prompt: 'long work', async: true });
    await removeThread(busyTh.key);
    const phantomCount = reconcileJournal().filter((j) => j.agent === busyTh.key).length;
    check('removing the last thread while busy shuts down before forgetting workspace records so journal closes with zero phantom interrupted receipts', phantomCount === 0, `phantom=${phantomCount}`);
  }

  // 26. Batch 1 #7/#8, Batch 2 #1 & native thread overlap guard
  {
    saveProvider({ id: 'b1-relay-a', name: 'Relay A', endpoints: { openai: 'https://a.example.test/v1' }, apiKey: 'sk-test-b1-relay-aaaa', models: ['shared-m'], types: ['codex'] });
    saveProvider({ id: 'b1-relay-b', name: 'Relay B', endpoints: { openai: 'https://b.example.test/v1' }, apiKey: 'sk-test-b1-relay-bbbb', models: ['m-first', 'm-second', 'shared-m'], types: ['codex'] });
    const pTh = await resolveThread({ cwd: wsRace, topic: 'b1-prov-keep', cli: 'codex', provider: 'b1-relay-b', model: 'm-second' });
    const pAgent = pool.get(pTh.key);
    let pShutdowns = 0;
    Object.defineProperty(pAgent, 'child', { value: { pid: 88801 }, configurable: true });
    pAgent.shutdown = async () => { pShutdowns += 1; delete pAgent.child; };
    const repassed = await resolveThread({ cwd: wsRace, topic: 'b1-prov-keep', cli: 'codex', provider: 'b1-relay-b' });
    check(
      'Batch 1 #8a: re-passing same provider without model keeps existing model without restarting child',
      repassed.thread.provider?.id === 'b1-relay-b' && repassed.thread.provider?.model === 'm-second' && pShutdowns === 0,
      JSON.stringify({ provider: repassed.thread.provider, pShutdowns }),
    );
    const sameProvModel = await updateThread(pTh.key, { model: 'shared-m' });
    check(
      'Batch 1 #8b: model-only update prefers thread current provider when that provider offers the model',
      sameProvModel.provider?.id === 'b1-relay-b' && sameProvModel.provider?.model === 'shared-m',
      JSON.stringify(sameProvModel.provider),
    );

    // Regression: continuing a native thread with its own model name must NOT hijack to a third-party provider offering the same model
    const natTh = await resolveThread({ cwd: wsRace, topic: 'native-overlap', cli: 'codex', provider: null, model: 'shared-m' });
    const natAgent = pool.get(natTh.key);
    let natShutdowns = 0;
    Object.defineProperty(natAgent, 'child', { value: { pid: 88802 }, configurable: true });
    natAgent.shutdown = async () => { natShutdowns += 1; delete natAgent.child; };
    const natContIdle = await resolveThread({ cwd: wsRace, topic: 'native-overlap', cli: 'codex', model: 'shared-m' });
    Object.defineProperty(natAgent, 'run', { value: { jobId: 'nat-busy-1', startedAt: Date.now(), text: '', thoughtChars: 0, toolCalls: 0, toolTrace: [] }, configurable: true });
    let natBusyOk = false;
    try {
      const natContBusy = await resolveThread({ cwd: wsRace, topic: 'native-overlap', cli: 'codex', model: 'shared-m' });
      natBusyOk = !natContBusy.created && natContBusy.thread.provider === null;
    } finally {
      delete natAgent.run;
    }
    const natManagedCont = await resolveThread({ cwd: wsRace, topic: 'native-overlap', cli: 'codex', model: 'shared-m', allowMutateExisting: false });
    check(
      'native thread re-passing its own model is not hijacked to a provider with the same model (idle, busy, and managed)',
      natContIdle.thread.provider === null &&
        natContIdle.thread.model === 'shared-m' &&
        natShutdowns === 0 &&
        natBusyOk &&
        natManagedCont.thread.provider === null,
      JSON.stringify({ provider: natContIdle.thread.provider, model: natContIdle.thread.model, natShutdowns, natBusyOk }),
    );

    const existingFanTh = await resolveThread({ cwd: wsRace, topic: 'b1-fan-target', cli: 'codex' });
    let fanTargetHit = 0;
    pool.get(existingFanTh.key).startPrompt = (text) => ({
      jobId: `${existingFanTh.key}-b1fan-${++fanTargetHit}`, ahead: 0,
      done: sleep(40).then(() => ({ text: `ok:${text}`, sessionId: 's-fan', metrics: { outcome: 'done', durationMs: 10 } })),
    });
    const beforeCount = listThreads({ cwd: wsRace }).length;
    const fanAsyncRes = await ops.fanout({ cwd: wsRace, prompt: 'ping', async: true, targets: [{ thread: existingFanTh.key }] });
    check(
      'Batch 1 #7: fanout forwards item.thread without spawning a new ephemeral thread and honors async:true immediately',
      fanAsyncRes.running === 1 && fanAsyncRes.succeeded === 0 && fanAsyncRes.results[0]?.thread === existingFanTh.key && fanAsyncRes.results[0]?.async === true && fanTargetHit === 1 && listThreads({ cwd: wsRace }).length === beforeCount,
      JSON.stringify(fanAsyncRes),
    );
    await sleep(70);

    const pOps = providerOps({});
    saveProvider({ id: 'b2-ephemeral-prov', name: 'B2 Ephemeral', endpoints: { openai: 'https://b2-eph.example/v1' }, apiKey: 'sk-test-b2-eph-1111', models: ['m-old'], types: ['codex'] });
    const detTh = await resolveThread({ cwd: wsRace, topic: 'b2-detach-line', cli: 'codex', provider: 'b2-ephemeral-prov', model: 'm-old' });
    const detAgent = pool.get(detTh.key);
    Object.defineProperty(detAgent, 'run', { value: { jobId: 'busy-prov-j1' }, configurable: true });
    const busyProvRmBlocked = await rejectsMatch(() => pOps['provider.remove']({ id: 'b2-ephemeral-prov' }), /currently running or queued/);
    delete detAgent.run;

    const rmProvRes = await pOps['provider.remove']({ id: 'b2-ephemeral-prov' });
    const detachedView = listThreads({ cwd: wsRace }).find((t) => t.key === detTh.key);
    const reuseBlocked = await rejectsMatch(() => ops.run({ thread: detTh.key, prompt: 'should require reselect', async: true }), /重新选择供应商和模型/);
    const startBlocked = await rejectsMatch(() => tOps['thread.start']({ thread: detTh.key }), /重新选择供应商和模型/);
    const reconfView = await updateThread(detTh.key, { provider: null, native: true });
    check(
      'Batch 2 #1: provider.remove refuses while busy, detaches idle threads, blocks reuse until reconfigured, and clears on reconfigure',
      busyProvRmBlocked && rmProvRes.removed && rmProvRes.detachedThreads?.includes(detTh.key) && detachedView?.provider === null && detachedView?.providerDetached?.providerId === 'b2-ephemeral-prov' && reuseBlocked && startBlocked && reconfView?.providerDetached === null,
      JSON.stringify({ busyProvRmBlocked, rmProvRes, detached: detachedView?.providerDetached, reuseBlocked, startBlocked, reconfDetached: reconfView?.providerDetached }),
    );
    removeProvider('b1-relay-a');
    removeProvider('b1-relay-b');

    // Display title: named & ephemeral creation, normalization, busy-safe rename without process restart or lastActiveAt bump, managed denial, fanout inheritance, and CLI format
    const titledNamed = await resolveThread({
      cwd: wsRace,
      topic: 'auth-fix',
      title: '  修复登录态\n\t刷新死循环  ',
      cli: 'codex',
    });
    const titledEph = await resolveThread({
      cwd: wsRace,
      title: '盲审支付退款边界',
      cli: 'dsh',
    });
    const tNamedAgent = pool.get(titledNamed.key);
    let tNamedShutdowns = 0;
    Object.defineProperty(tNamedAgent, 'child', { value: { pid: 88901 }, configurable: true });
    tNamedAgent.shutdown = async () => { tNamedShutdowns += 1; delete tNamedAgent.child; };
    Object.defineProperty(tNamedAgent, 'run', {
      value: { jobId: 'title-busy-j1', startedAt: Date.now(), text: '', thoughtChars: 0, toolCalls: 0, toolTrace: [] },
      configurable: true,
    });
    const prevLastActive = titledNamed.thread.lastActiveAt;
    await sleep(15);
    const busyRenamed = await updateThread(titledNamed.key, { title: '排查 Token 刷新死循环' });
    const busyConfigStillBlocked = await expectBusy(() => updateThread(titledNamed.key, { title: '顺带改角色', role: 'reviewer' }));
    const managedTitleDenied = await rejectsMatch(
      () => updateThread(titledNamed.key, { title: '子代理乱改标题', allowMutate: false }),
      /not allowed to mutate/,
    );
    const clearedTitle = await updateThread(titledNamed.key, { title: '' });
    delete tNamedAgent.run;
    delete tNamedAgent.child;

    const listFmtWithTitle = formatList({ clis: ['codex', 'dsh'], roles: [], workspaces: [{ threads: [titledEph.thread] }] });
    const detailFmtWithTitle = formatThreadDetail(busyRenamed);
    check(
      'display title separates human title from machine topic/id, allows busy-safe rename without restart or lastActiveAt bump, blocks managed mutation, and renders clearly in CLI',
      titledNamed.thread.topic === 'auth-fix' &&
        titledNamed.thread.title === '修复登录态 刷新死循环' &&
        titledEph.thread.ephemeral === true &&
        titledEph.thread.title === '盲审支付退款边界' &&
        busyRenamed.title === '排查 Token 刷新死循环' &&
        busyRenamed.topic === 'auth-fix' &&
        busyRenamed.lastActiveAt === prevLastActive &&
        tNamedShutdowns === 0 &&
        busyConfigStillBlocked &&
        managedTitleDenied &&
        clearedTitle.title === null &&
        listFmtWithTitle.includes('盲审支付退款边界 (临时 ') &&
        detailFmtWithTitle.includes('=== 会话详情: 排查 Token 刷新死循环 ===') &&
        detailFmtWithTitle.includes('标识: auth-fix'),
      JSON.stringify({
        named: titledNamed.thread.title,
        eph: titledEph.thread.title,
        busyRenamed: busyRenamed.title,
        sameTs: busyRenamed.lastActiveAt === prevLastActive,
        tNamedShutdowns,
        busyConfigStillBlocked,
        managedTitleDenied,
        cleared: clearedTitle.title,
      }),
    );

    const ft1 = await resolveThread({ cwd: wsRace, topic: 'fan-t1', cli: 'codex' });
    const ft2 = await resolveThread({ cwd: wsRace, topic: 'fan-t2', cli: 'dsh' });
    pool.get(ft1.key).startPrompt = () => ({ jobId: `${ft1.key}-ft1`, ahead: 0, done: Promise.resolve({ text: 'ok', sessionId: 's-ft1', metrics: { outcome: 'done', durationMs: 5 } }) });
    pool.get(ft2.key).startPrompt = () => ({ jobId: `${ft2.key}-ft2`, ahead: 0, done: Promise.resolve({ text: 'ok', sessionId: 's-ft2', metrics: { outcome: 'done', durationMs: 5 } }) });
    const fanTitleRes = await ops.fanout({
      cwd: wsRace,
      title: '统一并行标题',
      prompt: 'ping',
      targets: [
        { topic: 'fan-t1', cli: 'codex' },
        { topic: 'fan-t2', cli: 'dsh', title: '独立单路标题' },
      ],
    });
    const fanT1View = listThreads({ cwd: wsRace }).find((t) => t.topic === 'fan-t1');
    const fanT2View = listThreads({ cwd: wsRace }).find((t) => t.topic === 'fan-t2');
    check(
      'fanout applies shared title and allows per-target title override',
      fanTitleRes.succeeded === 2 && fanT1View?.title === '统一并行标题' && fanT2View?.title === '独立单路标题',
      JSON.stringify({ succeeded: fanTitleRes.succeeded, t1: fanT1View?.title, t2: fanT2View?.title }),
    );
  }

  for (const t of [...listThreads({ cwd: wsRace })]) await removeThread(t.key);
  for (const key of [e1.key, e2.key, r1.key, c1.key, byRole.key]) await removeThread(key);
  check('removing all threads empties workspace list', listWorkspaces().length === 0, `remaining=${listWorkspaces().length}`);
});

console.log(process.exitCode ? '\n=> ✗ THREADS TESTS BROKEN' : '\n=> ✓ THREADS TESTS OK');
process.exit(process.exitCode ?? 0);
