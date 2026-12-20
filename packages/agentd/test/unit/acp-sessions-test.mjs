import '../lib/isolate.mjs';

const { Sessions } = await import('../../core/pool/acp/sessions.mjs');
const { AcpClient } = await import('../../core/pool/acp/client.mjs');
const { entry, saved } = await import('../../core/pool/support/index.mjs');
const { check } = await import('../lib/scheduler.mjs');
const { catchAsync, withEnv } = await import('../lib/helpers.mjs');

console.log('\n=== executor client: sessions and models ===\n');

const OPTIONS = () => [
  { id: 'model', currentValue: 'cli-default', options: [{ group: 'g', options: [{ value: 'cli-default', name: 'Default' }, { value: 'fast', name: 'Fast' }] }] },
  { id: 'effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
];
const calls = [];
let counter = 0;
const failing = new Set();
const failMessage = {};
let remoteSessions = [];
let activeOpts = OPTIONS();
const request = async (method, params) => {
  calls.push({ method, params });
  if (failing.has(method)) throw new Error(failMessage[method] ?? `${method} failed`);
  switch (method) {
    case 'session/new':
      activeOpts = OPTIONS();
      return { sessionId: `S${++counter}`, configOptions: activeOpts };
    case 'session/resume':
      activeOpts = OPTIONS();
      return { sessionId: params.sessionId, configOptions: activeOpts };
    case 'session/set_config_option': {
      activeOpts = activeOpts.map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o));
      return { configOptions: activeOpts };
    }
    case 'session/list':
      return { sessions: remoteSessions };
    default:
      return {};
  }
};
const noted = [];
const agent = { name: 'sess-test', type: 'pi', spec: { defaultCwd: 'C:/work/a', model: 'fast' }, child: {}, busy: false, onSession: (id) => noted.push(id) };
const make = (overrides = {}) =>
  new Sessions({ agent: { ...agent, ...overrides }, request, init: async () => {}, enqueue: (fn) => fn(), rulesMeta: () => ({ _meta: { rules: 1 } }) });
const names = () => calls.map((c) => c.method).join();

let s = make();
check('before the first use it is on no session, in the directory it will start in', s.sessionId === null && s.cwd === 'C:/work/a');
const id1 = await s.ensureReady();
check('the first use starts a session', id1 === 'S1' && s.sessionId === 'S1' && calls[0].method === 'session/new' && calls[0].params.cwd === 'C:/work/a');
check('with the rules in its `_meta`, for the CLIs that take them there', calls[0].params._meta?.rules === 1);
check("it takes the CLI's options and tracks the active session", s.configOptions.length === 2 && s.sessionId === 'S1' && s.currentModel() === 'fast');
check("the instance's model is applied (the CLI's default differed)", calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'model' && c.params.value === 'fast'));
check('the session is remembered, and the daemon told once', s.preferSession === 'S1' && noted.join() === 'S1');

const before = calls.length;
await s.ensureReady();
check('the same directory reuses the session', calls.length === before && s.sessionId === 'S1');
const cwdSwitchErr = await catchAsync(() => s.ensureReady('C:/work/b'));
check(
  'another directory while a session is active is refused without overwriting the 1:1 session',
  Boolean(cwdSwitchErr && /bound to cwd|cannot switch/i.test(cwdSwitchErr.message)) && s.sessionId === 'S1' && s.cwd === 'C:/work/a' && calls.length === before,
  JSON.stringify({ err: cwdSwitchErr?.message, sid: s.sessionId, cwd: s.cwd }),
);

s.forgetProcess();
s.preferSession = null;
await s.ensureReady('C:/work/b');
check('after forgetting process and clearing preferSession, a new session opens in the new directory', s.sessionId === 'S2' && s.cwd === 'C:/work/b');

s.forgetProcess();
check('when the process goes away active session and currentModel clear while preferSession is remembered', s.sessionId === null && s.currentModel() === null && s.preferSession === 'S2');
calls.length = 0;
await s.ensureReady('C:/work/b');
check('the remembered session is resumed', s.sessionId === 'S2' && calls[0].method === 'session/resume' && calls[0].params.sessionId === 'S2');
s.forgetProcess();
calls.length = 0;
failing.add('session/resume');
failMessage['session/resume'] = 'session is already active';
await s.ensureReady('C:/work/b');
check('a CLI that says the session is already active does not leave it without one', s.sessionId === 'S2' && !calls.some((c) => c.method === 'session/new'));
s.forgetProcess();
calls.length = 0;
failMessage['session/resume'] = 'cannot read the session file';
await s.ensureReady('C:/work/b');
check('one that cannot resume gets a fresh session, and the old one is forgotten as the one to return to', calls.map((c) => c.method).includes('session/new') && s.sessionId !== 'S2' && s.preferSession === s.sessionId, `${s.sessionId} / ${s.preferSession}`);
failing.clear();

{
  // Thread preferModel / preferEffort is the single source of truth; in-memory runtime store never persists config.
  const sLegacy = make({ name: 'sess-legacy-override', spec: { defaultCwd: 'C:/work/legacy', model: 'fast', effort: 'high' } });
  const legacySid = await sLegacy.ensureReady();
  check('applyPreferredModel / applyPreferredEffort never write config into runtime session cache', !saved('sess-legacy-override', legacySid)?.config);

  const meta = entry('sess-legacy-override', legacySid);
  meta.config = { model: 'cli-default', effort: 'low' };

  sLegacy.forgetProcess();
  calls.length = 0;
  await sLegacy.ensureReady('C:/work/legacy');
  const modelSet = calls.find((c) => c.method === 'session/set_config_option' && c.params.configId === 'model');
  const effortSet = calls.find((c) => c.method === 'session/set_config_option' && c.params.configId === 'effort');
  check(
    'thread preferModel/preferEffort overrides stale runtime metadata on resume',
    sLegacy.currentModel() === 'fast' && modelSet?.params?.value === 'fast' && effortSet?.params?.value === 'high',
    JSON.stringify({ model: sLegacy.currentModel(), modelSet: modelSet?.params, effortSet: effortSet?.params }),
  );

  // When thread config is null (CLI default), stale runtime metadata must NOT be ghost-reapplied.
  const sDefault = make({ name: 'sess-legacy-default', spec: { defaultCwd: 'C:/work/legacy-def' } });
  const defSid = await sDefault.ensureReady();
  const defMeta = entry('sess-legacy-default', defSid);
  defMeta.config = { model: 'fast', effort: 'high' };

  sDefault.forgetProcess();
  calls.length = 0;
  await sDefault.ensureReady('C:/work/legacy-def');
  check(
    'stale runtime metadata is ignored when thread config uses CLI defaults',
    !calls.some((c) => c.method === 'session/set_config_option') && sDefault.currentModel() === 'cli-default',
    names(),
  );

  check(
    'all online hot-switch and multi-session methods are removed from Sessions and AcpClient',
    typeof sLegacy.chooseModel === 'undefined' &&
      typeof sLegacy.chooseEffort === 'undefined' &&
      typeof sLegacy.reapplyStoredConfig === 'undefined' &&
      typeof sLegacy.setConfigOption === 'undefined' &&
      typeof sLegacy.useSession === 'undefined' &&
      typeof sLegacy.list === 'undefined' &&
      typeof sLegacy.remove === 'undefined' &&
      typeof sLegacy.rename === 'undefined' &&
      !('modelDirty' in sLegacy) &&
      !('live' in sLegacy) &&
      !('sessionConfig' in sLegacy) &&
      typeof AcpClient.prototype.setConfigOption === 'undefined' &&
      typeof AcpClient.prototype.useSession === 'undefined' &&
      typeof AcpClient.prototype.listSessions === 'undefined' &&
      typeof AcpClient.prototype.deleteSession === 'undefined' &&
      typeof AcpClient.prototype.renameSession === 'undefined' &&
      typeof AcpClient.prototype.newSession === 'undefined' &&
      typeof sLegacy.newSession === 'undefined',
  );
}

const d = await s.describeModels();
check('models are listed flat, whatever the grouping', d.configOptions.find((o) => o.id === 'model').options.map((o) => o.value).join() === 'cli-default,fast');
calls.length = 0;
await s.describeModels({ forceModel: true });
check(
  'describeModels({ forceModel: true }) explicitly re-applies preferModel for ephemeral effort probes',
  calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'model' && c.params.value === 'fast'),
);

{
  calls.length = 0;
  const e = make({ spec: { defaultCwd: 'C:/work/e', effort: 'high' } });
  await e.ensureReady();
  check("the instance's reasoning level is applied to a new session (the CLI's default differed)", calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'effort' && c.params.value === 'high'));
  calls.length = 0;
  const bad = make({ spec: { defaultCwd: 'C:/work/f', effort: 'turbo' } });
  await bad.ensureReady();
  check('a level the CLI does not have is not sent', !calls.some((c) => c.params?.configId === 'effort'));
  calls.length = 0;
  const none = make({ spec: { defaultCwd: 'C:/work/g' } });
  await none.ensureReady();
  check('no level chosen: the CLI keeps its own', !calls.some((c) => c.params?.configId === 'effort'));
  none.preferEffort = 'high';
  none.forgetProcess();
  calls.length = 0;
  await none.ensureReady('C:/work/g');
  check('updated preferEffort applies cleanly after process restart & resume', calls.some((c) => c.method === 'session/set_config_option' && c.params?.configId === 'effort' && c.params?.value === 'high'), names());
}

{
  const makeStrict = (name, requestFn, { model = 'fast', delays = [0, 0] } = {}) =>
    new Sessions({
      agent: { name, type: 'codex', spec: { defaultCwd: 'C:/work/m', model }, child: {}, busy: false },
      request: requestFn,
      init: async () => {},
      enqueue: (fn) => fn(),
      rulesMeta: () => ({}),
      modelRetryDelaysMs: delays,
    });
  const mCalls = [];
  let failModelRemaining = 0;
  let silentKeepFallback = false;
  let mCounter = 0;
  const mRequest = async (method, params) => {
    mCalls.push({ method, params });
    if (method === 'session/new') return { sessionId: `M${++mCounter}`, configOptions: OPTIONS() };
    if (method === 'session/resume') return { sessionId: params.sessionId, configOptions: OPTIONS() };
    if (method === 'session/set_config_option') {
      if (params.configId === 'model') {
        if (failModelRemaining > 0) {
          failModelRemaining -= 1;
          throw new Error('Invalid params');
        }
        if (silentKeepFallback) return { configOptions: OPTIONS() };
      }
      return { configOptions: OPTIONS().map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o)) };
    }
    return {};
  };

  const s1 = makeStrict('codex-strict-resume', mRequest);
  const sid1 = await s1.ensureReady();
  check('strict setup: initial session applied target model', sid1 === 'M1' && s1.currentModel() === 'fast');

  s1.forgetProcess();
  mCalls.length = 0;
  failModelRemaining = 10;
  const resumeErr = await catchAsync(() => s1.ensureReady());
  const modelAttempts = mCalls.filter((c) => c.method === 'session/set_config_option' && c.params.configId === 'model').length;
  check(
    'resume model switch failure throws explicit MODEL_SWITCH_FAILED instead of silently continuing',
    resumeErr?.code === 'MODEL_SWITCH_FAILED' && /fast/.test(resumeErr.message) && /cli-default/.test(resumeErr.message) && /Invalid params/.test(resumeErr.message),
    resumeErr?.message ?? 'no error',
  );
  check('retries the configured number of times before failing', modelAttempts === 3, `attempts=${modelAttempts}`);
  check('does not fall back to session/new or clear preferSession on model switch failure', !mCalls.some((c) => c.method === 'session/new') && s1.preferSession === sid1);

  mCalls.length = 0;
  const secondErr = await catchAsync(() => s1.ensureReady());
  check('a follow-up ensureReady does not bypass the check when sessionId is already attached on fallback model', secondErr?.code === 'MODEL_SWITCH_FAILED', secondErr?.message ?? 'no error');

  s1.forgetProcess();
  mCalls.length = 0;
  failModelRemaining = 2;
  const recoveredId = await s1.ensureReady();
  const retryAttempts = mCalls.filter((c) => c.method === 'session/set_config_option' && c.params.configId === 'model').length;
  check('transient Invalid params recovers cleanly within retry budget', recoveredId === sid1 && s1.currentModel() === 'fast' && retryAttempts === 3, `model=${s1.currentModel()} attempts=${retryAttempts}`);

  s1.forgetProcess();
  mCalls.length = 0;
  failModelRemaining = 0;
  silentKeepFallback = true;
  const noopErr = await catchAsync(() => s1.ensureReady());
  silentKeepFallback = false;
  check(
    'unconfirmed switch (CLI keeps fallback model without throwing) also hard-fails',
    noopErr?.code === 'MODEL_SWITCH_FAILED' && /cli-default/.test(noopErr.message) && /fast/.test(noopErr.message),
    noopErr?.message ?? 'no error',
  );

  const sNew = makeStrict('codex-strict-new', mRequest);
  mCalls.length = 0;
  failModelRemaining = 10;
  const newErr = await catchAsync(() => sNew.ensureReady());
  failModelRemaining = 0;
  check('new session model switch failure hard-fails instead of running on fallback', newErr?.code === 'MODEL_SWITCH_FAILED', newErr?.message ?? 'no error');
  check('failed initial model switch is not persisted as the session model', !saved('codex-strict-new', sNew.sessionId)?.config?.model);

  await withEnv({ AGENTD_MODEL_RETRY_DELAYS_MS: '0,0' }, async () => {
    const client = new AcpClient('codex-client-guard', {
      type: 'codex',
      defaultCwd: 'C:/work/m',
      model: 'fast',
      driver: {},
      launch: () => ({ cmd: 'fake', args: [], env: {}, missing: [] }),
    });
    const clientCalls = [];
    let rejectModel = false;
    client._init = async () => {};
    client._request = async (method, params) => {
      clientCalls.push({ method, params });
      if (method === 'session/new') return { sessionId: 'CG1', configOptions: OPTIONS() };
      if (method === 'session/resume') return { sessionId: params.sessionId, configOptions: OPTIONS() };
      if (method === 'session/set_config_option') {
        if (params.configId === 'model' && rejectModel) throw new Error('Invalid params');
        return { configOptions: OPTIONS().map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o)) };
      }
      return method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
    };
    await client.ensureReady();
    client.sessions.forgetProcess();
    clientCalls.length = 0;
    rejectModel = true;
    const promptErr = await catchAsync(() => client.prompt('do not run on fallback'));
    check(
      'AcpClient.prompt aborts with MODEL_SWITCH_FAILED and never sends session/prompt',
      promptErr?.code === 'MODEL_SWITCH_FAILED' && !clientCalls.some((c) => c.method === 'session/prompt'),
      promptErr?.message ?? 'no error',
    );
  });

  {
    const snapCalls = [];
    let resumeCount = 0;
    let availableSnapshot = ['cli-default', 'fast'];
    let current = 'cli-default';
    const snapOpts = () => [{ id: 'model', currentValue: current, options: availableSnapshot.map((v) => ({ value: v, name: v })) }];
    const sSnap = makeStrict('codex-static-snapshot', async (method, params) => {
      snapCalls.push({ method, params });
      if (method === 'session/new') {
        current = 'cli-default';
        availableSnapshot = ['cli-default', 'fast'];
        return { sessionId: 'SNAP1', configOptions: snapOpts() };
      }
      if (method === 'session/resume') {
        resumeCount += 1;
        current = 'cli-default';
        availableSnapshot = resumeCount === 1 ? ['cli-default'] : ['cli-default', 'fast'];
        return { sessionId: params.sessionId, configOptions: snapOpts() };
      }
      if (method === 'session/set_config_option') {
        if (params.configId === 'model') {
          if (!availableSnapshot.includes(params.value)) throw new Error('Invalid params');
          current = params.value;
        }
        return { configOptions: snapOpts() };
      }
      return {};
    });
    await sSnap.ensureReady();
    sSnap.forgetProcess();
    snapCalls.length = 0;
    resumeCount = 0;
    await sSnap.ensureReady();
    check(
      'retry re-issues session/resume to refresh static model snapshots (codex-acp) and recovers target model',
      sSnap.currentModel() === 'fast' && resumeCount === 2 && snapCalls.filter((c) => c.method === 'session/resume').length === 2,
      `model=${sSnap.currentModel()} resumes=${resumeCount}`,
    );
  }

  {
    let resumeCount = 0;
    let setCalls = 0;
    const sCC = makeStrict('codex-refresh-direct', async (method, params) => {
      if (method === 'session/new') return { sessionId: 'CC1', configOptions: OPTIONS() };
      if (method === 'session/resume') {
        resumeCount += 1;
        return {
          sessionId: params.sessionId,
          configOptions: resumeCount === 1 ? OPTIONS() : OPTIONS().map((o) => (o.id === 'model' ? { ...o, currentValue: 'fast' } : o)),
        };
      }
      if (method === 'session/set_config_option') {
        setCalls += 1;
        if (params.configId === 'model' && resumeCount === 1) throw new Error('Invalid params');
        return { configOptions: OPTIONS().map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o)) };
      }
      return {};
    });
    await sCC.ensureReady();
    sCC.forgetProcess();
    resumeCount = 0;
    setCalls = 0;
    await sCC.ensureReady();
    check(
      'when refreshed session/resume already reports the expected model, no extra set_config_option is needed',
      sCC.currentModel() === 'fast' && resumeCount === 2 && setCalls === 1,
      `model=${sCC.currentModel()} resumes=${resumeCount} sets=${setCalls}`,
    );
  }

  // session/load resume (including agentCapabilities fallback), history replay suppression & error cleanup
  {
    const loadCalls = [];
    let failLoad = false;
    const client = new AcpClient('doubao-load-guard', {
      type: 'doubao',
      defaultCwd: 'C:/work/doubao',
      sessionId: 'DB-S1',
      driver: { capabilities: { rules: 'prompt', compact: '/compact' } },
      launch: () => ({ cmd: 'fake', args: [], env: {}, missing: [] }),
    });
    client._init = async () => {
      client.capabilities = { loadSession: true, sessionCapabilities: { list: {} } };
      return client.capabilities;
    };
    client._request = async (method, params) => {
      loadCalls.push({ method, params });
      if (method === 'session/load') {
        if (failLoad) throw new Error('Resource not found');
        // Simulate ACP v1 session/load replaying prior messages/tools + config options before returning empty {}
        client._onNotification({
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old user turn' } } },
        });
        client._onNotification({
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'old-tool-1', title: 'Old Read', status: 'in_progress' } },
        });
        client._onNotification({
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'old-tool-1', status: 'completed' } },
        });
        client._onNotification({
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_HISTORY_REPLY' } } },
        });
        client._onNotification({
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: OPTIONS() } },
        });
        return {};
      }
      if (method === 'session/new') return { sessionId: 'DB-S2', configOptions: OPTIONS() };
      if (method === 'session/prompt') {
        client._onNotification({
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FRESH_TURN_OK' } } },
        });
        return { stopReason: 'end_turn' };
      }
      return {};
    };
    const res = await client.prompt('follow up');
    // Force session/load error -> fallback to session/new must not keep loadingSession stuck true
    client.sessions.forgetProcess();
    client.preferSession = 'DB-MISSING';
    failLoad = true;
    const resAfterErr = await client.prompt('after failed load');
    check(
      'session/load auto-routes via agentCapabilities, suppresses replay while preserving config_option_update, and resets loadingSession on error',
      loadCalls.some((c) => c.method === 'session/load' && c.params.sessionId === 'DB-S1' && c.params.cwd === 'C:/work/doubao') &&
        !loadCalls.some((c) => c.method === 'session/resume') &&
        res.text === 'FRESH_TURN_OK' &&
        !res.text.includes('OLD_HISTORY_REPLY') &&
        res.metrics.toolCalls === 0 &&
        client.currentModel() === 'cli-default' &&
        resAfterErr.text === 'FRESH_TURN_OK' &&
        resAfterErr.sessionId === 'DB-S2' &&
        client.sessions.loadingSession === false,
      JSON.stringify({ calls: loadCalls.map((c) => c.method), text: res.text, tools: res.metrics.toolCalls, resAfterErr: resAfterErr.text, loading: client.sessions.loadingSession }),
    );
  }
}

// A turn that fails before its session opens has no transcript, so the thread view has to carry the failure.
{
  const { listInstances, pool } = await import('../../core/pool/index.mjs');
  const client = new AcpClient('start-error-guard', {
    type: 'kimi',
    defaultCwd: 'C:/work/k',
    driver: {},
    launch: () => ({ cmd: 'fake', args: [], env: {}, missing: [] }),
  });
  let failWith = new Error('Authentication required');
  client.transport.child = {};
  client.sessions.init = async () => {};
  client.sessions.request = async () => {
    if (failWith) throw failWith;
    return { sessionId: 'K1', configOptions: [] };
  };
  pool.set(client.name, client);
  const lastError = () => listInstances().find((x) => x.id === client.name).lastError;
  await catchAsync(() => client.ensureReady());
  const shown = lastError();
  check('a live process that could not open a session reports why, with the login hint', Boolean(shown?.startsWith('Authentication required\n') && shown.includes('kimi login')), String(shown));
  failWith = Object.assign(new Error('process stopped'), { stopped: true });
  await catchAsync(() => client.ensureReady());
  check('a start the user cancelled is not reported as a failure', lastError() === null, String(lastError()));
  failWith = new Error('session store is locked');
  await catchAsync(() => client.ensureReady());
  const plain = lastError();
  failWith = null;
  await client.ensureReady();
  check('the failure clears once a session opens', plain === 'session store is locked' && lastError() === null, JSON.stringify({ plain, after: lastError() }));
  client.transport.child = null;
  pool.delete(client.name);
}

console.log(process.exitCode ? '\n=> ✗ SESSIONS BROKEN' : '\n=> ✓ SESSIONS OK');
process.exit(process.exitCode ?? 0);
