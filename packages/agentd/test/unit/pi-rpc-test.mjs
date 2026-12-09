import '../lib/isolate.mjs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiRpc } from '../../core/pi/rpc.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== pi rpc client ===\n');

const dir = mkdtempSync(join(tmpdir(), 'agentd-pirpc-'));
const script = join(dir, 'fake-pi.mjs');
writeFileSync(
  script,
  `
import { appendFileSync } from 'node:fs';
const out = (o) => console.log(JSON.stringify(o));
const log = ${JSON.stringify(join(dir, 'seen.txt'))};
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf(String.fromCharCode(10))) !== -1) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    appendFileSync(log, m.type + String.fromCharCode(10));
    const ok = (data) => out({ type: 'response', id: m.id, success: true, data });
    if (m.type === 'get_state') ok({ sessionFile: '/x/s.jsonl' });
    else if (m.type === 'get_session_stats') ok({ contextUsage: { tokens: 1234, contextWindow: 10000, percent: 12.34 }, tokens: { input: 5 } });
    else if (m.type === 'bad') out({ type: 'response', id: m.id, success: false, error: 'no such thing' });
    else if (m.type === 'silent') { /* never answers */ }
    else if (m.type === 'prompt') {
      ok({ disposition: 'started' });
      out({ type: 'agent_start' });
      out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } });
      setTimeout(() => out({ type: 'agent_settled' }), 150);
    } else if (m.type === 'die') process.exit(3);
    else ok({ echoed: m.type, params: m });
  }
});
`,
);

const closed = [];
const pi = new PiRpc({ label: 'fakepi', log: () => {} });
pi.onClose = (code) => closed.push(code);

await pi.command('get_state').then(
  () => check('a command with no process fails at once', false),
  (e) => check('a command with no process fails at once', /not running/.test(e.message), e.message),
);

pi.start({ cmd: process.execPath, args: [script], cwd: dir, env: process.env });
check('it reports running once started', pi.running === true);
check('starting twice is refused', (() => { try { pi.start({ cmd: process.execPath, args: [script], cwd: dir, env: process.env }); return false; } catch { return true; } })());

const st = await pi.state();
check('a command resolves with pi\'s data', st?.sessionFile === '/x/s.jsonl', JSON.stringify(st));
await pi.command('bad').then(
  () => check('a failed answer rejects', false),
  (e) => check('a failed answer rejects with pi\'s message and the label', e.message === 'fakepi bad failed: no such thing', e.message),
);

const t0 = Date.now();
await pi.command('silent', {}, 300).then(
  () => check('an unanswered command times out', false),
  (e) => check('an unanswered command times out', /timed out after 300ms/.test(e.message) && Date.now() - t0 < 2000, e.message),
);
check('and leaves nothing pending', pi.pending.size === 0);

const seen = [];
const off = pi.addListener((rec) => seen.push(rec.type));
pi.addListener(() => {
  throw new Error('a broken listener');
});
let after = null;
pi.addListener((rec) => rec.type === 'message_update' && (after = rec.assistantMessageEvent.delta));
const settled = pi.waitSettled(5000);
const r = await pi.command('prompt', { message: 'x' });
check('prompt is answered', r?.disposition === 'started');
await new Promise((resolve) => setTimeout(resolve, 50));
check('streaming is on during the turn', pi.streaming === true);
await settled;
check('a waiter resolves at the settle, and streaming is off', pi.streaming === false);
check('listeners saw the events, not the command answers', seen.join() === 'agent_start,message_update,agent_settled', seen.join());
check('a broken listener did not stop the next one', after === 'hi');
off();

const ctx = await pi.context();
check('the context figure comes from pi statistics', ctx?.used === 1234 && ctx.size === 10000 && ctx.percent === 12.3, JSON.stringify(ctx));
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
const sent = (await import('node:fs')).readFileSync(join(dir, 'seen.txt'), 'utf8').split('\n').filter(Boolean);
check('the named commands send the right names', ['compact', 'abort', 'new_session', 'switch_session', 'set_model', 'set_thinking_level', 'get_available_models', 'get_available_thinking_levels', 'get_messages'].every((n) => sent.includes(n)), sent.slice(-9).join());

let open = 'pending';
const noDeadline = pi.waitSettled(0).then(() => (open = 'settled'), (e) => (open = e.message));
await new Promise((resolve) => setTimeout(resolve, 150));
check('a wait with no deadline stays pending', open === 'pending', open);
const waiter = pi.waitSettled(5000).then(() => 'settled', (e) => e.message);
const pend = pi.command('die', {}, 5000).then(() => 'answered', (e) => e.message);
check('a command pending when pi exits fails', /pi rpc exited/.test(await pend));
check('a waiter pending when pi exits fails too', /exited before the run settled/.test(await waiter));
await noDeadline;
check('so does one with no deadline', /exited before the run settled/.test(open), open);
await new Promise((resolve) => setTimeout(resolve, 100));
check('onClose was called with the exit code', closed.join() === '3', closed.join());
check('and it no longer reports running', pi.running === false && pi.streaming === false);

console.log(process.exitCode ? '\n=> ✗ PI RPC BROKEN' : '\n=> ✓ PI RPC OK');
process.exit(process.exitCode ?? 0);
