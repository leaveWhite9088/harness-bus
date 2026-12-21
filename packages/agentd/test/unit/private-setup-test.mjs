import '../lib/isolate.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCliSpec } from '@harness-bus/catalog';
import { parseJson, runHbus, withTmp, writeBinWrapper } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

await withTmp('hbus-repair-', async (home) => {
  const bin = join(home, 'bin');
  const dataDir = join(home, 'data');
  const prefix = join(dataDir, 'global', 'tools', 'codex');
  const manifest = join(dataDir, 'global', 'clis.json');
  const marker = join(home, 'installed');
  const env = {
    HOME: home, USERPROFILE: home, AGENTD_DATA_DIR: dataDir, AGENTD_PIPE: '', AGENTD_PORT: '',
    AGENTD_CLIS_FILE: manifest, AGENTD_BIN_PATH: bin, AGENTD_NODE_MODULES: bin,
    CODEX_PATH: '', CODEX_BIN: '', CODEX_BINARY_PATH: '', CODEX_HOME: home,
    PATH: [bin, process.env.PATH].join(delimiter), FAKE_MARKER: marker, FAKE_PREFIX: prefix,
  };
  const pkg = getCliSpec('codex').packages[0];
  const adapter = join(prefix, 'node_modules', pkg.name, 'dist', 'index.js');
  mkdirSync(bin);
  const stub = join(home, 'npm.mjs');
  writeFileSync(stub, `
    import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const [, , cmd, ...args] = process.argv;
    if (cmd !== 'install') process.exit(1);
    appendFileSync(process.env.FAKE_MARKER, JSON.stringify(args) + '\\n');
    const prefix = args[args.indexOf('--prefix') + 1];
    const pkg = ${JSON.stringify(pkg)};
    const root = join(prefix, 'node_modules', pkg.name);
    mkdirSync(join(root, 'dist'), { recursive: true });
    if (process.env.FAKE_FAIL === 'missing') process.exit(0);
    if (process.env.FAKE_FAIL === 'platform') {
      const name = '@openai/codex';
      const dir = join(prefix, 'node_modules', name);
      mkdirSync(dir, { recursive: true });
      pkg.dependencies = { [name]: '1.0.0' };
      writeFileSync(join(dir, 'package.json'), JSON.stringify({name, optionalDependencies: {['@openai/codex-' + process.platform + '-' + process.arch]: '1.0.0'}}));
    }
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(root, 'dist', 'index.js'), ${JSON.stringify(`
      if (process.env.FAKE_FAIL === 'live' && process.argv[1].startsWith(process.env.FAKE_PREFIX)) process.exit(1);
      process.stdin.on('data', (buf) => {
        const m = JSON.parse(buf.toString());
        if (m.method === 'initialize') console.log(JSON.stringify({jsonrpc:'2.0', id:m.id, result:{protocolVersion:1,agentInfo:{name:'stub'}}}));
      });`)});
  `);
  writeBinWrapper(bin, 'npm', stub);
  const run = (...args) => runHbus([...args, '--json'], { dataDir, env });
  const fix = (...args) => run('doctor', '--fix', '--cli', 'codex', ...args);
  const preview = fix();
  check('doctor --fix previews only one private prefix without side effects', preview.status === 0 &&
    parseJson(preview.stdout)?.plan?.prefix === prefix && !existsSync(marker) && !existsSync(manifest));
  check('explicit skipped probe fails, inventory scan remains read-only', run('doctor', '--probe', 'codex').status === 1 && run('doctor', '--cli', 'codex').status === 0);
  check('repair needs an explicit valid target and cannot combine with pruning', run('doctor', '--fix', '--yes').status === 2 &&
    fix('--prune-worktrees').status === 2 && run('doctor', '--fix', '--cli', '../x').status === 2 && !existsSync(marker));
  env.HARNESS_BUS_MANAGED_AGENT = 'test';
  check('managed clients cannot install', fix('--yes').status === 1 && run('run', '--yes', '--cli', 'codex', 'test').status !== 0 && !existsSync(marker));
  delete env.HARNESS_BUS_MANAGED_AGENT;
  env.CODEX_HOME = join(home, 'absent');
  const badHome = fix('--yes');
  check('invalid CLI configuration does not start npm', badHome.status === 1 && /CODEX_HOME/.test(badHome.stdout) && !existsSync(marker));
  env.CODEX_HOME = home;
  env.FAKE_FAIL = 'missing';
  const missing = fix('--yes');
  check('zero npm status cannot publish missing artifacts', missing.status === 1 && !existsSync(prefix) && !existsSync(manifest), missing.stdout.slice(0, 240));
  env.FAKE_FAIL = 'platform';
  env.CODEX_PATH = process.execPath;
  const incomplete = fix('--yes');
  check('a working override cannot mask a broken staged dependency', incomplete.status === 1 && /@openai\/codex-/.test(incomplete.stdout) && !existsSync(prefix));
  env.CODEX_PATH = '';
  delete env.FAKE_FAIL;
  const result = fix('--yes');
  const args = JSON.parse(readFileSync(marker, 'utf8').trim().split('\n').at(-1));
  check('exact optional dependencies installed, activated and probed', result.status === 0 && parseJson(result.stdout)?.changed &&
    args.includes('--include=optional') && args.includes('--save-exact') && args.includes(pkg.name + '@' + pkg.version) && existsSync(adapter), result.stdout.slice(0, 300));
  const calls = readFileSync(marker, 'utf8');
  check('healthy rerun does not call npm', parseJson(fix('--yes').stdout)?.changed === false && readFileSync(marker, 'utf8') === calls);
  const preflight = fileURLToPath(new URL('../../../preflight/bin/preflight.mjs', import.meta.url));
  const strict = spawnSync(process.execPath, [preflight, 'install', '--yes', '--strict', '--type', 'codex', '--json'], { env: { ...process.env, ...env }, encoding: 'utf8' });
  check('strict install scopes exit status to requested tool', strict.status === 0 && parseJson(strict.stdout)?.rows?.length === 1);
  const old = readFileSync(manifest, 'utf8');
  writeFileSync(adapter, 'process.exit(1)');
  env.FAKE_FAIL = 'live';
  const failed = fix('--yes');
  check('post-activation failure rolls back the previous prefix and manifest', failed.status === 1 && readFileSync(adapter, 'utf8') === 'process.exit(1)' &&
    readFileSync(manifest, 'utf8') === old && !existsSync(join(dataDir, 'global', 'tools', '.install-lock')));
  writeFileSync(join(prefix, '.hbus-managed'), 'different-owner');
  const foreign = fix('--yes');
  check('do not replace a foreign tool directory', foreign.status === 1 && /已保留/.test(foreign.stdout) && existsSync(adapter));
  mkdirSync(join(dataDir, 'global', 'tools', '.install-lock'));
  const locked = fix('--yes');
  check('concurrent repair refuses to replace an active slot', locked.status === 1 && /正在安装/.test(locked.stdout));
});
