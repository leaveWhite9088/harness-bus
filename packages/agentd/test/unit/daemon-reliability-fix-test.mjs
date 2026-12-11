import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = false;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed = true;
};
const catchErr = (fn) => {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
};

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Daemon Fix Test',
  GIT_AUTHOR_EMAIL: 'daemon-fix@local',
  GIT_COMMITTER_NAME: 'Daemon Fix Test',
  GIT_COMMITTER_EMAIL: 'daemon-fix@local',
};
const git = (cwd, args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', windowsHide: true }).trim();

console.log('\n=== daemon, pool & guard reliability fixes ===\n');

const { scopeArgs } = await import('../../daemon/guard.mjs');
const { systemOps } = await import('../../daemon/ops/system.mjs');
const { providerOps } = await import('../../daemon/ops/providers.mjs');
const { runOps } = await import('../../daemon/ops/run.mjs');
const { startServer } = await import('../../daemon/server.mjs');
const { startLifecycle } = await import('../../daemon/lifecycle.mjs');
const { addClient, allocEvent, dropClient, eventsSince, publish, subscribe } = await import('../../daemon/events.mjs');
const { createDeviceLoginManager, issueManagedToken, pool, resolveManagedToken } = await import('../../core/pool/index.mjs');
const { AcpClient } = await import('../../core/pool/acp/client.mjs');
const { getProvider, removeProvider } = await import('../../core/providers/index.mjs');
const { appendAudit, appendReceipt, readAudits, readReceipts } = await import('../../core/records/index.mjs');
const {
  discardThreadWorktree,
  initThreads,
  prepareThreadExecution,
  removeThread,
  resolveThread,
} = await import('../../core/threads/index.mjs');

initThreads();

const tmp = mkdtempSync(join(tmpdir(), 'hbus-daemon-fixes-'));
try {
  {
    const repo = join(tmp, 'iso-guard-repo');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);
    writeFileSync(join(repo, 'app.js'), 'export const a = 1;\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);

    const r1 = await resolveThread({ cwd: repo, topic: 'feat', role: 'coder' });
    const r2 = await resolveThread({ cwd: repo, topic: 'feat-2', role: 'coder' });
    const p1 = await prepareThreadExecution(r1.key);
    await prepareThreadExecution(r2.key);

    const tok1 = issueManagedToken(r1.key).token;
    const asR1 = (args = {}) => ({ ...args, callerAgent: r1.key, callerToken: tok1 });

    const runHijackErr = catchErr(() => scopeArgs('run', asR1({ cwd: p1.cwd, topic: 'feat-2', prompt: 'steal' })));
    const fanoutHijackErr = catchErr(() =>
      scopeArgs('fanout', asR1({ cwd: p1.cwd, targets: [{ topic: 'feat-2' }], prompt: 'steal' })),
    );
    const prefixJobId = `${r2.key}-m9abcdef-1234`;
    const prefixWaitErr = catchErr(() => scopeArgs('wait', asR1({ jobIds: [prefixJobId] })));
    const prefixSubErr = catchErr(() => scopeArgs('subscribe', asR1({ jobId: prefixJobId })));
    const selfUnownedSubErr = catchErr(() => scopeArgs('subscribe', asR1({ jobId: `${r1.key}-m9abcdef-1234` })));

    appendReceipt(r1.key, { metrics: { outcome: 'done', durationMs: 100 } }, 'own prompt', 'ev-1', { cli: 'codex', topic: 'feat' });
    appendReceipt(r2.key, { metrics: { outcome: 'done', durationMs: 200 } }, 'sibling secret', 'ev-2', { cli: 'codex', topic: 'feat-2' });

    const sys = systemOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 1000 });
    const prov = providerOps({});
    const rOps = runOps({});

    const helloRes = sys.hello(scopeArgs('hello', asR1({})));
    const healthRes = sys.health(scopeArgs('health', asR1({})));
    const receiptsRes = sys.receipts(scopeArgs('receipts', asR1({ limit: 50 })));
    const statsRes = sys.stats(scopeArgs('stats', asR1({})));
    const provRes = prov['provider.list'](scopeArgs('provider.list', asR1({})));

    const waitPromise = rOps.wait(scopeArgs('wait', asR1({ timeoutMs: 250 })));
    const siblingAgent = pool.get(r2.key);
    siblingAgent.runs.begin(`${r2.key}-m9abcdef-9999`, {});
    publish(allocEvent('job.done', { jobId: `${r2.key}-m9abcdef-9999`, agent: r2.key, result: { text: 'secret' } }));
    siblingAgent.runs.finish(siblingAgent.run, () => ({ outcome: 'done' }));
    const waitRes = await waitPromise;

    await discardThreadWorktree(r1.key);
    await discardThreadWorktree(r2.key);
    await removeThread(r1.key);
    await removeThread(r2.key);

    check(
      'isolated managed child cannot hijack sibling room via run/fanout or bypass job prefix check',
      Boolean(runHijackErr && /sibling room/.test(runHijackErr.message)) &&
        Boolean(fanoutHijackErr && /sibling room/.test(fanoutHijackErr.message)) &&
        Boolean(prefixWaitErr && /sibling room/.test(prefixWaitErr.message)) &&
        Boolean(prefixSubErr && /sibling room/.test(prefixSubErr.message)) &&
        Boolean(selfUnownedSubErr && /unowned job/.test(selfUnownedSubErr.message)),
      JSON.stringify({
        run: runHijackErr?.message,
        fanout: fanoutHijackErr?.message,
        prefixWait: prefixWaitErr?.message,
        prefixSub: prefixSubErr?.message,
        selfSub: selfUnownedSubErr?.message,
      }),
    );

    check(
      'isolated managed child hello/health/receipts/stats/provider.list/wait only observe own room',
      helloRes.threads.every((k) => k === r1.key) &&
        healthRes.threads.every((t) => t.agent === r1.key) &&
        receiptsRes.receipts.length === 1 &&
        receiptsRes.receipts[0].agent === r1.key &&
        statsRes.summary.total === 1 &&
        statsRes.recent.every((x) => x.agent === r1.key) &&
        Array.isArray(provRes.providers) &&
        waitRes.reason === 'empty',
      JSON.stringify({
        hello: helloRes.threads,
        health: healthRes.threads.map((t) => t.agent),
        receipts: receiptsRes.receipts.map((r) => r.agent),
        statsTotal: statsRes.summary.total,
        waitReason: waitRes.reason,
      }),
    );
  }

  {
    const protoGetErr = catchErr(() => getProvider('constructor'));
    const protoDelErr = catchErr(() => removeProvider('constructor'));
    check(
      'provider store rejects prototype property "constructor" cleanly',
      Boolean(protoGetErr && /unknown provider/.test(protoGetErr.message)) &&
        Boolean(protoDelErr && /unknown provider/.test(protoDelErr.message)),
    );
  }

  {
    const closedSock = { destroyed: true, writableLength: 0, write: () => { throw new Error('should not write'); } };
    const droppedSock = { destroyed: false, writableLength: 0, write: () => { throw new Error('should not write'); } };
    addClient(droppedSock);
    dropClient(droppedSock);
    subscribe(closedSock, '*');
    subscribe(droppedSock, '*');
    subscribe(droppedSock, 'job-closed-1');
    let publishThrew = false;
    try {
      publish(allocEvent('job.done', { jobId: 'job-closed-1' }));
    } catch {
      publishThrew = true;
    }

    appendAudit({ actor: 'test', op: 'a1', status: 'ok', detail: '1' });
    appendAudit({ actor: 'test', op: 'a2', status: 'ok', detail: '2' });
    appendAudit({ actor: 'test', op: 'a3', status: 'ok', detail: '3' });
    const negEvents = eventsSince(null, -1);
    const negAudits = readAudits(-1);
    const negReceipts = readReceipts(-1);
    check(
      'events.subscribe ignores dropped/destroyed sockets and negative limits clamp to 1',
      !publishThrew && negEvents.events.length === 1 && negAudits.length === 1 && negReceipts.length <= 1,
      JSON.stringify({ publishThrew, ev: negEvents.events.length, au: negAudits.length, rc: negReceipts.length }),
    );
  }

  {
    const sys = systemOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 1000, shutdown: () => {} });
    const fakeAgent = { name: 'ws-init~a1', busy: false, inUse: true, inflight: 0 };
    pool.set(fakeAgent.name, fakeAgent);
    const shutErr = catchErr(() => sys['daemon.shutdown']());
    pool.delete(fakeAgent.name);
    check(
      'daemon.shutdown refuses stop while an agent has inUse=true even if busy=false and inflight=0',
      Boolean(shutErr && /not stopping/.test(shutErr.message)),
      shutErr?.message ?? 'no error',
    );
  }

  {
    const mgr = createDeviceLoginManager({
      install: () => ({ node: process.execPath, dir: () => null, bin: () => null }),
    });
    const fakeScript = join(tmp, 'slow-login.mjs');
    writeFileSync(fakeScript, 'setTimeout(() => {}, 60000);\n', 'utf8');
    const origCli = process.env.STEP_BIN;
    process.env.STEP_BIN = fakeScript;
    const startP = mgr
      .start({
        cli: 'codex',
        captureTimeoutMs: 15_000,
        install: { node: process.execPath, dir: () => tmp, bin: () => process.execPath },
      })
      .then(
        () => ({ ok: true }),
        (e) => ({ ok: false, msg: e.message }),
      );
    await new Promise((r) => setTimeout(r, 40));
    await mgr.cancel({ cli: 'codex' });
    const settled = await Promise.race([
      startP,
      new Promise((r) => setTimeout(() => r({ ok: false, msg: 'HANG' }), 2000)),
    ]);
    if (origCli === undefined) delete process.env.STEP_BIN;
    else process.env.STEP_BIN = origCli;
    check(
      'device login cancel during starting state immediately settles start() without hanging',
      settled.ok === false && settled.msg !== 'HANG',
      JSON.stringify(settled),
    );
  }

  {
    let stopCalled = 0;
    let fakeChild = new EventEmitter();
    const client = new AcpClient('ws-init-fail~w1', {
      type: 'codex',
      defaultCwd: tmp,
      launch: () => ({ cmd: process.execPath, args: [], env: {}, missing: [] }),
      driver: {},
    });
    client._spawn = () => {
      client.transport.child = fakeChild;
    };
    client._request = async () => {
      throw new Error('initialize failed');
    };
    client.transport.stop = async () => {
      stopCalled += 1;
      client.transport.child = null;
    };
    let initErr = null;
    try {
      await client._init();
    } catch (err) {
      initErr = err;
    }
    check(
      'initProcess stops and clears hung child process when initialize fails',
      Boolean(initErr) && stopCalled === 1 && client.child === null,
      JSON.stringify({ stopCalled, childNull: client.child === null, err: initErr?.message }),
    );
  }

  {
    const client = new AcpClient('ws-cancel-gap~w1', {
      type: 'codex',
      defaultCwd: tmp,
      launch: () => ({ cmd: process.execPath, args: [], env: {}, missing: [] }),
      driver: {},
    });
    let releaseStop;
    client._stopPromise = new Promise((r) => {
      releaseStop = r;
    });
    const started = client.startPrompt('hello during stop');
    await new Promise((r) => setTimeout(r, 20));
    const cancelRes = client.cancel(started.jobId);
    releaseStop();
    const outcome = await started.done.then(
      () => ({ ok: true }),
      (e) => ({ ok: false, kind: e.kind, neverStarted: e.neverStarted }),
    );
    const issued = issueManagedToken(client.name).token;
    client.runs.begin('j-startup-1', {});
    client.transport.child = new EventEmitter();
    client.transport.abandon = () => {
      client.transport.child = null;
    };
    client.cancel('j-startup-1');
    const tokenRevoked = resolveManagedToken(issued) === null;
    check(
      'AcpClient.cancel handles _stopPromise transition gap and revokes managed token on startup cancel',
      cancelRes.cancelled === true &&
        outcome.ok === false &&
        outcome.kind === 'cancelled' &&
        outcome.neverStarted === true &&
        tokenRevoked,
      JSON.stringify({ cancelRes, outcome, tokenRevoked }),
    );
  }

  {
    const epPath = join(tmp, 'order-ep.json');
    let epExistedInOnListening = null;
    const srv = await new Promise((resolveReady) => {
      const s = startServer({
        ops: { ping: () => 'pong' },
        scopeArgs: (_op, a) => a,
        pipe: null,
        port: 0,
        endpointFile: epPath,
        info: { protocol: 3 },
        onListening: () => {
          epExistedInOnListening = existsSync(epPath);
          setImmediate(() => resolveReady(s));
        },
        log: () => {},
      });
    });
    const epExistsAfter = existsSync(epPath);
    await new Promise((r) => srv.server.close(r));
    check(
      'server.mjs runs onListening completely before publishing endpointFile',
      epExistedInOnListening === false && epExistsAfter === true,
      JSON.stringify({ epExistedInOnListening, epExistsAfter }),
    );
  }

  if (process.platform !== 'win32') {
    const epOther = join(tmp, 'other-owner.json');
    const liveSock = join(tmp, 'other-owner.sock');
    writeFileSync(epOther, JSON.stringify({ pid: process.pid + 99999 }), 'utf8');
    writeFileSync(liveSock, 'placeholder', 'utf8');
    const origExit = process.exit;
    process.exit = () => {};
    try {
      const lc = startLifecycle({
        endpointFile: epOther,
        socketPath: liveSock,
        server: { close: () => {} },
        setDraining: () => {},
        ownsEndpoint: () => true,
        pool: new Map(),
        sweepIdle: async () => [],
        stats: { connections: 0, lastActivity: Date.now() },
        idleMs: 600_000,
        idleInstanceMs: 600_000,
        log: () => {},
      });
      await lc.shutdown(0);
    } finally {
      process.exit = origExit;
    }
    check(
      'lifecycle cleanup preserves newer daemon Unix socket when endpointFile PID differs',
      existsSync(epOther) && existsSync(liveSock),
      JSON.stringify({ ep: existsSync(epOther), sock: existsSync(liveSock) }),
    );
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? '\n=> ✗ DAEMON RELIABILITY FIXES FAILED' : '\n=> ✓ DAEMON RELIABILITY FIXES OK');
process.exit(failed ? 1 : 0);
