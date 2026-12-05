import '../lib/isolate.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { Sessions } = await import('../../core/pool/acp/sessions.mjs');
const { AcpClient } = await import('../../core/pool/acp/client.mjs');
const { entry, saveStore, saved } = await import('../../core/pool/support/index.mjs');
const { check } = await import('../lib/scheduler.mjs');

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
check("it takes the CLI's options, and the session is live", s.configOptions.length === 2 && s.live.has('S1') && s.currentModel() === 'fast');
check("the instance's model is applied (the CLI's default differed)", calls.some((c) => c.method === 'session/set_config_option' && c.params.configId === 'model' && c.params.value === 'fast'));
check('the session is remembered, and the daemon told once', s.preferSession === 'S1' && noted.join() === 'S1');

const before = calls.length;
await s.ensureReady();
check('the same directory reuses the session', calls.length === before && s.sessionId === 'S1');
await s.ensureReady('C:/work/b');
check('another directory starts a new one', s.sessionId === 'S2' && s.cwd === 'C:/work/b');

s.forgetProcess();
check('when the process goes away nothing is live, currentModel is null, and the session is remembered', s.sessionId === null && s.live.size === 0 && s.currentModel() === null && s.preferSession === 'S2');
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

s = make();
await s.ensureReady();
const first = s.sessionId;
await s.ensureReady('C:/work/other');
const second = s.sessionId;
calls.length = 0;
const back = await s.useSession(first);
check('switching to a session that is live only moves the pointer', back.live === true && back.resumed === false && s.sessionId === first && !calls.some((c) => c.method === 'session/resume'));
check("and the options of that session are the ones in use", s.configOptions.length === 2);

s = make({ spec: { defaultCwd: 'C:/work/a' } });
await s.ensureReady();
calls.length = 0;
const set = await s.setConfigOption('effort', 'high');
check('setConfigOption applies the option without persisting session-level config', set.sessionId === s.sessionId && calls[0].params.value === 'high' && !saved('sess-test', set.sessionId)?.config);

{
  // Thread preferModel / preferEffort is the single source of truth, even when legacy session-labels.json has stale config.
  const sLegacy = make({ name: 'sess-legacy-override', spec: { defaultCwd: 'C:/work/legacy', model: 'fast', effort: 'high' } });
  const legacySid = await sLegacy.ensureReady();
  check('applyPreferredModel / applyPreferredEffort never write config into session-labels.json', !saved('sess-legacy-override', legacySid)?.config);

  const meta = entry('sess-legacy-override', legacySid);
  meta.config = { model: 'cli-default', effort: 'low' };
  saveStore('sess-legacy-override');

  sLegacy.forgetProcess();
  calls.length = 0;
  await sLegacy.ensureReady('C:/work/legacy');
  const modelSet = calls.find((c) => c.method === 'session/set_config_option' && c.params.configId === 'model');
  const effortSet = calls.find((c) => c.method === 'session/set_config_option' && c.params.configId === 'effort');
  check(
    'thread preferModel/preferEffort overrides stale legacy session-labels.json config on resume',
    sLegacy.currentModel() === 'fast' && modelSet?.params?.value === 'fast' && effortSet?.params?.value === 'high',
    JSON.stringify({ model: sLegacy.currentModel(), modelSet: modelSet?.params, effortSet: effortSet?.params }),
  );

  // When thread config is null (CLI default), stale legacy session-labels.json config must NOT be ghost-reapplied.
  const sDefault = make({ name: 'sess-legacy-default', spec: { defaultCwd: 'C:/work/legacy-def' } });
  const defSid = await sDefault.ensureReady();
  const defMeta = entry('sess-legacy-default', defSid);
  defMeta.config = { model: 'fast', effort: 'high' };
  saveStore('sess-legacy-default');

  sDefault.forgetProcess();
  calls.length = 0;
  await sDefault.ensureReady('C:/work/legacy-def');
  check(
    'legacy session-labels.json config is ignored when thread config uses CLI defaults',
    !calls.some((c) => c.method === 'session/set_config_option') && sDefault.currentModel() === 'cli-default',
    names(),
  );

  check(
    'runtime hot-switch methods (chooseModel/chooseEffort/reapplyStoredConfig/modelDirty) are removed',
    typeof sLegacy.chooseModel === 'undefined' &&
      typeof sLegacy.chooseEffort === 'undefined' &&
      typeof sLegacy.reapplyStoredConfig === 'undefined' &&
      !('modelDirty' in sLegacy),
  );
}

const d = await s.describeModels();
check('models are listed flat, whatever the grouping', d.configOptions.find((o) => o.id === 'model').options.map((o) => o.value).join() === 'cli-default,fast');
const old = s.sessionId;
const fresh = await s.newSession('C:/work/a');
check('a new session is a new one, not the remembered one', fresh !== old && s.preferSession === fresh);

s = make({ spec: { defaultCwd: 'C:/work/a' } });
await s.ensureReady();
const mine = s.sessionId;
remoteSessions = [
  { sessionId: 'R1', cwd: 'C:/work/a', title: 'old talk', updatedAt: '2026-01-02T00:00:00Z' },
  { sessionId: 'R2', cwd: 'C:/work/a', title: 'hidden talk', updatedAt: '2026-01-01T00:00:00Z' },
  { sessionId: 'R3', cwd: 'C:/elsewhere', title: "another executor's talk", updatedAt: '2026-01-03T00:00:00Z' },
];
s.remove('R2');
const plain = (await s.list()).sessions;
check("by default the CLI's own list is not asked: only what agentd recorded", !plain.some((r) => r.sessionId === 'R1') && plain.some((r) => r.sessionId === mine), plain.map((r) => r.sessionId).join());
const listed = (await s.list({ remote: true })).sessions;
check("the sessions in its own directory, the live one and the active one are listed", listed.some((r) => r.sessionId === 'R1' && r.source === 'agent') && listed.some((r) => r.sessionId === mine && r.active), listed.map((r) => r.sessionId).join());
check('a hidden one is not', !listed.some((r) => r.sessionId === 'R2'));
check("another directory's sessions are not its own (two executors of one CLI do not mix)", !listed.some((r) => r.sessionId === 'R3'), listed.map((r) => r.sessionId).join());
check('naming one', s.rename('R1', 'Talk').label === 'Talk' && (await s.list({ remote: true })).sessions.find((r) => r.sessionId === 'R1').label === 'Talk');
check('an empty name removes it', s.rename('R1', '').label === null);
check('with no id it names the active one', s.rename(null, 'Mine').sessionId === mine);
try {
  s.remove(mine);
  check('the active one cannot be hidden', false);
} catch (e) {
  check('the active one cannot be hidden', /active session/.test(e.message));
}
try {
  s.remove('');
  check('an id is required', false);
} catch (e) {
  check('an id is required', /sessionId is required/.test(e.message));
}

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
      const opts = OPTIONS().map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o));
      return { configOptions: opts };
    }
    return {};
  };
  const makeStrict = (name, model = 'fast', delays = [0, 0]) =>
    new Sessions({
      agent: { name, type: 'codex', spec: { defaultCwd: 'C:/work/m', model }, child: {}, busy: false },
      request: mRequest,
      init: async () => {},
      enqueue: (fn) => fn(),
      rulesMeta: () => ({}),
      modelRetryDelaysMs: delays,
    });

  const s1 = makeStrict('codex-strict-resume', 'fast', [0, 0]);
  const sid1 = await s1.ensureReady();
  check('strict setup: initial session applied target model', sid1 === 'M1' && s1.currentModel() === 'fast');

  s1.forgetProcess();
  mCalls.length = 0;
  failModelRemaining = 10;
  let resumeErr = null;
  try {
    await s1.ensureReady();
  } catch (err) {
    resumeErr = err;
  }
  const modelAttempts = mCalls.filter((c) => c.method === 'session/set_config_option' && c.params.configId === 'model').length;
  check(
    'resume model switch failure throws explicit MODEL_SWITCH_FAILED instead of silently continuing',
    resumeErr?.code === 'MODEL_SWITCH_FAILED' &&
      /fast/.test(resumeErr.message) &&
      /cli-default/.test(resumeErr.message) &&
      /Invalid params/.test(resumeErr.message),
    resumeErr?.message ?? 'no error',
  );
  check('retries the configured number of times before failing', modelAttempts === 3, `attempts=${modelAttempts}`);
  check('does not fall back to session/new or clear preferSession on model switch failure', !mCalls.some((c) => c.method === 'session/new') && s1.preferSession === sid1);

  mCalls.length = 0;
  let secondErr = null;
  try {
    await s1.ensureReady();
  } catch (err) {
    secondErr = err;
  }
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
  let noopErr = null;
  try {
    await s1.ensureReady();
  } catch (err) {
    noopErr = err;
  }
  silentKeepFallback = false;
  check(
    'unconfirmed switch (CLI keeps fallback model without throwing) also hard-fails',
    noopErr?.code === 'MODEL_SWITCH_FAILED' && /cli-default/.test(noopErr.message) && /fast/.test(noopErr.message),
    noopErr?.message ?? 'no error',
  );

  const sNew = makeStrict('codex-strict-new', 'fast', [0, 0]);
  mCalls.length = 0;
  failModelRemaining = 10;
  let newErr = null;
  try {
    await sNew.ensureReady();
  } catch (err) {
    newErr = err;
  }
  failModelRemaining = 0;
  check('new session model switch failure hard-fails instead of running on fallback', newErr?.code === 'MODEL_SWITCH_FAILED', newErr?.message ?? 'no error');
  check('failed initial model switch is not persisted as the session model', !saved('codex-strict-new', sNew.sessionId)?.config?.model);

  const prevDelays = process.env.AGENTD_MODEL_RETRY_DELAYS_MS;
  process.env.AGENTD_MODEL_RETRY_DELAYS_MS = '0,0';
  try {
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
      if (method === 'session/prompt') return { stopReason: 'end_turn' };
      return {};
    };
    await client.ensureReady();
    client.sessions.forgetProcess();
    clientCalls.length = 0;
    rejectModel = true;
    let promptErr = null;
    try {
      await client.prompt('do not run on fallback');
    } catch (err) {
      promptErr = err;
    }
    check(
      'AcpClient.prompt aborts with MODEL_SWITCH_FAILED and never sends session/prompt',
      promptErr?.code === 'MODEL_SWITCH_FAILED' && !clientCalls.some((c) => c.method === 'session/prompt'),
      promptErr?.message ?? 'no error',
    );
  } finally {
    if (prevDelays === undefined) delete process.env.AGENTD_MODEL_RETRY_DELAYS_MS;
    else process.env.AGENTD_MODEL_RETRY_DELAYS_MS = prevDelays;
  }

  {
    const snapCalls = [];
    let resumeCount = 0;
    let availableSnapshot = ['cli-default', 'fast'];
    let current = 'cli-default';
    const snapOpts = () => [
      { id: 'model', currentValue: current, options: availableSnapshot.map((v) => ({ value: v, name: v })) },
    ];
    const snapReq = async (method, params) => {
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
    };
    const sSnap = new Sessions({
      agent: { name: 'codex-static-snapshot', type: 'codex', spec: { defaultCwd: 'C:/work/m', model: 'fast' }, child: {}, busy: false },
      request: snapReq,
      init: async () => {},
      enqueue: (fn) => fn(),
      rulesMeta: () => ({}),
      modelRetryDelaysMs: [0, 0],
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
    const req = async (method, params) => {
      if (method === 'session/new') return { sessionId: 'CC1', configOptions: OPTIONS() };
      if (method === 'session/resume') {
        resumeCount += 1;
        if (resumeCount === 1) return { sessionId: params.sessionId, configOptions: OPTIONS() };
        return {
          sessionId: params.sessionId,
          configOptions: OPTIONS().map((o) => (o.id === 'model' ? { ...o, currentValue: 'fast' } : o)),
        };
      }
      if (method === 'session/set_config_option') {
        setCalls += 1;
        if (params.configId === 'model' && resumeCount === 1) throw new Error('Invalid params');
        return { configOptions: OPTIONS().map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o)) };
      }
      return {};
    };
    const sCC = new Sessions({
      agent: { name: 'codex-refresh-direct', type: 'codex', spec: { defaultCwd: 'C:/work/m', model: 'fast' }, child: {}, busy: false },
      request: req,
      init: async () => {},
      enqueue: (fn) => fn(),
      rulesMeta: () => ({}),
      modelRetryDelaysMs: [0, 0],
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
}

console.log(process.exitCode ? '\n=> ✗ SESSIONS BROKEN' : '\n=> ✓ SESSIONS OK');
process.exit(process.exitCode ?? 0);
