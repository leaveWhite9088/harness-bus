#!/usr/bin/env node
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

for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    if (err?.code === 'EPIPE') process.exit(0);
  });
}

function exitClean(code) {
  process.exitCode = code;
  const done = () => process.exit(code);
  const flushErr = () => {
    if (!process.stderr.writable || process.stderr.destroyed) done();
    else process.stderr.write('', done);
  };
  if (!process.stdout.writable || process.stdout.destroyed) flushErr();
  else process.stdout.write('', flushErr);
}

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const optOf = (n) => {
  const prefix = `--${n}=`;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === `--${n}`) {
      const next = args[i + 1];
      return next && !next.startsWith('-') ? { value: next, valueIdx: i + 1, missing: false } : { value: null, valueIdx: -1, missing: true };
    }
    if (a.startsWith(prefix)) {
      const v = a.slice(prefix.length).trim();
      return v ? { value: v, valueIdx: -1, missing: false } : { value: null, valueIdx: -1, missing: true };
    }
  }
  return { value: null, valueIdx: -1, missing: false };
};
const typeOpt = optOf('type');
const command = args.find((a, idx) => !a.startsWith('-') && idx !== typeOpt.valueIdx) ?? 'check';
const wantsHelp = flag('help') || flag('h') || args.includes('-h');

if (wantsHelp || !['check', 'write', 'install', 'probe', 'health', 'auth'].includes(command)) {
  console.log(readHelp());
  exitClean(wantsHelp ? 0 : 2);
} else if (typeOpt.missing) {
  console.error('missing value for --type');
  exitClean(2);
} else {
  const types = typeOpt.value ? typeOpt.value.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const badType = (types ?? []).find((t) => !drivers[t]);
  if (badType) {
    console.error(`unknown CLI "${badType}"; known: ${Object.keys(drivers).join(', ')}`);
    exitClean(2);
  }
}

const types = typeOpt.value ? typeOpt.value.split(',').map((s) => s.trim()).filter(Boolean) : null;
if (process.exitCode !== undefined || wantsHelp) await new Promise(() => {});

const node = process.env.MCODE_NODE_BIN || process.execPath;

function look() {
  const roots = defaultRoots(node);
  const detected = detectPackages(wantedPackages(), roots);
  const dirs = defaultBinDirs();
  const binaries = detectBinaries(wantedBinaries(), dirs);
  const optional = Object.values(drivers).flatMap((d) => {
    const name = d.auth?.status?.optionalBin;
    return name ? [{ name, types: [d.type] }] : [];
  });
  for (const b of Object.values(detectBinaries(optional, dirs, { readVersion: () => null }))) {
    if (b.dir) binaries[b.name] = b;
  }
  return { roots: roots.map((r) => ({ ...r, exists: existsSync(r.path) })), detected, binaries };
}

let { roots, detected, binaries } = look();

const infoOut = flag('json') ? (...m) => console.error(...m) : (...m) => console.log(...m);

if (command === 'install') {
  const plan = installPlan({ detected, binaries, drivers, prefix: ownPrefix(), types, pin: flag('pin') });
  const missingBins = Object.values(binaries).filter((b) => b.status === 'missing' && (!types || b.types.some((t) => types.includes(t))));
  if (missingBins.length) {
    infoOut(`note: ${missingBins.map((b) => b.name).join(', ')} is a standalone binary (not an npm package): install it with its own installer.`);
  }
  if (!plan.packages.length) {
    infoOut('nothing to install' + (flag('pin') ? '' : ' (packages found at another version are left alone; --pin installs the verified one too)'));
  } else {
    infoOut(`would install into ${plan.prefix}/node_modules:`);
    for (const p of plan.packages) infoOut(`  ${p.name}@${p.version}  (${p.status})`);
    infoOut(`  command: ${plan.command.cmd} ${plan.command.args.join(' ')}`);
    if (!flag('yes')) {
      if (flag('json')) console.log(JSON.stringify({ dryRun: true, plan, missingBins: missingBins.map((b) => b.name) }, null, 2));
      else console.log('\nthis changes nothing without --yes: it downloads from the npm registry and runs the packages\' install scripts.');
      exitClean(0);
      await new Promise(() => {});
    }
    const code = runInstall(plan, { stdio: flag('json') ? ['ignore', 'ignore', 'inherit'] : 'inherit' });
    if (code !== 0) {
      console.error(`\nnpm exited with ${code}; nothing was recorded`);
      exitClean(code);
      await new Promise(() => {});
    }
    ({ roots, detected, binaries } = look());
  }
}

const chosenDrivers = Object.values(drivers).filter((d) => !types || types.includes(d.type));

if (command === 'health') {
  const results = await runHealthChecks({ drivers: chosenDrivers, detected, binaries, node });
  if (flag('json')) console.log(JSON.stringify({ node, results }, null, 2));
  else {
    for (const r of results) {
      if (r.skipped) console.log(`· ${r.type.padEnd(9)} skipped (${r.skipped})`);
      else if (r.ok) console.log(`✓ ${r.type.padEnd(9)} ready (${r.agent}, ${r.ms}ms)`);
      else console.log(`✗ ${r.type.padEnd(9)} failed (${r.ms}ms): ${r.error}`);
    }
  }
  exitClean(results.some((r) => !r.skipped && !r.ok) ? 1 : 0);
  await new Promise(() => {});
}

async function authResults(rows, checkFiles) {
  const install = installFrom(detected, node, binaries);
  const statusOf = Object.fromEntries(rows.map((r) => [r.type, r.status]));
  return Promise.all(
    chosenDrivers.map(async (d) => {
      const installed = statusOf[d.type] !== 'missing' && statusOf[d.type] !== 'broken';
      const wantFiles = checkFiles === true || (checkFiles === 'no-status-only' && !d.auth?.status);
      const probe = await probeAuthAsync(d, { install, installed, checkFiles: wantFiles });
      return { ...probe, guidance: authGuidance(d, probe) };
    }),
  );
}

if (command === 'auth') {
  const results = await authResults(summarize(drivers, detected, process.env, null, binaries), true);
  console.log(flag('json') ? JSON.stringify({ node, results }, null, 2) : formatAuthReport({ results }));
  exitClean(flag('strict') && results.some((r) => r.installed && r.state === 'unauthenticated') ? 1 : 0);
  await new Promise(() => {});
}

if (command === 'probe') {
  infoOut(`probing ${chosenDrivers.map((d) => d.type).join(', ')} (real models, a few short prompts each; this takes a minute or two)\n`);
  const results = await runProbes({ drivers: chosenDrivers, detected, binaries, node, log: (l) => infoOut(l) });
  infoOut('');
  for (const r of results) {
    infoOut(r.skipped ? `- ${r.type.padEnd(9)} skipped, ${r.skipped}` : `${r.ok ? '✓' : '✗'} ${r.type.padEnd(9)} ${r.checks.map((c) => `${c.ok ? '✓' : '✗'}${c.id}`).join('  ')}`);
  }
  infoOut('');
  if (results.some((r) => !r.skipped && !r.ok)) process.exitCode = 1;
}

const summaryDrivers =
  command === 'check' && types ? Object.fromEntries(chosenDrivers.map((d) => [d.type, d])) : drivers;
const rows = summarize(summaryDrivers, detected, process.env, readProbes(), binaries);

if (command === 'write' || (command === 'install' && flag('yes'))) {
  const file = writeManifest(manifestPath(), buildManifest({ node, detected, binaries }));
  if (!flag('json')) console.log(`\nmanifest written: ${file}`);
}

if (flag('json')) {
  const auth = flag('with-auth') ? { node, results: await authResults(rows, 'no-status-only') } : undefined;
  console.log(JSON.stringify({ node, roots, rows, auth }, null, 2));
} else {
  console.log((command === 'check' ? '' : '\n') + formatReport({ node, roots, rows }));
  if (rows.some((r) => r.status === 'missing' || r.status === 'broken') && command === 'check') {
    console.log('\nmissing/broken CLIs can be installed at their verified versions: preflight install --yes   (only into ~/.harness-bus/global/tools, not globally)');
  }
}

exitClean(flag('strict') && rows.some((r) => r.status === 'missing' || r.status === 'broken') ? 1 : process.exitCode ?? 0);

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
