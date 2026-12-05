import '../lib/isolate.mjs';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from '../lib/scheduler.mjs';

const { killTree } = await import('../../core/base/index.mjs');
const { AcpClient } = await import('../../core/pool/acp/client.mjs');
const { initProcess } = await import('../../core/pool/acp/process.mjs');
const { saved } = await import('../../core/pool/support/index.mjs');
const { AgentdClient } = await import('../../client/connection.mjs');
const { PiRpc } = await import('../../core/pi/index.mjs');
const { appendEntry, findJobSession, forgetTranscripts, forgetTranscriptsForInstance, readTranscript } = await import('../../core/records/index.mjs');

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

console.log('\n=== runtime hardening & coverage ===\n');

// 1. Concurrent initProcess before child spawns must share a single initPromise and send initialize once
{
  let spawnCalls = 0;
  let initReqCalls = 0;
  let releaseSlot;
  const slotReached = new Promise((r) => {
    releaseSlot = r;
  });
  let continueSlot;
  const fakeClient = {
    name: 'race~worker',
    type: 'codex',
    child: null,
    initPromise: null,
    _initializing: false,
    stderrTail: [],
    agentInfo: null,
    capabilities: null,
    withStartLock: (_k, fn) => fn(),
    ensureProcessSlot: async (_c, doSpawn) => {
      releaseSlot();
      await new Promise((r) => {
        continueSlot = r;
      });
      doSpawn();
    },
    _spawn: () => {
      spawnCalls += 1;
      fakeClient.child = { pid: 1234 };
    },
    _request: async (method) => {
      if (method === 'initialize') initReqCalls += 1;
      return { agentInfo: { name: 'codex' }, agentCapabilities: { ok: true } };
    },
  };
  const p1 = initProcess(fakeClient);
  await slotReached;
  const p2 = initProcess(fakeClient);
  continueSlot();
  const [r1, r2] = await Promise.all([p1, p2]);
  check(
    'concurrent initProcess before spawn shares one initPromise and sends initialize only once',
    spawnCalls === 1 && initReqCalls === 1 && r1?.ok === true && r2?.ok === true,
    `spawns=${spawnCalls} initReqs=${initReqCalls}`,
  );
}

// 2. AgentdClient.waitFor rejects immediately on socket close instead of hanging until timeout
{
  const fakeSock = new EventEmitter();
  fakeSock.setEncoding = () => {};
  fakeSock.write = () => {};
  fakeSock.end = () => {};
  fakeSock.ref = () => {};
  fakeSock.unref = () => {};
  const client = new AgentdClient(fakeSock);
  const t0 = Date.now();
  const waitP = client.waitFor('job.done', () => true, 60_000);
  setTimeout(() => fakeSock.emit('close'), 20);
  let errMsg = '';
  try {
    await waitP;
  } catch (err) {
    errMsg = err.message;
  }
  check(
    'AgentdClient.waitFor rejects immediately when socket closes',
    /connection closed/.test(errMsg) && Date.now() - t0 < 2000,
    `${errMsg} (${Date.now() - t0}ms)`,
  );
}

// 3. PiRpc.waitSettled().cancel() removes waiter cleanly without leaking settledWaiters
{
  const rpc = new PiRpc({ label: 'test', log: () => {} });
  const w = rpc.waitSettled(0);
  const before = rpc.settledWaiters.length;
  w.cancel();
  const after = rpc.settledWaiters.length;
  check('PiRpc.waitSettled().cancel() cleans up settledWaiters cleanly', before === 1 && after === 0, `${before}->${after}`);
}

// 4. Transcripts pagination, findJobSession, and separator-safe forgetTranscripts
{
  const instA = 'ws-alpha~w1';
  const instAB = 'ws-alpha-extra~w1';
  for (let i = 1; i <= 5; i += 1) {
    appendEntry(instA, 'sess-1', { role: 'user', jobId: `j-${i}`, text: `msg ${i}` });
  }
  appendEntry(instAB, 'sess-2', { role: 'user', jobId: 'j-ab', text: 'sibling project' });

  const page1 = readTranscript(instA, 'sess-1', { afterSeq: 0, limit: 2 });
  const page2 = readTranscript(instA, 'sess-1', { afterSeq: 2, limit: 2 });
  const tail2 = readTranscript(instA, 'sess-1', { tail: true, limit: 2 });
  check(
    'transcripts readTranscript supports forward and tail pagination accurately',
    page1.total === 5 &&
      page1.entries.length === 2 &&
      page1.hasMore === true &&
      page2.entries[0].seq === 3 &&
      tail2.entries.map((e) => e.seq).join() === '4,5',
  );
  check('transcripts findJobSession locates session containing jobId', findJobSession(instA, 'j-3') === 'sess-1');

  // Calling forgetTranscripts('ws-alpha') must not break reading ws-alpha-extra, and forgetTranscriptsForInstance clears cleanly
  readTranscript(instAB, 'sess-2');
  forgetTranscripts('ws-alpha');
  forgetTranscriptsForInstance(instA);
  const stillOk = readTranscript(instAB, 'sess-2');
  check('forgetTranscripts honors path separator boundary and keeps sibling project intact', stillOk.total === 1 && stillOk.entries[0].jobId === 'j-ab');
}

// 5. pi-adapter session/resume passes params.cwd through to ensureSession / ensureStarted
{
  const tmp = mkdtempSync(join(tmpdir(), 'pi-adapter-test-'));
  try {
    const fakePi = join(tmp, 'fake-pi.mjs');
    const sessDir = join(tmp, 'sessions');
    const targetCwd = join(tmp, 'work-cwd');
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(targetCwd, { recursive: true });
    const sessFile = join(sessDir, '2026-12-04_demo-sid.jsonl');
    writeFileSync(sessFile, JSON.stringify({ type: 'session', id: 'demo-sid' }) + '\n', 'utf8');
    writeFileSync(
      fakePi,
      `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.type === 'switch_session') {
          process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: { cancelled: false } }) + '\\n');
        } else if (msg.type === 'get_state') {
          process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: { sessionId: 'demo-sid', sessionFile: ${JSON.stringify(sessFile)}, model: null } }) + '\\n');
        } else if (msg.type === 'get_available_models') {
          process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: { models: [] } }) + '\\n');
        } else if (msg.type === 'get_session_stats') {
          process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: { cwd: process.cwd() } }) + '\\n');
        } else {
          process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: {} }) + '\\n');
        }
      });
      `,
      'utf8',
    );
    const adapter = spawn(process.execPath, [join(ROOT, 'pi-adapter', 'acp-adapter.mjs')], {
      env: { ...process.env, PI_CLI: fakePi, PI_NODE_BIN: process.execPath, PI_SESSION_DIR: sessDir, AGENTD_BASE_CWD: tmp },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = new Map();
    let buf = '';
    adapter.stdout.setEncoding('utf8');
    adapter.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id != null && responses.has(msg.id)) {
            responses.get(msg.id)(msg);
            responses.delete(msg.id);
          }
        } catch {
        }
      }
    });
    const rpcReq = (id, method, params) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timeout on ${method}`)), 5000);
        responses.set(id, (m) => {
          clearTimeout(t);
          resolve(m);
        });
        adapter.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    try {
      await rpcReq(1, 'initialize', { protocolVersion: 1 });
      const res = await rpcReq(2, 'session/resume', { sessionId: 'demo-sid', cwd: targetCwd });
      const listed = await rpcReq(3, 'session/list', {});
      const resumedCwd = listed?.result?.sessions?.[0]?.cwd ?? '';
      check(
        'pi-adapter session/resume passes params.cwd through to ensureStarted',
        res?.result?.sessionId === 'demo-sid' && resumedCwd.toLowerCase() === targetCwd.toLowerCase(),
        JSON.stringify({ res: res?.result, resumedCwd, targetCwd }),
      );
    } finally {
      adapter.stdin.end();
      killTree(adapter);
      await new Promise((r) => adapter.once('close', r));
    }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
    }
  }
}

// 6. AcpClient shutdown preserves preferSession while clearing live session/model, so next turn resumes cleanly with updated config
{
  const client = new AcpClient('hardening~restart', {
    type: 'codex',
    defaultCwd: 'C:/work/hardening',
    model: 'fast',
    effort: 'low',
    driver: {},
    launch: () => ({ cmd: 'fake', args: [], env: {}, missing: [] }),
  });
  const reqs = [];
  const baseOpts = () => [
    { id: 'model', currentValue: 'cli-default', options: [{ value: 'cli-default' }, { value: 'fast' }, { value: 'deep' }] },
    { id: 'effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
  ];
  client._init = async () => {
    client.transport.child = { pid: 54321 };
  };
  client.transport.stop = async () => {
    client.transport.child = null;
  };
  client._request = async (method, params) => {
    reqs.push({ method, params });
    if (method === 'session/new') return { sessionId: 'SR-1', configOptions: baseOpts() };
    if (method === 'session/resume') return { sessionId: params.sessionId, configOptions: baseOpts() };
    if (method === 'session/set_config_option') {
      return { configOptions: client.configOptions.map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o)) };
    }
    return {};
  };

  await client.ensureReady();
  const initialOk = client.sessionId === 'SR-1' && client.currentModel() === 'fast' && !saved('hardening~restart', 'SR-1')?.config;

  // Simulate idle config change: update preferModel & preferEffort and shut down running child
  client.preferModel = 'deep';
  client.preferEffort = 'high';
  await client.shutdown({ clearQueue: false });
  const afterShutdownOk = !client.child && client.sessionId === null && client.preferSession === 'SR-1' && client.currentModel() === null;

  reqs.length = 0;
  await client.ensureReady();
  const resumedOk =
    client.sessionId === 'SR-1' &&
    client.currentModel() === 'deep' &&
    reqs.some((r) => r.method === 'session/resume' && r.params.sessionId === 'SR-1') &&
    reqs.some((r) => r.method === 'session/set_config_option' && r.params.configId === 'model' && r.params.value === 'deep') &&
    reqs.some((r) => r.method === 'session/set_config_option' && r.params.configId === 'effort' && r.params.value === 'high') &&
    !saved('hardening~restart', 'SR-1')?.config;

  check(
    'AcpClient stop-and-restart preserves preferSession and resumes cleanly with updated preferModel/preferEffort',
    initialOk && afterShutdownOk && resumedOk,
    JSON.stringify({ initialOk, afterShutdownOk, resumedOk }),
  );
  check(
    'AcpClient exposes no obsolete hot-switch methods or switcher',
    typeof client.chooseModel === 'undefined' &&
      typeof client.chooseEffort === 'undefined' &&
      !('modelDirty' in client) &&
      !('switcher' in client.line),
  );
}

console.log(process.exitCode ? '\n=> ✗ RUNTIME HARDENING FAILED' : '\n=> ✓ RUNTIME HARDENING OK');
process.exit(process.exitCode ?? 0);
