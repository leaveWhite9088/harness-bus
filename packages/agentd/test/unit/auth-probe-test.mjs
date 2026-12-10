import '../lib/isolate.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { authFixHint, formatAuthBrief, formatAuthReport, formatFanoutResult, formatModels, mergeAuthReport } = await import('../../cli/index.mjs');
const { parseJson, runHbus, withTmp, writeBinWrapper } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== hbus auth: is this CLI logged in, and how do I log it in ===\n');

const preflight = {
  node: 'N:/node.exe',
  results: [
    {
      type: 'stepcode', label: 'Step Code', installed: true, state: 'unauthenticated', source: 'cli', detail: '该 CLI 自报未登录',
      checks: [{ id: 'env', ok: true, keys: ['STEP_API_KEY'], dirKeys: ['STEP_CODING_AGENT_DIR'], detail: '已设置 STEP_API_KEY' }],
      dirEnvKeys: ['STEP_CODING_AGENT_DIR'],
      guidance: ['在交互终端里运行 "step login" 完成官方登录（hbus 不会替你登录）', '或设置环境变量 STEP_API_KEY，再运行 "hbus stop" 让守护进程按新环境重拉', '或改用 hbus 渠道：运行 "hbus ui" 或 "hbus provider add" 录入后，用 "hbus run --provider <id> --cli <cli>" 派活'],
      login: 'step login',
    },
    { type: 'pi', label: 'Pi', installed: true, state: 'authenticated', source: 'cli', detail: '该 CLI 列出了 16 个可用模型', checks: [{ id: 'env', ok: false, keys: [] }], guidance: [], login: 'pi auth login <provider>' },
    { type: 'codex', label: 'Codex', installed: false, state: 'not-installed', detail: '未安装', checks: [], guidance: [] },
  ],
};

// 1. merge, report formatting, doctor brief, and route-scoped hints
{
  const merged = mergeAuthReport({
    preflight,
    daemon: { pid: 42, startedAt: '2026-12-08T00:00:00.000Z', clis: [{ type: 'stepcode', envKeys: [], dirEnvKeys: [] }, { type: 'pi', envKeys: [], dirEnvKeys: [] }] },
    providers: [{ id: 'longcat', types: ['pi', 'stepcode'] }],
  });
  const row = (t) => merged.results.find((r) => r.type === t);
  check(
    'merge: credential and config-dir env vars missing from daemon are reported as gaps for that CLI only',
    JSON.stringify(row('stepcode').daemonEnvGap) === JSON.stringify(['STEP_API_KEY']) &&
      JSON.stringify(row('stepcode').daemonDirEnvGap) === JSON.stringify(['STEP_CODING_AGENT_DIR']) &&
      row('pi').daemonEnvGap === undefined,
    JSON.stringify({ stepcode: row('stepcode'), pi: row('pi') }),
  );
  check(
    'merge: a bound channel marks an unauthenticated CLI as channel-ready (usable) without losing native state',
    row('stepcode').channels.join() === 'longcat' && row('stepcode').state === 'unauthenticated' && row('stepcode').readiness === 'channel-ready' && row('stepcode').usable &&
      row('pi').readiness === 'authenticated' && row('pi').usable &&
      row('codex').readiness === 'not-installed' && !row('codex').usable && row('codex').channels.length === 0,
    JSON.stringify({ stepcode: row('stepcode'), pi: row('pi'), codex: row('codex') }),
  );
  check('merge: the daemon is described by pid and start time', merged.daemon?.pid === 42 && merged.daemon?.startedAt === '2026-12-08T00:00:00.000Z', JSON.stringify(merged.daemon));

  const noDaemon = mergeAuthReport({ preflight });
  check(
    'merge: without a daemon nothing is claimed about its environment',
    noDaemon.daemon === null && noDaemon.results.every((r) => r.daemonEnvKeys === undefined && r.daemonEnvGap === undefined) && noDaemon.results.find((r) => r.type === 'stepcode')?.readiness === 'unconfigured',
    JSON.stringify(noDaemon),
  );

  const text = formatAuthReport(merged);
  check(
    'channel-ready CLI displays green check + channel command first instead of red unauthenticated warning',
    /✓\s+stepcode\s+渠道可用/.test(text) && /--provider longcat --cli stepcode/.test(text) && !/✗\s+stepcode/.test(text) && !/hbus provider add/.test(text.split('stepcode')[1] ?? ''),
    text,
  );
  check(
    'the report flags both credential and config-dir env gaps when daemon lacks them',
    /当前终端有 STEP_API_KEY, STEP_CODING_AGENT_DIR，但守护进程的环境里没有/.test(text) && /hbus stop/.test(text),
    text,
  );
  check('the report never pretends hbus can log in for you', /hbus 不会替你登录任何 CLI/.test(text), text);

  const brief = formatAuthBrief(merged);
  check(
    'the doctor brief marks channel-ready CLI as ✓ 渠道可用 without nagging official login, while keeping env gap warnings',
    brief.length === 3 && /✓\s+stepcode\s+渠道可用/.test(brief[0]) && /longcat/.test(brief[0]) && !/step login/.test(brief[0]) && /✓\s+pi\s+已登录/.test(brief[1]) && /STEP_API_KEY/.test(brief[2]) && !/codex/.test(brief.join('\n')),
    brief.join('\n'),
  );

  const unconfBrief = formatAuthBrief(mergeAuthReport({
    preflight: {
      node: 'N:/node.exe',
      results: [
        { type: 'kimi', label: 'Kimi Code', installed: true, supportsProvider: true, state: 'unauthenticated', detail: '未登录', checks: [], login: 'kimi login', guidance: [] },
        { type: 'qoder', label: 'Qoder', installed: true, supportsProvider: false, state: 'unauthenticated', detail: '未登录', checks: [], login: 'qodercli login', guidance: [] },
        { type: 'mcode', label: 'MiniMax Code', installed: true, supportsProvider: true, state: 'unknown', detail: '无线索', checks: [], login: 'mcode login', guidance: [] },
      ],
    },
    providers: [{ id: 'm4-relay', types: ['mcode'] }],
  }));
  check(
    'doctor brief presents equal official/channel paths when unconfigured, native-only for qoder, and channel-ready when unknown+channel',
    /✗\s+kimi\s+未就绪/.test(unconfBrief[0]) && /kimi login/.test(unconfBrief[0]) && /第三方渠道/.test(unconfBrief[0]) &&
      /✗\s+qoder\s+未就绪/.test(unconfBrief[1]) && /qodercli login/.test(unconfBrief[1]) && /不支持第三方渠道/.test(unconfBrief[1]) &&
      /✓\s+mcode\s+渠道可用/.test(unconfBrief[2]) && /m4-relay/.test(unconfBrief[2]),
    unconfBrief.join('\n'),
  );
  const emptyBrief = formatAuthBrief({ results: [] });
  check('the doctor brief says so when nothing is installed', emptyBrief.length === 1, emptyBrief.join('\n'));

  const chHint = authFixHint('kimi', 'HTTP 401 Invalid API key', null, { providerId: 'm4-relay' });
  const fanoutText = formatFanoutResult({ totalMs: 120, succeeded: 0, running: 0, failed: 1, results: [{ index: 0, ok: false, cli: 'kimi', providerId: 'm4-relay', target: { cli: 'kimi', provider: 'm4-relay' }, error: 'HTTP 401 Unauthorized' }] });
  const modelsWithChannel = formatModels({ cli: 'codex', catalog: { models: [] }, providers: [{ id: 'opencode-go', name: 'OpenCode Go', types: ['codex'], models: ['gpt-5'] }], authHint: '运行 "codex login" 完成登录' });
  const modelsWithoutChannel = formatModels({ cli: 'codex', catalog: { models: [] }, providers: [], authHint: '运行 "codex login" 完成登录' });
  check(
    'route-scoped hints & formatModels isolate provider errors from official login and avoid nagging when channels exist',
    Boolean(chHint?.includes('渠道鉴权提示（kimi / 渠道 m4-relay）') && !chHint.includes('kimi login')) &&
      authFixHint('kimi', `HTTP 401\n${chHint}`, null, { providerId: 'm4-relay' }) === null &&
      fanoutText.includes('渠道鉴权提示（kimi / 渠道 m4-relay）') && !fanoutText.includes('官方登录命令') &&
      modelsWithChannel.includes('适配第三方渠道') && !modelsWithChannel.includes('登录指引:') &&
      modelsWithoutChannel.includes('登录指引: 运行 "codex login"'),
    JSON.stringify({ chHint, fanoutText, modelsWithChannel, modelsWithoutChannel }),
  );
}

// 2. CLI command itself (isolated data dir + cross-platform fake binary + offline providers.json)
await withTmp('auth-probe-', (tmp) => {
  const isoData = join(tmp, 'agentd-data');
  const hbus = (args, env = {}) => runHbus(args, { dataDir: isoData, env });

  const json = hbus(['auth', '--json', 'stepcode']);
  const parsed = parseJson(json.stdout);
  check(
    'hbus auth --json reports requested CLI with state, installed flag, checks, and daemon field',
    json.status === 0 && parsed?.results?.length === 1 && parsed.results[0].type === 'stepcode' && typeof parsed.results[0].state === 'string' && typeof parsed.results[0].installed === 'boolean' && Array.isArray(parsed.results[0].checks) && 'daemon' in parsed,
    `${json.status}: ${json.stderr || json.stdout.slice(0, 240)}`,
  );

  const unknown = hbus(['auth', 'nosuchcli']);
  check('hbus auth refuses an unknown CLI by name instead of probing everything', unknown.status === 2 && /unknown CLI "nosuchcli"/.test(unknown.stderr), `${unknown.status}: ${unknown.stderr}`);

  const managedBlocked = hbus(['auth'], { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  check('managed child agent is blocked from running hbus auth', managedBlocked.status === 1 && /受管子代理不允许/.test(managedBlocked.stderr), `${managedBlocked.status}: ${managedBlocked.stderr}`);

  const topHelp = hbus(['--help']);
  check('hbus --help lists the command', topHelp.status === 0 && /hbus auth/.test(topHelp.stdout), `${topHelp.status}: ${topHelp.stderr}`);
  const help = hbus(['auth', '--help']);
  check('hbus auth --help explains that hbus does not log in for you', help.status === 0 && /不会替你登录/.test(help.stdout), `${help.status}: ${help.stdout.slice(0, 200)}`);

  const fakeScript = join(tmp, 'fake-step.mjs');
  writeFileSync(fakeScript, `const a = process.argv.slice(2);
if (a.includes('--version')) { console.log('step 0.1.9'); process.exit(0); }
if (a[0] === 'login' && a[1] === 'status') { console.log(JSON.stringify({ loggedIn: false, loginMethod: null, validity: 'missing' })); process.exit(0); }
process.exit(1);\n`);
  const fakeStep = writeBinWrapper(tmp, 'step', fakeScript);
  const isolated = { STEP_BIN: fakeStep, STEP_CODING_AGENT_DIR: join(tmp, 'sc', 'agent') };
  mkdirSync(isolated.STEP_CODING_AGENT_DIR, { recursive: true });

  const strict = hbus(['auth', '--strict', '--json', 'stepcode'], isolated);
  const stepRow = parseJson(strict.stdout)?.results?.find((r) => r.type === 'stepcode');
  check(
    'hbus auth asks the CLI itself on Windows & POSIX, and --strict exits 1 when an installed CLI is not logged in',
    strict.status === 1 && stepRow?.installed === true && stepRow?.state === 'unauthenticated' && stepRow?.source === 'cli',
    `${strict.status}: ${JSON.stringify(stepRow)}`,
  );
  check(
    'the guidance for a CLI that is not logged in names its login command and says hbus will not do it',
    Array.isArray(stepRow?.guidance) && stepRow.guidance.some((g) => /step login/.test(g) && /不会替你登录/.test(g)),
    JSON.stringify(stepRow?.guidance),
  );

  const provDir = join(isoData, 'global');
  mkdirSync(provDir, { recursive: true });
  writeFileSync(
    join(provDir, 'providers.json'),
    JSON.stringify({ schema: 1, providers: { 'm4-relay': { id: 'm4-relay', name: 'M4 Relay', apiKey: 'sk-test-never-echo-offline-secret', endpoints: { openai: 'https://relay.example.test/v1' }, models: ['m4'], types: ['stepcode'] } } }),
    'utf8',
  );
  const strictWithProv = hbus(['auth', '--strict', '--json', 'stepcode'], isolated);
  const stepWithProvRow = parseJson(strictWithProv.stdout)?.results?.find((r) => r.type === 'stepcode');
  const textWithProv = hbus(['auth', 'stepcode'], isolated);
  check(
    'offline providers.json marks CLI as channel-ready, passes --strict, and never leaks apiKey',
    strictWithProv.status === 0 && stepWithProvRow?.state === 'unauthenticated' && stepWithProvRow?.readiness === 'channel-ready' &&
      stepWithProvRow?.usable === true && stepWithProvRow?.channels?.join() === 'm4-relay' &&
      !strictWithProv.stdout.includes('sk-test-never-echo-offline-secret') &&
      textWithProv.status === 0 && /✓\s+stepcode\s+渠道可用/.test(textWithProv.stdout) && !textWithProv.stdout.includes('sk-test-never-echo-offline-secret'),
    JSON.stringify({ strictStatus: strictWithProv.status, row: stepWithProvRow, textStatus: textWithProv.status }),
  );
});

console.log(process.exitCode ? '\n=> ✗ AUTH PROBE FAILED' : '\n=> ✓ AUTH PROBE OK');
process.exit(process.exitCode ?? 0);
