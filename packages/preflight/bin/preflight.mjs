#!/usr/bin/env node
import { drivers } from '@harness-bus/drivers';
import {
  authGuidance,
  buildManifest,
  formatAuthReport,
  formatReport,
  installFrom,
  manifestPath,
  probeAuthAsync,
  readProbes,
  repairPlan,
  repairTool,
  scanInstall,
  runHealthChecks,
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

let { roots, detected, binaries } = scanInstall(node);
const chosenDrivers = Object.values(drivers).filter((d) => !types || types.includes(d.type));
const infoOut = flag('json') ? (...m) => console.error(...m) : (...m) => console.log(...m);

if (command === 'install') {
  const pin = flag('pin');
  const plans = chosenDrivers.map(({ type }) => ({ type, ...repairPlan(type, { detected, binaries }, { pin }) }));
  const missingBins = Object.values(binaries).filter((b) => b.status === 'missing' && (!types || b.types.some((t) => types.includes(t))));
  for (const b of missingBins) infoOut(b.name + ' needs its standalone installer.');
  const packages = plans.flatMap((p) => p.packages);
  for (const plan of plans) {
    if (plan.command) infoOut('  ' + plan.command.cmd + ' ' + plan.command.args.join(' '));
  }
  if (!flag('yes')) {
    if (flag('json')) console.log(JSON.stringify({ dryRun: true, plan: plans.length === 1 ? plans[0] : { packages, plans }, missingBins: missingBins.map((b) => b.name) }));
    else infoOut(packages.length ? 'Preview only. --yes downloads npm packages and may run install scripts.' : 'nothing to install');
    exitClean(flag('strict') && (packages.length || missingBins.length) ? 1 : 0);
    await new Promise(() => {});
  }
  for (const plan of plans) {
    if (!plan.command && !types) continue;
    try {
      const result = await repairTool(plan.type, { pin, authorize: () => true, stdio: flag('json') ? ['ignore', 'ignore', 'inherit'] : 'inherit' });
      if (!result.ok) throw new Error('installation incomplete');
    } catch (err) {
      console.error(plan.type + ': ' + err.message);
      process.exitCode = 1;
    }
  }
  ({ roots, detected, binaries } = scanInstall(node));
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
  exitClean(results.some((r) => !r.ok && (types || !r.skipped)) ? 1 : 0);
  await new Promise(() => {});
}

async function authResults(rows, checkFiles) {
  const install = installFrom(detected, node, binaries);
  const rowOf = Object.fromEntries(rows.map((r) => [r.type, r]));
  return Promise.all(
    chosenDrivers.map(async (d) => {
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
  if (results.some((r) => !r.ok && (types || !r.skipped))) process.exitCode = 1;
}

const summaryDrivers =
  (command === 'check' || command === 'install') && types ? Object.fromEntries(chosenDrivers.map((d) => [d.type, d])) : drivers;
const rows = summarize(summaryDrivers, detected, process.env, readProbes(), binaries);

if (command === 'write' || (command === 'install' && flag('yes') && !process.exitCode)) {
  const file = writeManifest(manifestPath(), buildManifest({ node, detected, binaries }));
  if (!flag('json')) console.log(`\nmanifest written: ${file}`);
}

if (flag('json')) {
  const auth = flag('with-auth') ? { node, results: await authResults(rows, 'no-status-only') } : undefined;
  console.log(JSON.stringify({ node, roots, rows, auth }, null, 2));
} else {
  console.log((command === 'check' ? '' : '\n') + formatReport({ node, roots, rows }));
  if (rows.some((r) => r.status === 'missing' || r.status === 'broken') && command === 'check') {
    const selection = (types ?? []).map((type) => ` --type ${type}`).join('');
    console.log(`\nmissing/broken CLIs can be installed at their verified versions: preflight install${selection} --yes   (only into ~/.harness-bus/global/tools, not globally)`);
  }
}

exitClean(flag('strict') && rows.some((r) => r.status === 'missing' || r.status === 'broken') ? 1 : process.exitCode ?? 0);

function readHelp() {
  return [
    'preflight [check|write|health|auth|probe|install] [--yes] [--pin] [--type a,b] [--json] [--strict] [--with-auth]',
    '  --type   select CLIs by name, e.g. --type codex --type claude or --type "codex,claude"',
    '  check    report only (default)',
    '  write    report, and write the manifest the daemon reads',
    '  health   start each installed adapter and verify ACP initialize handshake (zero model cost)',
    '  auth     report whether each CLI is logged in, and how to log it in (zero model cost)',
    '  probe    run the behaviour probes (real models; opt-in)',
    '  install  show what would be installed; with --yes install the verified versions of what is missing into ~/.harness-bus/global/tools',
  ].join('\n');
}
