import '../lib/isolate.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildInstance } from '../../core/pool/index.mjs';
import { check } from '../lib/scheduler.mjs';
import { withTmp } from '../lib/helpers.mjs';
import { writeFakeAcp } from '../lib/fake-acp.mjs';

console.log('\n=== start retry ===\n');

await withTmp('agentd-retry-', async (dir) => {
  const counter = join(dir, 'count');
  writeFileSync(counter, '0');
  const script = writeFakeAcp(dir, {
    imports: "import { readFileSync, writeFileSync } from 'node:fs';",
    setup: `const f = ${JSON.stringify(counter)}; const n = Number(readFileSync(f, 'utf8')) + 1; writeFileSync(f, String(n)); if (n <= Number(process.argv[2])) { console.error('boom: lock held by another process'); process.exit(1); }`,
  });
  const make = (id, failFirst) => {
    const a = buildInstance({ id, type: 'dsh', cwd: dir });
    a.spec.launch = () => ({ cmd: process.execPath, args: [script, String(failFirst)], env: {}, missing: [] });
    return a;
  };

  const dead = make('retry-dead', 99);
  await dead._init().then(
    () => check('a process that never starts fails', false),
    (e) => {
      check('failure says it could not start', /could not start/.test(e.message), e.message);
      check('failure carries the stderr tail', /lock held/.test(e.message), e.message);
    },
  );
  check('it was tried three times', dead.spawnCount === 3, `${dead.spawnCount}`);

  writeFileSync(counter, '0');
  const flaky = make('retry-flaky', 1);
  const caps = await flaky._init().then(() => 'ok', (e) => e.message);
  check('a process that dies once starts on the retry', caps === 'ok', String(caps));
  check('it took two spawns', flaky.spawnCount === 2, `${flaky.spawnCount}`);
  await flaky.shutdown();

  writeFileSync(counter, '0');
  const later = make('retry-later', 3);
  await later._init().catch(() => {});
  const again = await later._init().then(() => 'ok', (e) => e.message);
  check('a failed start does not poison the instance', again === 'ok', String(again));
  await later.shutdown();
});

console.log(process.exitCode ? '\n=> ✗ START RETRY BROKEN' : '\n=> ✓ START RETRY OK');
process.exit(process.exitCode ?? 0);
