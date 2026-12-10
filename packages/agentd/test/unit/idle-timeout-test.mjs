import '../lib/isolate.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildInstance } from '../../core/pool/index.mjs';
import { controlTimeoutMs, stuckToolMs } from '../../core/env/index.mjs';
import { check } from '../lib/scheduler.mjs';
import { withEnv, withTmp } from '../lib/helpers.mjs';
import { writeFakeAcp } from '../lib/fake-acp.mjs';

console.log('\n=== idle timeout ===\n');

await withTmp('agentd-idle-', async (dir) => {
  const cancelled = join(dir, 'cancelled');
  const script = writeFakeAcp(dir, {
    imports: "import { writeFileSync } from 'node:fs';",
    setup: 'let silentId = null;',
    asyncLoop: true,
    onCancel: `writeFileSync(${JSON.stringify(cancelled)}, 'yes'); if (silentId != null) { const cid = silentId; silentId = null; endTurn(cid, 'cancelled'); }`,
    onPrompt: `
      if (text === 'chatty') { for (let i = 0; i < 8; i++) { say('x'); await wait(400); } endTurn(m.id); }
      else if (text === 'tool') {
        silentId = m.id;
        upd({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'build', status: 'in_progress' });
        await wait(3000);
        if (silentId === m.id) { silentId = null; upd({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }); say('built'); endTurn(m.id); }
      } else silentId = m.id;`,
  });

  const a = buildInstance({ id: 'idle-test', type: 'dsh', cwd: dir });
  a.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });
  const run = (text, idleMs) => a.startPrompt(text, { timeoutMs: idleMs }).done.then((r) => r, (e) => e);

  const t0 = Date.now();
  const chatty = await run('chatty', 1500);
  check('a run that keeps reporting progress outlives the idle limit', !(chatty instanceof Error) && Date.now() - t0 > 3000, chatty.message ?? `${Date.now() - t0} ms`);

  const toolDefault = await withEnv({ AGENTD_IDLE_RUN_MS: '1000' }, () => a.startPrompt('tool').done.then((r) => r, (e) => e));
  check('a running tool call is not silence under default idle timeout', !(toolDefault instanceof Error), toolDefault.message);

  const tExplicitTool = Date.now();
  const toolTight = await run('tool', 1000);
  check('explicit per-run timeoutMs also tightens single-tool wait rather than hanging for 5 min', toolTight instanceof Error && /no sign of life/.test(toolTight.message) && Date.now() - tExplicitTool < 4000, toolTight instanceof Error ? toolTight.message : 'unexpectedly succeeded');

  check(
    'timeout precedence aligns default/explicit/override/hard-cap and tightens control RPC timeout to 60s',
    controlTimeoutMs() === 60_000 &&
      stuckToolMs({ idleMs: 600_000, explicitTimeout: false }) === 300_000 &&
      stuckToolMs({ idleMs: 900_000, explicitTimeout: true }) === 900_000 &&
      stuckToolMs({ idleMs: 60_000, explicitTimeout: true }) === 60_000 &&
      stuckToolMs({ idleMs: 99_999_999, explicitTimeout: true, hardCapMs: 7_200_000 }) === 7_200_000,
  );

  const t1 = Date.now();
  const silent = await run('silent', 1000);
  check('a silent agent times out', silent instanceof Error && /no activity/.test(silent.message), silent.message);
  check('the agent was told to cancel', existsSync(cancelled));
  check('it gave up soon after the idle limit', Date.now() - t1 < 4000, `${Date.now() - t1} ms`);
  check('the failure is classified as a timeout', /timeout/.test(JSON.stringify(silent.metrics?.attention ?? [])), JSON.stringify(silent.metrics?.attention));

  await a.shutdown();
});

console.log(process.exitCode ? '\n=> ✗ IDLE TIMEOUT BROKEN' : '\n=> ✓ IDLE TIMEOUT OK');
process.exit(process.exitCode ?? 0);
