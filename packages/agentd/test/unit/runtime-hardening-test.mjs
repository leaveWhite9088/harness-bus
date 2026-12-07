import '../lib/isolate.mjs';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from '../lib/scheduler.mjs';

const { defaultPosixPipe, isProcessAlive, killTree, waitForProcessExit } = await import('../../core/base/index.mjs');
const { AcpClient } = await import('../../core/pool/acp/client.mjs');
const { handleProcessClose, initProcess, spawnProcess } = await import('../../core/pool/acp/process.mjs');
const { resolveManagedToken, saved } = await import('../../core/pool/support/index.mjs');
const { AgentdClient, createConnector } = await import('../../client/connection.mjs');
const { PiRpc } = await import('../../core/pi/index.mjs');
const { appendEntry, findJobSession, forgetTranscripts, forgetTranscriptsForInstance, readTranscript } = await import('../../core/records/index.mjs');
const { buildOps } = await import('../../daemon/ops/index.mjs');
const { startServer } = await import('../../daemon/server.mjs');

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
    const cwdFile = join(tmp, 'spawned-cwd.txt');
    writeFileSync(sessFile, JSON.stringify({ type: 'session', id: 'demo-sid' }) + '\n', 'utf8');
    writeFileSync(
      fakePi,
      `
      import { writeFileSync } from 'node:fs';
      import readline from 'node:readline';
      writeFileSync(${JSON.stringify(cwdFile)}, process.cwd(), 'utf8');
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
      const closed = await rpcReq(4, 'session/close', { sessionId: 'demo-sid' });
      const resumedCwd = existsSync(cwdFile) ? readFileSync(cwdFile, 'utf8').trim() : '';
      const expectedCwd = realpathSync(targetCwd);
      check(
        'pi-adapter session/resume passes params.cwd through to ensureStarted and rejects removed session/list & session/close',
        res?.result?.sessionId === 'demo-sid' &&
          (resumedCwd.toLowerCase() === targetCwd.toLowerCase() || resumedCwd.toLowerCase() === expectedCwd.toLowerCase()) &&
          listed?.error?.code === -32601 &&
          closed?.error?.code === -32601,
        JSON.stringify({ res: res?.result, resumedCwd, targetCwd, expectedCwd, listedErr: listed?.error, closedErr: closed?.error }),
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

// 7. Gate 3: daemon/server.mjs handles malformed frames & prototype op names cleanly without uncaughtException, and honors draining
{
  const nullProtoOk = Object.getPrototypeOf(buildOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 1000 })) === null;
  const srvTmp = mkdtempSync(join(tmpdir(), 'hardening-srv-'));
  let uncaught = 0;
  const onUncaught = () => {
    uncaught += 1;
  };
  process.on('uncaughtException', onUncaught);
  try {
    const started = await new Promise((resolveReady) => {
      const s = startServer({
        ops: { ping: () => 'pong', run: () => 'ran' },
        scopeArgs: (_op, a) => a,
        pipe: null,
        port: 0,
        endpointFile: join(srvTmp, 'endpoint.json'),
        info: { protocol: 3 },
        onListening: () => resolveReady(s),
        log: () => {},
      });
    });
    const addr = started.server.address();
    const sock = await new Promise((resolve, reject) => {
      const s = net.connect(addr.port, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    const replies = [];
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) replies.push(JSON.parse(line));
      }
    });
    const waitReplies = async (count) => {
      const deadline = Date.now() + 3000;
      while (replies.length < count && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    sock.write('null\n[]\n{"id":"1","op":"constructor"}\n{"id":"2","op":"__proto__"}\n{"id":"3","op":"ping"}\n');
    await waitReplies(5);

    started.setDraining(true);
    sock.write('{"id":"4","op":"run","args":{}}\n{"id":"5","op":"ping"}\n');
    await waitReplies(7);

    sock.destroy();
    await new Promise((r) => started.server.close(r));

    check(
      'Gate 3a: daemon/server handles null, [], constructor, __proto__ cleanly without uncaughtException and rejects mutating ops while draining',
      nullProtoOk &&
        uncaught === 0 &&
        replies.length === 7 &&
        replies[0].ok === false &&
        replies[0].error === 'invalid request' &&
        replies[1].ok === false &&
        replies[1].error === 'invalid request' &&
        replies[2].id === '1' &&
        replies[2].ok === false &&
        /unknown op/.test(replies[2].error) &&
        replies[3].id === '2' &&
        replies[3].ok === false &&
        /unknown op/.test(replies[3].error) &&
        replies[4].id === '3' &&
        replies[4].ok === true &&
        replies[4].result === 'pong' &&
        replies[5].id === '4' &&
        replies[5].ok === false &&
        replies[5].error === 'agentd is shutting down' &&
        replies[6].id === '5' &&
        replies[6].ok === true,
      JSON.stringify({ nullProtoOk, uncaught, replies }),
    );
  } finally {
    process.off('uncaughtException', onUncaught);
    rmSync(srvTmp, { recursive: true, force: true });
  }
}

// 8. Gate 3: Concurrent second agentd hitting EADDRINUSE does NOT touch journal.jsonl, interrupted.json, or agentd.endpoint.json
{
  const isoDir = mkdtempSync(join(tmpdir(), 'hardening-singleton-'));
  const pipe = process.platform === 'win32'
    ? `\\\\.\\pipe\\hbus-singleton-${process.pid}-${Date.now()}`
    : defaultPosixPipe(isoDir);
  const epFile = join(isoDir, 'agentd.endpoint.json');
  const daemonEnv = { ...process.env, AGENTD_DATA_DIR: isoDir, AGENTD_PIPE: pipe };
  delete daemonEnv.AGENTD_PORT;
  delete daemonEnv.HARNESS_BUS_MANAGED_AGENT;
  delete daemonEnv.HARNESS_BUS_MANAGED_TOKEN;

  const d1 = spawn(process.execPath, [join(ROOT, 'daemon', 'agentd.mjs')], {
    env: daemonEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    const deadline = Date.now() + 8000;
    while (!existsSync(epFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const epBefore = readFileSync(epFile, 'utf8');
    const epJsonBefore = JSON.parse(epBefore);

    // Seed an active in-flight journal entry and sentinel interrupted.json while d1 is alive
    const projDir = join(isoDir, 'workspaces', 'ws-live');
    mkdirSync(projDir, { recursive: true });
    const journalPath = join(projDir, 'journal.jsonl');
    const interruptedPath = join(projDir, 'interrupted.json');
    const journalSeed = JSON.stringify({ kind: 'start', jobId: 'ws-live~w1-j1', agent: 'ws-live~w1', project: 'ws-live', prompt: 'in-flight' }) + '\n';
    const interruptedSeed = JSON.stringify({ sentinel: 'keep-me' });
    writeFileSync(journalPath, journalSeed, 'utf8');
    writeFileSync(interruptedPath, interruptedSeed, 'utf8');

    // Launch concurrent second daemon on the exact same DATA_DIR and pipe
    const d2 = spawn(process.execPath, [join(ROOT, 'daemon', 'agentd.mjs')], {
      env: daemonEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const d2Code = await new Promise((resolve) => {
      const t = setTimeout(() => {
        killTree(d2);
        resolve(-1);
      }, 6000);
      d2.once('exit', (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });

    const journalAfter = readFileSync(journalPath, 'utf8');
    const interruptedAfter = readFileSync(interruptedPath, 'utf8');
    const epExistsAfter = existsSync(epFile);
    const epAfter = epExistsAfter ? readFileSync(epFile, 'utf8') : '';
    const d1Alive = isProcessAlive(d1.pid);

    check(
      'Gate 3b: concurrent second agentd hitting EADDRINUSE exits 0 without touching journal.jsonl, interrupted.json, or live endpoint file',
      epJsonBefore.pid === d1.pid &&
        d2Code === 0 &&
        d1Alive &&
        epExistsAfter &&
        epAfter === epBefore &&
        journalAfter === journalSeed &&
        interruptedAfter === interruptedSeed,
      JSON.stringify({ d1Pid: d1.pid, epPid: epJsonBefore.pid, d2Code, d1Alive, epSame: epAfter === epBefore, journalSame: journalAfter === journalSeed, interruptedSame: interruptedAfter === interruptedSeed }),
    );

    // Also verify lifecycle.shutdown with ownsEndpoint() === false calls setDraining(true) & server.close() without unlinking endpointFile
    const lcCheck = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { startLifecycle } from ${JSON.stringify(new URL('../../daemon/lifecycle.mjs', import.meta.url).href)};
        let drained = false, closed = false;
        const lc = startLifecycle({
          endpointFile: ${JSON.stringify(epFile)},
          socketPath: null,
          server: { close: () => { closed = true; } },
          setDraining: (v) => { drained = v; },
          ownsEndpoint: () => false,
          pool: new Map(),
          sweepIdle: async () => [],
          stats: { connections: 0, lastActivity: Date.now() },
          idleMs: 60000,
          idleInstanceMs: 60000,
          log: () => {},
        });
        process.on('exit', () => { process.stdout.write(JSON.stringify({ drained, closed })); });
        lc.shutdown(0);`,
      ],
      { encoding: 'utf8' },
    );
    const lcOut = lcCheck.status === 0 ? JSON.parse(lcCheck.stdout.trim()) : null;
    check(
      'Gate 3b2: non-owning lifecycle.shutdown sets draining and closes server without unlinking live endpointFile',
      Boolean(lcOut?.drained && lcOut?.closed && existsSync(epFile) && readFileSync(epFile, 'utf8') === epBefore),
      JSON.stringify({ status: lcCheck.status, lcOut, epStillExists: existsSync(epFile) }),
    );
  } finally {
    killTree(d1);
    if (d1.exitCode === null && d1.signalCode === null) {
      await new Promise((r) => d1.once('exit', r));
    }
    if (process.platform !== 'win32') {
      try {
        unlinkSync(pipe);
      } catch {
      }
    }
    try {
      rmSync(isoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
    }
  }
}

// 9. Gate 2/3: spawnProcess injects attested HARNESS_BUS_MANAGED_TOKEN and handleProcessClose revokes it
{
  let capturedEnv = null;
  const acp = new AcpClient('ws-tok~child', {
    type: 'codex',
    defaultCwd: process.cwd(),
    driver: {},
    launch: () => ({ cmd: 'fake', args: [], env: {}, missing: [] }),
  });
  acp.transport.spawn = ({ env }) => {
    capturedEnv = env;
    acp.transport.child = { pid: 4242 };
  };
  spawnProcess(acp);
  const tok = capturedEnv?.HARNESS_BUS_MANAGED_TOKEN;
  const issuedOk = Boolean(tok && capturedEnv?.HARNESS_BUS_MANAGED_AGENT === 'ws-tok~child' && resolveManagedToken(tok) === 'ws-tok~child');
  acp.transport.child = null;
  handleProcessClose(acp, { code: 0, replaced: false });
  const revokedOk = resolveManagedToken(tok) === null;
  check(
    'Gate 2f: spawnProcess issues per-spawn HARNESS_BUS_MANAGED_TOKEN and process close revokes it cleanly',
    issuedOk && revokedOk,
    JSON.stringify({ issuedOk, revokedOk }),
  );
}

// 10. Gate 3: Client hardening (AgentdClient.call write/stringify cleanup, _onLine listener isolation, createConnector races, AGENTD_PORT=0)
{
  const fakeSock = new EventEmitter();
  fakeSock.setEncoding = () => {};
  fakeSock.write = () => {};
  fakeSock.end = () => {};
  fakeSock.ref = () => {};
  fakeSock.unref = () => {};
  const client = new AgentdClient(fakeSock);

  // 10a. Circular payload throws during JSON.stringify without leaking pending/timers
  const circ = {};
  circ.self = circ;
  let circRejected = false;
  try {
    await client.call('ping', circ, { timeoutMs: 5000 });
  } catch {
    circRejected = true;
  }
  const callCleanupOk = circRejected && client.pending.size === 0;

  // 10b. Throwing event listener does not abort subsequent listeners or subsequent frames in same data chunk
  const seen = [];
  client.on('demo.ev', () => {
    throw new Error('boom listener');
  });
  client.on('demo.ev', (m) => seen.push(m.seq));
  fakeSock.emit('data', '{"event":"demo.ev","seq":1}\n{"event":"demo.ev","seq":2}\n');
  const listenerIsoOk = seen.join(',') === '1,2';

  // 10c. createConnector concurrent reconnect deduplicates connectImpl, and close() closes in-flight raw client
  let connects = 0;
  const createdClients = [];
  const makeFakeClient = () => {
    const c = {
      id: ++connects,
      closed: false,
      closeCalls: 0,
      close() {
        this.closed = true;
        this.closeCalls += 1;
      },
    };
    createdClients.push(c);
    return c;
  };
  let releasePending;
  const conn = createConnector({
    wrap: (c) => ({ wrappedId: c.id }), // intentionally omits .close()
    connectImpl: () =>
      new Promise((resolve) => {
        if (connects === 0) {
          resolve(makeFakeClient());
        } else {
          releasePending = () => resolve(makeFakeClient());
        }
      }),
  });
  const first = await conn.get();
  createdClients[0].closed = true; // simulate dropped connection
  const pA = conn.get();
  const pB = conn.get();
  await new Promise((r) => setTimeout(r, 10));
  releasePending();
  const [resA, resB] = await Promise.all([pA, pB]);
  const dedupOk = first.wrappedId === 1 && resA.wrappedId === 2 && resB.wrappedId === 2 && connects === 2;

  // Concurrent close() while a connectImpl() is in-flight must close the raw client once it resolves
  createdClients[1].closed = true;
  const pInflight = conn.get().catch(() => null);
  await new Promise((r) => setTimeout(r, 10));
  const closeP = conn.close();
  releasePending();
  await Promise.all([pInflight, closeP]);
  const inflightCloseOk = createdClients.length === 3 && createdClients[2].closed === true && createdClients[2].closeCalls === 1;

  // 10d. AGENTD_PORT=0 resolves as TCP port 0 (not falsy fallback to pipe)
  const portZeroDir = mkdtempSync(join(tmpdir(), 'hardening-port0-'));
  let portZeroOk = false;
  try {
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { resolveEndpoint, PORT } from ${JSON.stringify(new URL('../../client/protocol.mjs', import.meta.url).href)}; console.log(JSON.stringify({ PORT, ep: resolveEndpoint() }));`,
      ],
      { encoding: 'utf8', env: { ...process.env, AGENTD_DATA_DIR: portZeroDir, AGENTD_PORT: '0' } },
    );
    const out = r.status === 0 ? JSON.parse(r.stdout.trim()) : null;
    portZeroOk = Boolean(out && out.PORT === 0 && out.ep?.port === 0 && out.ep?.host === '127.0.0.1');
  } finally {
    rmSync(portZeroDir, { recursive: true, force: true });
  }

  check(
    'Gate 3c: client hardening passes call error cleanup, listener isolation, connector races, and AGENTD_PORT=0',
    callCleanupOk && listenerIsoOk && dedupOk && inflightCloseOk && portZeroOk,
    JSON.stringify({ callCleanupOk, listenerIsoOk, dedupOk, inflightCloseOk, portZeroOk }),
  );
}

// 11. run-isolated stopIsolatedDaemon never blind-kills a stale/reused PID and cleanly stops a live isolated daemon
{
  const { stopIsolatedDaemon } = await import('../../scripts/run-isolated.mjs');
  const staleDir = mkdtempSync(join(tmpdir(), 'hardening-iso-stale-'));
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    const stalePipe =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\agentd-stale-${process.pid}-${Date.now()}`
        : join(staleDir, 'nonexistent.sock');
    writeFileSync(
      join(staleDir, 'agentd.endpoint.json'),
      JSON.stringify({ pid: bystander.pid, transport: 'pipe', path: stalePipe }),
      'utf8',
    );
    const res = await stopIsolatedDaemon({ dataDir: staleDir, pipe: stalePipe });
    await new Promise((r) => setTimeout(r, 250));
    const bystanderStillAlive = isProcessAlive(bystander.pid);
    check(
      'run-isolated stopIsolatedDaemon refuses to blind-kill a stale/reused PID when the isolated pipe is unreachable',
      res.mode === 'not-running' && bystanderStillAlive === true,
      JSON.stringify({ res, bystanderPid: bystander.pid, bystanderStillAlive }),
    );
  } finally {
    if (isProcessAlive(bystander.pid)) killTree(bystander);
    await waitForProcessExit(bystander.pid, 2_000, 50);
    rmSync(staleDir, { recursive: true, force: true });
  }

  const liveDir = mkdtempSync(join(tmpdir(), 'hardening-iso-live-'));
  const livePipe =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\agentd-live-${process.pid}-${Date.now()}`
      : join(liveDir, 'agentd.sock');
  const liveEnv = { ...process.env, AGENTD_DATA_DIR: liveDir, AGENTD_PIPE: livePipe, AGENTD_IDLE_MIN: '60' };
  delete liveEnv.AGENTD_PORT;
  const liveDaemon = spawn(process.execPath, [join(ROOT, 'daemon', 'agentd.mjs')], {
    env: liveEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  try {
    const epFile = join(liveDir, 'agentd.endpoint.json');
    const deadline = Date.now() + 8_000;
    while (!existsSync(epFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 60));
    const ready = existsSync(epFile);
    const stopped = ready ? await stopIsolatedDaemon({ dataDir: liveDir, pipe: livePipe, timeoutMs: 5_000 }) : null;
    const gone = await waitForProcessExit(liveDaemon.pid, 3_000, 50);
    check(
      'run-isolated stopIsolatedDaemon verifies live daemon via its private pipe and shuts it down cleanly',
      ready && stopped?.mode === 'stopped' && stopped?.pid === liveDaemon.pid && gone,
      JSON.stringify({ ready, stopped, daemonPid: liveDaemon.pid, gone }),
    );
  } finally {
    if (isProcessAlive(liveDaemon.pid)) killTree(liveDaemon);
    await waitForProcessExit(liveDaemon.pid, 2_000, 50);
    rmSync(liveDir, { recursive: true, force: true });
  }
}

console.log(process.exitCode ? '\n=> ✗ RUNTIME HARDENING FAILED' : '\n=> ✓ RUNTIME HARDENING OK');
process.exit(process.exitCode ?? 0);
