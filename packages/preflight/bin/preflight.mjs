import { existsSync } from 'node:fs';
import { drivers, wantedBinaries, wantedPackages } from '@harness-bus/drivers';
import {
  authGuidance,
  buildManifest,
  defaultBinDirs,
  defaultRoots,
  detectBinaries,
  detectPackages,
  formatAuthReport,
  formatReport,
  installFrom,
  installPlan,
  manifestPath,
  ownPrefix,
  probeAuthAsync,
  readProbes,
  runHealthChecks,
  runInstall,
  runProbes,
  summarize,
  writeManifest,
} from '../src/index.mjs';

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const value = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : null;
};
const command = args.find((a) => !a.startsWith('-') && a !== value('type')) ?? 'check';
const wantsHelp = flag('help') || flag('h') || args.includes('-h');

if (wantsHelp || !['check', 'write', 'install', 'probe', 'health', 'auth'].includes(command)) {
  console.log(readHelp());
  process.exit(wantsHelp ? 0 : 2);
}

const types = value('type') ? value('type').split(',').map((s) => s.trim()).filter(Boolean) : null;
for (const t of types ?? []) {
  if (!drivers[t]) {
    console.error(`unknown CLI "${t}"; known: ${Object.keys(drivers).join(', ')}`);
    process.exit(2);
  }
}

const node = process.env.MCODE_NODE_BIN || process.execPath;

function look() {
  const roots = defaultRoots(node);
  const detected = detectPackages(wantedPackages(), roots);
  const binaries = detectBinaries(wantedBinaries(), defaultBinDirs());
  return { roots: roots.map((r) => ({ ...r, exists: existsSync(r.path) })), detected, binaries };
}

let { roots, detected, binaries } = look();

if (command === 'install') {
  const plan = installPlan({ detected, prefix: ownPrefix(), types, pin: flag('pin') });
  const missingBins = Object.values(binaries).filter((b) => b.status === 'missing' && (!types || b.types.some((t) => types.includes(t))));
  if (missingBins.length) {
    console.log(`note: ${missingBins.map((b) => b.name).join(', ')} is a standalone binary (not an npm package): install it with its own installer.`);
  }
  if (!plan.packages.length) {
    console.log('nothing to install' + (flag('pin') ? '' : ' (packages found at another version are left alone; --pin installs the verified one too)'));
  } else {
    console.log(`would install into ${plan.prefix}/node_modules:`);
    for (const p of plan.packages) console.log(`  ${p.name}@${p.version}  (${p.status})`);
    console.log(`  command: ${plan.command.cmd} ${plan.command.args.join(' ')}`);
    if (!flag('yes')) {
      console.log('\nthis changes nothing without --yes: it downloads from the npm registry and runs the packages\' install scripts.');
      process.exit(0);
    }
    const code = runInstall(plan);
    if (code !== 0) {
      console.error(`\nnpm exited with ${code}; nothing was recorded`);
      process.exit(code);
    }
    ({ roots, detected, binaries } = look());
  }
}

if (command === 'health') {
  const chosen = Object.values(drivers).filter((d) => !types || types.includes(d.type));
  const results = await runHealthChecks({ drivers: chosen, detected, binaries, node });
  if (flag('json')) {
    console.log(JSON.stringify({ node, results }, null, 2));
  } else {
    for (const r of results) {
      if (r.skipped) console.log(`· ${r.type.padEnd(9)} skipped (${r.skipped})`);
      else if (r.ok) console.log(`✓ ${r.type.padEnd(9)} ready (${r.agent}, ${r.ms}ms)`);
      else console.log(`✗ ${r.type.padEnd(9)} failed (${r.ms}ms): ${r.error}`);
    }
  }
  process.exit(results.some((r) => !r.skipped && !r.ok) ? 1 : 0);
}

if (command === 'auth') {
  const chosen = Object.values(drivers).filter((d) => !types || types.includes(d.type));
  const install = installFrom(detected, node, binaries);
  const statusOf = Object.fromEntries(summarize(drivers, detected, process.env, null, binaries).map((r) => [r.type, r.status]));
  const results = await Promise.all(
    chosen.map(async (d) => {
      const installed = statusOf[d.type] !== 'missing' && statusOf[d.type] !== 'broken';
      const probe = await probeAuthAsync(d, { env: process.env, install, installed });
      return { ...probe, guidance: authGuidance(d, probe) };
    }),
  );
  if (flag('json')) {
    console.log(JSON.stringify({ node, results }, null, 2));
  } else {
    console.log(formatAuthReport({ results }));
  }
  process.exit(flag('strict') && results.some((r) => r.installed && r.state === 'unauthenticated') ? 1 : 0);
}

if (command === 'probe') {
  const chosen = Object.values(drivers).filter((d) => !types || types.includes(d.type));
  console.log(`probing ${chosen.map((d) => d.type).join(', ')} (real models, a few short prompts each; this takes a minute or two)
`);
  const results = await runProbes({ drivers: chosen, detected, binaries, node, log: (l) => console.log(l) });
  console.log('');
  for (const r of results) {
    console.log(r.skipped ? `- ${r.type.padEnd(9)} skipped, ${r.skipped}` : `${r.ok ? '✓' : '✗'} ${r.type.padEnd(9)} ${r.checks.map((c) => `${c.ok ? '✓' : '✗'}${c.id}`).join('  ')}`);
  }
  console.log('');
  if (results.some((r) => !r.skipped && !r.ok)) process.exitCode = 1;
}

const rows = summarize(drivers, detected, process.env, readProbes(), binaries);

if (command === 'write' || (command === 'install' && flag('yes'))) {
  const file = writeManifest(manifestPath(), buildManifest({ node, detected, binaries }));
  if (!flag('json')) console.log(`\nmanifest written: ${file}`);
}

if (flag('json')) {
  console.log(JSON.stringify({ node, roots, rows }, null, 2));
} else {
  console.log((command === 'check' ? '' : '\n') + formatReport({ node, roots, rows }));
  if (rows.some((r) => r.status === 'missing' || r.status === 'broken') && command === 'check') {
    console.log('\nmissing/broken CLIs can be installed at their verified versions: preflight install --yes   (only into ~/.harness-bus/global/tools, not globally)');
  }
}

process.exit(flag('strict') && rows.some((r) => r.status === 'missing' || r.status === 'broken') ? 1 : process.exitCode ?? 0);

function readHelp() {
  return [
    'preflight [check|write|health|auth|probe|install] [--yes] [--pin] [--type a,b] [--json] [--strict]',
    '  check    report only (default)',
    '  write    report, and write the manifest the daemon reads',
    '  health   start each installed adapter and verify ACP initialize handshake (zero model cost)',
    '  auth     report whether each CLI is logged in, and how to log it in (zero model cost)',
    '  probe    run the behaviour probes (real models; opt-in)',
    '  install  show what would be installed; with --yes install the verified versions of what is missing into ~/.harness-bus/global/tools',
  ].join('\n');
}
