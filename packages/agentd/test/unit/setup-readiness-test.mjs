import '../lib/isolate.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDriver } from '@harness-bus/drivers';
import { parseJson, runHbus, withTmp, writeBinWrapper } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

await withTmp('hbus-setup-', (home) => {
  const modules = join(home, 'node_modules');
  const bin = join(home, 'bin');
  const dataDir = join(home, 'data');
  const env = {
    HOME: home, USERPROFILE: home, AGENTD_NODE_MODULES: modules, AGENTD_BIN_PATH: bin, AGENTD_PIPE: '', AGENTD_PORT: '',
    CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_BIN: '', CLAUDE_BIN: '', CODEX_API_KEY: '', OPENAI_API_KEY: '',
    ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '',
    AGENTD_PROVIDERS_FILE: join(home, 'providers.json'), AGENTD_CLIS_FILE: join(home, 'clis.json'),
  };
  for (const path of [modules, bin, env.CODEX_HOME]) mkdirSync(path, { recursive: true });
  const hbus = (...args) => {
    const res = runHbus(args, { dataDir, env });
    if (res.status !== 0) throw new Error(`${args.join(' ')}: ${res.stderr}`);
    return res.stdout;
  };
  const init = () => parseJson(hbus('init', '--targets', 'shared', '--json'));
  const addAdapter = (type) => {
    const pkg = getDriver(type).packages.find((p) => p.role === 'adapter');
    const path = join(modules, pkg.name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify(pkg));
    return pkg.name + '@' + pkg.version;
  };
  const script = join(home, 'status.mjs');
  writeFileSync(script, `const cmd = process.argv.slice(2).join(' ');
if (cmd === 'login status') console.log(process.env.TEST_CODEX_STATUS);
else if (cmd === 'auth status') console.log(JSON.stringify({ loggedIn: process.env.TEST_CLAUDE_LOGIN === 'yes' }));
else process.exit(1);`);
  for (const name of ['codex', 'claude']) writeBinWrapper(bin, name, script);
  try {
    const doctor = hbus('doctor');
    const partial = hbus('init', '--targets', 'shared');
    const codex = addAdapter('codex');
    const claude = addAdapter('claude');
    for (const out of [doctor, partial]) {
      check('native commands only need their missing adapters',
        [codex, claude].every((pkg) => out.includes('npm install -g ' + pkg)) &&
        (out.match(/原生命令已安装，缺少 ACP 适配器/g) ?? []).length === 2 && !out.includes('@anthropic-ai/claude-code'));
    }
    env.TEST_CODEX_STATUS = 'Not logged in';
    const loggedOut = init();
    check('installed adapters with explicit logout never suggest a first task',
      !loggedOut.readyClis.length && loggedOut.icebreaker === null &&
      ['codex', 'claude'].every((type) => loggedOut.auth.results.find((r) => r.type === type)?.readiness === 'unconfigured'));
    env.TEST_CODEX_STATUS = 'unrecognized';
    writeFileSync(join(env.CODEX_HOME, 'auth.json'), JSON.stringify({ accessToken: 'sk-test-file-only' }));
    for (const result of [init(), parseJson(hbus('doctor', '--json'))]) {
      const row = result.auth.results.find((r) => r.type === 'codex');
      check('init and doctor leave file-only credentials unverified', row.readiness === 'unknown' && !row.checks.some((c) => c.id === 'file'));
    }
    writeFileSync(env.AGENTD_PROVIDERS_FILE, JSON.stringify({ schema: 1, providers: {
      relay: { id: 'relay', types: ['codex'], models: ['test'], endpoints: { openai: 'https://relay.example.test/v1' }, apiKey: 'sk-test-setup-provider' },
    } }));
    const channel = init();
    check('the first task names the enabled provider when native login is unknown',
      channel.readyClis.join() === 'codex' && channel.icebreaker.includes('--cli codex --provider relay') && !JSON.stringify(channel).includes('sk-test-'));
    env.TEST_CLAUDE_LOGIN = 'yes';
    const both = init();
    check('a native CLI on PATH plus its adapter can run without a second npm CLI install and is preferred to a channel',
      both.readyClis.includes('claude') && both.icebreaker.includes('--cli claude --native'));
  } finally {
    hbus('stop');
  }
});
