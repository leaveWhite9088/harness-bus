import '../lib/isolate.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PiRpc } from '../../core/pi/rpc.mjs';
import { rejectsMatch, sleep, throwsMatch, withTmp } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== pi rpc client ===\n');

await withTmp('agentd-pirpc-', async (dir) => {
  const seenFile = join(dir, 'seen.txt');
  const script = join(dir, 'fake-pi.mjs');
  writeFileSync(
    script,
    `import { appendFileSync } from 'node:fs';
import readline from 'node:readline';
const out = (o) => console.log(JSON.stringify(o));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  appendFileSync(${JSON.stringify(seenFile)}, m.type + '\\n');
  const ok = (data) => out({ type: 'response', id: m.id, success: true, data });
  if (m.type === 'get_state') ok({ sessionFile: '/x/s.jsonl' });
  else if (m.type === 'get_session_stats') ok({ contextUsage: { tokens: 1234, contextWindow: 10000, percent: 12.34 }, tokens: { input: 5 } });
  else if (m.type === 'bad') out({ type: 'response', id: m.id, success: false, error: 'no such thing' });
  else if (m.type === 'silent') {}
  else if (m.type === 'prompt') {
    ok({ disposition: 'started' });
    out({ type: 'agent_start' });
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } });
    setTimeout(() => out({ type: 'agent_settled' }), 150);
  } else if (m.type === 'die') process.exit(3);
  else ok({ echoed: m.type, params: m });
});`,
  );

  const closed = [];
  const pi = new PiRpc({ label: 'fakepi', log: () => {} });
  pi.onClose = (code) => closed.push(code);

  check('a command with no process fails at once', await rejectsMatch(() => pi.command('get_state'), /not running/));

  pi.start({ cmd: process.execPath, args: [script], cwd: dir, env: process.env });
  check('it reports running once started', pi.running === true);
  check('starting twice is refused', throwsMatch(() => pi.start({ cmd: process.execPath, args: [script], cwd: dir, env: process.env })));

  check("a command resolves with pi's data", (await pi.state())?.sessionFile === '/x/s.jsonl');
  check("a failed answer rejects with pi's message and the label", await rejectsMatch(() => pi.command('bad'), /^fakepi bad failed: no such thing$/));

  const t0 = Date.now();
  check('an unanswered command times out', (await rejectsMatch(() => pi.command('silent', {}, 300), /timed out after 300ms/)) && Date.now() - t0 < 2000);
  check('and leaves nothing pending', pi.pending.size === 0);

  const seen = [];
  const off = pi.addListener((rec) => seen.push(rec.type));
  pi.addListener(() => { throw new Error('a broken listener'); });
  let after = null;
  pi.addListener((rec) => rec.type === 'message_update' && (after = rec.assistantMessageEvent.delta));
  const settled = pi.waitSettled(5000);
  check('prompt is answered', (await pi.command('prompt', { message: 'x' }))?.disposition === 'started');
  await sleep(50);
  check('streaming is on during the turn', pi.streaming === true);
  await settled;
  check('a waiter resolves at the settle, and streaming is off', pi.streaming === false);
  check('listeners saw the events, not the command answers', seen.join() === 'agent_start,message_update,agent_settled');
  check('a broken listener did not stop the next one', after === 'hi');
  off();

  const ctx = await pi.context();
  check('the context figure comes from pi statistics', ctx?.used === 1234 && ctx.size === 10000 && ctx.percent === 12.3);
  check('no statistics, no figure', PiRpc.contextOf({}) === null && PiRpc.contextOf(null) === null);

  await pi.compact();
  await pi.abort();
  await pi.newSession();
  await pi.switchSession('/x/y.jsonl');
  await pi.setModel('p', 'm');
  await pi.setThinking('high');
  await pi.models();
  await pi.thinkingLevels();
  await pi.messages();
  const sent = readFileSync(seenFile, 'utf8').split('\n').filter(Boolean);
  check('the named commands send the right names', ['compact', 'abort', 'new_session', 'switch_session', 'set_model', 'set_thinking_level', 'get_available_models', 'get_available_thinking_levels', 'get_messages'].every((n) => sent.includes(n)));

  let open = 'pending';
  const noDeadline = pi.waitSettled(0).then(() => (open = 'settled'), (e) => (open = e.message));
  await sleep(150);
  check('a wait with no deadline stays pending', open === 'pending', open);
  const waiter = pi.waitSettled(5000).then(() => 'settled', (e) => e.message);
  const pend = pi.command('die', {}, 5000).then(() => 'answered', (e) => e.message);
  check('a command pending when pi exits fails', /pi rpc exited/.test(await pend));
  check('a waiter pending when pi exits fails too', /exited before the run settled/.test(await waiter));
  await noDeadline;
  check('so does one with no deadline', /exited before the run settled/.test(open), open);
  await sleep(100);
  check('onClose was called with the exit code', closed.join() === '3', closed.join());
  check('and it no longer reports running', pi.running === false && pi.streaming === false);
});

console.log(process.exitCode ? '\n=> ✗ PI RPC BROKEN' : '\n=> ✓ PI RPC OK');
process.exit(process.exitCode ?? 0);
