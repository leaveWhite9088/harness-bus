import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PromptQueue } from '../../core/pool/acp/prompt-queue.mjs';
import { RunLog } from '../../core/pool/acp/runs.mjs';
import { RunTracker, summarizeOpenTools } from '../../core/pool/acp/run-tracker.mjs';
import { buildInstance, issueManagedToken, lookupJobOwner, pool } from '../../core/pool/index.mjs';
import {
  canonicalDir,
  getThreadView,
  prepareThreadExecution,
  resetThreadsForTest,
  resolveThread,
} from '../../core/threads/index.mjs';
import { scopeArgs } from '../../daemon/guard.mjs';
import { runOps } from '../../daemon/ops/run.mjs';
import { threadOps } from '../../daemon/ops/threads.mjs';
import { formatAuthReport, formatDeviceLoginAttempt } from '../../cli/auth.mjs';
import { formatLocalTime } from '../../cli/format.mjs';
import { rejectsMatch, throwsMatch } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== slim boundaries & hardening regressions ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-slim-test-'));

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@local',
    },
  }).trim();
}

try {
  // 1. Guard hardening: monorepo subpackage isolation, bare pool key refusal, sandbox wait/topic/oracle closure
  resetThreadsForTest();
  const mono = join(tmp, 'mono');
  const subApp = join(mono, 'packages', 'subapp');
  mkdirSync(subApp, { recursive: true });
  git(mono, 'init', '-b', 'main');
  writeFileSync(join(mono, 'README.md'), '# mono\n', 'utf8');
  writeFileSync(join(subApp, 'index.js'), 'export const s = 1;\n', 'utf8');
  git(mono, 'add', '.');
  git(mono, 'commit', '-m', 'init');

  const rootTh = await resolveThread({ cwd: mono, topic: 'root-agent', cli: 'codex', isolate: false });
  const subTh = await resolveThread({ cwd: subApp, topic: 'secret-sub', cli: 'codex', isolate: false });
  const barePoolAgent = buildInstance({ id: 'bare-pool-only', type: 'codex', cwd: mono });
  pool.set('bare-pool-only', barePoolAgent);

  const rootTok = issueManagedToken(rootTh.key).token;
  const asRoot = (extra = {}) => ({ callerAgent: rootTh.key, callerToken: rootTok, ...extra });
  const tOps = threadOps({});
  const rOps = runOps({});

  const subTargetGetBlocked = throwsMatch(
    () => scopeArgs('thread.get', asRoot({ cwd: subApp, thread: 'secret-sub' })),
    /outside its workspace/,
  );
  const subKeyGetBlocked = throwsMatch(
    () => scopeArgs('thread.get', asRoot({ thread: subTh.key })),
    /outside its workspace/,
  );
  const subTargetTailBlocked = throwsMatch(
    () => scopeArgs('tail', asRoot({ cwd: subApp, target: 'secret-sub' })),
    /outside its workspace/,
  );
  const subTopicGetScoped = scopeArgs('thread.get', asRoot({ cwd: subApp, topic: 'secret-sub' }));
  const subTopicMissInRoot = throwsMatch(
    () => tOps['thread.get'](subTopicGetScoped),
    /unknown thread "secret-sub"/,
  );
  const barePoolBlocked = throwsMatch(
    () => scopeArgs('tail', asRoot({ target: 'bare-pool-only' })),
    /outside its workspace/,
  );
  const dualTargetForeignJobBlocked = throwsMatch(
    () => scopeArgs('tail', asRoot({ target: rootTh.key, jobId: `${subTh.key}-x1-aaaa` })),
    /outside its workspace/,
  );
  check(
    'Guard-1: monorepo parent managed agent cannot reach separately registered subpackage thread, bare pool key, or mixed target+foreign jobId',
    subTargetGetBlocked &&
      subKeyGetBlocked &&
      subTargetTailBlocked &&
      subTopicGetScoped.cwd === rootTh.thread.workspaceRoot &&
      subTopicMissInRoot &&
      barePoolBlocked &&
      dualTargetForeignJobBlocked,
    JSON.stringify({ subTargetGetBlocked, subTargetTailBlocked, subTopicMissInRoot, barePoolBlocked, dualTargetForeignJobBlocked }),
  );

  // Sandbox isolation: wait({}) scoped to self, run/fanout sibling topic blocked, zero short-name oracle
  const iso1 = await resolveThread({ cwd: mono, topic: 'iso-a', role: 'coder', cli: 'codex' });
  const iso2 = await resolveThread({ cwd: mono, topic: 'iso-b', role: 'coder', cli: 'codex' });
  const prep1 = await prepareThreadExecution(iso1.key);
  await prepareThreadExecution(iso2.key);
  const tokIso1 = issueManagedToken(iso1.key).token;
  const asIso1 = (extra = {}) => ({ callerAgent: iso1.key, callerToken: tokIso1, ...extra });

  const agIso2 = pool.get(iso2.key);
  Object.defineProperty(agIso2, 'run', { value: { jobId: `${iso2.key}-sib-1`, startedAt: Date.now() }, configurable: true });
  const sandboxWait = await rOps.wait(scopeArgs('wait', asIso1({ timeoutMs: 200, stallWarnMs: 0 })));
  delete agIso2.run;

  const sibRunBlocked = throwsMatch(
    () => scopeArgs('run', asIso1({ cwd: prep1.cwd, topic: 'iso-b', prompt: 'hijack' })),
    /cannot access sibling room topic/,
  );
  const sibFanoutBlocked = throwsMatch(
    () => scopeArgs('fanout', asIso1({ cwd: prep1.cwd, prompt: 'hijack', targets: [{ cli: 'codex', topic: 'iso-b' }] })),
    /cannot access sibling room topic/,
  );
  let errExisting = '';
  let errGhost = '';
  try {
    scopeArgs('tail', asIso1({ target: 'iso-b' }));
  } catch (e) {
    errExisting = e.message.replace('iso-b', '<X>');
  }
  try {
    scopeArgs('tail', asIso1({ target: 'no-such-room' }));
  } catch (e) {
    errGhost = e.message.replace('no-such-room', '<X>');
  }
  check(
    'Guard-2: isolated sandbox scopes wait() to self, blocks sibling topic in run/fanout, and leaks zero short-name existence oracle',
    sandboxWait.reason === 'empty' && sibRunBlocked && sibFanoutBlocked && errExisting !== '' && errExisting === errGhost,
    JSON.stringify({ sandboxWait, sibRunBlocked, sibFanoutBlocked, errExisting, errGhost }),
  );

  // 2. PromptQueue startup-window cancel, post-completion cancel race, and clearQueue recentJobs indexing
  const pq = new PromptQueue();
  let releaseFirst;
  const makeCancelErr = () => Object.assign(new Error('cancelled'), { kind: 'cancelled', neverStarted: true });
  const first = pq.submit(
    'j-first',
    'first',
    () =>
      new Promise((res) => {
        releaseFirst = res;
      }),
    makeCancelErr,
  );
  const second = pq.submit('j-second', 'second', () => Promise.resolve('second'), makeCancelErr);
  await new Promise((r) => setTimeout(r, 10));
  const activeBeforeRelease = pq.activeJobId === 'j-first';
  let activeInThen = 'unset';
  const checkAfterRelease = first.done.then(() => {
    activeInThen = pq.activeJobId;
  });
  releaseFirst('ok');
  await checkAfterRelease;
  await second.done;

  const agQ = pool.get(rootTh.key);
  let releaseHold;
  const holdSub = agQ.line.submit(
    `${rootTh.key}-start-0001`,
    'startup',
    () => new Promise((res) => (releaseHold = res)),
    makeCancelErr,
  );
  const dropSub = agQ.line.submit(
    `${rootTh.key}-drop-0002`,
    'queued',
    () => Promise.resolve('dropped'),
    makeCancelErr,
  );
  dropSub.done.catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  const startupCancel = agQ.cancel(`${rootTh.key}-start-0001`);
  const cleared = agQ.clearQueue();
  releaseHold('done');
  await holdSub.done;
  const droppedLookup = lookupJobOwner(`${rootTh.key}-drop-0002`);
  check(
    'Queue-1: PromptQueue clears activeJobId before resolving, cancels startup-window job, and clearQueue indexes dropped jobs',
    activeBeforeRelease &&
      activeInThen === null &&
      startupCancel.cancelled === true &&
      startupCancel.startup === true &&
      cleared.cleared === 1 &&
      droppedLookup?.state === 'finished' &&
      droppedLookup?.outcome === 'cancelled',
    JSON.stringify({ activeBeforeRelease, activeInThen, startupCancel, cleared, droppedState: droppedLookup?.state, droppedOutcome: droppedLookup?.outcome }),
  );

  // 3. Unified lazy thread.new: warm direct subdir keeps dir, pool-only resets cleanly, worktree view.cwd stays project root while agent.cwd stays slotPath
  const subDirect = await resolveThread({ cwd: mono, dir: 'packages/subapp', topic: 'warm-sub', cli: 'codex', isolate: false });
  const agSubDirect = pool.get(subDirect.key);
  let stoppedWarm = false;
  agSubDirect.transport.child = { pid: 99 };
  agSubDirect.shutdown = async () => {
    stoppedWarm = true;
    agSubDirect.transport.child = null;
  };
  agSubDirect.sessionId = 'S-WARM';
  const subReset = await tOps['thread.new']({ thread: subDirect.key });

  barePoolAgent.sessionId = 'S-BARE';
  const bareReset = await tOps['thread.new']({ thread: 'bare-pool-only' });

  const isoViewBefore = getThreadView(iso1.key);
  const isoReset = await tOps['thread.new']({ thread: iso1.key });
  const isoAgent = pool.get(iso1.key);
  const isoViewAfter = getThreadView(iso1.key);
  const monoCanon = canonicalDir(mono);
  check(
    'Reset-1: thread.new unifies warm direct subdir, pool-only, and worktree resets while view.cwd always reports true project directory',
    stoppedWarm &&
      subReset.sessionId === null &&
      subReset.cwd === resolve(monoCanon, 'packages/subapp') &&
      agSubDirect.cwd === resolve(monoCanon, 'packages/subapp') &&
      bareReset.sessionId === null &&
      barePoolAgent.sessionId === null &&
      isoViewBefore.cwd === monoCanon &&
      isoViewAfter.cwd === monoCanon &&
      isoReset.cwd === monoCanon &&
      isoAgent.cwd === isoViewAfter.isolation.slotPath,
    JSON.stringify({
      stoppedWarm,
      subReset,
      bareReset,
      isoViewBeforeCwd: isoViewBefore.cwd,
      isoViewAfterCwd: isoViewAfter.cwd,
      isoAgentCwd: isoAgent.cwd,
      slotPath: isoViewAfter.isolation.slotPath,
    }),
  );

  // 4. Driver capability isolation + historical runMetrics preservation across later model/effort updates
  const stdLog = new RunLog({ name: 'ws~std', ephemeral: true, probe: true });
  const stdRun = stdLog.begin('job-std-1', { sessionId: 'S-STD', model: 'gpt-5', effort: 'high' });
  const stdTracker = new RunTracker({ name: 'ws~std', getRun: () => stdRun, implicitToolCompletion: false });
  stdTracker.begin();
  stdTracker.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Bash', status: 'in_progress' });
  stdTracker.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'waiting for bash...' } });
  const snapWithOpen = stdLog.tail('job-std-1', () => ({}), { openTools: stdTracker.openTools, preferLatest: false });
  const emptySummary = summarizeOpenTools(stdRun, new Set(), { preferLatest: false });
  const histAgent = pool.get(rootTh.key);
  histAgent.sessions.configOptions = [
    { id: 'model', currentValue: 'new-model' },
    { id: 'effort', currentValue: 'low' },
  ];
  const histMetrics = histAgent._metrics(stdRun);
  histAgent.sessions.configOptions = [];
  check(
    'Driver-1: standard drivers keep active tools across thought chunks, empty openTools Set yields 0, and runMetrics preserves historical run model/effort',
    stdTracker.openTools.size === 1 &&
      snapWithOpen.openTools === 1 &&
      snapWithOpen.phase === 'tool' &&
      emptySummary.count === 0 &&
      emptySummary.openToolSummary === null &&
      histMetrics.model === 'gpt-5' &&
      histMetrics.effort === 'high',
    JSON.stringify({ openSize: stdTracker.openTools.size, snapWithOpen, emptySummary, histMetrics: { m: histMetrics.model, e: histMetrics.effort } }),
  );

  // 5. executeRun live queue state: queued while behind active run, transitions to running once dequeued before waitMs expires
  const qTh = await resolveThread({ cwd: mono, topic: 'live-q', cli: 'codex', isolate: false });
  const qAg = pool.get(qTh.key);
  const resolvers = {};
  let callNum = 0;
  qAg.startPrompt = (_p) => {
    const n = ++callNum;
    const jid = `${qTh.key}-q${n}-aaaa`;
    if (n === 1) {
      qAg.runs.begin(jid, { sessionId: 'S-Q', model: 'gpt-5' });
    } else {
      qAg.line.items.push({ jobId: jid, priority: false });
      qAg.line.queuedJobs.set(jid, { text: `job-${n}`, at: Date.now() });
    }
    return {
      jobId: jid,
      ahead: n === 1 ? 0 : 1,
      done: new Promise((res) => {
        resolvers[n] = () => {
          if (qAg.run?.jobId === jid) qAg.runs.finish(qAg.run, () => ({ outcome: 'done' }));
          res({ text: `r${n}`, sessionId: 'S-Q', metrics: { jobId: jid, outcome: 'done', durationMs: 10, toolCalls: 0 } });
        };
      }),
    };
  };
  const r1 = await rOps.run({ thread: qTh.key, prompt: 'first', async: true });
  const r2Async = await rOps.run({ thread: qTh.key, prompt: 'second', async: true });
  // Dequeue r2 and start it, then verify soft-wait on a 3rd run that starts queued and gets promoted to running before waitMs expires
  qAg.line.items.length = 0;
  qAg.line.queuedJobs.clear();
  resolvers[1]();
  qAg.runs.begin(r2Async.jobId, { sessionId: 'S-Q', model: 'gpt-5' });
  const r3Promise = rOps.run({ thread: qTh.key, prompt: 'third', waitMs: 120 });
  setTimeout(() => {
    qAg.line.items.length = 0;
    qAg.line.queuedJobs.clear();
    resolvers[2]();
    qAg.runs.begin(`${qTh.key}-q3-aaaa`, { sessionId: 'S-Q', model: 'gpt-5' });
  }, 30);
  const r3Timed = await r3Promise;
  resolvers[3]();
  check(
    'RunState-1: executeRun reports live state="queued" while queued and flips to state="running" once dequeued before waitMs',
    r1.state === 'running' &&
      r1.queued === false &&
      r2Async.state === 'queued' &&
      r2Async.running === false &&
      r2Async.ahead === 1 &&
      r3Timed.timedOut === true &&
      r3Timed.state === 'running' &&
      r3Timed.queued === false,
    JSON.stringify({ r1, r2Async, r3Timed }),
  );

  // 6. Auth report & device login use unified formatLocalTime (no raw UTC ISO Z)
  const isoTs = '2026-12-10T15:30:45.000Z';
  const expectedLocal = formatLocalTime(isoTs);
  const authText = formatAuthReport({ daemon: { pid: 123, startedAt: isoTs }, results: [] });
  const waitLoginText = formatDeviceLoginAttempt({ cli: 'codex', state: 'waiting', remainingSec: 60, expiresAt: isoTs });
  const doneLoginText = formatDeviceLoginAttempt({ cli: 'codex', state: 'succeeded', finishedAt: isoTs });
  const rejectBadRemove = await rejectsMatch(() => tOps['thread.remove']({ target: 'ws-nope~hyphen-a-b' }), /unknown thread/);
  check(
    'AuthTime-1: auth report and device login render local timestamps via formatLocalTime and remove rejects unmatched hyphenated targets',
    authText.includes(`启动于 ${expectedLocal}`) &&
      !authText.includes(isoTs) &&
      waitLoginText.includes(`截止 ${expectedLocal}`) &&
      doneLoginText.includes(`结束于: ${expectedLocal}`) &&
      rejectBadRemove,
    JSON.stringify({ expectedLocal, rejectBadRemove }),
  );
} finally {
  resetThreadsForTest();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}

console.log(process.exitCode ? '\n=> ✗ SLIM BOUNDARIES TEST FAILED' : '\n=> ✓ SLIM BOUNDARIES TEST OK');
process.exit(process.exitCode ?? 0);
