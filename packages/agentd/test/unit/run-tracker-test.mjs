import '../lib/isolate.mjs';
import { getDriver } from '@harness-bus/drivers';

const { AcpClient } = await import('../../core/pool/acp/client.mjs');
const { RunLog } = await import('../../core/pool/acp/runs.mjs');
const { RunTracker } = await import('../../core/pool/acp/run-tracker.mjs');
const { runMetrics, saved } = await import('../../core/pool/support/index.mjs');
const { appendReceipt, readTranscript } = await import('../../core/records/index.mjs');
const { catchErr, sleep } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== run tracker ===\n');

const newRun = () => ({
  jobId: 'j1', startedAt: Date.now(), sessionId: 'S1', text: '', chunks: 0, thought: '', thoughtChars: 0,
  flushed: 0, flushedThought: 0, firstChunkAt: null, segAt: null, thoughtAt: null, tools: new Map(), logFile: null,
});
let run = newRun();
const t = new RunTracker({ name: 'tracker-test', getRun: () => run });
const sent = [];
t.sink = (_jobId, p) => sent.push(p);
const say = (text) => t.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text } });
const think = (text) => t.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text } });
const entries = () => readTranscript('tracker-test', 'S1', { limit: 100 }).entries;

t.begin();
say('Looking. ');
think('hmm ');
say('Done.');
check('text and reasoning add up on the run with paragraph separation across thought', run.text === 'Looking. \n\nDone.' && run.thought === 'hmm ' && run.thoughtChars === 4 && run.chunks === 2, JSON.stringify(run.text));
check('the caller gets the whole text separated cleanly across blocks', t.streamedText === 'Looking. \n\nDone.', JSON.stringify(t.streamedText));
check('thought activity records lastThoughtAt, 60s window events, and tail buffer', run.lastThoughtAt > 0 && run.thoughtEvents?.length === 1 && run.thoughtTailBuf === 'hmm ');

run = newRun();
t.begin();
say('First I read it. ');
t.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'read', kind: 'read', status: 'in_progress', rawInput: {} });
check('a tool call that has started is open', t.openTools.has('a') && t.quiet().waitingOnTool);
check('its start is in the transcript, after the text said before it', entries().map((e) => `${e.role}${e.piece ? '~' : ''}`).join() === 'assistant~,tool', entries().map((e) => e.role).join());
t.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'a', title: 'read src/app.ts', status: 'in_progress', rawInput: { path: 'src/app.ts' } });
t.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'a', title: 'read…', status: 'in_progress' });
t.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'file body' } }] });
check('it is closed when it ends', !t.openTools.has('a') && !t.quiet().waitingOnTool);
const tools = entries().filter((e) => e.role === 'tool');
check('one entry when it starts, one when it ends', tools.length === 2 && tools[0].status === 'in_progress' && tools[1].status === 'completed', tools.map((e) => e.status).join());
check('the end has the late title and arguments, not the placeholder', /src\/app\.ts/.test(tools[1].title ?? '') && /src\/app\.ts/.test(tools[1].input ?? ''), JSON.stringify([tools[1].title, tools[1].input]));
check('and what the tool returned', /file body/.test(tools[1].output ?? ''), JSON.stringify(tools[1].output));
check('the run counts it', run.toolCalls === 1 && run.lastTool === 'read');
t.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'b', title: 'bash', status: 'in_progress' });
t.begin();
check('opening a new prompt clears the open calls', t.openTools.size === 0);

run = newRun();
t.lastProgressAt = 0;
sent.length = 0;
say('a');
say('b');
say('c');
check('progress is limited to twice a second', sent.length === 1, String(sent.length));
t.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'ls', status: 'in_progress' });
check('but a tool call starting is reported at once', sent.length === 2 && sent[1].tool === 'ls' && sent[1].toolCalls === 1, JSON.stringify(sent[1]));
await sleep(520);
say('d');
check('and again after half a second', sent.length === 3);

run = newRun();
t.onUpdate({ sessionUpdate: 'usage_update', used: 25_000, size: 100_000, cost: { amount: 0.1 } });
check('context figures are on the run and are the latest figures', run.context.percent === 25 && t.lastUsage.used === 25_000 && t.lastUsage.cost.amount === 0.1, JSON.stringify(t.lastUsage));
t.onUpdate({ sessionUpdate: 'usage_update', used: 0, size: 100_000 }, 'S1');
check('intermediate 0-usage updates do not overwrite a positive context figure', run.context.used === 25_000 && t.lastUsage.used === 25_000, JSON.stringify(t.lastUsage));

{
  let autoCompactInfo = null;
  const r2 = { ...newRun(), sessionId: 'S-compact', tools: new Map(), anonToolCalls: 0 };
  const t2 = new RunTracker({ name: 'p~tracker-test', getRun: () => r2, onAutoCompact: (info) => { autoCompactInfo = info; } });
  t2.onUpdate({ sessionUpdate: 'usage_update', used: 220_000, size: 258_000 }, 'S-compact');
  t2.onUpdate({ sessionUpdate: 'usage_update', used: 43_000, size: 258_000 }, 'S-compact');
  check('sharp drop in same session increments compactions and fires onAutoCompact', saved('p~tracker-test', 'S-compact')?.compactions === 1 && autoCompactInfo?.compactions === 1 && autoCompactInfo?.before?.used === 220_000 && autoCompactInfo?.after?.used === 43_000, JSON.stringify(autoCompactInfo));

  t2.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read', status: 'in_progress' });
  t2.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read', status: 'completed' });
  t2.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-2', title: 'edit', status: 'completed' });
  check('toolCalls deduplicates repeated toolCallId and counts update-only toolCallId', r2.toolCalls === 2, String(r2.toolCalls));
  const inst = { name: 'p~tracker-test', configOptions: [], spawnCount: 1, durationHistory: [] };
  const recDone = appendReceipt('p~tracker-test', { metrics: runMetrics(inst, { ...r2, endedAt: r2.startedAt + 500, stopReason: null, error: null }), sessionId: 'S-compact' }, 'fix bug');
  check('receipts always carry deduplicated toolCalls and explicit stopReason', recDone.toolCalls === 2 && recDone.stopReason === 'end_turn', JSON.stringify({ toolCalls: recDone.toolCalls, stopReason: recDone.stopReason }));
  const mUpstream = runMetrics(inst, { ...r2, endedAt: r2.startedAt + 500, stopReason: null, error: 'upstream error: terminated', errorSource: 'cli' });
  check('upstream CLI failure normalizes stopReason to upstream_error', mUpstream.stopReason === 'upstream_error', mUpstream.stopReason);
}

t.onUpdate({ sessionUpdate: 'usage_update', used: 10, size: 100 }, 'S-other');
check('a context figure says which conversation it is for', t.lastUsage.sessionId === 'S-other');

{
  const r = { cancelRequested: false };
  let calls = 0;
  const fake = { child: {}, run: r, tracker: { quiet: () => ({ forMs: ++calls < 2 ? 100 : 30_000, waitingOnTool: false }) } };
  const t0 = Date.now();
  await AcpClient.prototype._untilQuiet.call(fake, r, 600_000);
  check('it waits while updates are still coming, then lets go once quiet', calls >= 2 && Date.now() - t0 >= 900, `${calls} checks, ${Date.now() - t0}ms`);
  r.cancelRequested = true;
  await AcpClient.prototype._untilQuiet.call({ child: {}, run: r, tracker: { quiet: () => ({ forMs: 0, waitingOnTool: false }) } }, r, 600_000);
  check('and stops waiting at once when the run was cancelled', true);
}

run = null;
check(
  'updates that arrive with no run going are ignored',
  catchErr(() => {
    say('late');
    t.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'z', title: 'x', status: 'in_progress' });
  }) === null,
);

// RunLog.tail exposes thinking activity window, unfinished() fenced-markup guard, idle metadata guard, upstream retry warnings, and pre-completed/cleared open tools
{
  const logStore = new RunLog({ name: 'ws-t~th', ephemeral: true, probe: true });
  const r = logStore.begin('job-th-1', { sessionId: 'S-TH', model: 'gpt-6-sol', effort: 'high' });
  const tracker2 = new RunTracker({ name: 'ws-t~th', getRun: () => r });
  tracker2.begin();
  tracker2.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'first line\nchecking timeout handler' } });
  const snap = logStore.tail('job-th-1', () => ({ outcome: null }));
  check(
    'RunLog.tail surfaces model, effort, recent 60s thought delta, lastThoughtMs, and thoughtTail',
    snap.model === 'gpt-6-sol' && snap.effort === 'high' && snap.thinkingChars === 35 && snap.thinkingRecent60s === 35 && snap.lastThoughtMs != null && snap.thoughtTail === 'checking timeout handler',
    JSON.stringify(snap),
  );

  const t3 = new RunTracker({ name: 'ws-t~markup', getRun: () => r });
  t3.begin();
  t3.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Review note: regex checks `<function=bash>` and\n```xml\n<｜DSML｜ invoke name="bash"><parameter=cmd>ls</parameter></function>\n```\nAll looks clean.' } });
  const fencedOk = t3.unfinished() === null;
  t3.streamedText = '';
  t3.textMark = 0;
  t3.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'I will run this now: <｜DSML｜ invoke name="bash">' } });
  check('unfinished() ignores quoted tool markup in closed code blocks/backticks while catching bare prose tool calls', fencedOk && t3.unfinished() === 'tool_as_text');

  const tIdle = new RunTracker({ name: 'ws-t~idle-guard', getRun: () => r });
  tIdle.begin();
  tIdle.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'thinking...' } });
  await sleep(120);
  for (const u of [
    { sessionUpdate: 'usage_update', used: 25_000, size: 800_000 },
    { sessionUpdate: 'config_option_update', configOptions: [] },
    { sessionUpdate: 'agent_message_chunk', content: { text: '' } },
    { sessionUpdate: 'agent_thought_chunk', content: { text: '' } },
  ]) {
    tIdle.onUpdate(u, 'S-TH');
  }
  const quietAfterMeta = tIdle.quiet().forMs;
  tIdle.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'real output' } }, 'S-TH');
  check(
    'non-progress frames (usage_update, config_option_update, empty chunks) do not reset idle timer, while real output does',
    quietAfterMeta >= 100 && tIdle.quiet().forMs < 50,
    JSON.stringify({ quietAfterMeta, quietAfterText: tIdle.quiet().forMs }),
  );

  const buffered = new RunTracker({ name: 'ws-t~buffered', getRun: () => null });
  buffered.onUpdate({ sessionUpdate: 'session_info_update', _meta: { hbus: { modelProgress: true } } });
  check('buffered model output counts as activity without exposing a draft answer',
    buffered.quiet().hasSignal && !buffered.streamedText && buffered.lastKind === null);

  const rWarn = logStore.begin('job-warn-1', { sessionId: 'S-WARN', model: 'gpt-6-sol' });
  const tWarn = new RunTracker({
    name: 'ws-t~warn',
    getRun: () => rWarn,
    parseSessionWarning: getDriver('codex').parseSessionWarning,
  });
  const warnEvents = [];
  tWarn.sink = (_jobId, p) => warnEvents.push(p);
  tWarn.begin();
  await sleep(110);
  tWarn.onUpdate({ sessionUpdate: 'session_info_update', _meta: { codex: { error: { message: 'Reconnecting... 1/5', additionalDetails: 'tls handshake eof', willRetry: true } } } });
  tWarn.onUpdate({ sessionUpdate: 'session_info_update', _meta: { codex: { threadStatus: { type: 'active' } } } });
  tWarn.onUpdate({ sessionUpdate: 'session_info_update', _meta: { jetbrains: { air: { sessionFailure: { severity: 'warning', category: 'unknown', title: 'notice' } } } } });
  check('a Codex notice does not count as another reconnect', tWarn.quiet().upstreamRetries === 1);
  tWarn.onUpdate({ sessionUpdate: 'session_info_update', _meta: { jetbrains: { air: { sessionFailure: { severity: 'warning', category: 'connection', title: 'Reconnecting... 2/5', details: 'private-details' } } } } });
  const qDuringWarn = tWarn.quiet();
  const snapDuringWarn = logStore.tail('job-warn-1', () => ({ outcome: null }));
  tWarn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'recovered text' } });
  const qAfterRecover = tWarn.quiet();
  const snapAfterRecover = logStore.tail('job-warn-1', () => ({ outcome: null }));
  const tGenericWarn = new RunTracker({ name: 'ws-t~generic-warn', getRun: () => rWarn });
  tGenericWarn.onUpdate({ sessionUpdate: 'session_info_update', _meta: { error: { message: 'retrying upstream', willRetry: true } } });
  const codexClient = new AcpClient('ws-t~codex-wire', { type: 'codex', driver: getDriver('codex') });
  codexClient.tracker.onUpdate({
    sessionUpdate: 'session_info_update',
    _meta: { codex: { error: { message: 'Reconnecting... 1/5', additionalDetails: 'eof', willRetry: true } } },
  });
  check(
    'session_info_update retry warnings surface via driver hook, AcpClient wiring, or generic meta without resetting idle timer and clear on real progress',
    qDuringWarn.forMs >= 100 && qDuringWarn.upstreamRetries === 2 && snapDuringWarn.phase === 'reconnecting' && snapDuringWarn.upstreamRetry?.count === 2 &&
      !/private-details/.test(snapDuringWarn.upstreamRetry?.message ?? '') &&
      warnEvents.some((e) => e.upstreamRetry?.count === 1 && /tls handshake eof/.test(e.upstreamRetry.message)) &&
      qAfterRecover.upstreamRetries === 0 && snapAfterRecover.upstreamRetry === null && snapAfterRecover.phase === 'text' &&
      tGenericWarn.quiet().upstreamRetries === 1 &&
      codexClient.tracker.quiet().upstreamRetries === 1 &&
      /Reconnecting\.\.\. 1\/5 — eof/.test(codexClient.tracker.quiet().upstreamRetryMessage ?? ''),
    JSON.stringify({ qDuringWarn, snapDuringWarn, qAfterRecover, snapAfterRecover, generic: tGenericWarn.quiet(), codexWire: codexClient.tracker.quiet() }),
  );

  // R-9: pre-completed tool_call and clearOpenTools stamp endedAt so tail openToolMs stays 0
  const rStall = logStore.begin('job-stall-1', { sessionId: 's1', model: 'm1' });
  const tStall = new RunTracker({ name: 'ws-t~stall', getRun: () => rStall });
  tStall.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-done', title: 'read', status: 'completed' });
  const doneRec = rStall.toolTrace.find((x) => x.id === 'tc-done');
  tStall.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-open', title: 'bash', status: 'in_progress' });
  const openRec = rStall.toolTrace.find((x) => x.id === 'tc-open');
  openRec.startedAt = Date.now() - 200_000;
  tStall.clearOpenTools(rStall);
  const stallSnap = logStore.tail('job-stall-1', () => ({}));
  check(
    'R-9: pre-completed tools get endedAt immediately and cleared open tools report openToolMs === 0',
    Boolean(doneRec?.endedAt) && Boolean(openRec?.endedAt) && stallSnap.openTools === 0 && stallSnap.openToolMs === 0,
    JSON.stringify({ doneEnded: doneRec?.endedAt, openEnded: openRec?.endedAt, openTools: stallSnap.openTools, openToolMs: stallSnap.openToolMs }),
  );
}

{
  // Models such as MiniMax stream reasoning as inline <think> blocks inside the answer.
  const turn = (chunks) => {
    run = newRun();
    t.streamedText = '';
    t.lastKind = null;
    t.begin();
    for (const c of chunks) {
      if (typeof c === 'string') say(c);
      else t.onUpdate(c);
    }
    const unfinished = t.unfinished();
    return { text: t.streamedText, thought: run.thought, unfinished };
  };
  const answer = '<think>plan it</think>\n\nAll good.';
  const whole = turn([answer]);
  const byChar = turn([...answer]);
  check(
    'inline <think> at the start of an answer is reasoning, however the stream is cut',
    [whole, byChar].every((r) => r.text === 'All good.' && r.thought === 'plan it' && r.unfinished === null),
    JSON.stringify({ whole, byChar }),
  );
  const tool = { sessionUpdate: 'tool_call', toolCallId: 'think-tool', title: 'read', status: 'completed' };
  const aroundTool = turn(['<think>look first</think>', tool, '<think>now answer</think>Found it.']);
  check(
    'each text segment around a tool call is split on its own',
    aroundTool.text === 'Found it.' && aroundTool.thought === 'look firstnow answer',
    JSON.stringify(aroundTool),
  );
  const openBeforeTool = turn(['<think>never closed', tool, 'Final answer.']);
  check('an unclosed block before a tool call does not swallow the answer after it', openBeforeTool.text === 'Final answer.', JSON.stringify(openBeforeTool));
  const mention = turn(['The `<think>` tag wraps ', '<think>reasoning</think>.']);
  check('an answer that mentions the tag is left alone', mention.text === 'The `<think>` tag wraps <think>reasoning</think>.' && mention.thought === '', JSON.stringify(mention));
  const unclosed = turn(['<think> 标签用来', '包住思考过程。']);
  check('a block that never closes is kept as the answer', unclosed.text === '<think> 标签用来包住思考过程。' && unclosed.unfinished === null, JSON.stringify(unclosed));
  const shortText = turn(['<']);
  check('a held partial tag is released when the turn ends', shortText.text === '<', JSON.stringify(shortText));
  const onlyThought = turn(['<think>hmm</think>\n']);
  check('a turn with nothing but inline reasoning has no final answer', onlyThought.text === '' && onlyThought.unfinished === 'no_final', JSON.stringify(onlyThought));
}

console.log(process.exitCode ? '\n=> ✗ RUN TRACKER BROKEN' : '\n=> ✓ RUN TRACKER OK');
process.exit(process.exitCode ?? 0);
