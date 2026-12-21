import '../lib/isolate.mjs';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { getCliSpec } from '@harness-bus/catalog';
import { samePackagePath } from '@harness-bus/preflight';
import { parseJson, runHbus, withTmp, writeBinWrapper } from '../lib/helpers.mjs';
import { AGENTS } from '../../core/env/index.mjs';
import { check } from '../lib/scheduler.mjs';

await withTmp('hbus-repair-', async (home) => {
  const bin = join(home, 'bin');
  process.env.AGENTD_BIN_PATH = bin;
  process.env.AGENTD_NODE_MODULES = bin;
  for (const key of ['AGY_BIN', 'GROK_BIN', 'STEP_BIN']) delete process.env[key];
  const dataDir = join(realpathSync(home), 'data');
  const prefix = join(dataDir, 'global', 'tools', 'codex');
  const manifest = join(dataDir, 'global', 'clis.json');
  const marker = join(home, 'installed');
  const env = {
    HOME: home, USERPROFILE: home, AGENTD_DATA_DIR: './data', AGENTD_PIPE: '', AGENTD_PORT: '',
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
    if (process.cwd().toLowerCase() !== prefix.toLowerCase()) process.exit(3);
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
      if (process.env.FAKE_FAIL === 'live' && process.argv[1].toLowerCase().startsWith(process.env.FAKE_PREFIX.toLowerCase())) process.exit(1);
      process.stdin.on('data', (buf) => {
        const m = JSON.parse(buf.toString());
        if (m.method === 'initialize') console.log(JSON.stringify({jsonrpc:'2.0', id:m.id, result:{protocolVersion:1,agentInfo:{name:'stub'}}}));
      });`)});
  `);
  writeBinWrapper(bin, 'npm', stub);
  const run = (...args) => runHbus([...args, '--json'], { cwd: home, env });
  const fix = (...args) => run('doctor', '--fix', '--cli', 'codex', ...args);
  const preview = fix();
  check('doctor --fix previews only one private prefix without side effects', preview.status === 0 &&
    samePackagePath(join(prefix, 'node_modules', pkg.name), parseJson(preview.stdout)?.plan?.prefix, pkg.name) && !existsSync(marker) && !existsSync(manifest));
  for (const [type, key] of [['agy', 'AGY_BIN'], ['grok', 'GROK_BIN'], ['stepcode', 'STEP_BIN']]) {
    const launch = AGENTS[type].launch();
    const manualPreview = run('doctor', '--fix', '--cli', type);
    const apply = run('doctor', '--fix', '--cli', type, '--yes');
    check(type + ' gives manual binary guidance without a repair command',
      launch.installHint?.includes(key) && !launch.installHint.includes('doctor --fix') &&
      manualPreview.status === 0 && apply.status === 1 && [manualPreview, apply].every((r) =>
        parseJson(r.stdout)?.manual?.includes(key) && !/npm|doctor --fix|repairCommand/.test(r.stdout)) && !existsSync(marker));
  }
  check('missing npm adapters point to a read-only repair preview', AGENTS.codex.launch().installHint?.includes('hbus doctor --fix --cli codex'));
  check('repair flags are restricted to doctor', ['run', 'upgrade', 'init'].every((cmd) => run(cmd, '--yes').status === 2) &&
    run('doctor', '--yes').status === 2 && fix('--probe').status === 2 && fix('--cli', 'pi', '--yes').status === 2);
  check('repair needs an explicit valid target and cannot combine with pruning', run('doctor', '--fix', '--yes').status === 2 &&
    fix('--prune-worktrees').status === 2 && run('doctor', '--fix', '--cli', '../x').status === 2 && !existsSync(marker));
  env.HARNESS_BUS_MANAGED_AGENT = 'test';
  check('managed clients cannot install', fix('--yes').status === 1 && !existsSync(marker));
  delete env.HARNESS_BUS_MANAGED_AGENT;
  env.FAKE_FAIL = 'missing';
  const missing = fix('--yes');
  check('zero npm status cannot publish missing artifacts', missing.status === 1 && !existsSync(prefix) && !existsSync(manifest), missing.stdout.slice(0, 240));
  env.FAKE_FAIL = 'platform';
  env.CODEX_PATH = process.execPath;
  const incomplete = fix('--yes');
  check('a working override cannot mask a broken staged dependency', incomplete.status === 1 && /@openai\/codex-/.test(incomplete.stdout) && !existsSync(prefix));
  env.CODEX_PATH = '';
  delete env.FAKE_FAIL;
  mkdirSync(join(dataDir, 'global'), { recursive: true });
  writeFileSync(manifest, JSON.stringify({ packages: { unrelated: { version: '1' } }, binaries: { custom: { path: bin } } }));
  const result = fix('--yes');
  const args = JSON.parse(readFileSync(marker, 'utf8').trim().split('\n').at(-1));
  check('exact optional dependencies installed, activated and probed', result.status === 0 && parseJson(result.stdout)?.changed &&
    args.includes('--include=optional') && args.includes('--save-exact') && args.includes(pkg.name + '@' + pkg.version) && existsSync(adapter), result.stdout.slice(0, 300));
  const calls = readFileSync(marker, 'utf8');
  check('healthy rerun does not call npm', parseJson(fix('--yes').stdout)?.changed === false && readFileSync(marker, 'utf8') === calls);
  const saved = JSON.parse(readFileSync(manifest, 'utf8'));
  check('relative data dir, managed discovery and unrelated manifest entries survive the switch',
    saved.packages[pkg.name]?.source === 'managed' && saved.packages.unrelated.version === '1' && saved.binaries.custom.path === bin &&
    parseJson(fix().stdout)?.needed === false && readFileSync(marker, 'utf8') === calls);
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
