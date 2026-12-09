import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const UNIT_DIR = join(ROOT, 'test', 'unit');
const PRIORITY = ['layers-test.mjs', 'ops-test.mjs', 'static-guards-test.mjs', 'security-audit-test.mjs'];

const all = readdirSync(UNIT_DIR)
  .filter((f) => f.endsWith('-test.mjs'))
  .sort();
const ordered = [
  ...PRIORITY.filter((f) => all.includes(f)),
  ...all.filter((f) => !PRIORITY.includes(f)),
];

let passed = 0;
for (const file of ordered) {
  const r = spawnSync(process.execPath, [join(UNIT_DIR, file)], { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`\n=> ✗ UNIT SUITE FAILED at ${file} (${passed}/${ordered.length} passed)`);
    process.exit(r.status ?? 1);
  }
  passed += 1;
}

console.log(`\n=> ✓ ALL ${passed}/${ordered.length} UNIT SUITES PASSED`);
