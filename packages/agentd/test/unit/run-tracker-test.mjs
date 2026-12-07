import '../lib/isolate.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { RunTracker } = await import('../../core/pool/acp/run-tracker.mjs');
const { readTranscript } = await import('../../core/records/transcripts.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== run tracker ===\n');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newRun = () => ({
  jobId: 'j1', startedAt: Date.now(), sessionId: 'S1', text: '', chunks: 0, thought: '', thoughtChars: 0,
  flushed: 0, flushedThought: 0, firstChunkAt: null, segAt: null, thoughtAt: null, tools: new Map(), logFile: null,
});
let run = newRun();
const t = new RunTracker({ name: 'tracker-test', getRun: () => run });
const sent = [];
t.sink = (jobId, p) => sent.push(p);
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
  const { runMetrics, saved } = await import('../../core/pool/support/index.mjs');
  const { appendReceipt } = await import('../../core/records/index.mjs');
  let autoCompactInfo = null;
  let r2 = { ...newRun(), sessionId: 'S-compact', tools: new Map(), anonToolCalls: 0 };
  const t2 = new RunTracker({ name: 'p~tracker-test', getRun: () => r2, onAutoCompact: (info) => { autoCompactInfo = info; } });
  t2.onUpdate({ sessionUpdate: 'usage_update', used: 220_000, size: 258_000 }, 'S-compact');
  t2.onUpdate({ sessionUpdate: 'usage_update', used: 43_000, size: 258_000 }, 'S-compact');
  check('sharp drop in same session increments compactions and fires onAutoCompact', saved('p~tracker-test', 'S-compact')?.compactions === 1 && autoCompactInfo?.compactions === 1 && autoCompactInfo?.before?.used === 220_000 && autoCompactInfo?.after?.used === 43_000, JSON.stringify(autoCompactInfo));

  t2.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read', status: 'in_progress' });
  t2.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read', status: 'completed' });
  t2.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-2', title: 'edit', status: 'completed' });
  check('toolCalls deduplicates repeated toolCallId and counts update-only toolCallId', r2.toolCalls === 2, String(r2.toolCalls));
  const mDone = runMetrics({ name: 'p~tracker-test', configOptions: [], spawnCount: 1, durationHistory: [] }, { ...r2, endedAt: r2.startedAt + 500, stopReason: null, error: null });
  const recDone = appendReceipt('p~tracker-test', { metrics: mDone, sessionId: 'S-compact' }, 'fix bug');
  check('receipts always carry deduplicated toolCalls and explicit stopReason', recDone.toolCalls === 2 && recDone.stopReason === 'end_turn', JSON.stringify({ toolCalls: recDone.toolCalls, stopReason: recDone.stopReason }));
  const mUpstream = runMetrics({ name: 'p~tracker-test', configOptions: [], spawnCount: 1, durationHistory: [] }, { ...r2, endedAt: r2.startedAt + 500, stopReason: null, error: 'upstream error: terminated', errorSource: 'cli' });
  check('upstream CLI failure normalizes stopReason to upstream_error', mUpstream.stopReason === 'upstream_error', mUpstream.stopReason);
}

t.onUpdate({ sessionUpdate: 'usage_update', used: 10, size: 100 }, 'S-other');
check('a context figure says which conversation it is for', t.lastUsage.sessionId === 'S-other');

{
  const { AcpClient } = await import('../../core/pool/acp/client.mjs');
  const r = { cancelRequested: false };
  let calls = 0;
  const fake = { child: {}, run: r, tracker: { quiet: () => ({ forMs: ++calls < 2 ? 100 : 30_000, waitingOnTool: false }) } };
  const t0 = Date.now();
  await AcpClient.prototype._untilQuiet.call(fake, r, 600_000);
  check('it waits while updates are still coming, then lets go once quiet', calls >= 2 && Date.now() - t0 >= 900, `${calls} checks, ${Date.now() - t0}ms`);
  const gone = { child: {}, run: r, tracker: { quiet: () => ({ forMs: 0, waitingOnTool: false }) } };
  r.cancelRequested = true;
  await AcpClient.prototype._untilQuiet.call(gone, r, 600_000);
  check('and stops waiting at once when the run was cancelled', true);
}

run = null;
let threw = false;
try {
  say('late');
  t.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'z', title: 'x', status: 'in_progress' });
} catch {
  threw = true;
}
check('updates that arrive with no run going are ignored', !threw);

// RunLog.tail exposes thinking activity window (60s delta, lastThoughtMs, thoughtTail) & model/effort
{
  const { RunLog } = await import('../../core/pool/acp/runs.mjs');
  const logStore = new RunLog({ name: 'ws-t~th', ephemeral: true });
  const r = logStore.begin('job-th-1', { sessionId: 'S-TH', model: 'gpt-6-sol', effort: 'high' });
  const tracker2 = new RunTracker({ name: 'ws-t~th', getRun: () => r });
  tracker2.begin();
  tracker2.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'first line\nchecking timeout handler' } });
  const snap = logStore.tail('job-th-1', () => ({ outcome: null }));
  check(
    'RunLog.tail surfaces model, effort, recent 60s thought delta, lastThoughtMs, and thoughtTail',
    snap.model === 'gpt-6-sol' &&
      snap.effort === 'high' &&
      snap.thinkingChars === 35 &&
      snap.thinkingRecent60s === 35 &&
      snap.lastThoughtMs != null &&
      snap.thoughtTail === 'checking timeout handler',
    JSON.stringify(snap),
  );

  // unfinished() ignores tool-call markup quoted inside closed Markdown code fences or inline backticks, but still catches bare prose markup
  const t3 = new RunTracker({ name: 'ws-t~markup', getRun: () => r });
  t3.begin();
  t3.streamedText = '';
  t3.textMark = 0;
  t3.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Review note: regex checks `<function=bash>` and\n```xml\n<｜DSML｜ invoke name="bash"><parameter=cmd>ls</parameter></function>\n```\nAll looks clean.' } });
  const fencedOk = t3.unfinished() === null;
  t3.streamedText = '';
  t3.textMark = 0;
  t3.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'I will run this now: <｜DSML｜ invoke name="bash">' } });
  const bareCaught = t3.unfinished() === 'tool_as_text';
  check('unfinished() ignores quoted tool markup in closed code blocks/backticks while catching bare prose tool calls', fencedOk && bareCaught, JSON.stringify({ fencedOk, bareCaught }));

  // Batch 1 #10: non-progress metadata frames (repeated usage_update, config_option_update, empty chunks) must NOT reset quiet/idle timer
  const tIdle = new RunTracker({ name: 'ws-t~idle-guard', getRun: () => r });
  tIdle.begin();
  tIdle.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'thinking...' } });
  await sleep(120);
  tIdle.onUpdate({ sessionUpdate: 'usage_update', used: 25_000, size: 800_000 }, 'S-TH');
  tIdle.onUpdate({ sessionUpdate: 'config_option_update', configOptions: [] }, 'S-TH');
  tIdle.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: '' } }, 'S-TH');
  tIdle.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: '' } }, 'S-TH');
  const quietAfterMeta = tIdle.quiet().forMs;
  tIdle.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'real output' } }, 'S-TH');
  const quietAfterText = tIdle.quiet().forMs;
  check(
    'non-progress frames (usage_update, config_option_update, empty chunks) do not reset idle timer, while real output does',
    quietAfterMeta >= 100 && quietAfterText < 50,
    JSON.stringify({ quietAfterMeta, quietAfterText }),
  );

  // Layer 2: upstream reconnect warnings via session_info_update are tracked without resetting idle timer, and clear on real progress
  const rWarn = logStore.begin('job-warn-1', { sessionId: 'S-WARN', model: 'gpt-6-sol' });
  const tWarn = new RunTracker({ name: 'ws-t~warn', getRun: () => rWarn });
  const warnEvents = [];
  tWarn.sink = (_jobId, p) => warnEvents.push(p);
  tWarn.begin();
  await sleep(110);
  tWarn.onUpdate({
    sessionUpdate: 'session_info_update',
    _meta: { codex: { error: { message: 'Reconnecting... 1/5', additionalDetails: 'tls handshake eof', willRetry: true } } },
  });
  tWarn.onUpdate({
    sessionUpdate: 'session_info_update',
    _meta: { codex: { threadStatus: { type: 'active' } } },
  });
  tWarn.onUpdate({
    sessionUpdate: 'session_info_update',
    _meta: { jetbrains: { air: { sessionFailure: { severity: 'warning', title: 'Reconnecting... 2/5', details: 'stream disconnected' } } } },
  });
  const qDuringWarn = tWarn.quiet();
  const snapDuringWarn = logStore.tail('job-warn-1', () => ({ outcome: null }));
  tWarn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'recovered text' } });
  const qAfterRecover = tWarn.quiet();
  const snapAfterRecover = logStore.tail('job-warn-1', () => ({ outcome: null }));
  check(
    'session_info_update retry warnings surface via tail/progress without resetting idle timer and clear on real progress',
    qDuringWarn.forMs >= 100 &&
      qDuringWarn.upstreamRetries === 2 &&
      snapDuringWarn.phase === 'reconnecting' &&
      snapDuringWarn.upstreamRetry?.count === 2 &&
      /stream disconnected/.test(snapDuringWarn.upstreamRetry?.message ?? '') &&
      warnEvents.some((e) => e.upstreamRetry?.count === 1 && /tls handshake eof/.test(e.upstreamRetry.message)) &&
      qAfterRecover.upstreamRetries === 0 &&
      snapAfterRecover.upstreamRetry === null &&
      snapAfterRecover.phase === 'text',
    JSON.stringify({ qDuringWarn, snapDuringWarn, warnEvents, qAfterRecover, snapAfterRecover }),
  );
}

console.log(process.exitCode ? '\n=> ✗ RUN TRACKER BROKEN' : '\n=> ✓ RUN TRACKER OK');
process.exit(process.exitCode ?? 0);
