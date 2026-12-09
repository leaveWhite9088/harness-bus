import '../lib/isolate.mjs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { pool } = await import('../../core/pool/index.mjs');
const { removeProvider, saveProvider } = await import('../../core/providers/index.mjs');
const { findThreadByKey, initThreads, listThreads, listWorkspaces, removeThread, resetThreadsForTest, resolveThread, setThreadHooks, sweepIdle, touchThreadByKey, updateThread } = await import('../../core/threads/index.mjs');
const { addClient, allocEvent, onEvent, publish, subscribe } = await import('../../daemon/events.mjs');
const { runOps } = await import('../../daemon/ops/run.mjs');
const { threadOps } = await import('../../daemon/ops/threads.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== core/threads & runOps ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-threads-test-'));
const ws1 = join(tmp, 'app-alpha');
const ws2 = join(tmp, 'app-beta');
mkdirSync(ws1, { recursive: true });
mkdirSync(ws2, { recursive: true });

try {
  // 1. Named thread with Chinese topic creates stably & reuses across calls (including repeated/changed effort)
  const r1 = await resolveThread({ cwd: ws1, topic: '鉴权模块', cli: 'codex', role: 'reviewer', effort: 'high' });
  const r2 = await resolveThread({ cwd: ws1, topic: '鉴权模块', effort: 'high' });
  const r3 = await resolveThread({ cwd: ws1, topic: '鉴权模块', effort: 'medium' });
  check(
    'Chinese topic creates a persistent named thread, ignores repeated effort cleanly, and updates effort without getter-only TypeError',
    r1.created === true &&
      r2.created === false &&
      r1.key === r2.key &&
      r2.thread.topic === '鉴权模块' &&
      r2.thread.effort === 'high' &&
      r3.thread.effort === 'medium' &&
      pool.get(r1.key).preferEffort === 'medium',
    JSON.stringify({ r2: r2.thread.effort, r3: r3.thread.effort, agentEffort: pool.get(r1.key).preferEffort }),
  );

  // 2. Concurrent resolveThread for the same topic does not race or create duplicates
  const [c1, c2] = await Promise.all([
    resolveThread({ cwd: ws1, topic: 'payment-fix', cli: 'claude' }),
    resolveThread({ cwd: ws1, topic: 'payment-fix', cli: 'claude' }),
  ]);
  check('concurrent resolveThread calls serialize cleanly without duplicate threads', c1.key === c2.key && (c1.created !== c2.created));

  // 3. No topic creates distinct ephemeral threads for concurrent runs
  const [e1, e2] = await Promise.all([
    resolveThread({ cwd: ws1, cli: 'dsh' }),
    resolveThread({ cwd: ws1, cli: 'dsh' }),
  ]);
  check('omitting topic creates independent ephemeral threads', e1.key !== e2.key && e1.thread.ephemeral && e2.thread.ephemeral);

  // 4. Role preference picks default CLI when cli is omitted
  const byRole = await resolveThread({ cwd: ws2, topic: 'arch-review', role: 'architect' });
  check('role preferred CLI is used when cli is omitted', byRole.thread.type === 'claude' && byRole.thread.role === 'architect');

  // 5. Restart persistence: named threads AND recent ephemeral threads reload for dashboard inspection
  resetThreadsForTest();
  initThreads();
  const reloaded = listWorkspaces({ cwd: ws1 });
  const names = reloaded[0]?.threads.map((t) => t.topic) ?? [];
  const epCount = reloaded[0]?.threads.filter((t) => t.ephemeral).length ?? 0;
  check('initThreads restores named threads and keeps recent ephemeral review threads for dashboard review', names.includes('鉴权模块') && names.includes('payment-fix') && epCount === 2, JSON.stringify({ names, epCount }));

  // 6. Soft waitMs timeout transitions gracefully to async without cancelling background task
  const ops = runOps({});
  const stub = pool.get(r1.key);
  let resolveRun;
  let cancelCalled = false;
  stub.startPrompt = () => ({
    jobId: 'job-soft-1',
    ahead: 0,
    done: new Promise((resolve) => {
      resolveRun = resolve;
    }),
  });
  stub.cancel = () => {
    cancelCalled = true;
  };
  stub.tail = () => ({ jobId: 'job-soft-1', running: true, phase: 'tool', elapsedMs: 50, idleMs: 10, toolCalls: 1, openTools: 1, openToolMs: 10, openToolSummary: 'read', lastTool: 'read', recentTools: [] });

  const timed = await ops.run({ thread: r1.key, prompt: 'long task', waitMs: 40 });
  check('soft waitMs timeout returns running jobId without cancelling background run', timed.timedOut === true && timed.running === true && timed.jobId === 'job-soft-1' && !cancelCalled);

  // 7. wait() resolves immediately on job.done event
  const waiting = ops.wait({ jobIds: ['job-soft-1'], timeoutMs: 2000, stallWarnMs: 0 });
  await new Promise((r) => setTimeout(r, 15));
  resolveRun({ text: 'all done', sessionId: 's-new', metrics: { jobId: 'job-soft-1', outcome: 'done', durationMs: 60 } });
  const waited = await waiting;
  check('wait returns done immediately when background job finishes', waited.reason === 'done' && waited.jobId === 'job-soft-1');

  // 8. Cross-CLI delegation depth limit & cycle guard
  Object.defineProperty(stub, 'run', { value: { jobId: 'parent-job', callDepth: 1, callChain: [r1.key] }, configurable: true });
  let depthBlocked = false;
  try {
    await ops.run({ thread: c1.key, prompt: 'recurse', callerAgent: r1.key, maxDepth: 1 });
  } catch (err) {
    depthBlocked = /depth limit/.test(err.message);
  }
  check('cross-CLI depth limit blocks recursion when maxDepth=1', depthBlocked);

  let cycleBlocked = false;
  try {
    await ops.run({ thread: r1.key, prompt: 'cycle', callerAgent: r1.key, maxDepth: 3 });
  } catch (err) {
    cycleBlocked = /circular/.test(err.message);
  }
  check('cross-CLI cycle guard blocks self/ancestor delegation even with maxDepth>1', cycleBlocked);
  delete stub.run;

  // 9. Switch CLI on named thread clears session and updates type
  await updateThread(r1.key, { type: 'kimi' });
  check('updateThread switches CLI cleanly', pool.get(r1.key).type === 'kimi');

  // 10. Sweep idle removes expired ephemeral threads once past retention window
  const ep = await resolveThread({ cwd: ws1, cli: 'codex' });
  pool.get(ep.key).lastActive = Date.now() - 10_000;
  await sweepIdle(1000, { ephemeralKeepMs: 5000 });
  check('sweepIdle removes expired ephemeral threads past retention window', !pool.has(ep.key));

  // 11. allowMutateExisting: false blocks managed child agents from mutating existing named thread
  let mutateBlocked = false;
  try {
    await resolveThread({ cwd: ws1, topic: '鉴权模块', cli: 'dsh', role: 'coder', allowMutateExisting: false });
  } catch (err) {
    mutateBlocked = /not allowed to mutate/.test(err.message);
  }
  check('resolveThread refuses mutating existing named thread when allowMutateExisting=false', mutateBlocked && pool.get(r1.key).type === 'kimi');

  // 12. updateThread switching CLI clears incompatible inherited provider instead of throwing
  saveProvider({
    id: 'oai-retype-test',
    name: 'OAI Retype',
    endpoints: { openai: 'https://api.example.test/v1' },
    apiKey: 'sk-test-1234567890abcdef',
    models: ['oai-m1'],
    types: ['codex'],
  });
  const provTh = await resolveThread({ cwd: ws2, topic: 'prov-switch', cli: 'codex', provider: 'oai-retype-test', model: 'oai-m1' });
  const switchedView = await updateThread(provTh.key, { type: 'claude' });
  check('updateThread switching CLI gracefully clears incompatible inherited provider', switchedView.type === 'claude' && switchedView.provider === null);
  await removeThread(provTh.key);
  removeProvider('oai-retype-test');

  // 13. wait() reports already-failed job as reason:"error" instead of "done"
  const failAgent = pool.get(c1.key);
  const failedJobId = `${c1.key}-mx7fail-0001`;
  const failRec = failAgent.runs.begin(failedJobId, { sessionId: 'S-FAIL', model: 'm1' });
  failRec.error = 'Authentication required';
  failAgent.runs.finish(failRec, (r) => ({ outcome: 'failed', error: r.error, durationMs: 40 }));
  const waitedFail = await ops.wait({ jobIds: [failedJobId], timeoutMs: 1000 });
  check(
    'wait() reports already-failed job as reason:"error" with driver-specific authHint',
    waitedFail.reason === 'error' &&
      /Authentication required/.test(waitedFail.error ?? '') &&
      waitedFail.cli === 'claude' &&
      Boolean(waitedFail.authHint && waitedFail.authHint.includes('claude')),
    JSON.stringify(waitedFail),
  );

  // 14. setThreadHooks wires live callbacks & queue.changed fires accurately
  let progressHookHit = false;
  setThreadHooks({
    onProgress: () => {
      progressHookHit = true;
    },
    onRunStart: () => {},
    onExit: () => {},
    onForcedStop: () => {},
    onCompact: () => {},
  });
  const hookedAgent = pool.get(c1.key);
  check('setThreadHooks attaches all live AcpClient callbacks', Boolean(hookedAgent.onRunStart && hookedAgent.onExit && hookedAgent.onForcedStop && hookedAgent.onCompact && hookedAgent.tracker.sink));
  hookedAgent.tracker.sink('j1', {});
  check('wired progress hook fires on tracker sink invocation', progressHookHit);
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
  check('thread.queue.clear emits queue.changed when cleared>0 and promote suppresses when promoted=false', clearFired && !promoteFalseFired);

  // 15. events.mjs deduplicates '*' + jobId delivery and cleans up jobId subscription on job.done
  const evDelivered = [];
  const fakeSock = { destroyed: false, writableLength: 0, write: (line) => evDelivered.push(JSON.parse(line)) };
  addClient(fakeSock);
  subscribe(fakeSock, '*');
  subscribe(fakeSock, 'job-dedup-1');
  publish(allocEvent('job.done', { jobId: 'job-dedup-1', agent: c1.key }));
  check('events.mjs delivers once when socket subscribes to both * and jobId', evDelivered.length === 1, String(evDelivered.length));

  // 16. Pruning >20 ephemeral threads evicts dropped instances from pool (zero pool leak)
  const wsLeak = join(tmp, 'app-ephemeral-prune');
  mkdirSync(wsLeak, { recursive: true });
  const beforePool = pool.size;
  for (let i = 0; i < 24; i += 1) {
    await resolveThread({ cwd: wsLeak, cli: 'dsh' });
  }
  const leakThreads = listThreads({ cwd: wsLeak });
  check('pruning >20 ephemeral threads evicts dropped instances from pool', leakThreads.length === 20 && pool.size === beforePool + 20, `threads=${leakThreads.length}, poolDelta=${pool.size - beforePool}`);
  for (const t of [...leakThreads]) await removeThread(t.key);

  // 17. Named threads apply per-workspace LRU cap (15), refreshing recency on reuse/touch and never evicting busy threads
  const wsLru = join(tmp, 'app-named-lru');
  mkdirSync(wsLru, { recursive: true });
  const beforeLruPool = pool.size;
  const createdKeys = [];
  for (let i = 1; i <= 18; i += 1) {
    const r = await resolveThread({ cwd: wsLru, topic: `mod-${String(i).padStart(2, '0')}`, cli: 'dsh' });
    createdKeys.push(r.key);
  }
  const after18 = listThreads({ cwd: wsLru });
  const topics18 = after18.map((t) => t.topic);
  check(
    'named threads cap at 15 per workspace (LRU) and evict oldest dropped threads from pool',
    after18.length === 15 &&
      pool.size === beforeLruPool + 15 &&
      !topics18.includes('mod-01') &&
      !topics18.includes('mod-03') &&
      topics18.includes('mod-04') &&
      topics18.includes('mod-18'),
    JSON.stringify({ count: after18.length, poolDelta: pool.size - beforeLruPool, topics18 }),
  );

  // Touch oldest surviving thread (mod-04) so mod-05 becomes the least recently used
  const key04 = createdKeys[3];
  touchThreadByKey(key04);
  await resolveThread({ cwd: wsLru, topic: 'mod-19', cli: 'dsh' });
  const topics19 = listThreads({ cwd: wsLru }).map((t) => t.topic);
  check(
    'reusing or touching a named thread refreshes its LRU position so the true oldest idle thread is evicted next',
    topics19.length === 15 && topics19.includes('mod-04') && topics19.includes('mod-19') && !topics19.includes('mod-05'),
    JSON.stringify(topics19),
  );

  // Busy named thread is never evicted even when it is oldest
  const busyThread = listThreads({ cwd: wsLru }).find((t) => t.topic === 'mod-06');
  const busyAgent = pool.get(busyThread.key);
  Object.defineProperty(busyAgent, 'run', {
    value: { jobId: 'busy-lru-guard', startedAt: Date.now(), text: '', thoughtChars: 0, toolCalls: 0, toolTrace: [] },
    configurable: true,
  });
  for (let i = 20; i <= 35; i += 1) {
    await resolveThread({ cwd: wsLru, topic: `mod-${i}`, cli: 'dsh' });
  }
  const topicsBusy = listThreads({ cwd: wsLru }).map((t) => t.topic);
  check(
    'busy named thread is never evicted by LRU rollover',
    topicsBusy.includes('mod-06') && topicsBusy.includes('mod-35'),
    JSON.stringify(topicsBusy),
  );
  delete busyAgent.run;
  for (const t of [...listThreads({ cwd: wsLru })]) await removeThread(t.key);

  // 18. thread.list exposes live cli availability metadata
  const listedWithClis = tOps['thread.list']({ cwd: ws1 });
  check(
    'thread.list returns clis availability array alongside types',
    Array.isArray(listedWithClis.clis) &&
      listedWithClis.clis.length === listedWithClis.types.length &&
      listedWithClis.clis.every((c) => typeof c.type === 'string' && typeof c.installed === 'boolean' && typeof c.authHint === 'string'),
    JSON.stringify(listedWithClis.clis?.slice(0, 2)),
  );

  // 19. P0-4: sweepIdle awaiting a slow shutdown must not clobber concurrently created threads
  const wsRace = join(tmp, 'ws-sweep-race');
  mkdirSync(wsRace, { recursive: true });
  const idleNamed = await resolveThread({ cwd: wsRace, topic: 'idle-named', cli: 'codex' });
  const expiredEph = await resolveThread({ cwd: wsRace, cli: 'codex' });
  const idleAgent = pool.get(idleNamed.key);
  const ephAgent = pool.get(expiredEph.key);
  idleAgent.lastActive = Date.now() - 20_000;
  ephAgent.lastActive = Date.now() - 20_000;
  const origIdleShutdown = idleAgent.shutdown.bind(idleAgent);
  let releaseSlowShutdown;
  const slowShutdownStarted = new Promise((r) => {
    Object.defineProperty(idleAgent, 'child', { value: { pid: 99999 }, configurable: true });
    idleAgent.shutdown = async () => {
      r();
      await new Promise((done) => {
        releaseSlowShutdown = done;
      });
      delete idleAgent.child;
    };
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

  // 20. P0-4: updateThread validates all parameters before mutating state
  const beforeModel = pool.get(concurrentCreated.key).preferModel;
  let invalidRoleFailed = false;
  try {
    await updateThread(concurrentCreated.key, { model: 'should-not-stick', role: 'nonexistent-role-xyz' });
  } catch (err) {
    invalidRoleFailed = /unknown role/.test(err.message);
  }
  const afterFailedView = listThreads({ cwd: wsRace }).find((t) => t.key === concurrentCreated.key);
  check(
    'P0-4b: updateThread leaves thread metadata untouched when validation fails mid-call',
    invalidRoleFailed && afterFailedView.model === null && pool.get(concurrentCreated.key).preferModel === beforeModel,
  );

  // 21. P1: default role is cleanly null (no stale 1.0 English description pollution), and changing role clears primed & restarts arg/env child
  check('P1-role-default: thread without explicit role defaults to null across CLIs', pool.get(concurrentCreated.key).role === null);
  const dshRoleAgent = pool.get(concurrentCreated.key);
  dshRoleAgent.primed.add('sess-prime-1');
  await updateThread(concurrentCreated.key, { role: 'reviewer' });
  check('P1-role-primed: changing role resets primed sessions so prompt-channel CLIs inject new rules', dshRoleAgent.primed.size === 0 && dshRoleAgent.role === 'reviewer');

  const mcodeTh = await resolveThread({ cwd: wsRace, topic: 'mcode-role-restart', cli: 'mcode' });
  const mcodeAgent = pool.get(mcodeTh.key);
  let mcodeShutdownCount = 0;
  Object.defineProperty(mcodeAgent, 'child', { value: { pid: 88888 }, configurable: true });
  mcodeAgent.shutdown = async () => {
    mcodeShutdownCount += 1;
    delete mcodeAgent.child;
  };
  await updateThread(mcodeTh.key, { role: 'coder' });
  check('P1-role-restart: changing role shuts down idle arg-channel process so next turn spawns with updated rules', mcodeShutdownCount === 1);

  // 22. P1: fanout executes multiple targets in parallel and aggregates mixed results cleanly
  const fo1 = await resolveThread({ cwd: wsRace, topic: 'fan-ok', cli: 'codex' });
  const fo2 = await resolveThread({ cwd: wsRace, topic: 'fan-err', cli: 'dsh' });
  pool.get(fo1.key).startPrompt = () => ({
    jobId: `${fo1.key}-j1`,
    ahead: 0,
    done: Promise.resolve({ text: 'review ok', sessionId: 's1', metrics: { jobId: `${fo1.key}-j1`, outcome: 'done', durationMs: 12 } }),
  });
  pool.get(fo2.key).startPrompt = () => ({
    jobId: `${fo2.key}-j2`,
    ahead: 0,
    done: Promise.reject(new Error('401 unauthorized')),
  });
  const fanRes = await ops.fanout({
    cwd: wsRace,
    prompt: 'review this module',
    targets: [
      { topic: 'fan-ok', cli: 'codex' },
      { topic: 'fan-err', cli: 'dsh' },
    ],
  });
  check(
    'P1-fanout: aggregates parallel succeeded and failed targets with driver authHint',
    fanRes.succeeded === 1 && fanRes.failed === 1 && fanRes.results.length === 2 && fanRes.results[0].ok === true && fanRes.results[1].ok === false && fanRes.results[1].error.includes('登录提示（dsh）'),
    JSON.stringify(fanRes),
  );

  // 23. Idle-only config updates stop running process cleanly (model, effort, role, provider) and preserve preferSession
  saveProvider({
    id: 'cfg-restart-prov',
    name: 'Config Restart Prov',
    endpoints: { openai: 'https://api.example.test/v1' },
    apiKey: 'sk-test-cfg-restart-123456',
    models: ['prov-m1'],
    types: ['codex'],
  });
  const cfgTh = await resolveThread({ cwd: wsRace, topic: 'cfg-lifecycle', cli: 'codex' });
  const cfgAgent = pool.get(cfgTh.key);
  cfgAgent.preferSession = 'S-KEEP-1';
  let cfgShutdowns = 0;
  const attachMockChild = (liveModel = 'gpt-5-old') => {
    Object.defineProperty(cfgAgent, 'child', { value: { pid: 77700 + cfgShutdowns }, configurable: true });
    cfgAgent.sessionId = 'S-KEEP-1';
    cfgAgent.configOptions = [{ id: 'model', currentValue: liveModel, options: [] }];
  };
  cfgAgent.shutdown = async () => {
    cfgShutdowns += 1;
    cfgAgent.sessions.forgetProcess();
    delete cfgAgent.child;
  };

  // model change stops running child and view immediately reflects new model (not stale dead-process model)
  attachMockChild('gpt-5-old');
  const afterModel = await updateThread(cfgTh.key, { model: 'o3' });
  check(
    'idle model update stops running process, preserves preferSession, and exposes new model immediately',
    cfgShutdowns === 1 && !cfgAgent.child && cfgAgent.preferModel === 'o3' && cfgAgent.preferSession === 'S-KEEP-1' && afterModel.model === 'o3',
    JSON.stringify({ cfgShutdowns, preferModel: cfgAgent.preferModel, preferSession: cfgAgent.preferSession, viewModel: afterModel.model }),
  );

  // no-op update with identical values does NOT stop running process
  attachMockChild('o3');
  await updateThread(cfgTh.key, { model: 'o3' });
  check('no-op updateThread does not stop an idle running process', cfgShutdowns === 1 && Boolean(cfgAgent.child));

  // effort change stops running child
  const afterEffort = await updateThread(cfgTh.key, { effort: 'high' });
  check(
    'idle effort update stops running process and updates preferEffort',
    cfgShutdowns === 2 && !cfgAgent.child && cfgAgent.preferEffort === 'high' && afterEffort.effort === 'high' && cfgAgent.preferSession === 'S-KEEP-1',
  );

  // role change stops running child uniformly (not only arg/env CLIs) and resets rules channel
  attachMockChild('o3');
  cfgAgent.primed.add('S-KEEP-1');
  const afterRole = await updateThread(cfgTh.key, { role: 'reviewer' });
  check(
    'idle role update stops running process, resets rules channel, and preserves preferSession',
    cfgShutdowns === 3 && !cfgAgent.child && cfgAgent.role === 'reviewer' && cfgAgent.primed.size === 0 && afterRole.role === 'reviewer',
  );

  // provider set/clear enforces disk-level mutual exclusion with native model and stops running child cleanly
  attachMockChild('o3');
  const afterProvSet = await updateThread(cfgTh.key, { provider: 'cfg-restart-prov' });
  const setOk =
    cfgShutdowns === 4 &&
    !cfgAgent.child &&
    afterProvSet.provider?.id === 'cfg-restart-prov' &&
    afterProvSet.provider?.model === 'prov-m1' &&
    afterProvSet.preferModel === null &&
    cfgAgent.preferModel === null;
  attachMockChild('prov-m1');
  cfgAgent.preferModel = 'prov-m1'; // simulate spawnProcess provider override
  const afterProvClear = await updateThread(cfgTh.key, { provider: null });
  check(
    'idle provider set/clear enforces mutual exclusion with native model, uses provider default model, and clears stale preferModel',
    setOk && cfgShutdowns === 5 && !cfgAgent.child && afterProvClear.provider === null && afterProvClear.preferModel === null && cfgAgent.preferModel === null,
    JSON.stringify({ setOk, cfgShutdowns, setProv: afterProvSet.provider, prov: afterProvClear.provider, preferModel: cfgAgent.preferModel }),
  );

  // 24. Legacy 1:N & hot-switch ops are removed, and busy/queued threads reject config mutations, reset, and arbitrary sessionId
  const rOps = runOps({});
  check(
    'legacy 1:N session & hot-switch daemon ops are completely removed',
    !('thread.use' in tOps) &&
      !('thread.sessions' in tOps) &&
      !('thread.renameSession' in tOps) &&
      !('thread.deleteSession' in tOps) &&
      !('thread.setModel' in tOps) &&
      !('thread.models' in tOps),
  );

  attachMockChild('o3');
  Object.defineProperty(cfgAgent, 'run', {
    value: { jobId: 'busy-cfg-1', startedAt: Date.now(), text: '', thoughtChars: 0, toolCalls: 0, toolTrace: [] },
    configurable: true,
  });

  const expectBusy = async (fn) => {
    try {
      await fn();
      return false;
    } catch (err) {
      return /busy/.test(err.message);
    }
  };
  const expectErr = async (fn, re) => {
    try {
      await fn();
      return false;
    } catch (err) {
      return re.test(err.message);
    }
  };
  const busyModelErr = await expectBusy(() => updateThread(cfgTh.key, { model: 'gpt-4o' }));
  const busyEffortErr = await expectBusy(() => updateThread(cfgTh.key, { effort: 'low' }));
  const busyRoleErr = await expectBusy(() => updateThread(cfgTh.key, { role: 'coder' }));
  const busyProvErr = await expectBusy(() => updateThread(cfgTh.key, { provider: 'cfg-restart-prov' }));
  const busyTypeErr = await expectBusy(() => updateThread(cfgTh.key, { type: 'claude' }));
  const busyResolveMutateErr = await expectBusy(() => resolveThread({ cwd: wsRace, topic: 'cfg-lifecycle', model: 'gpt-4o' }));
  const busyNewErr = await expectBusy(() => tOps['thread.new']({ thread: cfgTh.key }));
  const busyRunModelErr = await expectBusy(() => rOps.run({ thread: cfgTh.key, model: 'gpt-4o', prompt: 'hi', async: true }));
  const busyRunResetErr = await expectBusy(() => rOps.run({ thread: cfgTh.key, reset: true, prompt: 'hi', async: true }));
  const foreignSessionRunErr = await expectErr(
    () => rOps.run({ thread: cfgTh.key, sessionId: 'S-FOREIGN', prompt: 'hi', async: true }),
    /1:1/,
  );
  const foreignTranscriptErr = await expectErr(
    () => Promise.resolve(tOps['thread.transcript']({ thread: cfgTh.key, sessionId: 'S-FOREIGN' })),
    /1:1/,
  );

  // resolveThread with NO actual config changes MUST succeed while busy so callers can enqueue prompts
  const busyResolveNoChange = await resolveThread({ cwd: wsRace, topic: 'cfg-lifecycle', cli: 'codex' });
  const afterBusyView = listThreads({ cwd: wsRace }).find((t) => t.key === cfgTh.key);
  check(
    'busy thread rejects config mutations, run+model, run+reset, and thread.new without mutating config',
    busyModelErr &&
      busyEffortErr &&
      busyRoleErr &&
      busyProvErr &&
      busyTypeErr &&
      busyResolveMutateErr &&
      busyNewErr &&
      busyRunModelErr &&
      busyRunResetErr &&
      cfgShutdowns === 5 &&
      afterBusyView.type === 'codex' &&
      afterBusyView.preferModel === null &&
      afterBusyView.effort === 'high' &&
      afterBusyView.role === 'reviewer' &&
      afterBusyView.provider === null,
    JSON.stringify({
      busyModelErr,
      busyEffortErr,
      busyRoleErr,
      busyProvErr,
      busyTypeErr,
      busyResolveMutateErr,
      busyNewErr,
      busyRunModelErr,
      busyRunResetErr,
      cfgShutdowns,
    }),
  );
  check(
    'strict 1:1 thread-session rejects arbitrary sessionId in run and foreign sessionId in thread.transcript',
    foreignSessionRunErr && foreignTranscriptErr,
    JSON.stringify({ foreignSessionRunErr, foreignTranscriptErr }),
  );
  check(
    'resolveThread on a busy thread with no config changes still succeeds to allow enqueuing prompts',
    busyResolveNoChange.created === false && busyResolveNoChange.key === cfgTh.key,
  );
  delete cfgAgent.run;

  // Idle run with explicit thread key + model goes through the single updateThread path (persists + stops old process)
  const origStartPrompt = cfgAgent.startPrompt.bind(cfgAgent);
  let capturedPromptOpts = null;
  cfgAgent.startPrompt = (text, opts) => {
    capturedPromptOpts = { text, opts };
    return { jobId: `${cfgAgent.name}-mock-1`, done: Promise.resolve({ text: 'ok', metrics: {} }), ahead: 0 };
  };
  const prevMaxDepth = process.env.AGENTD_MAX_DEPTH;
  process.env.AGENTD_MAX_DEPTH = '2';
  const peerTh = await resolveThread({ cwd: wsRace, topic: 'peer-caller', cli: 'codex' });
  const peerAgent = pool.get(peerTh.key);
  Object.defineProperty(peerAgent, 'run', { value: { jobId: 'peer-job', callDepth: 1, callChain: [peerTh.key] }, configurable: true });
  let managedRunModelDenied = false;
  try {
    managedRunModelDenied = await expectErr(
      () => rOps.run({ thread: cfgTh.key, model: 'o4-mini', prompt: 'hi', async: true, callerAgent: peerTh.key, maxDepth: 2 }),
      /not allowed to mutate/,
    );
  } finally {
    delete peerAgent.run;
    await removeThread(peerTh.key);
    if (prevMaxDepth === undefined) delete process.env.AGENTD_MAX_DEPTH;
    else process.env.AGENTD_MAX_DEPTH = prevMaxDepth;
  }
  await rOps.run({ thread: cfgTh.key, model: 'o4-mini', prompt: 'hi', async: true });
  cfgAgent.startPrompt = origStartPrompt;
  const afterRunModelView = listThreads({ cwd: wsRace }).find((t) => t.key === cfgTh.key);
  check(
    'idle run with thread key + new model uses single updateThread path (persists, stops old child, blocks managed mutation)',
    managedRunModelDenied &&
      cfgShutdowns === 6 &&
      !cfgAgent.child &&
      afterRunModelView.preferModel === 'o4-mini' &&
      capturedPromptOpts?.text === 'hi',
    JSON.stringify({ managedRunModelDenied, cfgShutdowns, preferModel: afterRunModelView?.preferModel }),
  );

  // Also verify waitingJobs (queued work) counts as busy for updateThread / thread.new / run+reset / run+model
  const origWaiting = cfgAgent.waitingJobs.bind(cfgAgent);
  cfgAgent.waitingJobs = () => [{ jobId: 'queued-1', text: 'next', at: Date.now(), priority: false }];
  const queuedUpdateErr = await expectBusy(() => updateThread(cfgTh.key, { model: 'gpt-4o' }));
  const queuedNewErr = await expectBusy(() => tOps['thread.new']({ thread: cfgTh.key }));
  const queuedResetErr = await expectBusy(() => rOps.run({ thread: cfgTh.key, reset: true, prompt: 'hi', async: true }));
  const queuedRunModelErr = await expectBusy(() => rOps.run({ thread: cfgTh.key, model: 'gpt-4o', prompt: 'hi', async: true }));
  cfgAgent.waitingJobs = origWaiting;
  check(
    'queued waiting jobs also block config changes, thread.new, run+reset, and run+model',
    queuedUpdateErr && queuedNewErr && queuedResetErr && queuedRunModelErr,
    JSON.stringify({ queuedUpdateErr, queuedNewErr, queuedResetErr, queuedRunModelErr }),
  );

  removeProvider('cfg-restart-prov');

  // thread.remove resolves owning thread by jobId (live job in pool AND stripped jobId suffix fallback)
  {
    const rmByJob = await resolveThread({ cwd: wsRace, cli: 'codex', model: 'gpt-6-sol', effort: 'high' });
    const rmAgent = pool.get(rmByJob.key);
    const liveJobId = `${rmByJob.key}-m1x2-ab34`;
    rmAgent.jobs.set(liveJobId, {
      jobId: liveJobId,
      agent: rmByJob.key,
      model: 'gpt-6-sol',
      effort: 'high',
      startedAt: Date.now() - 2000,
      endedAt: null,
      text: '',
      chunks: 0,
      thoughtChars: 42,
      thought: 'deep checking',
      thoughtTailBuf: 'deep checking',
      lastThoughtAt: Date.now() - 500,
      thoughtEvents: [{ at: Date.now() - 500, chars: 42 }],
      tools: new Map(),
      toolTrace: [],
      toolCalls: 0,
      lastSignalAt: Date.now() - 500,
      lastKind: 'thought',
      openToolCount: 0,
      flushed: 0,
      flushedThought: 0,
    });
    const toolsSnap = rOps.tail({ jobId: liveJobId, mode: 'tools' });
    check(
      'tail mode=tools surfaces cli, model, effort, and thinking activity metrics',
      toolsSnap?.cli === 'codex' &&
        toolsSnap?.model === 'gpt-6-sol' &&
        toolsSnap?.effort === 'high' &&
        toolsSnap?.thinkingChars === 42 &&
        toolsSnap?.thinkingRecent60s === 42 &&
        toolsSnap?.thoughtTail === 'deep checking',
      JSON.stringify(toolsSnap),
    );
    const removedRes = await tOps['thread.remove']({ jobId: liveJobId });
    check(
      'thread.remove accepts jobId and removes owning thread cleanly',
      removedRes?.removed === rmByJob.key && !findThreadByKey(rmByJob.key),
      JSON.stringify(removedRes),
    );

    const rmByStrip = await resolveThread({ cwd: wsRace, cli: 'codex' });
    const syntheticOldJob = `${rmByStrip.key}-m9zz-9a8b`;
    const removedStrip = await tOps['thread.remove']({ jobId: syntheticOldJob });
    check(
      'thread.remove falls back to jobId thread prefix when job aged out of pool',
      removedStrip?.removed === rmByStrip.key && !findThreadByKey(rmByStrip.key),
      JSON.stringify(removedStrip),
    );
  }

  // 25. Probe vs ephemeral user thread isolation, runtime dir cleanup, and busy removeThread journal closure
  {
    const { existsSync, mkdirSync: mkDir, writeFileSync: wrFile } = await import('node:fs');
    const { GLOBAL_DIR, instanceIdOf, workspacePath } = await import('../../core/base/index.mjs');
    const { buildInstance } = await import('../../core/pool/index.mjs');
    const { reconcileJournal } = await import('../../core/records/index.mjs');

    // (a) Ephemeral user thread logs live under workspace/runs/ (not global/probe/runs/) and runtime dirs clean up on removal
    const wsIso = join(tmp, 'ws-ephemeral-iso');
    mkDir(wsIso, { recursive: true });
    const eph = await resolveThread({ cwd: wsIso, cli: 'pi' });
    const isoEphAgent = pool.get(eph.key);
    const ephRun = isoEphAgent.runs.begin(`${eph.key}-j1`, { sessionId: 'S-EPH', model: null });
    const probeInst = buildInstance({ id: 'probe-pi-test', type: 'pi', cwd: wsIso, ephemeral: true, probe: true });
    const probeRun = probeInst.runs.begin('probe-pi-test-j1', { sessionId: 'S-P', model: null });
    const ephProvDir = workspacePath(eph.key, 'provider-config', instanceIdOf(eph.key));
    const ephSessDir = workspacePath(eph.key, 'pi-sessions', instanceIdOf(eph.key));
    mkDir(ephProvDir, { recursive: true });
    mkDir(ephSessDir, { recursive: true });
    wrFile(join(ephProvDir, 'cfg.json'), '{}', 'utf8');
    wrFile(join(ephSessDir, 's.jsonl'), '', 'utf8');
    await removeThread(eph.key);
    check(
      'ephemeral user threads isolate runs under workspaces/ (not global/probe/) and clean up runtime dirs on removal while probes write no run log',
      Boolean(ephRun.logFile && ephRun.logFile.includes('workspaces') && !ephRun.logFile.includes(join(GLOBAL_DIR, 'probe'))) &&
        probeRun.logFile === null &&
        !existsSync(ephProvDir) &&
        !existsSync(ephSessDir),
      JSON.stringify({ ephLog: ephRun.logFile, probeLog: probeRun.logFile, provGone: !existsSync(ephProvDir), sessGone: !existsSync(ephSessDir) }),
    );

    // (b) Removing the last thread of a workspace while a job is running shuts down first so journal closes with 0 phantom interrupted receipts
    const wsBusyRm = join(tmp, 'ws-busy-remove');
    mkDir(wsBusyRm, { recursive: true });
    const busyTh = await resolveThread({ cwd: wsBusyRm, topic: 'busy-rm', cli: 'codex' });
    const busyRmAgent = pool.get(busyTh.key);
    let rejectPendingRun = null;
    busyRmAgent.startPrompt = () => ({
      jobId: `${busyTh.key}-busyrm-1`,
      ahead: 0,
      done: new Promise((_res, rej) => {
        rejectPendingRun = rej;
      }),
    });
    busyRmAgent.shutdown = async () => {
      const err = new Error('cancelled during remove');
      err.kind = 'cancelled';
      rejectPendingRun?.(err);
    };
    await rOps.run({ thread: busyTh.key, prompt: 'long work', async: true });
    await removeThread(busyTh.key);
    const phantom = reconcileJournal().filter((j) => j.agent === busyTh.key);
    check(
      'removing the last thread while busy shuts down before forgetting workspace records so journal closes with zero phantom interrupted receipts',
      phantom.length === 0,
      JSON.stringify(phantom),
    );
  }

  // 26. Batch 1 #7 & #8: fanout forwards item.thread & async:true; re-passing same provider keeps model and model-only update prefers current provider
  {
    saveProvider({
      id: 'b1-relay-a',
      name: 'Relay A',
      endpoints: { openai: 'https://a.example.test/v1' },
      apiKey: 'sk-test-b1-relay-aaaa',
      models: ['shared-m'],
      types: ['codex'],
    });
    saveProvider({
      id: 'b1-relay-b',
      name: 'Relay B',
      endpoints: { openai: 'https://b.example.test/v1' },
      apiKey: 'sk-test-b1-relay-bbbb',
      models: ['m-first', 'm-second', 'shared-m'],
      types: ['codex'],
    });
    const pTh = await resolveThread({ cwd: wsRace, topic: 'b1-prov-keep', cli: 'codex', provider: 'b1-relay-b', model: 'm-second' });
    const pAgent = pool.get(pTh.key);
    let pShutdowns = 0;
    Object.defineProperty(pAgent, 'child', { value: { pid: 88801 }, configurable: true });
    pAgent.shutdown = async () => {
      pShutdowns += 1;
      delete pAgent.child;
    };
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

    const existingFanTh = await resolveThread({ cwd: wsRace, topic: 'b1-fan-target', cli: 'codex' });
    const existingFanAgent = pool.get(existingFanTh.key);
    let fanTargetHit = 0;
    existingFanAgent.startPrompt = (text) => {
      fanTargetHit += 1;
      return {
        jobId: `${existingFanTh.key}-b1fan-${fanTargetHit}`,
        ahead: 0,
        done: new Promise((resolve) => setTimeout(() => resolve({ text: `ok:${text}`, sessionId: 's-fan', metrics: { outcome: 'done', durationMs: 10 } }), 40)),
      };
    };
    const fanOps = runOps({});
    const beforeCount = listThreads({ cwd: wsRace }).length;
    const fanAsyncRes = await fanOps.fanout({
      cwd: wsRace,
      prompt: 'ping',
      async: true,
      targets: [{ thread: existingFanTh.key }],
    });
    const afterCount = listThreads({ cwd: wsRace }).length;
    check(
      'Batch 1 #7: fanout forwards item.thread without spawning a new ephemeral thread and honors async:true immediately',
      fanAsyncRes.running === 1 &&
        fanAsyncRes.succeeded === 0 &&
        fanAsyncRes.results[0]?.thread === existingFanTh.key &&
        fanAsyncRes.results[0]?.async === true &&
        fanTargetHit === 1 &&
        afterCount === beforeCount,
      JSON.stringify({ fanAsyncRes, fanTargetHit, beforeCount, afterCount }),
    );
    await new Promise((r) => setTimeout(r, 70));

    // Batch 2 #1: removing/narrowing a provider detaches idle bound threads and prompts re-selecting provider & model on reuse, while refusing while busy
    const { providerOps } = await import('../../daemon/ops/providers.mjs');
    const pOps = providerOps({});
    saveProvider({
      id: 'b2-ephemeral-prov',
      name: 'B2 Ephemeral',
      endpoints: { openai: 'https://b2-eph.example/v1' },
      apiKey: 'sk-test-b2-eph-1111',
      models: ['m-old'],
      types: ['codex'],
    });
    const detTh = await resolveThread({ cwd: wsRace, topic: 'b2-detach-line', cli: 'codex', provider: 'b2-ephemeral-prov', model: 'm-old' });
    const detAgent = pool.get(detTh.key);
    // Busy thread still refuses provider removal
    Object.defineProperty(detAgent, 'run', { value: { jobId: 'busy-prov-j1' }, configurable: true });
    let busyProvRmBlocked = false;
    try {
      await pOps['provider.remove']({ id: 'b2-ephemeral-prov' });
    } catch (err) {
      busyProvRmBlocked = /currently running or queued/.test(err.message);
    }
    delete detAgent.run;

    // Idle thread detaches cleanly on provider.remove
    const rmProvRes = await pOps['provider.remove']({ id: 'b2-ephemeral-prov' });
    const detachedView = listThreads({ cwd: wsRace }).find((t) => t.key === detTh.key);
    let reuseBlocked = false;
    try {
      await rOps.run({ thread: detTh.key, prompt: 'should require reselect', async: true });
    } catch (err) {
      reuseBlocked = /重新选择供应商和模型/.test(err.message);
    }
    let startBlocked = false;
    try {
      await tOps['thread.start']({ thread: detTh.key });
    } catch (err) {
      startBlocked = /重新选择供应商和模型/.test(err.message);
    }
    // Re-selecting native login (or another provider) clears providerDetached and unlocks the thread
    const reconfView = await updateThread(detTh.key, { provider: null, native: true });
    check(
      'Batch 2 #1: provider.remove refuses while busy, detaches idle threads, blocks reuse until reconfigured, and clears on reconfigure',
      busyProvRmBlocked &&
        rmProvRes.removed === true &&
        rmProvRes.detachedThreads?.includes(detTh.key) &&
        detachedView?.provider === null &&
        detachedView?.providerDetached?.providerId === 'b2-ephemeral-prov' &&
        reuseBlocked &&
        startBlocked &&
        reconfView?.providerDetached === null,
      JSON.stringify({ busyProvRmBlocked, rmProvRes, detachedView: detachedView?.providerDetached, reuseBlocked, startBlocked, after: reconfView?.providerDetached }),
    );
  }

  for (const t of [...listThreads({ cwd: wsRace })]) await removeThread(t.key);

  await removeThread(e1.key);
  await removeThread(e2.key);
  await removeThread(r1.key);
  await removeThread(c1.key);
  await removeThread(byRole.key);
  check('removing all threads empties workspace list', listWorkspaces().length === 0);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ THREADS TESTS BROKEN' : '\n=> ✓ THREADS TESTS OK');
process.exit(process.exitCode ?? 0);
