import '../lib/isolate.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

process.env.AGENTD_CANCEL_GRACE_MS = '1000';
const { buildInstance } = await import('../../core/pool/index.mjs');
const { check } = await import('../lib/scheduler.mjs');
const { isProcessAlive, waitForProcessExit } = await import('../../core/base/index.mjs');
const { sleep, withTmp } = await import('../lib/helpers.mjs');
const { writeFakeAcp } = await import('../lib/fake-acp.mjs');

console.log('\n=== forced stop ===\n');

await withTmp('agentd-force-', async (dir) => {
  const pidFile = join(dir, 'grandchild.pid');
  const script = writeFakeAcp(dir, {
    imports: "import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';",
    onPrompt: `
      if (text === 'hang') {
        const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true });
        writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
      } else { say('fine'); endTurn(m.id); }`,
  });

  const a = buildInstance({ id: 'force-test', type: 'dsh', cwd: dir });
  a.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });
  let exits = 0;
  a.onExit = () => exits++;
  const stops = [];
  a.onForcedStop = (info) => stops.push(info);
  const run = (text, idleMs = 700) => a.startPrompt(text, { timeoutMs: idleMs }).done.then((r) => r, (e) => e);

  const first = await run('ok');
  check('a normal task works', first.text === 'fine' && first.metrics.outcome === 'done', first.message ?? first.text);
  const pid1 = a.child.pid;

  const t0 = Date.now();
  const hung = await run('hang');
  const took = Date.now() - t0;
  check('the hung task fails', hung instanceof Error, hung.message);
  check('it ended as a timeout', hung.metrics?.outcome === 'timeout', hung.metrics?.outcome);
  check('it is marked as forced', hung.metrics?.forced === true);
  check('the message says the process was stopped', /process was stopped/.test(hung.message), hung.message);
  check('it took the idle limit plus the grace period, not longer', took > 1500 && took < 4500, `${took} ms`);
  check('the attention list says forced_stop', JSON.stringify(hung.metrics?.attention).includes('forced_stop'));

  await sleep(1500);
  check('the agent process is gone', await waitForProcessExit(pid1));
  const grandchild = Number(readFileSync(pidFile, 'utf8'));
  check('so is the process it started', await waitForProcessExit(grandchild), `pid ${grandchild}`);
  check('the stop is not reported as a crash', exits === 0, `${exits} exit events`);
  check('a forced-stop notice was raised', stops.length === 1 && stops[0].forcedStops === 1, JSON.stringify(stops));

  const again = await run('ok');
  check('the next task starts a fresh process and works', again.text === 'fine' && a.spawnCount === 2, again.message ?? `spawns ${a.spawnCount}`);

  for (let i = 0; i < 2; i++) await run('hang');
  check('killed three times: marked unstable', a.unstable === true && a.status().unstable === true);
  const spawnsBefore = a.spawnCount;
  const refused = await run('ok');
  check('an unstable executor refuses work at once', refused instanceof Error && refused.metrics?.outcome === 'unstable', refused.message ?? refused.text);
  check('and starts no process for it', a.spawnCount === spawnsBefore);

  a.recover();
  const back = await run('ok');
  check('after recovery it works again', back.text === 'fine' && !a.unstable, back.message ?? back.text);

  await a.shutdown();
  await sleep(500);
  const leftover = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
  if (leftover && isProcessAlive(leftover)) process.kill(leftover);
});

console.log(process.exitCode ? '\n=> ✗ FORCED STOP BROKEN' : '\n=> ✓ FORCED STOP OK');
process.exit(process.exitCode ?? 0);
