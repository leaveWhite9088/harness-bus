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
if (args.some((arg) => ['--help', '--h', '-h'].includes(arg))) {
  console.log(readHelp());
  exitClean(0);
  await new Promise(() => {});
}

function parseOptions(argv) {
  const flags = new Set();
  const selected = new Set();
  let command;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--type' || arg.startsWith('--type=')) {
      const raw = arg === '--type' ? argv[++i] : arg.slice('--type='.length);
      if (!raw || raw.startsWith('-')) throw new Error('missing value for --type');
      for (const value of raw.split(',')) {
        const type = value.trim();
        if (!type) throw new Error('missing value for --type');
        if (!Object.hasOwn(drivers, type)) throw new Error(`unknown CLI "${type}". Known CLIs: ${Object.keys(drivers).join(', ')}`);
        selected.add(type);
      }
    } else if (['--yes', '--pin', '--json', '--strict', '--with-auth'].includes(arg)) {
      flags.add(arg);
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option "${arg}"`);
    } else if (command) {
      throw new Error(`unexpected argument "${arg}"`);
    } else if (!['check', 'write', 'install', 'probe', 'health', 'auth'].includes(arg)) {
      throw new Error(`unknown command "${arg}"`);
    } else {
      command = arg;
    }
  }
  return { command: command ?? 'check', types: selected.size ? [...selected] : null, flag: (name) => flags.has(`--${name}`) };
}

let options;
try {
  options = parseOptions(args);
} catch (err) {
  console.error(err.message);
  console.error(readHelp());
  exitClean(2);
  await new Promise(() => {});
}
const { command, types, flag } = options;

const node = process.env.MCODE_NODE_BIN || process.execPath;
const chosenDrivers = Object.values(drivers).filter((d) => !types || types.includes(d.type));
const tools = chosenDrivers.filter((d) => d.install?.kind !== 'service');
const services = chosenDrivers.filter((d) => d.install?.kind === 'service');

function look() {
  if (!tools.length && command !== 'write') return { roots: [], detected: {}, binaries: {} };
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

if (command === 'install' && tools.length) {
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
  const failed = types
    ? types.some((type) => !results.some((r) => r.type === type && r.ok === true && !r.skipped))
    : results.some((r) => !r.skipped && !r.ok);
  exitClean(failed ? 1 : 0);
  await new Promise(() => {});
}

async function authResults(rows, checkFiles) {
  const install = installFrom(detected, node, binaries);
  const rowOf = Object.fromEntries(rows.map((r) => [r.type, r]));
  return Promise.all(
    tools.map(async (d) => {
      const { status, native, adapter, packages, repairCommand } = rowOf[d.type];
      const installed = status !== 'missing' && status !== 'broken';
      const probe = await probeAuthAsync(d, { install, installed, checkFiles });
      return {
        ...probe,
        ...(!installed && adapter ? { native, adapter, adapterStatus: packages.find((p) => p.name === adapter).status, repairCommand } : {}),
        guidance: authGuidance(d, probe),
      };
    }),
  );
}

if (command === 'auth') {
  const results = await authResults(summarize(tools, detected, process.env, null, binaries), true);
  console.log(flag('json') ? JSON.stringify({ node, results }, null, 2) : formatAuthReport({ results }));
  exitClean(flag('strict') && results.some((r) => r.installed && r.state === 'unauthenticated') ? 1 : 0);
  await new Promise(() => {});
}

if (command === 'probe') {
  if (tools.length) infoOut(`probing ${tools.map((d) => d.type).join(', ')} (real models, a few short prompts each; this takes a minute or two)\n`);
  const results = await runProbes({ drivers: chosenDrivers, detected, binaries, node, log: (l) => infoOut(l) });
  infoOut('');
  for (const r of results) {
    infoOut(r.skipped ? `- ${r.type.padEnd(9)} skipped, ${r.skipped}` : `${r.ok ? '✓' : '✗'} ${r.type.padEnd(9)} ${r.checks.map((c) => `${c.ok ? '✓' : '✗'}${c.id}`).join('  ')}`);
  }
  infoOut('');
  if (results.some((r) => !r.skipped && !r.ok)) process.exitCode = 1;
}

const health = command === 'check' ? await runHealthChecks({ drivers: services, detected, binaries, node }) : [];
const rows = summarize(command === 'write' ? drivers : chosenDrivers, detected, process.env, tools.length ? readProbes() : null, binaries, health);

const incomplete = rows.some((r) => r.status === 'missing' || r.status === 'broken');
// npm can exit successfully after skipping an optional platform package.
const failedInstall = command === 'install' && flag('yes') && types && incomplete;
if (command === 'write' || (command === 'install' && tools.length && flag('yes') && !failedInstall)) {
  const file = writeManifest(manifestPath(), buildManifest({ node, detected, binaries }));
  if (!flag('json')) console.log(`\nmanifest written: ${file}`);
}

if (flag('json')) {
  const auth = flag('with-auth') ? { node, results: await authResults(rows, 'no-status-only') } : undefined;
  console.log(JSON.stringify({ node, roots, rows, auth }, null, 2));
} else {
  console.log((command === 'check' ? '' : '\n') + formatReport({ node, roots, rows }));
  if (incomplete && command === 'check') {
    const selection = types ? tools.map((d) => ` --type ${d.type}`).join('') : '';
    console.log(`\nmissing/broken CLIs can be installed at their verified versions: preflight install${selection} --yes   (only into ~/.harness-bus/global/tools, not globally)`);
  }
}

const failedService = health.some((r) => !r.ok && (types || !r.skipped));
exitClean(failedInstall || (flag('strict') && (incomplete || failedService)) ? 1 : process.exitCode ?? 0);

function readHelp() {
  return [
    'preflight [check|write|health|auth|probe|install] [--yes] [--pin] [--type a,b] [--json] [--strict] [--with-auth]',
    '  --type   select CLIs by name, e.g. --type codex --type claude or --type "codex,claude"',
    '  check    report installed tools and check local service identity (default)',
    '  write    report, and write the manifest the daemon reads',
    '  health   verify adapter initialization or local service identity (zero model cost)',
    '  auth     report whether each CLI is logged in, and how to log it in (zero model cost)',
    '  probe    run the behaviour probes (real models; opt-in)',
    '  install  show what would be installed; with --yes install the verified versions of what is missing into ~/.harness-bus/global/tools',
  ].join('\n');
}
