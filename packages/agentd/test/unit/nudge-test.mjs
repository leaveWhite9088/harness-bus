import '../lib/isolate.mjs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AGENTD_CANCEL_GRACE_MS = '300';
process.env.AGENTD_MAX_UPSTREAM_RETRIES = '3';
const { buildInstance } = await import('../../core/pool/index.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== nudge: a turn that stops halfway ===\n');

const dir = mkdtempSync(join(tmpdir(), 'agentd-nudge-'));
const script = join(dir, 'fake.mjs');
writeFileSync(
  script,
  `
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
let current = '';
let busyOnce = false;
let dropCount = 0;
let wedgedForeverInThisProc = false;
let silentStallId = null;
process.stdin.on('data', (d) => {
  for (const line of String(d).split(String.fromCharCode(10)).filter(Boolean)) {
    const m = JSON.parse(line);
    if (m.method === 'initialize') send({ id: m.id, result: { agentInfo: { name: 'fake' }, agentCapabilities: {} } });
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'S1' } });
    else if (m.method === 'session/resume') send({ id: m.id, result: { sessionId: m.params.sessionId || 'S1' } });
    else if (m.method === 'session/cancel') {
      if (silentStallId != null) {
        const cid = silentStallId;
        silentStallId = null;
        send({ id: cid, result: { stopReason: 'cancelled' } });
      }
    } else if (m.method === 'session/prompt') {
      const text = m.params.prompt[0].text;
      const update = (u) => send({ method: 'session/update', params: { sessionId: 'S1', update: u } });
      const say = (t) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
      const tool = () => { const tid = 't' + Math.random(); update({ sessionUpdate: 'tool_call', toolCallId: tid, title: 'bash', status: 'in_progress' }); update({ sessionUpdate: 'tool_call_update', toolCallId: tid, status: 'completed' }); };
      const isNudge = text.includes('系统提示');
      if (!isNudge) current = text;
      if (isNudge && process.env.RECOVER_LABEL) {
        say(process.env.RECOVER_LABEL);
      } else if (current.startsWith('halfway')) { if (isNudge) say('finished it'); else tool(); }
      else if (current.startsWith('busy-nudge')) {
        if (isNudge && !busyOnce) {
          busyOnce = true;
          send({ id: m.id, error: { code: -32000, message: 'session already in flight' } });
          continue;
        }
        if (isNudge) say('finished after lock settled');
        else tool();
      } else if (current.startsWith('wedged-lock')) {
        if (!wedgedForeverInThisProc && process.env.WEDGED_ONCE !== 'done') {
          wedgedForeverInThisProc = true;
        }
        if (wedgedForeverInThisProc) {
          send({ id: m.id, error: { code: -32000, message: 'another turn is still in progress' } });
          continue;
        }
        say('healed by restarting process on S1');
      } else if (current.startsWith('upstream-stall')) {
        if (process.env.RECOVER_AFTER_RESTART !== 'done') {
          tool();
          for (let i = 1; i <= 3; i += 1) {
            update({
              sessionUpdate: 'session_info_update',
              _meta: { codex: { error: { message: 'Reconnecting... ' + i + '/5', additionalDetails: 'tls handshake eof', willRetry: true } } },
            });
          }
          // Simulate wedged upstream ignoring session/cancel on first spawn
          continue;
        }
        say('healed-after-upstream-stall');
      } else if (current.startsWith('silent-mid-turn')) {
        if (process.env.RECOVER_AFTER_RESTART !== 'done') {
          tool();
          silentStallId = m.id;
          continue;
        }
        say('healed-after-silent-stall');
      } else if (current.startsWith('tls-eof')) {
        if (dropCount === 0) {
          dropCount += 1;
          send({ id: m.id, error: { code: -32000, message: 'stream disconnected before completion: tls handshake eof' } });
          continue;
        }
        say('tls-recovered=' + text);
      } else if (current.startsWith('net-drop-zero')) {
        if (dropCount === 0) {
          dropCount += 1;
          send({ id: m.id, error: { code: -32000, message: 'model call failed: connection reset by peer' } });
          continue;
        }
        say('resent=' + text);
      } else if (current.startsWith('net-drop')) {
        if (dropCount < 2) {
          dropCount += 1;
          tool();
          send({ id: m.id, error: { code: -32000, message: 'model call failed: connection reset by peer' } });
          continue;
        }
        say('recovered after 2 net drops');
      }
      else if (current.startsWith('astext')) { if (isNudge) { tool(); say('done for real'); } else say('<｜DSML｜ invoke name="bash">'); }
      else if (current.startsWith('never')) { tool(); }
      else if (current.startsWith('/')) { tool(); }
      else say('all good');
      send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
  }
});
`,
);

let launches = 0;
let recoverLabel = '';
const a = buildInstance({ id: 'nudge-test', type: 'dsh', cwd: dir });
a.spec.launch = () => {
  const n = launches++;
  return {
    cmd: process.execPath,
    args: [script],
    env: {
      WEDGED_ONCE: n >= 1 ? 'done' : '',
      RECOVER_AFTER_RESTART: n >= 1 ? 'done' : '',
      RECOVER_LABEL: n >= 1 ? recoverLabel : '',
    },
    missing: [],
  };
};
const run = (text) => a.startPrompt(text, { timeoutMs: 30_000 }).done.then((r) => r, (e) => e);

const halfway = await run('halfway');
check('a turn that ended on a tool result is asked to go on, and the answer that follows is the run’s', !(halfway instanceof Error) && /finished it/.test(halfway.text), halfway.text ?? halfway.message);
check('it says it was asked, and that it went on', halfway.metrics.attention.some((x) => x.code === 'auto_continued'), JSON.stringify(halfway.metrics.attention));

const astext = await run('astext');
check('a tool call written as text is asked for again', !(astext instanceof Error) && /done for real/.test(astext.text), astext.text ?? astext.message);

const never = await run('never');
check('a turn that never answers is asked twice and then called unfinished', !(never instanceof Error) && never.metrics.attention.some((x) => x.code === 'ended_without_result' && /2 time/.test(x.text)), JSON.stringify(never.metrics?.attention));

const fine = await run('fine');
check('a turn that ends with a message is left alone', !(fine instanceof Error) && fine.text === 'all good' && !fine.metrics.attention.some((x) => /auto_continued|ended_without/.test(x.code)));

const cmd = await run('/compact');
check('a command is not asked to go on', !(cmd instanceof Error) && !cmd.metrics.attention.some((x) => /auto_continued|ended_without/.test(x.code)), JSON.stringify(cmd.metrics?.attention));

const busyRes = await a.startPrompt('busy-nudge', { timeoutMs: 1200 }).done.then((r) => r, (e) => e);
check('a nudge rejected once as "already in flight" backs off and succeeds', !(busyRes instanceof Error) && /finished after lock settled/.test(busyRes.text), busyRes.text ?? busyRes.message);

const netRes = await a.startPrompt('net-drop', { timeoutMs: 1200 }).done.then((r) => r, (e) => e);
check('two consecutive transient upstream resets auto-continue with backoff and preserve the run', !(netRes instanceof Error) && /recovered after 2 net drops/.test(netRes.text), netRes.text ?? netRes.message);

await a.shutdown();
await a.ensureReady();
const netZeroRes = await a.startPrompt('net-drop-zero-original-payload', { timeoutMs: 1200 }).done.then((r) => r, (e) => e);
check(
  'zero-output first-turn transient network drop resends the original prompt rather than generic NET_CONTINUE',
  !(netZeroRes instanceof Error) && /resent=net-drop-zero-original-payload/.test(netZeroRes.text),
  netZeroRes.text ?? netZeroRes.message,
);

await a.shutdown();
await a.ensureReady();
const tlsEofRes = await a.startPrompt('tls-eof-payload', { timeoutMs: 1200 }).done.then((r) => r, (e) => e);
check(
  'transient tls handshake eof / stream disconnected before completion auto-retries cleanly',
  !(tlsEofRes instanceof Error) && /tls-recovered=tls-eof-payload/.test(tlsEofRes.text),
  tlsEofRes.text ?? tlsEofRes.message,
);

launches = 0;
await a.shutdown();
await a.ensureReady();
const wedgedRes = await a.startPrompt('wedged-lock', { timeoutMs: 600 }).done.then((r) => r, (e) => e);
check('a permanently wedged session lock restarts the CLI process and reattaches session S1 cleanly', !(wedgedRes instanceof Error) && /healed by restarting process on S1/.test(wedgedRes.text) && wedgedRes.sessionId === 'S1', wedgedRes.text ?? wedgedRes.message);

launches = 0;
recoverLabel = 'healed-after-upstream-stall';
await a.shutdown();
await a.ensureReady();
const tStall = Date.now();
const upstreamStallRes = await a.startPrompt('upstream-stall', { timeoutMs: 30_000 }).done.then((r) => r, (e) => e);
const stallTook = Date.now() - tStall;
check(
  'repeated upstream reconnect warnings trigger early circuit break, restart on same session S1 without marking unstable, and self-heal',
  !(upstreamStallRes instanceof Error) &&
    /healed-after-upstream-stall/.test(upstreamStallRes.text) &&
    upstreamStallRes.sessionId === 'S1' &&
    stallTook < 10_000 &&
    !a.unstable &&
    upstreamStallRes.metrics?.health !== 'error',
  JSON.stringify({ err: upstreamStallRes?.message, text: upstreamStallRes?.text, stallTook, unstable: a.unstable, health: upstreamStallRes?.metrics?.health }),
);

launches = 0;
recoverLabel = 'healed-after-silent-stall';
await a.shutdown();
await a.ensureReady();
const silentMidRes = await a.startPrompt('silent-mid-turn', { timeoutMs: 700 }).done.then((r) => r, (e) => e);
check(
  'mid-turn silent stall (after real progress) restarts on same session S1 once and auto-continues cleanly',
  !(silentMidRes instanceof Error) &&
    /healed-after-silent-stall/.test(silentMidRes.text) &&
    silentMidRes.sessionId === 'S1' &&
    silentMidRes.metrics?.health !== 'error',
  JSON.stringify({ err: silentMidRes?.message, text: silentMidRes?.text, health: silentMidRes?.metrics?.health }),
);

await a.shutdown();
console.log(process.exitCode ? '\n=> ✗ NUDGE BROKEN' : '\n=> ✓ NUDGE OK');
process.exit(process.exitCode ?? 0);
