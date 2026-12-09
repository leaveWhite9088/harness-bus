import '../lib/isolate.mjs';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { AcpClient } = await import('../../core/pool/acp/client.mjs');
const { RunLog } = await import('../../core/pool/acp/runs.mjs');
const { RunTracker } = await import('../../core/pool/acp/run-tracker.mjs');
const { cliAvailability, currentInstall } = await import('../../core/env/index.mjs');
const { pool } = await import('../../core/pool/index.mjs');
const { removeThread, resolveThread } = await import('../../core/threads/index.mjs');
const { RING_MAX, allocEvent, eventsSince, publish } = await import('../../daemon/events.mjs');
const { runOps } = await import('../../daemon/ops/run.mjs');
const { runCli } = await import('../../cli/index.mjs');
const { formatList } = await import('../../cli/format.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== batch-2 runtime, env & driver hardening ===\n');

const dir = mkdtempSync(join(tmpdir(), 'agentd-b2-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = (p) => p.then((r) => ({ ok: true, r }), (e) => ({ ok: false, e }));

try {
  // #3 (S-12): managed child agent is blocked from hbus doctor and hbus __bg-update-check
  {
    const prevAgent = process.env.HARNESS_BUS_MANAGED_AGENT;
    const prevTok = process.env.HARNESS_BUS_MANAGED_TOKEN;
    process.env.HARNESS_BUS_MANAGED_AGENT = 'ws-x~child';
    delete process.env.HARNESS_BUS_MANAGED_TOKEN;
    const errs = [];
    const io = { out: () => {}, err: (m) => errs.push(m) };
    try {
      const docCode = await runCli(['doctor'], io);
      const bgCode = await runCli(['__bg-update-check'], io);
      check(
        '#3: managed child agent is blocked from hbus doctor and hbus __bg-update-check',
        docCode === 1 && bgCode === 1 && errs.length >= 2,
        JSON.stringify({ docCode, bgCode, errs }),
      );
    } finally {
      if (prevAgent === undefined) delete process.env.HARNESS_BUS_MANAGED_AGENT;
      else process.env.HARNESS_BUS_MANAGED_AGENT = prevAgent;
      if (prevTok === undefined) delete process.env.HARNESS_BUS_MANAGED_TOKEN;
      else process.env.HARNESS_BUS_MANAGED_TOKEN = prevTok;
    }
  }

  // #4 (R-6): new prompt arriving during graceful idle shutdown waits for stop and runs cleanly
  {
    const agent = new AcpClient('b2-idle-race', { type: 'codex', defaultCwd: dir, launch: () => ({ cmd: 'x', args: [], env: {} }) });
    let releaseStop;
    const stopGate = new Promise((r) => (releaseStop = r));
    agent.transport.child = { pid: 99999, stdin: { destroyed: false, writable: true } };
    agent.transport.stop = async () => {
      await stopGate;
      agent.transport.child = null;
    };
    agent.sessions.ensureReady = async () => {
      agent.sessions.sessionId = 'sid-fresh';
      return 'sid-fresh';
    };
    agent._request = async (method) => {
      if (method === 'session/prompt') {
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
    check(
      '#4: incoming prompt waits for graceful idle shutdown instead of failing cancelled-before-start',
      res.ok && res.r?.text === 'recovered-ok',
      JSON.stringify(res),
    );
  }

  // #5 (R-7): AcpClient.cancel() cancels a run during startup (!sessionId) without penalizing StopHealth
  {
    const agent = new AcpClient('b2-startup-cancel', { type: 'codex', defaultCwd: dir, launch: () => ({ cmd: 'x', args: [], env: {} }) });
    let releaseInit;
    const initGate = new Promise((r) => (releaseInit = r));
    agent.sessions.ensureReady = async () => {
      await initGate;
      agent.sessions.sessionId = 'sid-late';
      return 'sid-late';
    };
    let promptCalls = 0;
    agent._request = async (method) => {
      if (method === 'session/prompt') promptCalls += 1;
      return { stopReason: 'end_turn' };
    };
    const started = agent.startPrompt('cancel me early', {});
    await sleep(20);
    const cancelRes = agent.cancel(started.jobId);
    releaseInit();
    const doneRes = await settle(started.done);
    check(
      '#5: cancel() succeeds during startup (!sessionId), blocks session/prompt, and does not penalize StopHealth',
      cancelRes.cancelled === true &&
        !doneRes.ok &&
        doneRes.e?.kind === 'cancelled' &&
        promptCalls === 0 &&
        agent.health.count === 0,
      JSON.stringify({ cancelRes, err: doneRes.e?.message, kind: doneRes.e?.kind, promptCalls, forcedStops: agent.health.count }),
    );
  }

  // #6 (R-8): continuing a subdirectory-bound named thread via thread key keeps its original bound subdir
  {
    const wsRoot = join(dir, 'monorepo');
    const feDir = join(wsRoot, 'packages', 'web');
    mkdirSync(feDir, { recursive: true });
    const th = await resolveThread({ cwd: wsRoot, dir: 'packages/web', topic: 'fe-line', cli: 'codex' });
    const agent = pool.get(th.key);
    let capturedCwd = null;
    const origStart = agent.startPrompt.bind(agent);
    agent.startPrompt = (_text, opts) => {
      capturedCwd = opts.cwd;
      return { jobId: `${agent.name}-cwd-1`, done: Promise.resolve({ text: 'ok', metrics: {} }), ahead: 0 };
    };
    const rOps = runOps({});
    await rOps.run({ thread: th.key, cwd: wsRoot, prompt: 'continue from root', async: true });
    agent.startPrompt = origStart;
    await removeThread(th.key);
    const realPath = (p) => (realpathSync.native ?? realpathSync)(p);
    check(
      '#6: run by thread key keeps thread anchored to its bound subdir even when caller passes workspace root cwd',
      realPath(capturedCwd).toLowerCase() === realPath(feDir).toLowerCase(),
      JSON.stringify({ capturedCwd, feDir }),
    );
  }

  // #7 (R-9): pre-completed tool_call and closeOpenTools/clearOpenTools stamp endedAt so tail openToolMs stays 0
  {
    const runs = new RunLog({ name: 'b2-stall', probe: true });
    const run = runs.begin('job-stall-1', { sessionId: 's1', model: 'm1' });
    const tracker = new RunTracker({ name: 'b2-stall', getRun: () => run });
    tracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-done', title: 'read', status: 'completed' });
    const doneRec = run.toolTrace.find((t) => t.id === 'tc-done');
    tracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-open', title: 'bash', status: 'in_progress' });
    const openRec = run.toolTrace.find((t) => t.id === 'tc-open');
    openRec.startedAt = Date.now() - 200_000;
    tracker.clearOpenTools(run);
    const snap = runs.tail('job-stall-1', () => ({}));
    check(
      '#7: pre-completed tools get endedAt immediately and cleared open tools report openToolMs === 0',
      Boolean(doneRec?.endedAt) && Boolean(openRec?.endedAt) && snap.openTools === 0 && snap.openToolMs === 0,
      JSON.stringify({ doneEnded: doneRec?.endedAt, openEnded: openRec?.endedAt, openTools: snap.openTools, openToolMs: snap.openToolMs }),
    );
  }

  // #8 (R-10): eventsSince reports reset:true on ring eviction and exact hasMore without off-by-one
  {
    const first = publish(allocEvent('test.ev', { n: 0 }));
    const e1 = publish(allocEvent('test.ev', { n: 1 }));
    const e2 = publish(allocEvent('test.ev', { n: 2 }));
    const exact = eventsSince(first.id, 2);
    const hasMore = eventsSince(first.id, 1);
    for (let i = 0; i < RING_MAX + 5; i += 1) {
      publish(allocEvent('test.ev', { n: i + 10 }));
    }
    const evicted = eventsSince(first.id, 50);
    check(
      '#8: eventsSince detects ring eviction (reset:true) and avoids hasMore off-by-one',
      exact.reset === false &&
        exact.events.length === 2 &&
        exact.hasMore === false &&
        hasMore.events.length === 1 &&
        hasMore.hasMore === true &&
        e1.seq < e2.seq &&
        evicted.reset === true &&
        evicted.reason === 'ring-evicted',
      JSON.stringify({ exactLen: exact.events.length, exactMore: exact.hasMore, hasMore: hasMore.hasMore, evicted }),
    );
  }

  // #9 (D-1 Plan B): broken npm install missing host platform optional dep is never resurrected as installed, and recovers live once fixed
  {
    const fakeMods = join(dir, 'fake-nm');
    const codexAcpDir = join(fakeMods, '@agentclientprotocol', 'codex-acp');
    const codexPkgDir = join(fakeMods, '@openai', 'codex');
    const hostOptPkg = `@openai/codex-${process.platform}-${process.arch}`;
    mkdirSync(codexAcpDir, { recursive: true });
    mkdirSync(codexPkgDir, { recursive: true });
    writeFileSync(
      join(codexAcpDir, 'package.json'),
      JSON.stringify({ name: '@agentclientprotocol/codex-acp', version: '0.10.0', dependencies: { '@openai/codex': '0.172.0' } }),
    );
    writeFileSync(
      join(codexPkgDir, 'package.json'),
      JSON.stringify({ name: '@openai/codex', version: '0.172.0', optionalDependencies: { [hostOptPkg]: '0.172.0' } }),
    );
    const prevMods = process.env.AGENTD_NODE_MODULES;
    const prevCodexPath = process.env.CODEX_PATH;
    const prevCodexBin = process.env.CODEX_BINARY_PATH;
    process.env.AGENTD_NODE_MODULES = fakeMods;
    delete process.env.CODEX_PATH;
    delete process.env.CODEX_BINARY_PATH;
    try {
      const brokenInst = currentInstall();
      const brokenDir = brokenInst.dir('@agentclientprotocol/codex-acp');
      const brokenMeta = brokenInst.broken('@agentclientprotocol/codex-acp');
      const brokenAvail = cliAvailability(brokenInst).find((c) => c.type === 'codex');
      const listOut = formatList({ cliStatus: [brokenAvail] });

      // Repair live by adding host optional dependency package (no restart or manifest rewrite needed)
      const optDir = join(fakeMods, ...hostOptPkg.split('/'));
      mkdirSync(optDir, { recursive: true });
      writeFileSync(join(optDir, 'package.json'), JSON.stringify({ name: hostOptPkg, version: '0.172.0' }));

      const fixedInst = currentInstall();
      const fixedAvail = cliAvailability(fixedInst).find((c) => c.type === 'codex');
      check(
        '#9 (Plan B): runtime skips broken platform-dep package, surfaces brokenHint in list, and auto-recovers live when repaired',
        brokenDir === null &&
          brokenMeta?.missingPlatformDeps?.includes(hostOptPkg) &&
          brokenAvail?.installed === false &&
          brokenAvail?.broken === true &&
          listOut.includes('安装不完整工具') &&
          listOut.includes(hostOptPkg) &&
          fixedAvail?.installed === true &&
          fixedAvail?.broken === false,
        JSON.stringify({ brokenDir, brokenMeta, brokenAvail, fixedAvail }),
      );
    } finally {
      if (prevMods === undefined) delete process.env.AGENTD_NODE_MODULES;
      else process.env.AGENTD_NODE_MODULES = prevMods;
      if (prevCodexPath !== undefined) process.env.CODEX_PATH = prevCodexPath;
      if (prevCodexBin !== undefined) process.env.CODEX_BINARY_PATH = prevCodexBin;
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ BATCH-2 HARDENING FAILED' : '\n=> ✓ BATCH-2 HARDENING OK');
process.exit(process.exitCode ?? 0);
