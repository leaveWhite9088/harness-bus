import '../lib/isolate.mjs';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInstance } from '../../core/pool/index.mjs';
import { controlTimeoutMs, stuckToolMs } from '../../core/env/index.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== idle timeout ===\n');

const dir = mkdtempSync(join(tmpdir(), 'agentd-idle-'));
const cancelled = join(dir, 'cancelled');
const script = join(dir, 'fake.mjs');
writeFileSync(
  script,
  `
import { writeFileSync } from 'node:fs';
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let silentId = null;
process.stdin.on('data', async (d) => {
  for (const line of String(d).split(String.fromCharCode(10)).filter(Boolean)) {
    const m = JSON.parse(line);
    if (m.method === 'initialize') send({ id: m.id, result: { agentInfo: { name: 'fake' }, agentCapabilities: {} } });
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'S1' } });
    else if (m.method === 'session/cancel') {
      writeFileSync(${JSON.stringify(cancelled)}, 'yes');
      if (silentId != null) {
        const cid = silentId;
        silentId = null;
        send({ id: cid, result: { stopReason: 'cancelled' } });
      }
    } else if (m.method === 'session/prompt') {
      const text = m.params.prompt[0].text;
      const update = (u) => send({ method: 'session/update', params: { sessionId: 'S1', update: u } });
      if (text === 'chatty') {
        for (let i = 0; i < 8; i++) { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } }); await wait(400); }
        send({ id: m.id, result: { stopReason: 'end_turn' } });
      } else if (text === 'tool') {
        silentId = m.id;
        update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'build', status: 'in_progress' });
        await wait(3000);
        if (silentId === m.id) {
          silentId = null;
          update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'built' } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      } else silentId = m.id;
    }
  }
});
`,
);

const a = buildInstance({ id: 'idle-test', type: 'dsh', cwd: dir });
a.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });

const run = (text, idleMs) => a.startPrompt(text, { timeoutMs: idleMs }).done.then((r) => r, (e) => e);

const t0 = Date.now();
const chatty = await run('chatty', 1500);
check('a run that keeps reporting progress outlives the idle limit', !(chatty instanceof Error) && Date.now() - t0 > 3000, chatty.message ?? `${Date.now() - t0} ms`);

// Default run (no explicit per-run timeoutMs) keeps 5m tool timeout even when idle env is shorter: running tool is not silence.
const prevIdleEnv = process.env.AGENTD_IDLE_RUN_MS;
process.env.AGENTD_IDLE_RUN_MS = '1000';
const toolDefault = await a.startPrompt('tool').done.then((r) => r, (e) => e);
if (prevIdleEnv === undefined) delete process.env.AGENTD_IDLE_RUN_MS;
else process.env.AGENTD_IDLE_RUN_MS = prevIdleEnv;
check('a running tool call is not silence under default idle timeout', !(toolDefault instanceof Error), toolDefault.message);

// Explicit per-run timeoutMs governs BOTH idle silence and single-tool execution (can expand above 5m or tighten below 5m).
const tExplicitTool = Date.now();
const toolTight = await run('tool', 1000);
check(
  'explicit per-run timeoutMs also tightens single-tool wait rather than hanging for 5 min',
  toolTight instanceof Error && /no sign of life/.test(toolTight.message) && Date.now() - tExplicitTool < 4000,
  toolTight instanceof Error ? toolTight.message : 'unexpectedly succeeded',
);

// Timeout precedence hierarchy assertions
check(
  'timeout precedence aligns default/explicit/override/hard-cap and tightens control RPC timeout to 60s',
  controlTimeoutMs() === 60_000 &&
    stuckToolMs({ idleMs: 600_000, explicitTimeout: false }) === 300_000 &&
    stuckToolMs({ idleMs: 900_000, explicitTimeout: true }) === 900_000 &&
    stuckToolMs({ idleMs: 60_000, explicitTimeout: true }) === 60_000 &&
    stuckToolMs({ idleMs: 99_999_999, explicitTimeout: true, hardCapMs: 7_200_000 }) === 7_200_000,
  JSON.stringify({
    ctrl: controlTimeoutMs(),
    defHigh: stuckToolMs({ idleMs: 600_000, explicitTimeout: false }),
    expBig: stuckToolMs({ idleMs: 900_000, explicitTimeout: true }),
    expSmall: stuckToolMs({ idleMs: 60_000, explicitTimeout: true }),
    capped: stuckToolMs({ idleMs: 99_999_999, explicitTimeout: true, hardCapMs: 7_200_000 }),
  }),
);

const t1 = Date.now();
const silent = await run('silent', 1000);
check('a silent agent times out', silent instanceof Error && /no activity/.test(silent.message), silent.message);
check('the agent was told to cancel', existsSync(cancelled));
check('it gave up soon after the idle limit', Date.now() - t1 < 4000, `${Date.now() - t1} ms`);
check('the failure is classified as a timeout', /timeout/.test(JSON.stringify(silent.metrics?.attention ?? [])), JSON.stringify(silent.metrics?.attention));

await a.shutdown();
console.log(process.exitCode ? '\n=> ✗ IDLE TIMEOUT BROKEN' : '\n=> ✓ IDLE TIMEOUT OK');
process.exit(process.exitCode ?? 0);
