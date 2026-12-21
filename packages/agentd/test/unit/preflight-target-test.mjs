import '../lib/isolate.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCliSpec } from '@harness-bus/catalog';
import { parseJson, runHbus, withTmp, writeBinWrapper } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

await withTmp('hbus-preflight-target-', async (home) => {
  const bin = join(home, 'bin');
  const dataDir = join(home, 'data');
  const modules = join(dataDir, 'global', 'tools', 'node_modules');
  const manifest = join(dataDir, 'global', 'clis.json');
  const env = {
    HOME: home, USERPROFILE: home, AGENTD_DATA_DIR: dataDir, AGENTD_PIPE: '', AGENTD_PORT: '',
    AGENTD_CLIS_FILE: manifest, AGENTD_BIN_PATH: bin, AGENTD_NODE_MODULES: bin,
    CODEX_PATH: '', CODEX_BIN: '', CODEX_BINARY_PATH: '', CODEX_HOME: home,
    PATH: [bin, process.env.PATH].join(delimiter),
  };
  const preflight = fileURLToPath(new URL('../../../preflight/bin/preflight.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [preflight, ...args, '--json'], {
    env: { ...process.env, ...env }, encoding: 'utf8', timeout: 15_000,
  });
  const probe = () => runHbus(['doctor', '--probe', 'codex', '--json'], { env, dataDir });
  mkdirSync(bin);
  check('only targeted health checks fail for absent adapters',
    run('health').status === 0 && run('health', '--type', 'codex').status === 1 && probe().status === 1);

  // Simulate a successful npm exit that left the host's optional package out.
  const stub = join(home, 'npm.mjs');
  writeFileSync(stub, 'process.exit(0);');
  writeBinWrapper(bin, 'npm', stub);
  const pkg = getCliSpec('codex').packages[0];
  const platformPkg = '@openai/codex-' + process.platform + '-' + process.arch;
  const put = (name, meta) => {
    const dir = join(modules, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...meta }));
  };
  put(pkg.name, { version: pkg.version, dependencies: { '@openai/codex': '1.0.0' } });
  put('@openai/codex', { optionalDependencies: { [platformPkg]: '1.0.0' } });
  const broken = run('install', '--type', 'codex', '--yes');
  check('incomplete targeted install fails even without --strict and does not publish a manifest',
    broken.status === 1 && parseJson(broken.stdout)?.rows?.[0]?.status === 'broken' && !existsSync(manifest));
  const health = run('health', '--type', 'codex');
  const doctor = probe();
  check('both targeted probes identify the missing platform dependency',
    health.status === 1 && parseJson(health.stdout)?.results[0]?.skipped.includes(platformPkg) &&
    doctor.status === 1 && parseJson(doctor.stdout)?.health.results[0]?.skipped.includes(platformPkg));

  put(platformPkg);
  const other = getCliSpec('pi').packages[0];
  put(other.name, { version: other.version });
  const strict = run('install', '--type', 'codex', '--yes', '--strict');
  const rows = parseJson(strict.stdout)?.rows;
  check('strict install reports only the requested tool but preserves the full manifest',
    strict.status === 0 && rows?.length === 1 && rows[0].type === 'codex' && rows[0].status === 'ok' &&
    JSON.parse(readFileSync(manifest, 'utf8')).packages[other.name]);
  const entry = join(modules, pkg.name, 'dist');
  mkdirSync(entry);
  writeFileSync(join(entry, 'index.js'), 'process.exit(1);');
  check('a failed initialize request fails both targeted probes', run('health', '--type', 'codex').status === 1 && probe().status === 1);
  env.CODEX_HOME = join(home, 'absent');
  const invalid = run('health', '--type', 'codex');
  check('invalid configuration reports the setting before spawning the adapter', invalid.status === 1 && invalid.stdout.includes('CODEX_HOME'));
});
