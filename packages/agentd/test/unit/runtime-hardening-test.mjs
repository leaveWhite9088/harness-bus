import '../lib/isolate.mjs';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from '../lib/scheduler.mjs';
import { makeMockClientSock, parseJson, rejectsMatch, settle, sleep, withTmp } from '../lib/helpers.mjs';

const { attachLineReader, defaultPosixPipe, isProcessAlive, killTree, waitForProcessExit } = await import('../../core/base/index.mjs');
const { AcpClient } = await import('../../core/pool/acp/client.mjs');
const { AcpTransport } = await import('../../core/pool/acp/transport.mjs');
const { handleProcessClose, initProcess, spawnProcess } = await import('../../core/pool/acp/process.mjs');
const { pool } = await import('../../core/pool/index.mjs');
const { resolveManagedToken, saved } = await import('../../core/pool/support/index.mjs');
const { AgentdClient, createConnector } = await import('../../client/connection.mjs');
const { PiRpc } = await import('../../core/pi/index.mjs');
const { appendEntry, findJobSession, forgetTranscripts, forgetTranscriptsForInstance, readTranscript } = await import('../../core/records/index.mjs');
const { RING_MAX, allocEvent, eventsSince, publish } = await import('../../daemon/events.mjs');
const { startLifecycle } = await import('../../daemon/lifecycle.mjs');
const { buildOps } = await import('../../daemon/ops/index.mjs');
const { runOps } = await import('../../daemon/ops/run.mjs');
const { startServer } = await import('../../daemon/server.mjs');
const { stopIsolatedDaemon } = await import('../../scripts/run-isolated.mjs');

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const makePipe = (dir, tag) =>
  process.platform === 'win32' ? `\\\\.\\pipe\\hbus-${tag}-${process.pid}-${Date.now()}` : defaultPosixPipe(dir);

async function waitForFile(filePath, ms = 8_000) {
  const deadline = Date.now() + ms;
  while (!existsSync(filePath) && Date.now() < deadline) await sleep(40);
  return existsSync(filePath);
}

console.log('\n=== runtime hardening & coverage ===\n');

// 1. Concurrent initProcess before child spawns must share a single initPromise and send initialize once
{
  let spawnCalls = 0;
  let initReqCalls = 0;
  let releaseSlot;
  let continueSlot;
  const slotReached = new Promise((r) => (releaseSlot = r));
  const fakeClient = {
    name: 'race~worker', type: 'codex', child: null, initPromise: null, _initializing: false,
    stderrTail: [], agentInfo: null, capabilities: null,
    withStartLock: (_k, fn) => fn(),
    ensureProcessSlot: async (_c, doSpawn) => { releaseSlot(); await new Promise((r) => (continueSlot = r)); doSpawn(); },
    _spawn: () => { spawnCalls += 1; fakeClient.child = { pid: 1234 }; },
    _request: async (method) => { if (method === 'initialize') initReqCalls += 1; return { agentInfo: { name: 'codex' }, agentCapabilities: { ok: true } }; },
  };
  const p1 = initProcess(fakeClient);
  await slotReached;
  const p2 = initProcess(fakeClient);
  continueSlot();
  const [r1, r2] = await Promise.all([p1, p2]);
  check('concurrent initProcess before spawn shares one initPromise and sends initialize only once', spawnCalls === 1 && initReqCalls === 1 && r1?.ok === true && r2?.ok === true, `spawns=${spawnCalls} initReqs=${initReqCalls}`);
}

// 2. AgentdClient.waitFor rejects on socket close & close() rejects pending calls and destroys socket
{
  const sock1 = makeMockClientSock();
  const client1 = new AgentdClient(sock1);
  const t0 = Date.now();
  const waitP = client1.waitFor('job.done', () => true, 60_000);
  setTimeout(() => sock1.emit('close'), 20);
  const closedOk = await rejectsMatch(() => waitP, /connection closed/);
  const elapsed = Date.now() - t0;
  check('AgentdClient.waitFor rejects immediately when socket closes', closedOk && elapsed < 2000, `closedOk=${closedOk} elapsed=${elapsed}ms`);

  const sock2 = makeMockClientSock();
  const client2 = new AgentdClient(sock2);
  const callP = settle(client2.call('status', {}, { timeoutMs: 60_000 }));
  client2.close();
  const res = await callP;
  check(
    'AgentdClient.close() rejects pending RPCs, clears pending map, unrefs and destroys socket',
    !res.ok && /closed/.test(res.e.message) && client2.pending.size === 0 && sock2.destroyed && !sock2.ended && sock2.unrefCount > 0,
    JSON.stringify({ ok: res.ok, msg: res.e?.message, pending: client2.pending.size, destroyed: sock2.destroyed, ended: sock2.ended, unrefs: sock2.unrefCount }),
  );
}

// 3. PiRpc.waitSettled().cancel() removes waiter cleanly without leaking settledWaiters
{
  const rpc = new PiRpc({ label: 'test', log: () => {} });
  const w = rpc.waitSettled(0);
  const before = rpc.settledWaiters.length;
  w.cancel();
  check('PiRpc.waitSettled().cancel() cleans up settledWaiters cleanly', before === 1 && rpc.settledWaiters.length === 0, `${before}->${rpc.settledWaiters.length}`);
}

// 4. Transcripts pagination, findJobSession, and separator-safe forgetTranscripts
{
  const instA = 'ws-alpha~w1';
  const instAB = 'ws-alpha-extra~w1';
  for (let i = 1; i <= 5; i += 1) appendEntry(instA, 'sess-1', { role: 'user', jobId: `j-${i}`, text: `msg ${i}` });
  appendEntry(instAB, 'sess-2', { role: 'user', jobId: 'j-ab', text: 'sibling project' });

  const page1 = readTranscript(instA, 'sess-1', { afterSeq: 0, limit: 2 });
  const page2 = readTranscript(instA, 'sess-1', { afterSeq: 2, limit: 2 });
  const tail2 = readTranscript(instA, 'sess-1', { tail: true, limit: 2 });
  check(
    'transcripts readTranscript supports forward and tail pagination accurately',
    page1.total === 5 && page1.entries.length === 2 && page1.hasMore && page2.entries[0].seq === 3 && tail2.entries.map((e) => e.seq).join() === '4,5',
    JSON.stringify({ page1: [page1.total, page1.entries.length, page1.hasMore], p2: page2.entries[0]?.seq, tail: tail2.entries.map((e) => e.seq) }),
  );
  const foundJobSess = findJobSession(instA, 'j-3');
  check('transcripts findJobSession locates session containing jobId', foundJobSess === 'sess-1', String(foundJobSess));

  readTranscript(instAB, 'sess-2');
  forgetTranscripts('ws-alpha');
  forgetTranscriptsForInstance(instA);
  const stillOk = readTranscript(instAB, 'sess-2');
  check('forgetTranscripts honors path separator boundary and keeps sibling project intact', stillOk.total === 1 && stillOk.entries[0].jobId === 'j-ab', JSON.stringify(stillOk));
}

// 5. pi-adapter session/resume passes params.cwd through to ensureStarted and rejects removed session/list & session/close
await withTmp('pi-adapter-test-', async (tmp) => {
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
    `import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
writeFileSync(${JSON.stringify(cwdFile)}, process.cwd(), 'utf8');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  const data = msg.type === 'switch_session' ? { cancelled: false }
    : msg.type === 'get_state' ? { sessionId: 'demo-sid', sessionFile: ${JSON.stringify(sessFile)}, model: null }
    : msg.type === 'get_available_models' ? { models: [] }
    : msg.type === 'get_session_stats' ? { cwd: process.cwd() } : {};
  process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data }) + '\\n');
});`,
    'utf8',
  );
  const adapter = spawn(process.execPath, [join(ROOT, 'pi-adapter', 'acp-adapter.mjs')], {
    env: { ...process.env, PI_CLI: fakePi, PI_NODE_BIN: process.execPath, PI_SESSION_DIR: sessDir, AGENTD_BASE_CWD: tmp },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const responses = new Map();
  attachLineReader(adapter.stdout, (line) => {
    const msg = parseJson(line);
    if (msg?.id != null && responses.has(msg.id)) {
      responses.get(msg.id)(msg);
      responses.delete(msg.id);
    }
  });
  const rpcReq = (id, method, params) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout on ${method}`)), 5000);
      responses.set(id, (m) => { clearTimeout(t); resolve(m); });
      adapter.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    await rpcReq(1, 'initialize', { protocolVersion: 1 });
    const res = await rpcReq(2, 'session/resume', { sessionId: 'demo-sid', cwd: targetCwd });
    const listed = await rpcReq(3, 'session/list', {});
    const closed = await rpcReq(4, 'session/close', { sessionId: 'demo-sid' });
    const resumedCwd = existsSync(cwdFile) ? readFileSync(cwdFile, 'utf8').trim() : '';
    const realPath = (p) => (realpathSync.native ?? realpathSync)(p);
    check(
      'pi-adapter session/resume passes params.cwd through to ensureStarted and rejects removed session/list & session/close',
      res?.result?.sessionId === 'demo-sid' &&
        (resumedCwd && realPath(resumedCwd).toLowerCase() === realPath(targetCwd).toLowerCase()) &&
        listed?.error?.code === -32601 &&
        closed?.error?.code === -32601,
      JSON.stringify({ sid: res?.result?.sessionId, resumedCwd, targetCwd, listErr: listed?.error?.code, closeErr: closed?.error?.code }),
    );
  } finally {
    adapter.stdin.end();
    killTree(adapter);
    await new Promise((r) => adapter.once('close', r));
  }
});

// 6. AcpClient stop-and-restart preserves preferSession and resumes with updated config; no obsolete hot-switch methods
{
  const client = new AcpClient('hardening~restart', { type: 'codex', defaultCwd: 'C:/work/hardening', model: 'fast', effort: 'low', driver: {}, launch: () => ({ cmd: 'fake', args: [], env: {}, missing: [] }) });
  const reqs = [];
  const baseOpts = () => [
    { id: 'model', currentValue: 'cli-default', options: [{ value: 'cli-default' }, { value: 'fast' }, { value: 'deep' }] },
    { id: 'effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
  ];
  client._init = async () => { client.transport.child = { pid: 54321 }; };
  client.transport.stop = async () => { client.transport.child = null; };
  client._request = async (method, params) => {
    reqs.push({ method, params });
    if (method === 'session/new') return { sessionId: 'SR-1', configOptions: baseOpts() };
    if (method === 'session/resume') return { sessionId: params.sessionId, configOptions: baseOpts() };
    if (method === 'session/set_config_option') return { configOptions: client.configOptions.map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o)) };
    return {};
  };

  await client.ensureReady();
  const initialOk = client.sessionId === 'SR-1' && client.currentModel() === 'fast' && !saved('hardening~restart', 'SR-1')?.config;
  client.preferModel = 'deep';
  client.preferEffort = 'high';
  await client.shutdown({ clearQueue: false });
  const afterShutdownOk = !client.child && client.sessionId === null && client.preferSession === 'SR-1' && client.currentModel() === null;
  reqs.length = 0;
  await client.ensureReady();
  const resumedOk =
    client.sessionId === 'SR-1' && client.currentModel() === 'deep' &&
    reqs.some((r) => r.method === 'session/resume' && r.params.sessionId === 'SR-1') &&
    reqs.some((r) => r.method === 'session/set_config_option' && r.params.configId === 'model' && r.params.value === 'deep') &&
    reqs.some((r) => r.method === 'session/set_config_option' && r.params.configId === 'effort' && r.params.value === 'high') &&
    !saved('hardening~restart', 'SR-1')?.config;
  check(
    'AcpClient stop-and-restart preserves preferSession and resumes cleanly with updated preferModel/preferEffort',
    initialOk && afterShutdownOk && resumedOk,
    JSON.stringify({ initialOk, afterShutdownOk, resumedOk, reqs }),
  );
  check(
    'AcpClient exposes no obsolete hot-switch methods or switcher',
    typeof client.chooseModel === 'undefined' && typeof client.chooseEffort === 'undefined' && !('modelDirty' in client) && !('switcher' in client.line),
  );
}

// 7. Gate 3a: daemon/server handles malformed frames & prototype op names without uncaughtException, and honors draining
await withTmp('hardening-srv-', async (srvTmp) => {
  const nullProtoOk = Object.getPrototypeOf(buildOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 1000 })) === null;
  let uncaught = 0;
  const onUncaught = () => { uncaught += 1; };
  process.on('uncaughtException', onUncaught);
  try {
    const started = await new Promise((resolveReady) => {
      const s = startServer({ ops: { ping: () => 'pong', run: () => 'ran' }, scopeArgs: (_op, a) => a, pipe: null, port: 0, endpointFile: join(srvTmp, 'endpoint.json'), info: { protocol: 3 }, onListening: () => resolveReady(s), log: () => {} });
    });
    const sock = await new Promise((resolve, reject) => {
      const s = net.connect(started.server.address().port, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    const replies = [];
    attachLineReader(sock, (line) => replies.push(JSON.parse(line)));
    const waitReplies = async (n) => { for (let i = 0; i < 200 && replies.length < n; i++) await sleep(15); };

    sock.write('null\n[]\n{"id":"1","op":"constructor"}\n{"id":"2","op":"__proto__"}\n{"id":"3","op":"ping"}\n');
    await waitReplies(5);
    started.setDraining(true);
    sock.write('{"id":"4","op":"run","args":{}}\n{"id":"5","op":"ping"}\n');
    await waitReplies(7);
    sock.destroy();
    await new Promise((r) => started.server.close(r));

    check(
      'Gate 3a: daemon/server handles null, [], constructor, __proto__ cleanly without uncaughtException and rejects mutating ops while draining',
      nullProtoOk && uncaught === 0 && replies.length === 7 &&
        replies[0].ok === false && replies[0].error === 'invalid request' &&
        replies[1].ok === false && replies[1].error === 'invalid request' &&
        replies[2].id === '1' && replies[2].ok === false && /unknown op/.test(replies[2].error) &&
        replies[3].id === '2' && replies[3].ok === false && /unknown op/.test(replies[3].error) &&
        replies[4].id === '3' && replies[4].ok === true && replies[4].result === 'pong' &&
        replies[5].id === '4' && replies[5].ok === false && replies[5].error === 'agentd is shutting down' &&
        replies[6].id === '5' && replies[6].ok === true,
      JSON.stringify({ nullProtoOk, uncaught, replies }),
    );
  } finally {
    process.off('uncaughtException', onUncaught);
  }
});

// 8. Gate 3b: Concurrent second agentd hitting EADDRINUSE leaves live files untouched; non-owning shutdown does not unlink endpoint
await withTmp('hardening-singleton-', async (isoDir) => {
  const pipe = makePipe(isoDir, 'singleton');
  const epFile = join(isoDir, 'agentd.endpoint.json');
  const daemonEnv = { ...process.env, AGENTD_DATA_DIR: isoDir, AGENTD_PIPE: pipe };
  delete daemonEnv.AGENTD_PORT;
  delete daemonEnv.HARNESS_BUS_MANAGED_AGENT;
  delete daemonEnv.HARNESS_BUS_MANAGED_TOKEN;

  const d1 = spawn(process.execPath, [join(ROOT, 'daemon', 'agentd.mjs')], { env: daemonEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    await waitForFile(epFile);
    const epBefore = readFileSync(epFile, 'utf8');
    const projDir = join(isoDir, 'workspaces', 'ws-live');
    mkdirSync(projDir, { recursive: true });
    const journalPath = join(projDir, 'journal.jsonl');
    const interruptedPath = join(projDir, 'interrupted.json');
    const journalSeed = JSON.stringify({ kind: 'start', jobId: 'ws-live~w1-j1', agent: 'ws-live~w1', project: 'ws-live', prompt: 'in-flight' }) + '\n';
    const interruptedSeed = JSON.stringify({ sentinel: 'keep-me' });
    writeFileSync(journalPath, journalSeed, 'utf8');
    writeFileSync(interruptedPath, interruptedSeed, 'utf8');

    const d2 = spawn(process.execPath, [join(ROOT, 'daemon', 'agentd.mjs')], { env: daemonEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    const d2Code = await new Promise((resolve) => {
      const t = setTimeout(() => { killTree(d2); resolve(-1); }, 6000);
      d2.once('exit', (code) => { clearTimeout(t); resolve(code); });
    });

    check(
      'Gate 3b: concurrent second agentd hitting EADDRINUSE exits 0 without touching journal.jsonl, interrupted.json, or live endpoint file',
      JSON.parse(epBefore).pid === d1.pid && d2Code === 0 && isProcessAlive(d1.pid) &&
        existsSync(epFile) && readFileSync(epFile, 'utf8') === epBefore &&
        readFileSync(journalPath, 'utf8') === journalSeed && readFileSync(interruptedPath, 'utf8') === interruptedSeed,
      JSON.stringify({ d1Pid: d1.pid, epPid: JSON.parse(epBefore).pid, d2Code, d1Alive: isProcessAlive(d1.pid) }),
    );

    const lcCheck = spawnSync(
      process.execPath,
      [
        '--input-type=module', '-e',
        `import { startLifecycle } from ${JSON.stringify(new URL('../../daemon/lifecycle.mjs', import.meta.url).href)};
        let drained = false, closed = false;
        const lc = startLifecycle({ endpointFile: ${JSON.stringify(epFile)}, socketPath: null, server: { close: () => { closed = true; } }, setDraining: (v) => { drained = v; }, ownsEndpoint: () => false, pool: new Map(), sweepIdle: async () => [], stats: { connections: 0, lastActivity: Date.now() }, idleMs: 60000, idleInstanceMs: 60000, log: () => {} });
        process.on('exit', () => process.stdout.write(JSON.stringify({ drained, closed })));
        lc.shutdown(0);`,
      ],
      { encoding: 'utf8' },
    );
    const lcOut = lcCheck.status === 0 ? parseJson(lcCheck.stdout.trim()) : null;
    check(
      'Gate 3b2: non-owning lifecycle.shutdown sets draining and closes server without unlinking live endpointFile',
      Boolean(lcOut?.drained && lcOut?.closed && existsSync(epFile) && readFileSync(epFile, 'utf8') === epBefore),
      JSON.stringify({ status: lcCheck.status, lcOut, epExists: existsSync(epFile) }),
    );
  } finally {
    killTree(d1);
    if (d1.exitCode === null && d1.signalCode === null) await new Promise((r) => d1.once('exit', r));
    if (process.platform !== 'win32') { try { unlinkSync(pipe); } catch {} }
  }
});

// 9. Gate 2f: spawnProcess injects attested HARNESS_BUS_MANAGED_TOKEN and handleProcessClose revokes it
{
  let capturedEnv = null;
  const acp = new AcpClient('ws-tok~child', { type: 'codex', defaultCwd: process.cwd(), driver: {}, launch: () => ({ cmd: 'fake', args: [], env: {}, missing: [] }) });
  acp.transport.spawn = ({ env }) => { capturedEnv = env; acp.transport.child = { pid: 4242 }; };
  spawnProcess(acp);
  const tok = capturedEnv?.HARNESS_BUS_MANAGED_TOKEN;
  const issuedOk = Boolean(tok && capturedEnv?.HARNESS_BUS_MANAGED_AGENT === 'ws-tok~child' && resolveManagedToken(tok) === 'ws-tok~child');
  acp.transport.child = null;
  handleProcessClose(acp, { code: 0, replaced: false });
  const afterClose = resolveManagedToken(tok);
  check('Gate 2f: spawnProcess issues per-spawn HARNESS_BUS_MANAGED_TOKEN and process close revokes it cleanly', issuedOk && afterClose === null, JSON.stringify({ issuedOk, afterClose }));
}

// 10. Gate 3c: Client hardening (call error cleanup, _onLine listener isolation, createConnector races, AGENTD_PORT=0)
await withTmp('hardening-port0-', async (portZeroDir) => {
  const fakeSock = makeMockClientSock();
  const client = new AgentdClient(fakeSock);
  const circ = {};
  circ.self = circ;
  const callCleanupOk = (await rejectsMatch(() => client.call('ping', circ, { timeoutMs: 5000 }))) && client.pending.size === 0;

  const seen = [];
  client.on('demo.ev', () => { throw new Error('boom listener'); });
  client.on('demo.ev', (m) => seen.push(m.seq));
  fakeSock.emit('data', '{"event":"demo.ev","seq":1}\n{"event":"demo.ev","seq":2}\n');
  const listenerIsoOk = seen.join(',') === '1,2';

  let connects = 0;
  const createdClients = [];
  const makeFakeClient = () => {
    const c = { id: ++connects, closed: false, closeCalls: 0, close() { this.closed = true; this.closeCalls += 1; } };
    createdClients.push(c);
    return c;
  };
  let releasePending;
  const conn = createConnector({
    wrap: (c) => ({ wrappedId: c.id }),
    connectImpl: () => new Promise((resolve) => (connects === 0 ? resolve(makeFakeClient()) : (releasePending = () => resolve(makeFakeClient())))),
  });
  const first = await conn.get();
  createdClients[0].closed = true;
  const [pA, pB] = [conn.get(), conn.get()];
  await sleep(10);
  releasePending();
  const [resA, resB] = await Promise.all([pA, pB]);
  const dedupOk = first.wrappedId === 1 && resA.wrappedId === 2 && resB.wrappedId === 2 && connects === 2;

  createdClients[1].closed = true;
  const pInflight = conn.get().catch(() => null);
  await sleep(10);
  const closeP = conn.close();
  releasePending();
  await Promise.all([pInflight, closeP]);
  const inflightCloseOk = createdClients.length === 3 && createdClients[2].closed && createdClients[2].closeCalls === 1;

  const r = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import { resolveEndpoint, PORT } from ${JSON.stringify(new URL('../../client/protocol.mjs', import.meta.url).href)}; console.log(JSON.stringify({ PORT, ep: resolveEndpoint() }));`],
    { encoding: 'utf8', env: { ...process.env, AGENTD_DATA_DIR: portZeroDir, AGENTD_PORT: '0' } },
  );
  const out = r.status === 0 ? parseJson(r.stdout.trim()) : null;
  const portZeroOk = Boolean(out && out.PORT === 0 && out.ep?.port === 0 && out.ep?.host === '127.0.0.1');
  check(
    'Gate 3c: client hardening passes call error cleanup, listener isolation, connector races, and AGENTD_PORT=0',
    callCleanupOk && listenerIsoOk && dedupOk && inflightCloseOk && portZeroOk,
    JSON.stringify({ callCleanupOk, listenerIsoOk, dedupOk, inflightCloseOk, portZeroOk, out }),
  );
});

// 11. run-isolated stopIsolatedDaemon never blind-kills a stale/reused PID and cleanly stops a live isolated daemon
await withTmp('hardening-iso-stale-', async (staleDir) => {
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const stalePipe = makePipe(staleDir, 'stale');
    writeFileSync(join(staleDir, 'agentd.endpoint.json'), JSON.stringify({ pid: bystander.pid, transport: 'pipe', path: stalePipe }), 'utf8');
    const res = await stopIsolatedDaemon({ dataDir: staleDir, pipe: stalePipe });
    await sleep(250);
    check(
      'run-isolated stopIsolatedDaemon refuses to blind-kill a stale/reused PID when the isolated pipe is unreachable',
      res.mode === 'not-running' && isProcessAlive(bystander.pid),
      JSON.stringify({ res, alive: isProcessAlive(bystander.pid) }),
    );
  } finally {
    if (isProcessAlive(bystander.pid)) killTree(bystander);
    await waitForProcessExit(bystander.pid, 2_000, 50);
  }
});

await withTmp('hardening-iso-live-', async (liveDir) => {
  const livePipe = makePipe(liveDir, 'live');
  const liveEnv = { ...process.env, AGENTD_DATA_DIR: liveDir, AGENTD_PIPE: livePipe, AGENTD_IDLE_MIN: '60' };
  delete liveEnv.AGENTD_PORT;
  const liveDaemon = spawn(process.execPath, [join(ROOT, 'daemon', 'agentd.mjs')], { env: liveEnv, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  try {
    const ready = await waitForFile(join(liveDir, 'agentd.endpoint.json'));
    const stopped = ready ? await stopIsolatedDaemon({ dataDir: liveDir, pipe: livePipe, timeoutMs: 5_000 }) : null;
    const gone = await waitForProcessExit(liveDaemon.pid, 3_000, 50);
    check(
      'run-isolated stopIsolatedDaemon verifies live daemon via its private pipe and shuts it down cleanly',
      ready && stopped?.mode === 'stopped' && stopped?.pid === liveDaemon.pid && gone,
      JSON.stringify({ ready, stopped, gone, pid: liveDaemon.pid }),
    );
  } finally {
    if (isProcessAlive(liveDaemon.pid)) killTree(liveDaemon);
    await waitForProcessExit(liveDaemon.pid, 2_000, 50);
  }
});

// 12. P0/Batch2/Batch3 runtime resilience: dead-child fast-fail, orphan prevention, EPIPE safety, lifecycle shutdown order, idle-shutdown race, startup cancel, eventsSince ring, wait disconnect/timeout=0
await withTmp('agentd-hardening-', async (dir) => {
  // R-1a: AcpTransport.request fails immediately on dead child
  const tDead = new AcpTransport({ name: 'dead-transport' });
  const t0 = Date.now();
  const rDead = await settle(tDead.request('session/set_config_option', { sessionId: 's1' }, { timeoutMs: 60_000 }));
  check(
    'R-1a: AcpTransport.request fails immediately when no child process is running',
    !rDead.ok && /ACP process is not running/.test(rDead.e.message) && Date.now() - t0 < 500,
    JSON.stringify({ ok: rDead.ok, err: rDead.e?.message, ms: Date.now() - t0 }),
  );

  // R-1b & R-1c: _setModelWithRetry aborts on dead child; ensureReady preserves preferSession on crash
  const a1 = new AcpClient('r1-sessions', { type: 'codex', defaultCwd: dir, launch: () => ({ cmd: 'x', args: [], env: {} }) });
  a1.sessions.modelRetryDelaysMs = [500, 1500, 3000];
  a1.sessions.sessionId = 'sid-1';
  a1.sessions.configOptions = [{ id: 'model', currentValue: 'm-old' }];
  let attempts = 0;
  a1.sessions.request = async () => { attempts += 1; throw new Error('r1-sessions ACP exited'); };
  const t1 = Date.now();
  const sw = await settle(a1.sessions._setModelWithRetry('m-new'));
  check('R-1b: _setModelWithRetry does not retry when child is dead / ACP exited', !sw.ok && attempts === 1 && Date.now() - t1 < 500, `attempts=${attempts} ms=${Date.now() - t1}`);

  const a2 = new AcpClient('r1-resume', { type: 'codex', defaultCwd: dir, launch: () => ({ cmd: 'x', args: [], env: {} }) });
  a2.sessions.preferSession = 'keep-me-sid';
  a2.sessions.init = async () => {};
  a2.sessions.attach = async () => { throw new Error('r1-resume ACP exited'); };
  let newCalls = 0;
  a2.sessions.request = async (m) => { if (m === 'session/new') newCalls += 1; return { sessionId: 'unexpected-new' }; };
  const res2 = await settle(a2.sessions.ensureReady(dir));
  check(
    'R-1c: ensureReady rethrows and preserves preferSession when resume fails on dead process',
    !res2.ok && a2.sessions.preferSession === 'keep-me-sid' && newCalls === 0,
    JSON.stringify({ ok: res2.ok, preferSession: a2.sessions.preferSession, newCalls }),
  );

  // R-2a & R-2b: shutdown during initProcess waiting aborts before spawning orphan; disposed agent refuses queued runs
  let releaseLock;
  const lockGate = new Promise((r) => (releaseLock = r));
  let spawned = 0;
  const aOrphan = new AcpClient('r2-orphan', {
    type: 'codex', defaultCwd: dir, launch: () => ({ cmd: process.execPath, args: ['-e', 'setTimeout(()=>{}, 60000)'], env: {} }),
    withStartLock: async (_k, fn) => { await lockGate; return fn(); },
  });
  aOrphan._spawn = () => { spawned += 1; };
  const initP = settle(aOrphan._init());
  await sleep(20);
  await aOrphan.shutdown({ clearQueue: true, dispose: true });
  releaseLock();
  const initRes = await initP;
  check(
    'R-2a: shutdown while initProcess is waiting (child === null) aborts before spawning any orphan',
    !initRes.ok && spawned === 0 && aOrphan._disposed === true,
    JSON.stringify({ ok: initRes.ok, spawned, disposed: aOrphan._disposed }),
  );
  const qRes = await settle(aOrphan.startPrompt('after-dispose', {}).done);
  check(
    'R-2b: disposed agent refuses queued runs cleanly without respawning',
    !qRes.ok && qRes.e.kind === 'cancelled' && spawned === 0,
    JSON.stringify({ ok: qRes.ok, kind: qRes.e?.kind, spawned }),
  );

  // R-3: AcpTransport and PiRpc ignore primitive JSON lines and survive stdin EPIPE without uncaughtException
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    const quickExit = join(dir, 'quick-exit.mjs');
    writeFileSync(quickExit, 'console.log("null"); console.log("42"); process.exit(0);\n', 'utf8');
    const t = new AcpTransport({ name: 'r3-acp', onNotification: () => {}, onClose: () => {} });
    t.spawn({ cmd: process.execPath, args: [quickExit], env: process.env });
    t.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    t._onLine('null');
    t._onLine('[1,2,3]');
    await sleep(150);

    const rpc = new PiRpc({ label: 'r3-pi', log: () => {} });
    rpc.start({ cmd: process.execPath, args: [quickExit], cwd: dir, env: process.env });
    rpc.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    rpc._onLine('null');
    rpc._onLine('"hello"');
    await sleep(150);
    check('R-3: AcpTransport and PiRpc handle stdin EPIPE and non-object JSON lines with zero uncaught exceptions', uncaught.length === 0, uncaught.map((e) => e.message).join('; '));
  } finally {
    process.off('uncaughtException', onUncaught);
  }

  // R-4: lifecycle shutdown drains, stops pool with clearQueue+dispose BEFORE closing server and removing endpoint file
  const epFile = join(dir, 'agentd.endpoint.json');
  writeFileSync(epFile, JSON.stringify({ pid: process.pid, endpoint: 'test' }), 'utf8');
  const order = [];
  let shutdownOpts = null;
  const fakePool = new Map([['ws~a', { shutdown: async (opts) => { shutdownOpts = opts; await sleep(40); order.push(`agent-stopped:epExists=${existsSync(epFile)}`); } }]]);
  const origExit = process.exit;
  const originalListeners = ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection']
    .map((event) => [event, new Set(process.listeners(event))]);
  let exitedCode = null;
  process.exit = (c) => { exitedCode = c; order.push('process-exit'); };
  try {
    const lc = startLifecycle({
      endpointFile: epFile, server: { close: () => order.push('server-closed') }, setDraining: (v) => order.push(`draining:${v}`),
      ownsEndpoint: () => true, pool: fakePool, sweepIdle: async () => [], stats: { connections: 0, lastActivity: Date.now() }, idleMs: 0, idleInstanceMs: 0, log: () => {},
    });
    await lc.shutdown(0);
  } finally {
    process.exit = origExit;
    for (const [event, original] of originalListeners) {
      for (const listener of process.listeners(event)) if (!original.has(listener)) process.off(event, listener);
    }
  }
  check(
    'R-4: lifecycle shutdown drains, stops pool with clearQueue+dispose BEFORE closing server and removing endpoint file',
    order.join('|') === 'draining:true|agent-stopped:epExists=true|server-closed|process-exit' && !existsSync(epFile) && shutdownOpts?.clearQueue === true && shutdownOpts?.dispose === true && exitedCode === 0,
    JSON.stringify({ order, epExists: existsSync(epFile), shutdownOpts, exitedCode }),
  );

  // R-6 (#4): incoming prompt during graceful idle shutdown waits for stop and runs cleanly
  {
    const agent = new AcpClient('b2-idle-race', { type: 'codex', defaultCwd: dir, launch: () => ({ cmd: 'x', args: [], env: {} }) });
    let releaseStop;
    const stopGate = new Promise((r) => (releaseStop = r));
    agent.transport.child = { pid: 99999, stdin: { destroyed: false, writable: true } };
    agent.transport.stop = async () => { await stopGate; agent.transport.child = null; };
    agent.sessions.ensureReady = async () => (agent.sessions.sessionId = 'sid-fresh');
    agent._request = async (m) => {
      if (m === 'session/prompt') {
        agent.tracker.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'recovered-ok' } });
        return { stopReason: 'end_turn' };
      }
      return {};
    };
    const idleStop = agent.shutdown({ clearQueue: false, dispose: false });
    await sleep(15);
    const runP = agent.startPrompt('hello during idle stop', {}).done;
    await sleep(20);
    releaseStop();
    await idleStop;
    const res = await settle(runP);
    check('R-6: incoming prompt waits for graceful idle shutdown instead of failing cancelled-before-start', res.ok && res.r?.text === 'recovered-ok', JSON.stringify({ ok: res.ok, text: res.r?.text, err: res.e?.message }));
  }

  // R-7 (#5): AcpClient.cancel() during startup (!sessionId) blocks session/prompt without penalizing StopHealth
  {
    const agent = new AcpClient('b2-startup-cancel', { type: 'codex', defaultCwd: dir, launch: () => ({ cmd: 'x', args: [], env: {} }) });
    let releaseInit;
    const initGate = new Promise((r) => (releaseInit = r));
    agent.sessions.ensureReady = async () => { await initGate; return (agent.sessions.sessionId = 'sid-late'); };
    let promptCalls = 0;
    agent._request = async (m) => { if (m === 'session/prompt') promptCalls += 1; return { stopReason: 'end_turn' }; };
    const started = agent.startPrompt('cancel me early', {});
    await sleep(20);
    const cancelRes = agent.cancel(started.jobId);
    releaseInit();
    const doneRes = await settle(started.done);
    check(
      'R-7: cancel() succeeds during startup (!sessionId), blocks session/prompt, and does not penalize StopHealth',
      cancelRes.cancelled === true && !doneRes.ok && doneRes.e?.kind === 'cancelled' && promptCalls === 0 && agent.health.count === 0,
      JSON.stringify({ cancelRes, kind: doneRes.e?.kind, promptCalls, health: agent.health.count }),
    );
  }

  // R-10 (#8): eventsSince detects ring eviction and avoids hasMore off-by-one
  {
    const first = publish(allocEvent('test.ev', { n: 0 }));
    const e1 = publish(allocEvent('test.ev', { n: 1 }));
    const e2 = publish(allocEvent('test.ev', { n: 2 }));
    const exact = eventsSince(first.id, 2);
    const hasMore = eventsSince(first.id, 1);
    for (let i = 0; i < RING_MAX + 5; i += 1) publish(allocEvent('test.ev', { n: i + 10 }));
    const evicted = eventsSince(first.id, 50);
    check(
      'R-10: eventsSince detects ring eviction (reset:true) and avoids hasMore off-by-one',
      exact.reset === false && exact.events.length === 2 && exact.hasMore === false && hasMore.events.length === 1 && hasMore.hasMore === true && e1.seq < e2.seq && evicted.reset === true && evicted.reason === 'ring-evicted',
      JSON.stringify({ exact: [exact.reset, exact.events.length, exact.hasMore], hasMore: [hasMore.events.length, hasMore.hasMore], evicted: [evicted.reset, evicted.reason] }),
    );
  }

  // Batch 3 #2a & #6c: runOps.wait disconnects cleanly on socket close and returns immediate snapshot on timeoutMs=0
  {
    const fakeName = 'ws-b3~wait-close';
    const agent = new AcpClient(fakeName, { type: 'codex', probe: true });
    agent.runs.begin('job-b3-wait-1', {});
    pool.set(fakeName, agent);
    try {
      const sock = new EventEmitter();
      sock.destroyed = false;
      const tWait = Date.now();
      const waitP = runOps().wait({ jobIds: ['job-b3-wait-1'], timeoutMs: 60_000 }, sock);
      setTimeout(() => sock.emit('close'), 25);
      const res = await waitP;
      check(
        'daemon wait aborts immediately on client socket disconnect and detaches close listener',
        res?.reason === 'disconnected' && Date.now() - tWait < 1000 && sock.listenerCount('close') === 0,
        JSON.stringify({ res, ms: Date.now() - tWait, listeners: sock.listenerCount('close') }),
      );

      const tZero = Date.now();
      const zeroRes = await runOps().wait({ jobIds: ['job-b3-wait-1'], timeoutMs: 0 });
      check(
        'daemon wait with timeoutMs=0 returns immediately without defaulting to 60s',
        zeroRes?.reason === 'timeout' && Date.now() - tZero < 500 && zeroRes.active?.length === 1,
        JSON.stringify({ reason: zeroRes?.reason, ms: Date.now() - tZero, active: zeroRes?.active?.length }),
      );
    } finally {
      pool.delete(fakeName);
    }
  }
});

console.log(process.exitCode ? '\n=> ✗ RUNTIME HARDENING FAILED' : '\n=> ✓ RUNTIME HARDENING OK');
process.exit(process.exitCode ?? 0);
