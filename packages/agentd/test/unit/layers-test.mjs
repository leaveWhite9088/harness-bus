import { readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from '../lib/scheduler.mjs';
import { findGraphCycles, stripJsComments, walkFiles } from '../lib/source-scan.mjs';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const rel = (f) => relative(ROOT, f).replace(/\\/g, '/');
const sources = (dir) => walkFiles(dir, /\.(mjs|ts)$/);
const packagesOf = (file) =>
  [...stripJsComments(readFileSync(file, 'utf8')).matchAll(/\b(?:from|import)\s*\(?\s*['"](@harness-bus\/[^'"]+)['"]/g)].map((m) => m[1]);
const importsOf = (file) =>
  [...stripJsComments(readFileSync(file, 'utf8')).matchAll(/\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)].map((m) => rel(resolve(dirname(file), m[1])));

console.log('\n=== layers ===\n');

const scanDirs = ['core', 'daemon', 'client', 'pi-adapter', 'cli'].filter((d) => {
  try {
    return statSync(join(ROOT, d)).isDirectory();
  } catch {
    return false;
  }
});
const files = scanDirs.flatMap((d) => sources(join(ROOT, d)));
const graph = new Map(files.map((f) => [rel(f), importsOf(f)]));

const DEPS = {
  'core/base': [],
  'core/records': ['core/base'],
  'core/prompts': ['core/base'],
  'core/pi': ['core/base'],
  'core/env': ['core/base'],
  'core/providers': ['core/base', 'core/env'],
  'core/pool': ['core/base', 'core/records', 'core/env', 'core/providers'],
  'core/threads': ['core/base', 'core/prompts', 'core/records', 'core/env', 'core/providers', 'core/pool'],
};
const GROUPS = [
  ...Object.keys(DEPS),
  'core/pool/support',
  'core/pool/acp',
  'pi-adapter',
  'client',
  ...(scanDirs.includes('cli') ? ['cli'] : []),
];
const EXTRA_ENTRIES = new Set(['cli/hbus.mjs']);
const DRIVERS_ALLOWED = ['core/env/', 'core/providers/', 'core/pool/'];
const DAEMON_FS_ALLOWED = new Set(['daemon/server.mjs', 'daemon/lifecycle.mjs']);

const groupOf = (f) => [...GROUPS].sort((a, b) => b.length - a.length).find((g) => f.startsWith(`${g}/`)) ?? null;
const topGroupOf = (f) => Object.keys(DEPS).find((g) => f.startsWith(`${g}/`)) ?? null;
const entryOf = (g) => `${g}/index.mjs`;

const missing = GROUPS.map(entryOf).filter((f) => !graph.has(f));
check('every group has its index barrel', missing.length === 0, missing.join(', '));
const loose = [...graph.keys()].filter((f) => /^core\/[^/]+\.mjs$/.test(f));
check('nothing sits loose at the top of core/', loose.length === 0, loose.join(', '));

const violations = (rule, test) => {
  const bad = [];
  for (const [file, imports] of graph) for (const to of imports) if (test(file, to)) bad.push(`${file} -> ${to}`);
  return check(rule, bad.length === 0, bad.join('; '));
};

violations('outside a group, only its barrel index is imported', (from, to) => {
  const g = groupOf(to);
  return Boolean(g && !from.startsWith(`${g}/`) && to !== entryOf(g) && !EXTRA_ENTRIES.has(to));
});

violations('a group only reaches the groups listed for it', (from, to) => {
  const a = topGroupOf(from);
  const b = topGroupOf(to);
  return a && b && a !== b && !DEPS[a].includes(b);
});

violations('core/pool/support does not reach acp or top-level pool', (from, to) =>
  from.startsWith('core/pool/support/') && to.startsWith('core/pool/') && !to.startsWith('core/pool/support/'),
);
violations('core/pool/support only reaches base and env outside pool', (from, to) => {
  if (!from.startsWith('core/pool/support/')) return false;
  const b = topGroupOf(to);
  return b && b !== 'core/pool' && !['core/base', 'core/env'].includes(b);
});
violations('core/pool/acp does not reach top-level pool', (from, to) =>
  from.startsWith('core/pool/acp/') && to.startsWith('core/pool/') && !to.startsWith('core/pool/acp/') && !to.startsWith('core/pool/support/'),
);
violations('pi-adapter only reaches core/pi', (from, to) =>
  from.startsWith('pi-adapter/') && !to.startsWith('pi-adapter/') && to !== 'core/pi/index.mjs',
);
violations('client only reaches core/base outside itself', (from, to) =>
  from.startsWith('client/') && !to.startsWith('client/') && to !== 'core/base/index.mjs',
);
violations('cli only reaches client/index.mjs outside itself (plus preflight package)', (from, to) =>
  from.startsWith('cli/') && !to.startsWith('cli/') && to !== 'client/index.mjs',
);

violations('core imports nothing from the daemon, the client, the cli or the adapter', (from, to) => from.startsWith('core/') && !to.startsWith('core/'));
violations('cli imports nothing from core', (from, to) => from.startsWith('cli/') && to.startsWith('core/'));
violations('nothing imports the daemon from outside it', (from, to) => !from.startsWith('daemon/') && to.startsWith('daemon/'));
violations('the operation files do not import each other', (from, to) => from.startsWith('daemon/ops/') && to.startsWith('daemon/ops/') && from !== 'daemon/ops/index.mjs');

const daemonFs = files
  .map(rel)
  .filter((f) => f.startsWith('daemon/') && !DAEMON_FS_ALLOWED.has(f))
  .filter((f) => /\b(?:from|import)\s*\(?\s*['"](?:node:)?fs(?:\/promises)?['"]/.test(stripJsComments(readFileSync(join(ROOT, f), 'utf8'))));
check('daemon has no direct fs imports outside endpoint discovery files', daemonFs.length === 0, daemonFs.join(', '));

const entryProblems = [];
for (const g of GROUPS) {
  const file = entryOf(g);
  if (!graph.has(file)) continue;
  const code = stripJsComments(readFileSync(join(ROOT, file), 'utf8')).trim();
  for (const s of code.split(';').map((x) => x.trim()).filter(Boolean)) {
    if (!/^export\s+(\*|\{[^}]*\})\s+from\s+['"]\.\/[^'"]+['"]$/.test(s)) entryProblems.push(`${file}: ${s.slice(0, 60)}`);
  }
  for (const to of graph.get(file)) if (!to.startsWith(`${g}/`)) entryProblems.push(`${file} -> ${to}`);
}
check('an index barrel only re-exports files of its own group', entryProblems.length === 0, entryProblems.join('; '));

const usesDrivers = files.filter((f) => packagesOf(f).includes('@harness-bus/drivers')).map(rel);
check(
  'only env, providers, and pool use the drivers package',
  usesDrivers.every((f) => DRIVERS_ALLOWED.some((p) => f.startsWith(p))),
  usesDrivers.filter((f) => !DRIVERS_ALLOWED.some((p) => f.startsWith(p))).join(', '),
);
const driverPkgRefs = sources(join(ROOT, '..', 'drivers'))
  .filter((f) => !/[\\/]test[\\/]/.test(f))
  .flatMap((f) => packagesOf(f).map((spec) => ({ file: rel(f), spec })))
  .filter((x) => x.spec !== '@harness-bus/catalog');
const driverAgentdRefs = sources(join(ROOT, '..', 'drivers'))
  .filter((f) => !/[\\/]test[\\/]/.test(f))
  .filter((f) => /\.\.\/agentd/.test(stripJsComments(readFileSync(f, 'utf8'))));
check(
  'the drivers package imports nothing of the scaffold (only @harness-bus/catalog from Layer 0)',
  driverPkgRefs.length === 0 && driverAgentdRefs.length === 0,
  [...driverPkgRefs.map((x) => `${x.file} -> ${x.spec}`), ...driverAgentdRefs.map(rel)].join('; '),
);

const catalogProd = sources(join(ROOT, '..', 'catalog')).filter((f) => !/[\\/]test[\\/]/.test(f));
const badCatalogRefs = catalogProd.filter((f) => {
  const code = stripJsComments(readFileSync(f, 'utf8'));
  return /@harness-bus|\.\.\/|['"](?:node:)?(?:fs|child_process)(?:\/promises)?['"]/.test(code);
});
check(
  'the catalog package (Layer 0) has zero upward/internal dependencies and zero fs or process imports',
  catalogProd.length > 0 && badCatalogRefs.length === 0,
  badCatalogRefs.map(rel).join(', '),
);

const resolveNode = (spec) =>
  graph.has(spec)
    ? spec
    : spec.endsWith('.js') && graph.has(`${spec.slice(0, -3)}.ts`)
      ? `${spec.slice(0, -3)}.ts`
      : graph.has(`${spec}.ts`)
        ? `${spec}.ts`
        : graph.has(`${spec}.mjs`)
          ? `${spec}.mjs`
          : null;
const cycles = findGraphCycles(graph, resolveNode);
check('the agentd import graph has zero static cycles', cycles.length === 0, cycles.join('; '));

console.log(process.exitCode ? '\n=> ✗ LAYERS BROKEN' : '\n=> ✓ LAYERS OK');
process.exit(process.exitCode ?? 0);
