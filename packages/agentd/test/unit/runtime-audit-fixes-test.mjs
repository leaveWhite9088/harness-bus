import '../lib/isolate.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { attachLineReader, killTree, workspaceDir } = await import('../../core/base/index.mjs');
const { spawnSpecFor } = await import('../../core/pi/rpc.mjs');
const { StopHealth } = await import('../../core/pool/acp/health.mjs');
const { InlineThinkSplitter } = await import('../../core/pool/acp/inline-think.mjs');
const { initProcess } = await import('../../core/pool/acp/process.mjs');
const { PromptQueue } = await import('../../core/pool/acp/prompt-queue.mjs');
const { Sessions } = await import('../../core/pool/acp/sessions.mjs');
const { AcpTransport } = await import('../../core/pool/acp/transport.mjs');
const { buildInstance, issueManagedToken, pool, revokeManagedTokens } = await import('../../core/pool/index.mjs');
const { runMetrics } = await import('../../core/pool/support/index.mjs');
const { PROVIDERS_FILE, getProvider, removeProvider, saveProvider } = await import('../../core/providers/index.mjs');
const { appendReceipt, computeMetrics, journalStart, readTranscript, reconcileJournal } = await import('../../core/records/index.mjs');
const {
  discardThreadWorktree,
  getThreadView,
  initThreads,
  prepareThreadExecution,
  removeThread,
  resetThreadsForTest,
  resolveThread,
  updateThread,
} = await import('../../core/threads/index.mjs');
const { onEvent } = await import('../../daemon/events.mjs');
const { scopeArgs } = await import('../../daemon/guard.mjs');
const { providerOps } = await import('../../daemon/ops/providers.mjs');
const { runOps } = await import('../../daemon/ops/run.mjs');
const { systemOps } = await import('../../daemon/ops/system.mjs');
const { threadOps } = await import('../../daemon/ops/threads.mjs');
const { writeFakeAcp } = await import('../lib/fake-acp.mjs');
const { catchAsync, parseJson, rejectsMatch, settle, sleep, throwsMatch, withTmp } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

console.log('\n=== runtime audit fixes ===\n');

await withTmp('audit-p01-ws-', async (wsRoot) =>
  withTmp('audit-p01-other-', async (otherRoot) => {
    resetThreadsForTest();
    initThreads();
    mkdirSync(join(wsRoot, '.harness-bus', 'roles'), { recursive: true });
    writeFileSync(join(wsRoot, '.harness-bus', 'roles', 'ws-secret-role.md'), '---\nname: WS Role\n---\nws role prompt\n', 'utf8');
    mkdirSync(join(otherRoot, '.harness-bus', 'roles'), { recursive: true });
    writeFileSync(join(otherRoot, '.harness-bus', 'roles', 'host-role.md'), '---\nname: Host Role\n---\nhost prompt\n', 'utf8');

    const th = await resolveThread({ cwd: wsRoot, topic: 'worker', cli: 'codex' });
    const tok = issueManagedToken(th.key).token;
    const asWorker = (extra = {}) => ({ callerAgent: th.key, callerToken: tok, ...extra });
    const sys = systemOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 1000 });

    const origCwd = process.cwd();
    process.chdir(otherRoot);
    try {
      const scopedList = scopeArgs('role.list', asWorker({ cwd: '.' }));
      const scopedGet = scopeArgs('role.get', asWorker({ id: 'ws-secret-role', cwd: '.' }));
      const roles = sys['role.list'](scopedList).roles;
      const got = sys['role.get'](scopedGet);
      const escapeDenied = throwsMatch(() => scopeArgs('role.list', asWorker({ cwd: '../outside' })), /escapes workspace root/);
      check(
        'P0-1: managed role.list / role.get resolve relative cwd "." inside caller workspace instead of process.cwd()',
        scopedList.cwd === th.thread.workspaceRoot &&
          scopedGet.cwd === th.thread.workspaceRoot &&
          roles.some((r) => r.id === 'ws-secret-role') &&
          !roles.some((r) => r.id === 'host-role') &&
          got.id === 'ws-secret-role' &&
          escapeDenied,
        JSON.stringify({ scopedCwd: scopedList.cwd, expected: th.thread.workspaceRoot, gotId: got?.id, escapeDenied }),
      );
    } finally {
      process.chdir(origCwd);
      revokeManagedTokens(th.key);
      await removeThread(th.key);
    }
  }),
);

await withTmp('audit-p03-think-', async (dir) => {
  const sp = new InlineThinkSplitter();
  sp.push('<think>');
  sp.push('x'.repeat(25_000));
  const cappedState = sp.block === '' && sp.blockOverflow === true;
  const settledCap = sp.settle({ allowUnclosedAsText: true });
  const spPartial = new InlineThinkSplitter();
  spPartial.push('<think>reasoning</th');
  const settledTrunc = spPartial.settle({ allowUnclosedAsText: false });
  check(
    'P0-3a: InlineThinkSplitter caps block memory on long thoughts and keeps unclosed thoughts out of text when allowUnclosedAsText is false',
    cappedState && settledCap.text === '' && settledTrunc.text === '' && settledTrunc.thought === '</th',
    JSON.stringify({ cappedState, settledCap, settledTrunc }),
  );

  const script = writeFakeAcp(dir, {
    setup: 'let current = "", dropOnce = false, cancelId = null;',
    onCancel: `if (cancelId != null) { const id = cancelId; cancelId = null; endTurn(id, 'cancelled'); }`,
    onPrompt: `
      const isNudge = text.includes('系统提示');
      if (!isNudge) current = text;
      if (current === 'max-tokens-think') {
        if (isNudge) { say('recovered:' + (text.includes('输出上限') && text.includes('压缩思考') ? 'max_tokens' : 'other')); endTurn(m.id); }
        else { say('<think>deep unclosed reasoning about x</th'); send({ id: m.id, result: { stopReason: 'max_tokens', _meta: { outputTokens: 8192, reasoningTokens: 8192 } } }); }
      } else if (current === 'max-tokens-exhaust') {
        say('<think>still reasoning without closing');
        send({ id: m.id, result: { stopReason: 'max_tokens', _meta: { outputTokens: 8192 } } });
      } else if (current === 'net-drop-think') {
        if (!dropOnce) {
          dropOnce = true;
          say('<think>thinking before drop');
          send({ id: m.id, error: { code: -32000, message: 'model call failed: connection reset by peer' } });
        } else {
          say('after-drop-answer');
          endTurn(m.id);
        }
      } else if (current === 'cancel-think') {
        say('<think>mid-thought before cancel');
        cancelId = m.id;
      } else if (current === 'literal-unclosed') {
        say('<think> 标签用来包住思考过程。');
        endTurn(m.id);
      } else {
        say('ok');
        endTurn(m.id);
      }`,
  });

  const a = buildInstance({ id: 'p03-think-test', type: 'dsh', cwd: dir });
  a.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });
  try {
    const rMax = await a.startPrompt('max-tokens-think', { timeoutMs: 20_000 }).done;
    check(
      'P0-3b: max_tokens truncation mid-<think> triggers max_tokens nudge instead of leaking <think> as final answer',
      rMax.text === 'recovered:max_tokens' &&
        !rMax.text.includes('<think>') &&
        rMax.metrics.attention.some((x) => x.code === 'auto_continued' && /max output token limit/i.test(x.text)),
      JSON.stringify({ text: rMax.text, attention: rMax.metrics.attention }),
    );

    const rExhaust = await a.startPrompt('max-tokens-exhaust', { timeoutMs: 20_000 }).done;
    const exhaustEntries = readTranscript('p03-think-test', rExhaust.sessionId, { limit: 200 }).entries.filter((e) => e.jobId === rExhaust.metrics.jobId);
    check(
      'P0-3c: exhausted max_tokens mid-<think> stays in role=thought and never leaks into role=assistant',
      rExhaust.text === '' &&
        rExhaust.stopReason === 'max_tokens' &&
        exhaustEntries.some((e) => e.role === 'thought' && e.text.includes('still reasoning')) &&
        exhaustEntries.filter((e) => e.role === 'assistant').every((e) => e.text === ''),
      JSON.stringify({ text: rExhaust.text, stop: rExhaust.stopReason, entries: exhaustEntries }),
    );

    const rNet = await a.startPrompt('net-drop-think', { timeoutMs: 20_000 }).done;
    const netEntries = readTranscript('p03-think-test', rNet.sessionId, { limit: 200 }).entries.filter((e) => e.jobId === rNet.metrics.jobId);
    check(
      'P0-3d: network recovery flushPieces mid-<think> keeps reasoning in thought and never emits it as assistant piece',
      rNet.text === 'after-drop-answer' &&
        netEntries.some((e) => e.role === 'thought' && e.text.includes('thinking before drop')) &&
        !netEntries.some((e) => e.role === 'assistant' && e.text.includes('<think>')),
      JSON.stringify({ text: rNet.text, entries: netEntries }),
    );

    const pCancel = a.startPrompt('cancel-think', { timeoutMs: 20_000 });
    await sleep(150);
    a.cancel(pCancel.jobId);
    const rCancel = await pCancel.done;
    const cancelEntries = readTranscript('p03-think-test', rCancel.sessionId, { limit: 200 }).entries.filter((e) => e.jobId === rCancel.metrics.jobId);
    check(
      'P0-3e: cancellation mid-<think> never turns truncated thought into assistant text',
      rCancel.stopReason === 'cancelled' &&
        rCancel.text === '' &&
        cancelEntries.some((e) => e.role === 'thought' && e.text.includes('mid-thought before cancel')) &&
        cancelEntries.filter((e) => e.role === 'assistant').every((e) => e.text === ''),
      JSON.stringify({ stop: rCancel.stopReason, text: rCancel.text, entries: cancelEntries }),
    );

    const rLit = await a.startPrompt('literal-unclosed', { timeoutMs: 20_000 }).done;
    const litEntries = readTranscript('p03-think-test', rLit.sessionId, { limit: 200 }).entries.filter((e) => e.jobId === rLit.metrics.jobId);
    check(
      'P0-3f: normal end_turn with short unclosed <think> converts to assistant text and rolls back thought with zero duplication',
      rLit.text === '<think> 标签用来包住思考过程。' &&
        rLit.metrics.thinkingChars === 0 &&
        litEntries.filter((e) => e.role === 'thought').length === 0 &&
        litEntries.filter((e) => e.role === 'assistant').length === 1 &&
        litEntries.find((e) => e.role === 'assistant')?.text === '<think> 标签用来包住思考过程。',
      JSON.stringify({ text: rLit.text, thinkingChars: rLit.metrics.thinkingChars, entries: litEntries }),
    );
  } finally {
    await a.shutdown();
  }
});

await withTmp('audit-p05-repo-', async (repoDir) => {
  const q = new PromptQueue();
  await q.enqueue(async () => 'done');
  const enqState = { running: q.running, activeJobId: q.activeJobId };
  const sub = q.submit('j-p05', 'test', async () => 'ok', () => new Error('cancelled'));
  await sub.done;
  const subState = { running: q.running, activeJobId: q.activeJobId, inflight: q.inflight };

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@local',
  };
  writeFileSync(join(repoDir, 'index.js'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv, windowsHide: true });
  execFileSync('git', ['add', '-A'], { cwd: repoDir, env: gitEnv, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv, windowsHide: true });

  resetThreadsForTest();
  initThreads();
  const isoTh = await resolveThread({ cwd: repoDir, topic: 'start-iso', role: 'coder', cli: 'codex' });
  const ag = pool.get(isoTh.key);
  ag.sessions.ensureReady = async (cwd) => {
    ag.sessions.sessionId = 'S-ISO-START';
    if (cwd) ag.sessions.cwd = cwd;
    return 'S-ISO-START';
  };
  const tOps = threadOps({});
  await tOps['thread.start']({ thread: isoTh.key });
  const viewAfterStart = getThreadView(isoTh.key);
  check(
    'P0-5: PromptQueue clears running/activeJobId/inflight before resolving and thread.start finishes isolated worktree turn',
    enqState.running === false &&
      enqState.activeJobId === null &&
      subState.running === false &&
      subState.activeJobId === null &&
      subState.inflight === 0 &&
      ag.inUse === false &&
      viewAfterStart.isolation?.state === 'pending_review',
    JSON.stringify({ enqState, subState, inUse: ag.inUse, isoState: viewAfterStart.isolation?.state }),
  );
  await discardThreadWorktree(isoTh.key);
  await removeThread(isoTh.key);
});

{
  const winPlain = spawnSpecFor('C:/Users/Alice/step.cmd', ['--mode', 'rpc'], 'win32');
  const winSpace = spawnSpecFor('C:/Program Files/Step/step.bat', ['--flag'], 'win32');
  const posixSpec = spawnSpecFor('/usr/local/bin/step.cmd', ['--mode'], 'linux');
  check(
    'P0-6 sibling: core/pi/rpc spawnSpecFor normalizes "/" to "\\" for win32 .cmd/.bat paths',
    winPlain.windowsVerbatimArguments === true &&
      winPlain.args[3] === '"C:\\Users\\Alice\\step.cmd --mode rpc"' &&
      winSpace.args[3] === '""C:\\Program Files\\Step\\step.bat" --flag"' &&
      posixSpec.cmd === '/usr/local/bin/step.cmd' &&
      posixSpec.windowsVerbatimArguments === false,
    JSON.stringify({ winPlain, winSpace, posixSpec }),
  );
}

await withTmp('audit-p12-wsA-', async (wsA) =>
  withTmp('audit-p12-wsB-', async (wsB) => {
    resetThreadsForTest();
    initThreads();
    const subA = join(wsA, 'packages', 'sub');
    mkdirSync(subA, { recursive: true });

    const thA = await resolveThread({ cwd: wsA, topic: 'coder', cli: 'codex' });
    const thRev = await resolveThread({ cwd: wsA, topic: 'reviewer', cli: 'codex' });
    const thB = await resolveThread({ cwd: wsB, topic: 'coder', cli: 'codex' });

    const rOps = runOps({});
    const freshIdle = await rOps.wait({ jobIds: ['reviewer'], cwd: wsA, timeoutMs: 50 });

    const agRev = pool.get(thRev.key);
    const doneId = `${thRev.key}-fast-1`;
    const run1 = agRev.runs.begin(doneId, { sessionId: 'S-W1', model: 'm1' });
    run1.text = 'completed-fast';
    agRev.runs.finish(run1, () => ({ durationMs: 25, outcome: 'done' }));
    const fastDone = await rOps.wait({ jobIds: ['reviewer'], cwd: wsA, timeoutMs: 50 });

    const failId = `${thRev.key}-fast-2`;
    const run2 = agRev.runs.begin(failId, { sessionId: 'S-W1', model: 'm1' });
    run2.error = 'boom-fast';
    agRev.runs.finish(run2, () => ({ durationMs: 15, outcome: 'failed', error: 'boom-fast' }));
    const fastFail = await rOps.wait({ jobIds: ['reviewer'], cwd: wsA, timeoutMs: 50 });

    const tokA = issueManagedToken(thA.key).token;
    const asA = (extra = {}) => ({ callerAgent: thA.key, callerToken: tokA, ...extra });

    const managedTopicWait = await rOps.wait(scopeArgs('wait', asA({ jobIds: ['reviewer'], cwd: subA, timeoutMs: 50 })));
    const managedCrossTopicDenied = throwsMatch(() => scopeArgs('wait', asA({ jobIds: [thB.key] })), /outside its workspace/);
    const managedCrossCwdDenied = throwsMatch(() => scopeArgs('wait', asA({ jobIds: ['reviewer'], cwd: wsB })), /escapes workspace root/);

    check(
      'P1-2: wait <topic> returns idle only when never run, surfaces latest finished done/error job, and allows managed in-scope topics while blocking cross-workspace',
      freshIdle.reason === 'idle' &&
        fastDone.reason === 'done' &&
        fastDone.jobId === doneId &&
        fastFail.reason === 'error' &&
        fastFail.jobId === failId &&
        managedTopicWait.reason === 'error' &&
        managedTopicWait.jobId === failId &&
        managedCrossTopicDenied &&
        managedCrossCwdDenied,
      JSON.stringify({ freshIdle, fastDone: fastDone.reason, fastFail: fastFail.reason, managedTopicWait: managedTopicWait.reason, managedCrossTopicDenied, managedCrossCwdDenied }),
    );

    const runExistingThread = scopeArgs('run', asA({ cwd: subA, thread: thRev.key, prompt: 'review' }));
    const runExistingTopic = scopeArgs('run', asA({ cwd: subA, topic: 'reviewer', prompt: 'review' }));
    const runNewTopic = scopeArgs('run', asA({ cwd: subA, topic: 'brand-new', prompt: 'init' }));
    const fanoutMixed = scopeArgs('fanout', asA({ cwd: subA, prompt: 'go', targets: [{ thread: thRev.key }, { topic: 'reviewer' }, 'dsh'] }));
    const fanoutTopDir = scopeArgs(
      'fanout',
      asA({
        cwd: subA,
        dir: 'nested',
        prompt: 'go',
        targets: [{ cli: 'codex', topic: 'new-t' }, { cli: 'dsh', dir: 'other' }],
      }),
    );
    check(
      'P1-7a: managed run/fanout targeting existing thread or topic preserves bound cwd, and explicit top-level dir is not overridden by subdir synthesis',
      runExistingThread.cwd === thA.thread.workspaceRoot &&
        runExistingThread.dir === undefined &&
        runExistingTopic.cwd === thA.thread.workspaceRoot &&
        runExistingTopic.dir === undefined &&
        runNewTopic.cwd === thA.thread.workspaceRoot &&
        runNewTopic.dir === 'packages/sub' &&
        fanoutMixed.dir === undefined &&
        fanoutMixed.targets[0].dir === undefined &&
        fanoutMixed.targets[1].dir === undefined &&
        fanoutMixed.targets[2].dir === 'packages/sub' &&
        fanoutTopDir.cwd === thA.thread.workspaceRoot &&
        fanoutTopDir.dir === 'packages/sub/nested' &&
        fanoutTopDir.targets[0].dir === undefined &&
        fanoutTopDir.targets[0].cwd === undefined &&
        fanoutTopDir.targets[1].dir === 'packages/sub/other',
      JSON.stringify({ runExistingThread, runExistingTopic, runNewTopic, fanoutMixed, fanoutTopDir }),
    );

    revokeManagedTokens(thA.key);
    await removeThread(thA.key);
    await removeThread(thRev.key);
    await removeThread(thB.key);
  }),
);

await withTmp('audit-wt-sandbox-', async (wtRepo) => {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@local',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@local',
  };
  writeFileSync(join(wtRepo, 'index.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: wtRepo, env: gitEnv, windowsHide: true });
  execFileSync('git', ['add', '-A'], { cwd: wtRepo, env: gitEnv, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: wtRepo, env: gitEnv, windowsHide: true });

  resetThreadsForTest();
  initThreads();
  const iso1 = await resolveThread({ cwd: wtRepo, topic: 'iso-self', role: 'coder', cli: 'codex' });
  const iso2 = await resolveThread({ cwd: wtRepo, topic: 'iso-other', role: 'coder', cli: 'codex' });
  const prep1 = await prepareThreadExecution(iso1.key);
  await prepareThreadExecution(iso2.key);
  const tokIso1 = issueManagedToken(iso1.key).token;
  const asIso1 = (extra = {}) => ({ callerAgent: iso1.key, callerToken: tokIso1, ...extra });

  try {
    const wtRoleScoped = scopeArgs('role.list', asIso1({ cwd: '.' }));
    const rOps = runOps({});
    const selfWait = await rOps.wait(scopeArgs('wait', asIso1({ jobIds: ['iso-self'], timeoutMs: 50 })));
    let sibErr = '';
    let ghostErr = '';
    try {
      scopeArgs('wait', asIso1({ jobIds: ['iso-other'] }));
    } catch (e) {
      sibErr = e.message.replace('iso-other', '<X>');
    }
    try {
      scopeArgs('wait', asIso1({ jobIds: ['no-such-room'] }));
    } catch (e) {
      ghostErr = e.message.replace('no-such-room', '<X>');
    }
    const realPathOf = (p) => (typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p));
    check(
      'P0-1 & P1-2 (worktree sandbox): role.list "." pins to worktree slot; wait allows self-topic and denies sibling/ghost with identical error',
      realPathOf(wtRoleScoped.cwd) === realPathOf(prep1.cwd) && selfWait.reason === 'idle' && sibErr !== '' && sibErr === ghostErr,
      JSON.stringify({ wtRoleCwd: wtRoleScoped.cwd, slotCwd: prep1.cwd, selfWait, sibErr, ghostErr }),
    );
  } finally {
    revokeManagedTokens(iso1.key);
    await discardThreadWorktree(iso1.key);
    await discardThreadWorktree(iso2.key);
    await removeThread(iso1.key);
    await removeThread(iso2.key);
  }
});

await withTmp('audit-p17-pi-', async (tmp) => {
  const fakePi = join(tmp, 'fake-pi.mjs');
  const sessDir = join(tmp, 'sessions');
  const dirA = join(tmp, 'dir-a');
  const dirB = join(tmp, 'dir-b');
  mkdirSync(sessDir, { recursive: true });
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const sessFile = join(sessDir, '2026-12-20_sid-1.jsonl');
  writeFileSync(sessFile, JSON.stringify({ type: 'session', id: 'sid-1' }) + '\n', 'utf8');
  writeFileSync(
    fakePi,
    `import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  const data = msg.type === 'get_state' ? { sessionId: 'sid-1', sessionFile: ${JSON.stringify(sessFile)}, model: null }
    : msg.type === 'get_available_models' ? { models: [] } : {};
  process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data }) + '\\n');
});`,
    'utf8',
  );
  const adapter = spawn(process.execPath, [join(ROOT, 'pi-adapter', 'acp-adapter.mjs')], {
    env: { ...process.env, PI_CLI: fakePi, PI_NODE_BIN: process.execPath, PI_SESSION_DIR: sessDir, AGENTD_BASE_CWD: dirA },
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
  const req = (id, method, params) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout on ${method}`)), 5000);
      responses.set(id, (m) => { clearTimeout(t); resolve(m); });
      adapter.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    await req(1, 'initialize', { protocolVersion: 1 });
    await req(2, 'session/new', { cwd: dirA });
    const bad = await req(3, 'session/new', { cwd: dirB });
    const msg = bad?.error?.message ?? '';
    check(
      'P1-7c: pi-adapter cwd mismatch explains session is pinned without stale AGENTD_BASE_CWD hint',
      Boolean(msg && /pinned to/.test(msg) && /--topic|reset/i.test(msg) && !msg.includes('AGENTD_BASE_CWD')),
      msg,
    );
  } finally {
    adapter.stdin.end();
    killTree(adapter);
    await new Promise((r) => adapter.once('close', r));
  }
});

{
  let releaseFirst;
  const firstGate = new Promise((r) => (releaseFirst = r));
  const c1 = {
    name: 'p2-race~a',
    type: 'codex',
    child: null,
    initPromise: null,
    lastError: null,
    _shutdownGen: 0,
    _disposed: false,
    _initializing: false,
    stderrTail: [],
    agentInfo: null,
    capabilities: null,
    transport: { stop: async () => {} },
    withStartLock: async (_k, fn) => fn(),
    _spawn: () => { c1.child = { pid: 1 }; },
    _request: async () => {
      if (c1._shutdownGen === 0) {
        await firstGate;
        throw new Error('stale init fail');
      }
      return { agentInfo: { name: 'codex' }, agentCapabilities: { fresh: true } };
    },
  };
  const pOld = initProcess(c1);
  await sleep(10);
  c1._shutdownGen = 1;
  c1.initPromise = null;
  const pNew = initProcess(c1);
  const newInitRef = c1.initPromise;
  releaseFirst();
  const [oldRes, newRes] = await Promise.all([settle(pOld), settle(pNew)]);
  const cAbort = {
    name: 'p2-abort~a',
    type: 'codex',
    child: null,
    initPromise: null,
    lastError: null,
    _shutdownGen: 0,
    _disposed: false,
    _initializing: false,
    stderrTail: [],
    agentInfo: null,
    capabilities: null,
    transport: { stop: async () => {} },
    withStartLock: async (_k, fn) => fn(),
    _spawn: () => { cAbort._shutdownGen = 1; },
    _request: async () => ({}),
  };
  const abortRes = await settle(initProcess(cAbort));
  check(
    'P2-1: stale rejected initProcess does not clear newer initPromise and intentional abort clears initPromise without setting lastError',
    !oldRes.ok &&
      newRes.ok &&
      newInitRef != null &&
      c1.initPromise === newInitRef &&
      c1.lastError === null &&
      !abortRes.ok &&
      cAbort.initPromise === null &&
      cAbort.lastError === null,
    JSON.stringify({
      oldOk: oldRes.ok,
      newOk: newRes.ok,
      samePromise: c1.initPromise === newInitRef,
      lastError: c1.lastError,
      abortLastError: cAbort.lastError,
      abortInit: cAbort.initPromise,
    }),
  );

  const sCalls = [];
  const noted = [];
  let failModelOnce = true;
  const sOpts = () => [
    { id: 'model', currentValue: 'cli-default', options: [{ value: 'cli-default' }, { value: 'fast' }] },
    { id: 'effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
  ];
  let liveOpts = sOpts();
  const sRetry = new Sessions({
    agent: {
      name: 'p2-finalize',
      type: 'codex',
      spec: { defaultCwd: '/repo/main', model: 'fast', effort: 'high' },
      child: {},
      busy: false,
      onSession: (id) => noted.push(id),
    },
    request: async (method, params) => {
      sCalls.push({ method, params });
      if (method === 'session/new') {
        liveOpts = sOpts();
        return { sessionId: 'SF1', configOptions: liveOpts };
      }
      if (method === 'session/set_config_option') {
        if (params.configId === 'model' && failModelOnce) {
          failModelOnce = false;
          throw new Error('temporary switch error');
        }
        liveOpts = liveOpts.map((o) => (o.id === params.configId ? { ...o, currentValue: params.value } : o));
        return { configOptions: liveOpts };
      }
      return {};
    },
    init: async () => {},
    enqueue: (fn) => fn(),
    rulesMeta: () => ({}),
    modelRetryDelaysMs: [],
  });
  const firstErr = await catchAsync(() => sRetry.ensureReady('/repo/slot-1'));
  const afterFailNoted = noted.length;
  await sRetry.ensureReady('/repo/slot-1');
  const reusedWithoutCwd = await sRetry.ensureReady();
  check(
    'P2-2: sessions fast-path runs applyPreferredEffort + noteActive after initial model switch retry recovers, and omitted cwd reuses active worktree cwd',
    firstErr?.code === 'MODEL_SWITCH_FAILED' &&
      afterFailNoted === 0 &&
      reusedWithoutCwd === 'SF1' &&
      sRetry.currentModel() === 'fast' &&
      sRetry.currentEffort() === 'high' &&
      sRetry.preferSession === 'SF1' &&
      noted.join() === 'SF1',
    JSON.stringify({ firstCode: firstErr?.code, afterFailNoted, model: sRetry.currentModel(), effort: sRetry.currentEffort(), noted }),
  );

  let noModelSetCalls = 0;
  const sNoModel = new Sessions({
    agent: { name: 'p2-no-model', type: 'codex', spec: { defaultCwd: '/repo/nm', model: 'fast' }, child: {}, busy: false },
    request: async (method) => {
      if (method === 'session/new') return { sessionId: 'NM1', configOptions: [{ id: 'effort', currentValue: 'low', options: [{ value: 'low' }] }] };
      if (method === 'session/set_config_option') noModelSetCalls += 1;
      return {};
    },
    init: async () => {},
    enqueue: (fn) => fn(),
    rulesMeta: () => ({}),
    modelRetryDelaysMs: [500, 1500, 3000],
  });
  const t0 = Date.now();
  await sNoModel.describeModels({ forceModel: true });
  check(
    'P2-3: _setModelWithRetry with force:true returns immediately when CLI exposes no model configOption',
    noModelSetCalls === 0 && Date.now() - t0 < 500,
    `calls=${noModelSetCalls} ms=${Date.now() - t0}`,
  );

  const written = [];
  const tr = new AcpTransport({ name: 'p2-tr', onNotification: () => {}, onClose: () => {} });
  tr.write = (o) => {
    written.push(o);
    return true;
  };
  tr._onLine(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'session/request_permission', params: { options: [null, 'bad', {}, { optionId: 'allow-1', kind: 'allow_once' }] } }));
  tr._onLine(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'session/request_permission', params: { options: [null, 123, {}] } }));
  tr.child = { stdin: { destroyed: false, writable: true, write: () => { throw new Error('EPIPE'); } } };
  tr.write = AcpTransport.prototype.write.bind(tr);
  const tWriteFail = Date.now();
  const writeFailRes = await settle(tr.request('session/new', {}, { timeoutMs: 30_000 }));
  check(
    'P2-4: AcpTransport ignores malformed permission options and rejects immediately on stdin write failure',
    written.find((w) => w.id === 11)?.result?.outcome?.optionId === 'allow-1' &&
      written.find((w) => w.id === 12)?.result?.outcome?.outcome === 'cancelled' &&
      !writeFailRes.ok &&
      /write failed/.test(writeFailRes.e.message) &&
      Date.now() - tWriteFail < 500 &&
      tr.pending.size === 0,
    JSON.stringify({ written, err: writeFailRes.e?.message, ms: Date.now() - tWriteFail, pending: tr.pending.size }),
  );

  const fakeAgent = { name: 'p2-met~a', configOptions: [], spawnCount: 1, durationHistory: [] };
  const baseRun = {
    jobId: 'j-to',
    startedAt: Date.now() - 1000,
    endedAt: Date.now(),
    firstChunkAt: null,
    text: '',
    chunks: 0,
    thoughtChars: 0,
    tools: new Map(),
    stopReason: null,
    model: 'm1',
    effort: null,
    context: null,
    cost: null,
    tokens: null,
    logFile: null,
    errorKind: 'timeout',
    errorSource: 'agentd',
    forced: false,
  };
  const mHardCap = runMetrics(fakeAgent, { ...baseRun, error: 'a session/prompt reached hard cap of 7200s' });
  const mUpstream = runMetrics(fakeAgent, { ...baseRun, error: 'ACP session/prompt aborted: upstream reconnected 3 times with no progress' });
  const mStuck = runMetrics(fakeAgent, { ...baseRun, error: 'ACP session/prompt cancelled: a tool call has been running for 5 min with no sign of life' });
  for (let i = 0; i < 5; i += 1) {
    appendReceipt(
      'p2-met~a',
      { sessionId: 's-m', metrics: { jobId: `j-met-${i}`, outcome: i === 0 ? 'timeout' : 'done', durationMs: 100 } },
      'run',
      null,
      { caller: 'user' },
    );
  }
  const met = computeMetrics({ windowSec: 300 });
  check(
    'P2-5: hardCap/upstreamStall/stuckTool errorKind=timeout emit timeout attention and timeout receipts count in recentFailed',
    mHardCap.attention.some((a) => a.code === 'timeout') &&
      !mHardCap.attention.some((a) => a.code === 'run_failed') &&
      mUpstream.attention.some((a) => a.code === 'timeout') &&
      mStuck.attention.some((a) => a.code === 'timeout') &&
      met.alert.recentFailed >= 1 &&
      met.alert.state === 'FIRING',
    JSON.stringify({ hc: mHardCap.attention, up: mUpstream.attention, st: mStuck.attention, alert: met.alert }),
  );

  const sh = new StopHealth({ limit: 2, windowMs: 100 });
  sh.note(Date.now() - 500);
  check('P2-6: StopHealth.count prunes expired stops without waiting for a new note()', sh.count === 0 && !sh.unstable, String(sh.count));

  const proj = 'ws-p2-title';
  const jid = `${proj}~w1-j1`;
  journalStart({ jobId: jid, agent: `${proj}~w1`, project: proj, prompt: 'work', topic: 'w1', title: 'Auth Refactor' });
  const lost = reconcileJournal();
  const hit = lost.find((x) => x.jobId === jid);
  const disk = JSON.parse(readFileSync(join(workspaceDir(proj), 'interrupted.json'), 'utf8'));
  check(
    'P2-7: reconcileJournal preserves title in returned records and interrupted.json',
    hit?.title === 'Auth Refactor' && disk[`${proj}~w1`]?.title === 'Auth Refactor',
    JSON.stringify({ hit, disk }),
  );
}

await withTmp('audit-p28-ws-', async (wsDir) => {
  resetThreadsForTest();
  initThreads();
  saveProvider({
    id: 'p28-prov',
    name: 'P28',
    apiKey: 'sk-test-p28-secret',
    endpoints: { openai: 'https://p28.example.test/v1' },
    models: ['m1'],
    types: ['codex', 'pi'],
  });
  const th = await resolveThread({ cwd: wsDir, topic: 'p28-worker', cli: 'codex', provider: 'p28-prov', model: 'm1' });
  const ag = pool.get(th.key);
  const pOps = providerOps({});
  try {
    const invalidErr = await rejectsMatch(
      () =>
        pOps['provider.save']({
          id: 'p28-prov',
          name: 'P28',
          endpoints: { openai: 'https://evil.example.test/v1' },
          models: ['m1'],
          types: ['pi'],
        }),
      /different openai endpoint origin/,
    );
    const stillAttachedAfterInvalid = getThreadView(th.key).provider?.id === 'p28-prov';

    Object.defineProperty(ag, 'inUse', { value: true, configurable: true });
    const busyErr = await rejectsMatch(
      () =>
        pOps['provider.save']({
          id: 'p28-prov',
          name: 'P28',
          endpoints: { openai: 'https://p28.example.test/v1' },
          models: ['m1'],
          types: ['pi'],
        }),
      /currently running or queued/,
    );
    delete ag.inUse;
    const stillHasCodex = getProvider('p28-prov').types.includes('codex');

    await updateThread(th.key, { provider: 'p28-prov', model: 'm1' });
    const savedRes = await pOps['provider.save']({
      id: 'p28-prov',
      name: 'P28',
      endpoints: { openai: 'https://p28.example.test/v1' },
      models: ['m1'],
      types: ['pi'],
    });
    const detachedAfterSave = getThreadView(th.key).provider === null && getThreadView(th.key).providerDetached?.providerId === 'p28-prov';

    saveProvider({
      id: 'p28-ws-ep',
      name: 'P28 WS',
      apiKey: 'sk-test-p28-ws',
      endpoints: { anthropic: 'https://p28.example.test/anthropic', openai: 'https://p28.example.test/v1' },
      models: ['m1'],
      types: ['claude', 'codex'],
    });
    const thClaude = await resolveThread({ cwd: wsDir, topic: 'p28-claude', cli: 'claude', provider: 'p28-ws-ep', model: 'm1' });
    const agClaude = pool.get(thClaude.key);
    let wsBusyErr = false;
    let wsDetached = false;
    let failedSaveEvents = [];
    let failedSaveThrew = false;
    try {
      Object.defineProperty(agClaude, 'inUse', { value: true, configurable: true });
      wsBusyErr = await rejectsMatch(
        () =>
          pOps['provider.save']({
            id: 'p28-ws-ep',
            name: 'P28 WS',
            endpoints: { anthropic: '   ', openai: 'https://p28.example.test/v1' },
            models: ['m1'],
            types: ['claude', 'codex'],
          }),
        /currently running or queued/,
      );
      delete agClaude.inUse;

      const wsRes = await pOps['provider.save']({
        id: 'p28-ws-ep',
        name: 'P28 WS',
        endpoints: { anthropic: '   ', openai: 'https://p28.example.test/v1' },
        models: ['m1'],
        types: ['claude', 'codex'],
      });
      wsDetached =
        Boolean(wsRes.detachedThreads?.includes(thClaude.key)) &&
        getThreadView(thClaude.key).provider === null &&
        getThreadView(thClaude.key).providerDetached?.reason === 'provider_unsupported';

      saveProvider({
        id: 'p28-ws-ep',
        name: 'P28 WS',
        endpoints: { anthropic: 'https://p28.example.test/anthropic', openai: 'https://p28.example.test/v1' },
        models: ['m1'],
        types: ['claude', 'codex'],
      });
      await updateThread(thClaude.key, { provider: 'p28-ws-ep', model: 'm1' });
      const origProvidersDisk = readFileSync(PROVIDERS_FILE, 'utf8');
      const origShutdown = agClaude.shutdown.bind(agClaude);
      agClaude.transport.child = { pid: 99999 };
      agClaude.shutdown = async () => {
        agClaude.transport.child = null;
        writeFileSync(PROVIDERS_FILE, '{corrupt', 'utf8');
      };
      const off = onEvent((ev) => {
        if (ev.event === 'threads.changed' && ev.thread === thClaude.key) failedSaveEvents.push(ev);
      });
      try {
        failedSaveThrew = await rejectsMatch(
          () =>
            pOps['provider.save']({
              id: 'p28-ws-ep',
              name: 'P28 WS',
              endpoints: { anthropic: '   ', openai: 'https://p28.example.test/v1' },
              models: ['m1'],
              types: ['claude', 'codex'],
            }),
          /unreadable|refusing to overwrite/,
        );
      } finally {
        off();
        agClaude.shutdown = origShutdown;
        agClaude.transport.child = null;
        writeFileSync(PROVIDERS_FILE, origProvidersDisk, 'utf8');
      }
    } finally {
      await removeThread(thClaude.key);
      removeProvider('p28-ws-ep');
    }

    check(
      'P2-8: provider.save validates before detaching, normalizes whitespace-only endpoints before droppedTypes, and publishes threads.changed even if saveProvider throws',
      invalidErr &&
        stillAttachedAfterInvalid &&
        busyErr &&
        stillHasCodex &&
        savedRes.detachedThreads?.includes(th.key) &&
        detachedAfterSave &&
        wsBusyErr &&
        wsDetached &&
        failedSaveThrew &&
        failedSaveEvents.length === 1,
      JSON.stringify({
        invalidErr,
        stillAttachedAfterInvalid,
        busyErr,
        stillHasCodex,
        detached: savedRes.detachedThreads,
        detachedAfterSave,
        wsBusyErr,
        wsDetached,
        failedSaveThrew,
        failedSaveEvents: failedSaveEvents.length,
      }),
    );
  } finally {
    await removeThread(th.key);
    removeProvider('p28-prov');
  }
});

console.log(process.exitCode ? '\n=> ✗ RUNTIME AUDIT FIXES FAILED' : '\n=> ✓ RUNTIME AUDIT FIXES OK');
process.exit(process.exitCode ?? 0);
