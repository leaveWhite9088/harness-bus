import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drivers, packagePlatformGaps, wantedBinaries, wantedPackages } from '@harness-bus/drivers';
import { dataDir, defaultRoots, detectBinaries, detectPackages, findMissingPlatformDeps, globalRoot, readBinaryVersion, readPackage } from '../src/detect.mjs';
import { installPlan, runInstall } from '../src/install.mjs';
import { buildManifest, writeManifest } from '../src/manifest.mjs';
import { authDirOf, authGuidance, evidenceOf, hasCredentialish, probeAuth, probeAuthAsync } from '../src/auth.mjs';
import { behaviourOf, healthCheckDriver, readProbes, runHealthChecks, runProbes } from '../src/probe.mjs';
import { describeBehaviour, formatReport, hintsFor, summarize, worst } from '../src/report.mjs';
import { rollback, samePackagePath } from '../src/repair.mjs';
import { compareVersions } from '../src/version.mjs';

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : `  (${extra})`}`);
  if (!ok) failed++;
};

console.log('\n=== preflight ===\n');

check('verify and daemon paths normalize drive case, separators, and relative prefixes',
  samePackagePath('c:/HBUS/tools/node_modules/@scope/pkg', 'C:\\hbus\\.\\tools', '@scope/pkg', 'win32') &&
  !samePackagePath('d:/hbus/tools/node_modules/@scope/pkg', 'C:/hbus/tools', '@scope/pkg', 'win32') &&
  !samePackagePath('/tmp/Tools/node_modules/pkg', '/tmp/tools', 'pkg', 'linux') &&
  samePackagePath(join(process.cwd(), 'tools', 'node_modules', 'pkg'), './data/../tools', 'pkg') &&
  !samePackagePath(null, './tools', 'pkg'));

{
  const original = new Error('daemon mismatch');
  const paths = { target: 'active', backup: 'previous', stage: 'staged', activated: true };
  for (const locked of ['active', 'previous', 'both', 'none']) {
    const attempts = [];
    const result = await rollback(original, paths, (from, to) => {
      attempts.push(from + '->' + to);
      if (locked === from || locked === 'both') throw new Error('EBUSY ' + from);
    }).catch((err) => err);
    check('rollback preserves the cause and tries both moves when locked: ' + locked,
      attempts.join() === 'active->staged,previous->active' &&
      (locked === 'none' ? result === original : result.cause === original && result.message.includes(original.message)) &&
      (!['active', 'both'].includes(locked) || result.message.includes('EBUSY active')) &&
      (!['previous', 'both'].includes(locked) || result.message.includes('保留在 previous')));
  }
}

check('0.7.6 is newer than 0.6.12', compareVersions('0.7.6', '0.6.12') === 1);
check('0.1.5-rc.2 is older than 0.1.5', compareVersions('0.1.5-rc.2', '0.1.5') === -1);
check('rc.10 is newer than rc.2 (numbers, not text)', compareVersions('0.1.5-rc.10', '0.1.5-rc.2') === 1);
check('equal versions', compareVersions('1.19.1', '1.19.1') === 0);
check('something that is not a version', compareVersions('latest', '1.0.0') === null && compareVersions(null, '1.0.0') === null);

const base = mkdtempSync(join(tmpdir(), 'preflight-'));
try {
const scaffold = join(base, 'scaffold', 'node_modules');
const global = join(base, 'global', 'node_modules');
const put = (root, name, version) => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
};
const wanted = wantedPackages();
const want = (name) => wanted.find((w) => w.name === name).version;
const roots = [
  { label: 'scaffold', path: scaffold },
  { label: 'global', path: global },
];

check('readPackage reads a version, and null for nothing', readPackage(global, 'nope') === null);

for (const w of wanted) put(global, w.name, w.version);
let d = detectPackages(wanted, roots);
check('everything installed at the verified version is ok', Object.values(d).every((p) => p.status === 'ok' && p.source === 'global'));

put(global, '@minimax-ai/code', '0.1.0');
put(global, 'opencode-ai', '99.0.0');
mkdirSync(join(base, 'empty'), { recursive: true });
d = detectPackages(wanted, roots);
check('older than verified', d['@minimax-ai/code'].status === 'older' && d['@minimax-ai/code'].version === '0.1.0');
check('newer than verified', d['opencode-ai'].status === 'newer');
const noGlobal = detectPackages(wanted, [{ label: 'global', path: join(base, 'empty') }]);
check('a package that is nowhere is missing, with no dir', noGlobal['@deepseek-ai/dsh'].status === 'missing' && noGlobal['@deepseek-ai/dsh'].dir === null);

{
  // npm 自定义前缀的布局按平台不同：POSIX 是 <prefix>/bin + <prefix>/lib/node_modules，
  // Windows 是 <prefix> 自身在 PATH 里 + <prefix>/node_modules，PATH 分隔符也不同。
  const win = process.platform === 'win32';
  const prefixDir = join(base, 'custom-prefix');
  const prefixModules = win ? join(prefixDir, 'node_modules') : join(prefixDir, 'lib', 'node_modules');
  const pathEntry = win ? prefixDir : join(prefixDir, 'bin');
  mkdirSync(pathEntry, { recursive: true });
  mkdirSync(prefixModules, { recursive: true });
  put(prefixModules, '@minimax-ai/code', want('@minimax-ai/code'));
  const pathRoots = defaultRoots(process.execPath, {
    env: { HOME: base, PATH: [pathEntry, join(base, 'other', 'bin')].join(win ? ';' : ':') },
    platform: process.platform,
    home: base,
    spawn: () => ({ status: 1, stdout: '' }),
  });
  const detected = detectPackages(wanted, pathRoots);
  const derived = pathRoots.find((r) =>
    r.path.replace(/\\/g, '/').endsWith(win ? '/custom-prefix/node_modules' : '/custom-prefix/lib/node_modules'),
  );
  check(
    'preflight derives a custom npm prefix from PATH and detects the CLI installed under it',
    Boolean(derived) && detected['@minimax-ai/code'].status === 'ok',
    JSON.stringify({ derived, detected: detected['@minimax-ai/code'], roots: pathRoots.map((r) => r.path) }),
  );
}

{
  // win32 分支单独锁一次形状：以 ';' 分隔 PATH，落到 <prefix>/node_modules（不是 lib/node_modules）。
  const winPrefix = join(base, 'win-prefix');
  const winModules = join(winPrefix, 'node_modules');
  mkdirSync(winModules, { recursive: true });
  put(winModules, '@minimax-ai/code', want('@minimax-ai/code'));
  const winRoots = defaultRoots(process.execPath, {
    env: { HOME: base, PATH: [winPrefix, join(base, 'usr', 'bin')].join(';') },
    platform: 'win32',
    home: base,
    spawn: () => ({ status: 1, stdout: '' }),
  });
  const winDerived = winRoots.find((r) => r.path.replace(/\\/g, '/').endsWith('/win-prefix/node_modules'));
  const winDetected = detectPackages(wanted, winRoots);
  check(
    'the win32 branch splits PATH on ";" and derives <prefix>/node_modules from it',
    Boolean(winDerived) && winDetected['@minimax-ai/code'].status === 'ok',
    JSON.stringify({ winDerived, winDetected: winDetected['@minimax-ai/code'], roots: winRoots.map((r) => r.path) }),
  );
}

put(scaffold, '@minimax-ai/code', want('@minimax-ai/code'));
d = detectPackages(wanted, roots);
check('the verified version in the scaffold folder wins over another version in the global one', d['@minimax-ai/code'].status === 'ok' && d['@minimax-ai/code'].source === 'scaffold' && d['@minimax-ai/code'].others.length === 1);
put(scaffold, '@deepseek-ai/dsh', '0.0.1');
d = detectPackages(wanted, roots);
check('a global copy at the verified version wins over a scaffold copy at another one', d['@deepseek-ai/dsh'].status === 'ok' && d['@deepseek-ai/dsh'].source === 'global');

const wantedBins = wantedBinaries();
const binDir = join(base, 'bins');
mkdirSync(binDir, { recursive: true });
const agyExe = join(binDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
const grokExe = join(binDir, process.platform === 'win32' ? 'grok.exe' : 'grok');
const stepExe = join(binDir, process.platform === 'win32' ? 'step.exe' : 'step');
writeFileSync(agyExe, '');
writeFileSync(grokExe, '');
writeFileSync(stepExe, '');
if (process.platform !== 'win32') {
  chmodSync(agyExe, 0o755);
  chmodSync(grokExe, 0o755);
  chmodSync(stepExe, 0o755);
}
const binVerByName = Object.fromEntries(wantedBins.map((b) => [b.name, b.version]));
const bOk = detectBinaries(wantedBins, [{ label: 'PATH', path: binDir }], {
  env: {},
  readVersion: (f) => binVerByName[f.includes('grok') ? 'grok' : f.includes('step') ? 'step' : 'agy'],
});
check('standalone binary at the verified version is ok', bOk.agy.status === 'ok' && bOk.agy.source === 'PATH' && bOk.agy.dir === agyExe && bOk.grok.status === 'ok' && bOk.grok.dir === grokExe && bOk.step.status === 'ok' && bOk.step.dir === stepExe);
const bMissing = detectBinaries(wantedBins, [{ label: 'PATH', path: join(base, 'empty') }], { env: {}, readVersion: () => null });
check('a missing standalone binary is missing, with no path', bMissing.agy.status === 'missing' && bMissing.agy.dir === null && bMissing.grok.status === 'missing' && bMissing.grok.dir === null && bMissing.step.status === 'missing' && bMissing.step.dir === null);
{
  const smallstepDir = join(base, 'smallstep-bin');
  mkdirSync(smallstepDir, { recursive: true });
  const fakeSmallstep = join(smallstepDir, process.platform === 'win32' ? 'step.exe' : 'step');
  writeFileSync(fakeSmallstep, '');
  if (process.platform !== 'win32') chmodSync(fakeSmallstep, 0o755);
  const stepWanted = wantedBins.filter((b) => b.name === 'step');
  const bRejected = detectBinaries(stepWanted, [{ label: 'PATH', path: smallstepDir }], {
    env: {},
    readVersion: (f, match) => readBinaryVersion(f, () => ({ status: 0, stdout: 'Smallstep CLI/0.27.4 (windows/amd64)\n', stderr: '' }), match),
  });
  check('detectBinaries rejects Smallstep step PKI CLI instead of confusing it with Step Code', bRejected.step.status === 'missing' && bRejected.step.dir === null, JSON.stringify(bRejected.step));
}

const rows = summarize(
  drivers,
  d,
  {
    CLAUDE_CONFIG_DIR: join(base, 'no-claude'),
    PI_CODING_AGENT_DIR: join(base, 'no-pi'),
    KIMI_CODE_HOME: join(base, 'no-kimi'),
    AGY_CONFIG_DIR: join(base, 'no-agy'),
    QODER_CONFIG_DIR: join(base, 'no-qoder'),
    GROK_HOME: join(base, 'no-grok'),
    STEP_CODING_AGENT_DIR: join(base, 'no-stepcode', 'agent'),
    CODEBUDDY_CONFIG_DIR: join(base, 'no-codebuddy'),
    ZCODE_HOME: join(base, 'no-zcode'),
  },
  null,
  bOk,
);
const row = (t) => rows.find((r) => r.type === t);
check('a CLI is as bad as its worst package or binary', row('opencode').status === 'newer' && row('mcode').status === 'ok' && row('agy').status === 'ok' && row('qoder').status === 'ok' && row('grok').status === 'ok' && row('stepcode').status === 'ok' && row('doubao').status === 'ok' && row('codebuddy').status === 'ok' && row('zcode').status === 'ok' && worst(['ok', 'older', 'newer']) === 'older');
check('hints for what no version check sees (claude settings, pi credentials, kimi config, agy/qoder/grok/stepcode login)', row('claude').hints.length === 1 && row('pi').hints.length === 1 && row('kimi').hints.length === 1 && row('agy').hints.length === 1 && row('qoder').hints.length === 1 && row('grok').hints.length === 1 && row('stepcode').hints.length === 1 && row('mcode').hints.length === 0);

const manifest = buildManifest({ node: 'N:\\node.exe', detected: noGlobal, binaries: bMissing, now: new Date('2026-11-10T00:00:00Z') });
check('the manifest leaves out what was not found', Object.keys(manifest.packages).length === 0 && Object.keys(manifest.binaries).length === 0 && manifest.schema === 1 && manifest.node === 'N:/node.exe');
const manifest2 = buildManifest({ node: 'N:/node.exe', detected: d, binaries: bOk });
check('the manifest holds dir, version and source of what was found, and path of standalone binaries', manifest2.packages['@minimax-ai/code'].dir.endsWith('/scaffold/node_modules/@minimax-ai/code') && manifest2.packages['@minimax-ai/code'].source === 'scaffold' && !manifest2.packages['@minimax-ai/code'].dir.includes('\\') && manifest2.binaries.agy.path.endsWith(process.platform === 'win32' ? '/bins/agy.exe' : '/bins/agy') && !manifest2.binaries.agy.path.includes('\\') && manifest2.binaries.grok.path.endsWith(process.platform === 'win32' ? '/bins/grok.exe' : '/bins/grok'));
const file = join(base, 'global', 'clis.json');
writeManifest(file, manifest2);
check('the manifest is written as JSON (folders created)', JSON.parse(readFileSync(file, 'utf8')).packages['@minimax-ai/code'].version === want('@minimax-ai/code'));

const empty = detectPackages(wanted, [{ label: 'global', path: join(base, 'empty') }]);
const all = installPlan({ detected: empty, prefix: join(base, 'tools') });
check('everything missing: all twelve packages, pinned', all.packages.length === 12 && all.command.args.includes(`@deepseek-ai/dsh@${want('@deepseek-ai/dsh')}`) && all.command.args.includes('--prefix'));
check('the plan installs into the prefix, never globally', !all.command.args.includes('-g') && !all.command.args.includes('--global'));
check('npm installs exact versions including optional platform dependencies',
  all.command.args.includes('--include=optional') && all.command.args.includes('--save-exact'));
const onlyPi = installPlan({ detected: empty, prefix: 'X', types: ['pi'] });
check('--type narrows it to the packages that CLI needs', onlyPi.packages.length === 1 && onlyPi.packages[0].name === '@earendil-works/pi-coding-agent');
const nativeClaudeBin = { claude: { dir: join(base, 'bins', 'claude') } };
const claudeWithNative = installPlan({ detected: empty, binaries: nativeClaudeBin, drivers, prefix: 'X', types: ['claude'] });
const claudePinned = installPlan({ detected: empty, binaries: nativeClaudeBin, drivers, prefix: 'X', types: ['claude'], pin: true });
check(
  'installPlan skips npm CLI package already satisfied by native binary unless --pin is passed',
  claudeWithNative.packages.length === 1 &&
    claudeWithNative.packages[0].name === '@agentclientprotocol/claude-agent-acp' &&
    claudePinned.packages.length === 2,
  JSON.stringify({ claudeWithNative, claudePinned }),
);
const mixed = installPlan({ detected: d, prefix: 'X' });
check('what is installed at another version is left alone by default', mixed.packages.length === 0 && mixed.command === null);
const pinned = installPlan({ detected: d, prefix: 'X', pin: true });
check('--pin also installs the verified version of what differs', pinned.packages.some((p) => p.name === 'opencode-ai') && pinned.packages.every((p) => p.status !== 'ok'));
const ran = [];
check('running an empty plan does not call npm', runInstall(installPlan({ detected: d, prefix: 'X' }), { spawn: () => ran.push(1) }) === 0 && ran.length === 0);
const fake = runInstall(installPlan({ detected: empty, prefix: join(base, 'tools2'), types: ['pi'] }), {
  spawn: (cmd, a) => {
    ran.push([cmd, a]);
    return { status: 0 };
  },
});
check('running a plan calls npm once with those arguments', fake === 0 && ran.length === 1 && JSON.stringify(ran[0]).includes(`@earendil-works/pi-coding-agent@${want('@earendil-works/pi-coding-agent')}`));
{
  const winCalls = [];
  const winPlan = {
    prefix: join(base, 'Some One', 'tools'),
    packages: [{ name: '@a/b', version: '1.0.0', status: 'missing' }],
    command: { cmd: 'npm.cmd', args: ['install', '--prefix', 'C:/Some One/tools', 'x"y&echo BAD'] },
  };
  const rc = runInstall(winPlan, {
    platform: 'win32',
    spawn: (cmd, a, opts) => {
      winCalls.push({ cmd, a, opts });
      return { status: 0 };
    },
  });
  const cmdLine = winCalls[0]?.a?.at(-1) ?? '';
  check(
    'runInstall on Windows keeps paths with spaces quoted and double-escapes cmd.exe metacharacters',
    rc === 0 && winCalls[0]?.opts?.windowsVerbatimArguments === true && cmdLine.includes('"C:/Some One/tools"') && cmdLine.includes('^^^&'),
    cmdLine,
  );
}
if (process.platform === 'win32') {
  const spaceDir = join(base, 'Program Files Tool');
  mkdirSync(spaceDir, { recursive: true });
  const okCmd = join(spaceDir, 'fake-tool.cmd');
  writeFileSync(okCmd, '@echo off\r\necho fake-tool 2.3.4\r\n');
  const badCmd = join(spaceDir, 'broken-tool.cmd');
  writeFileSync(badCmd, '@echo off\r\necho crashed at 9.9.9 1>&2\r\nexit /b 1\r\n');
  check('readBinaryVersion reads semver from a Windows .cmd inside a path with spaces', readBinaryVersion(okCmd) === '2.3.4', String(readBinaryVersion(okCmd)));
  check('readBinaryVersion returns null when a Windows .cmd exits non-zero', readBinaryVersion(badCmd) === null, String(readBinaryVersion(badCmd)));
}

const pf = join(base, 'global', 'clis-probes.json');
{
  const service = { ...drivers.omicos, launch: () => { throw new Error('unexpected adapter launch'); } };
  for (const state of ['unconfigured', 'offline', 'online']) {
    const status = { state, detail: 'identity check', ...(state === 'online' ? { version: '1.2.3' } : {}) };
    service.serviceStatus = async () => status;
    const health = await runHealthChecks({ drivers: [service], detected: {}, node: process.execPath });
    const [r] = health;
    check(`read-only service health: ${state}`, r.serviceStatus === status && r.ok === (state === 'online') &&
      (state === 'online' ? r.agent.includes(status.version) : state === 'offline' ? r.error === status.detail : r.skipped === status.detail));
    const [serviceRow] = summarize([service], {}, {}, null, {}, health);
    const report = formatReport({ node: process.execPath, roots: [], rows: [serviceRow] });
    check(`service report shows ${state} without installation, login or behaviour prompts`,
      serviceRow.status === state && serviceRow.serviceStatus === status && !serviceRow.packages.length && !serviceRow.login &&
      report.includes(state) && report.includes(status.detail) && !/install|npm|behaviour|probe/.test(report), report);
  }
  const [skip] = await runProbes({ drivers: [service], detected: {}, node: process.execPath, file: pf,
    probe: () => { throw new Error('unexpected model probe'); } });
  check('service never enters a model probe or writes a behaviour record', skip.skipped && !existsSync(pf));
}
const fakeProbe = async ({ driver }) => ({
  type: driver.type,
  at: '2026-11-10T00:00:00.000Z',
  versions: Object.fromEntries(driver.packages.map((p) => [p.name, d[p.name].version])),
  ok: driver.type !== 'dsh',
  skipped: driver.type === 'codex' ? 'not installed: x' : undefined,
  checks: [{ id: 'rules.new', ok: driver.type !== 'dsh', detail: '' }, { id: 'mcp.new', ok: true, detail: '' }],
});
const got = await runProbes({ drivers: [drivers.mcode, drivers.dsh, drivers.codex], detected: d, node: process.execPath, probe: fakeProbe, file: pf });
check('every selected CLI is probed', got.length === 3);
const rec = readProbes(pf);
check('results are kept per CLI, and a skipped CLI leaves no result', Boolean(rec.results.mcode) && Boolean(rec.results.dsh) && !rec.results.codex);
const pk = (t) => drivers[t].packages.map((p) => ({ name: p.name, version: d[p.name].version }));
check('same versions and it passed: verified', behaviourOf(rec, 'mcode', pk('mcode')).state === 'verified');
check('same versions and it failed: failed, naming the checks', (() => { const b = behaviourOf(rec, 'dsh', pk('dsh')); return b.state === 'failed' && b.failed.join() === 'rules.new'; })());
check('never probed', behaviourOf(rec, 'opencode', pk('opencode')).state === 'never' && behaviourOf(null, 'mcode', pk('mcode')).state === 'never');
check('another version since: stale, not verified', behaviourOf(rec, 'mcode', [{ name: '@minimax-ai/code', version: '9.9.9' }]).state === 'stale');
check('an unreadable record reads as empty', Object.keys(readProbes(join(base, 'nope.json')).results).length === 0);
const lines = [
  describeBehaviour({ state: 'verified', at: '2026-11-10T01:00:00Z' }),
  describeBehaviour({ state: 'failed', at: '2026-11-10T01:00:00Z', failed: ['rules.new'] }),
  describeBehaviour({ state: 'stale', at: '2026-11-09T01:00:00Z' }),
  describeBehaviour({ state: 'never' }),
];
check('the report says it in words', /verified/.test(lines[0]) && /FAILED.*rules\.new/.test(lines[1]) && /other versions/.test(lines[2]) && /never probed/.test(lines[3]));
check('summarize carries the behaviour per CLI', summarize(drivers, d, {}, rec).find((r) => r.type === 'mcode').behaviour.state === 'verified');

delete process.env.AGENTD_DATA_DIR;
check('default preflight dataDir without AGENTD_DATA_DIR is ~/.harness-bus', dataDir() === join(homedir(), '.harness-bus'), dataDir());

// Platform optional binary dependency detection (broken vs ok) & adapter initialize health check
{
  const platRoot = join(base, 'plat-nm', 'node_modules');
  const codexAcpDir = join(platRoot, '@agentclientprotocol', 'codex-acp');
  const codexPkgDir = join(platRoot, '@openai', 'codex');
  mkdirSync(codexAcpDir, { recursive: true });
  mkdirSync(codexPkgDir, { recursive: true });
  writeFileSync(
    join(codexAcpDir, 'package.json'),
    JSON.stringify({ name: '@agentclientprotocol/codex-acp', version: want('@agentclientprotocol/codex-acp'), dependencies: { '@openai/codex': '^0.172.0' } }),
  );
  writeFileSync(
    join(codexPkgDir, 'package.json'),
    JSON.stringify({
      name: '@openai/codex',
      version: '0.172.0',
      optionalDependencies: {
        '@openai/codex-win32-x64': '0.172.0',
        '@openai/codex-linux-x64': '0.172.0',
        '@openai/codex-darwin-arm64': '0.172.0',
      },
    }),
  );

  const miss = findMissingPlatformDeps(codexAcpDir, platRoot, { platform: 'win32', arch: 'x64', env: {} });
  check('findMissingPlatformDeps flags missing platform optional dep in direct dependency', miss.length === 1 && miss[0] === '@openai/codex-win32-x64', JSON.stringify(miss));

  const fakeBin = join(base, 'custom-codex.exe');
  writeFileSync(fakeBin, '');
  const bypassReal = findMissingPlatformDeps(codexAcpDir, platRoot, { platform: 'win32', arch: 'x64', env: { CODEX_PATH: fakeBin } });
  const bypassCompat = findMissingPlatformDeps(codexAcpDir, platRoot, { platform: 'win32', arch: 'x64', env: { CODEX_BINARY_PATH: fakeBin } });
  const fakeDirAsBin = join(base, 'codex-dir-not-file');
  mkdirSync(fakeDirAsBin, { recursive: true });
  const rejectDir = findMissingPlatformDeps(codexAcpDir, platRoot, { platform: 'win32', arch: 'x64', env: { CODEX_PATH: fakeDirAsBin } });
  check(
    'findMissingPlatformDeps honors CODEX_PATH (primary) & CODEX_BINARY_PATH (fallback) and ignores directories',
    bypassReal.length === 0 && bypassCompat.length === 0 && rejectDir.length === 1,
    JSON.stringify({ bypassReal, bypassCompat, rejectDir }),
  );

  const vendor = join(codexPkgDir, 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  mkdirSync(dirname(vendor), { recursive: true });
  writeFileSync(vendor, '');
  const gaps = packagePlatformGaps('@agentclientprotocol/codex-acp', codexAcpDir, platRoot, { platform: 'win32', arch: 'x64', env: {} });
  check('driver recognizes the legacy vendor executable when its optional package is absent', !gaps.length);
  rmSync(vendor);
  check('Codex validates its home and explicit binary without changing the environment',
    drivers.codex.setupError({ CODEX_HOME: join(base, 'no-such-home') })?.includes('CODEX_HOME') &&
    drivers.codex.setupError({ CODEX_BINARY_PATH: fakeDirAsBin })?.includes('CODEX_BINARY_PATH') &&
    drivers.codex.setupError({ CODEX_HOME: base, CODEX_PATH: process.execPath, CODEX_BINARY_PATH: fakeDirAsBin }) === null);
  const before = { CODEX_PATH: process.env.CODEX_PATH, CODEX_BINARY_PATH: process.env.CODEX_BINARY_PATH };
  try {
    delete process.env.CODEX_PATH;
    process.env.CODEX_BINARY_PATH = fakeBin;
    const launch = () => drivers.codex.launch({ dir: () => codexAcpDir, node: process.execPath });
    check('launch forwards CODEX_BINARY_PATH to the adapter', launch().env.CODEX_PATH === fakeBin);
    process.env.CODEX_PATH = process.execPath;
    check('launch respects the primary CODEX_PATH', !launch().env.CODEX_PATH || launch().env.CODEX_PATH === process.execPath);
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  // Alpine linuxmusl + extra arch tokens (arm/ppc64/riscv64/s390x)
  const sharpRoot = join(base, 'alpine-nm', 'node_modules');
  const sharpDir = join(sharpRoot, 'sharp');
  mkdirSync(sharpDir, { recursive: true });
  writeFileSync(
    join(sharpDir, 'package.json'),
    JSON.stringify({
      name: 'sharp',
      version: '0.33.0',
      optionalDependencies: {
        '@img/sharp-linux-x64': '0.33.0',
        '@img/sharp-linuxmusl-x64': '0.33.0',
        '@img/sharp-linux-arm': '0.33.0',
        '@img/sharp-linux-ppc64': '0.33.0',
        '@img/sharp-linux-riscv64': '0.33.0',
        '@img/sharp-linux-s390x': '0.33.0',
      },
    }),
  );
  put(sharpRoot, '@img/sharp-linuxmusl-x64', '0.33.0');
  const alpineMiss = findMissingPlatformDeps(sharpDir, sharpRoot, { platform: 'linux', arch: 'x64', env: {} });
  check('findMissingPlatformDeps recognizes linuxmusl and excludes arm/ppc64/riscv64/s390x on linux-x64', alpineMiss.length === 0, JSON.stringify(alpineMiss));

  // pnpm symlinked store sibling node_modules resolution
  const pnpmStoreNm = join(base, 'pnpm-store', '.pnpm', '@openai+codex@0.172.0', 'node_modules');
  const pnpmRealCodex = join(pnpmStoreNm, '@openai', 'codex');
  mkdirSync(pnpmRealCodex, { recursive: true });
  writeFileSync(
    join(pnpmRealCodex, 'package.json'),
    JSON.stringify({ name: '@openai/codex', version: '0.172.0', optionalDependencies: { '@openai/codex-win32-x64': '0.172.0' } }),
  );
  put(pnpmStoreNm, '@openai/codex-win32-x64', '0.172.0');
  const pnpmTopNm = join(base, 'pnpm-top', 'node_modules');
  mkdirSync(join(pnpmTopNm, '@openai'), { recursive: true });
  let pnpmLinked = false;
  try {
    symlinkSync(pnpmRealCodex, join(pnpmTopNm, '@openai', 'codex'), process.platform === 'win32' ? 'junction' : 'dir');
    pnpmLinked = true;
  } catch {
  }
  if (pnpmLinked) {
    const pnpmMiss = findMissingPlatformDeps(join(pnpmTopNm, '@openai', 'codex'), pnpmTopNm, { platform: 'win32', arch: 'x64', env: {} });
    check('findMissingPlatformDeps resolves sibling optional deps inside pnpm symlinked store', pnpmMiss.length === 0, JSON.stringify(pnpmMiss));
  }

  // Healthy global copy wins over broken scaffold copy
  const brokenScaf = join(base, 'broken-scaf', 'node_modules');
  const healthyGlob = join(base, 'healthy-glob', 'node_modules');
  const hostOpt = `@openai/codex-${process.platform}-${process.arch}`;
  put(brokenScaf, '@agentclientprotocol/codex-acp', want('@agentclientprotocol/codex-acp'));
  writeFileSync(
    join(brokenScaf, '@agentclientprotocol', 'codex-acp', 'package.json'),
    JSON.stringify({ name: '@agentclientprotocol/codex-acp', version: want('@agentclientprotocol/codex-acp'), dependencies: { '@openai/codex': '0.172.0' } }),
  );
  mkdirSync(join(brokenScaf, '@openai', 'codex'), { recursive: true });
  writeFileSync(
    join(brokenScaf, '@openai', 'codex', 'package.json'),
    JSON.stringify({ name: '@openai/codex', version: '0.172.0', optionalDependencies: { [hostOpt]: '0.172.0' } }),
  );
  put(healthyGlob, '@agentclientprotocol/codex-acp', want('@agentclientprotocol/codex-acp'));
  const healthyPick = detectPackages(
    wanted.filter((w) => w.name === '@agentclientprotocol/codex-acp'),
    [
      { label: 'scaffold', path: brokenScaf },
      { label: 'global', path: healthyGlob },
    ],
  );
  check(
    'detectPackages prefers a healthy copy over a broken copy in an earlier root',
    healthyPick['@agentclientprotocol/codex-acp'].status === 'ok' && healthyPick['@agentclientprotocol/codex-acp'].source === 'global',
    JSON.stringify(healthyPick['@agentclientprotocol/codex-acp']),
  );

  // Multi-path AGENTD_NODE_MODULES & fallback global roots
  const nmA = join(base, 'multi-nm-a');
  const nmB = join(base, 'multi-nm-b');
  mkdirSync(nmB, { recursive: true });
  const sep = process.platform === 'win32' ? ';' : ':';
  const grMulti = globalRoot(process.execPath, { env: { AGENTD_NODE_MODULES: `${nmA}${sep}${nmB}` } });
  const drMulti = defaultRoots(process.execPath, { env: { AGENTD_NODE_MODULES: `${nmA}${sep}${nmB}` } });
  check(
    'globalRoot and defaultRoots split multi-path AGENTD_NODE_MODULES cleanly',
    grMulti === nmB && drMulti.some((r) => r.path === nmA) && drMulti.some((r) => r.path === nmB),
    JSON.stringify({ grMulti, drMulti }),
  );
  const fakePrefix = join(base, 'custom-npm-prefix');
  const fakePosixNm = join(fakePrefix, 'lib', 'node_modules');
  mkdirSync(fakePosixNm, { recursive: true });
  const grPosixFallback = globalRoot('/nonexistent/bin/node', {
    env: { NPM_CONFIG_PREFIX: fakePrefix, HOME: base },
    platform: 'linux',
    home: base,
    spawn: () => ({ status: 1, stdout: '' }),
  });
  check('globalRoot falls back to NPM_CONFIG_PREFIX/lib/node_modules on POSIX when npm fails', grPosixFallback === fakePosixNm, String(grPosixFallback));

  // #5: preflight -h, Claude hints (env keys & .claude.json), partial summarize, detectBinaries rejects dir
  const pfBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'preflight.mjs');
  const pfHelp = spawnSync(process.execPath, [pfBin, '-h'], { encoding: 'utf8', windowsHide: true });
  check('preflight -h exits 0 with usage text', pfHelp.status === 0 && /preflight \[check/.test(pfHelp.stdout), JSON.stringify({ status: pfHelp.status }));
  const claudeEnvDir = join(base, 'claude-with-dotfile');
  mkdirSync(claudeEnvDir, { recursive: true });
  writeFileSync(join(claudeEnvDir, '.claude.json'), '{}');
  const claudeCredDir = join(base, 'claude-with-creds');
  mkdirSync(claudeCredDir, { recursive: true });
  writeFileSync(join(claudeCredDir, '.credentials.json'), '{}');
  check(
    'hintsFor(claude) recognizes ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, .claude.json, and .credentials.json',
    hintsFor('claude', { CLAUDE_CONFIG_DIR: join(base, 'no-claude'), ANTHROPIC_API_KEY: 'sk-test-1' }).length === 0 &&
      hintsFor('claude', { CLAUDE_CONFIG_DIR: join(base, 'no-claude'), ANTHROPIC_AUTH_TOKEN: 'sk-test-2' }).length === 0 &&
      hintsFor('claude', { CLAUDE_CONFIG_DIR: claudeEnvDir }).length === 0 &&
      hintsFor('claude', { CLAUDE_CONFIG_DIR: claudeCredDir }).length === 0,
  );
  const qoderCfgDir = join(base, 'qoder-cfg-dir');
  mkdirSync(join(qoderCfgDir, '.auth'), { recursive: true });
  writeFileSync(join(qoderCfgDir, '.auth', 'user'), 'encrypted');
  const qoderMachineOnlyDir = join(base, 'qoder-machine-only');
  mkdirSync(join(qoderMachineOnlyDir, '.auth'), { recursive: true });
  writeFileSync(join(qoderMachineOnlyDir, '.auth', 'machine_id'), 'id-only');
  const stepLoginDir = join(base, 'step-with-login');
  mkdirSync(stepLoginDir, { recursive: true });
  writeFileSync(join(stepLoginDir, 'step-login.json'), '{}');
  check(
    'hintsFor(qoder) checks .auth/user (never machine_id alone), follows QODER_CONFIG_DIR, and honors QODER_SDK_ACCESS_TOKEN',
    hintsFor('qoder', { QODER_CONFIG_DIR: qoderCfgDir, QODER_HOME: join(base, 'no-qoder') }).length === 0 &&
      hintsFor('qoder', { QODER_CONFIG_DIR: join(base, 'no-qoder'), QODER_HOME: qoderCfgDir }).length === 1 &&
      hintsFor('qoder', { QODER_CONFIG_DIR: qoderMachineOnlyDir }).length === 1 &&
      hintsFor('qoder', { QODER_CONFIG_DIR: join(base, 'no-qoder'), QODER_SDK_ACCESS_TOKEN: 'tok' }).length === 0,
  );
  check(
    'hintsFor(stepcode/grok/agy) honors step-login.json, GROK_CODE_XAI_API_KEY, and truthful agy desktop/keychain note',
    hintsFor('stepcode', { STEP_CODING_AGENT_DIR: join(stepLoginDir, 'agent') }).length === 0 &&
      hintsFor('grok', { GROK_HOME: join(base, 'no-grok'), GROK_CODE_XAI_API_KEY: 'sk-test-grok' }).length === 0 &&
      /desktop app \/ system keychain/.test(hintsFor('agy', { AGY_CONFIG_DIR: join(base, 'no-agy') })[0] ?? ''),
  );
  const partialRows = summarize({ codex: drivers.codex }, {}, {}, null, {});
  check('summarize tolerates partial detected map without crashing', partialRows[0]?.status === 'missing');
  const binWithDirEnv = detectBinaries(wantedBins.filter((b) => b.name === 'agy'), [], {
    env: { AGY_BIN: fakeDirAsBin },
    readVersion: () => '1.5.9',
  });
  check('detectBinaries ignores env overrides pointing to a directory', binWithDirEnv.agy.status === 'missing', JSON.stringify(binWithDirEnv.agy));

  // Detect on current host platform/arch: create a fake optionalDependency matching host platform+arch
  const hostOptPkg = `@openai/codex-${process.platform}-${process.arch}`;
  writeFileSync(
    join(codexPkgDir, 'package.json'),
    JSON.stringify({
      name: '@openai/codex',
      version: '0.172.0',
      optionalDependencies: { [hostOptPkg]: '0.172.0' },
    }),
  );
  const brokenDet = detectPackages(
    wanted.filter((w) => w.name === '@agentclientprotocol/codex-acp'),
    [{ label: 'plat', path: platRoot }],
  );
  const brokenPkg = brokenDet['@agentclientprotocol/codex-acp'];
  check('detectPackages marks package broken when current platform optional dep is missing', brokenPkg.status === 'broken' && brokenPkg.missingPlatformDeps?.includes(hostOptPkg), JSON.stringify(brokenPkg));
  const brokenManifest = buildManifest({ node: 'N:/node.exe', detected: brokenDet, binaries: {} });
  check('buildManifest excludes broken packages from manifest', Object.keys(brokenManifest.packages).length === 0);
  const repairPlan = installPlan({ detected: brokenDet, prefix: join(base, 'repair-tools'), types: ['codex'] });
  check('installPlan includes broken packages so install --yes can repair them', repairPlan.packages.length === 1 && repairPlan.packages[0].status === 'broken');
  const brokenRow = summarize({ codex: drivers.codex }, brokenDet, {}, null, {})[0];
  check('summarize surfaces broken status and missing platform package hint', brokenRow.status === 'broken' && brokenRow.hints.some((h) => h.includes(hostOptPkg)), JSON.stringify(brokenRow));

  // Once the platform optional package is present, detectPackages returns ok
  put(platRoot, hostOptPkg, '0.172.0');
  const fixedDet = detectPackages(
    wanted.filter((w) => w.name === '@agentclientprotocol/codex-acp'),
    [{ label: 'plat', path: platRoot }],
  );
  check('detectPackages returns ok once platform optional dep is installed', fixedDet['@agentclientprotocol/codex-acp'].status === 'ok');

  // Adapter initialize health check (ok & failure)
  const okAdapter = join(base, 'fake-acp-ok.mjs');
  writeFileSync(
    okAdapter,
    `process.stdin.on('data', (d) => {
      for (const l of String(d).split('\\n').filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { agentInfo: { name: 'fake-acp', version: '1.0' } } }));
      }
    });`,
  );
  const badAdapter = join(base, 'fake-acp-bad.mjs');
  writeFileSync(badAdapter, `console.error('missing platform binary'); process.exit(1);`);
  const okHealth = await healthCheckDriver({
    driver: { type: 'codex', launch: () => ({ cmd: process.execPath, args: [okAdapter], env: {}, missing: [] }) },
    install: { node: process.execPath, dir: () => null, version: () => null, bin: () => null, binVersion: () => null },
  });
  check('healthCheckDriver passes on valid ACP initialize handshake', okHealth.ok === true && okHealth.agent === 'fake-acp 1.0', JSON.stringify(okHealth));

  const envAdapter = join(base, 'fake-acp-env.mjs');
  writeFileSync(
    envAdapter,
    `process.stdin.on('data', (d) => {
      for (const l of String(d).split('\\n').filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { agentInfo: { name: 'env-acp', version: process.env.HOST_HANDSHAKE_FLAG || 'missing' } } }));
      }
    });`,
  );
  const envHealth = await healthCheckDriver({
    driver: {
      type: 'claude',
      envFn: () => ({ HOST_HANDSHAKE_FLAG: 'from-host-settings' }),
      launch: () => ({ cmd: process.execPath, args: [envAdapter], env: {}, missing: [] }),
    },
    install: { node: process.execPath, dir: () => null, version: () => null, bin: () => null, binVersion: () => null },
  });
  check(
    'healthCheckDriver preserves host driver.envFn during native protocol handshake',
    envHealth.ok === true && envHealth.agent === 'env-acp from-host-settings',
    JSON.stringify(envHealth),
  );
  const badHealth = await healthCheckDriver({
    driver: { type: 'codex', launch: () => ({ cmd: process.execPath, args: [badAdapter], env: {}, missing: [] }) },
    install: { node: process.execPath, dir: () => null, version: () => null, bin: () => null, binVersion: () => null },
  });
  check('healthCheckDriver catches adapter startup failure cleanly', badHealth.ok === false && /missing platform binary|exited/i.test(badHealth.error), JSON.stringify(badHealth));

  // #8a: pi health check fails cleanly when PI_CLI entry file does not exist
  const brokenPiHealth = await healthCheckDriver({
    driver: drivers.pi,
    install: {
      node: process.execPath,
      dir: (name) => (name === '@earendil-works/pi-coding-agent' ? join(base, 'missing-pi-pkg') : null),
      version: () => '1.8.0',
      bin: () => null,
      binVersion: () => null,
    },
  });
  check(
    'healthCheckDriver catches missing pi CLI entry instead of returning false-positive ok',
    brokenPiHealth.ok === false && /pi CLI entry not found/i.test(brokenPiHealth.error ?? ''),
    JSON.stringify(brokenPiHealth),
  );

  // Real backend launch verification: an existing pi CLI file that crashes on startup must fail healthCheckDriver
  const crashingPiPkg = join(base, 'crashing-pi-pkg');
  mkdirSync(join(crashingPiPkg, 'dist', 'bundle'), { recursive: true });
  writeFileSync(join(crashingPiPkg, 'dist', 'bundle', 'cli.js'), `console.error('invalid rpc flag'); process.exit(1);\n`, 'utf8');
  const crashingPiHealth = await healthCheckDriver({
    driver: drivers.pi,
    install: {
      node: process.execPath,
      dir: (name) => (name === '@earendil-works/pi-coding-agent' ? crashingPiPkg : null),
      version: () => '1.8.0',
      bin: () => null,
      binVersion: () => null,
    },
  });
  check(
    'healthCheckDriver launches real pi backend (AGENTD_VERIFY_BACKEND=1) and catches startup crash even when cli.js exists',
    crashingPiHealth.ok === false && /backend startup failed/i.test(crashingPiHealth.error ?? '') && /invalid rpc flag/i.test(crashingPiHealth.error ?? ''),
    JSON.stringify(crashingPiHealth),
  );
}

{
  // Batch 2 #12: v-prefixed versions, fail-closed rejectVersionRe on non-zero exit, and env forwarding in globalRoot
  check(
    'readBinaryVersion parses v-prefixed semver and compareVersions normalizes leading v',
    readBinaryVersion('agy', () => ({ status: 0, stdout: 'agy v1.5.9\n', stderr: '' })) === '1.5.9' &&
      compareVersions('v1.5.9', '1.5.9') === 0,
  );
  const rejNonZero = readBinaryVersion('step', () => ({ status: 1, stdout: '', stderr: 'Smallstep CLI error\n' }), { rejectVersionRe: /\bsmallstep\b/i });
  const rejErr = readBinaryVersion('step', () => ({ status: 1, stdout: '', stderr: 'unknown failure\n' }), { rejectVersionRe: /\bsmallstep\b/i });
  check(
    'readBinaryVersion fails closed when rejectVersionRe is configured and binary rejects or exits non-zero',
    rejNonZero?.rejected === true && rejErr?.rejected === true,
    JSON.stringify({ rejNonZero, rejErr }),
  );
  let seenEnv = null;
  globalRoot(process.execPath, {
    env: { CUSTOM_ENV_MARKER: 'ok-123' },
    platform: 'linux',
    spawn: (_cmd, _args, opts) => {
      seenEnv = opts?.env ?? null;
      return { status: 1, stdout: '' };
    },
  });
  check('globalRoot forwards env to npm spawn', seenEnv?.CUSTOM_ENV_MARKER === 'ok-123', JSON.stringify(seenEnv));
}

// Auth probe: what counts as "logged in", and what a person is told to do about it
{
  const fakeFs = (files = {}, dirs = {}) => ({
    stat: (p) => {
      if (p in dirs) return { isDirectory: () => true };
      if (p in files) return { isDirectory: () => false };
      throw new Error(`ENOENT: ${p}`);
    },
    read: (p) => {
      if (!(p in files)) throw new Error(`ENOENT: ${p}`);
      return files[p];
    },
    readdir: (p) => dirs[p],
  });
  const install = { node: 'N:/node.exe', dir: (n) => `P:/modules/${n}`, version: () => '1.0.0', bin: (n) => `B:/bin/${n}.exe`, binVersion: () => '1.0.0' };
  const noFiles = fakeFs();
  const stepHome = join(base, '.stepcode');
  const stepAuth = join(stepHome, 'auth.json');
  const piDir = join(base, '.pi', 'agent');
  const piAuth = join(piDir, 'auth.json');

  check(
    'an empty JSON credentials file is not a login, and neither are metadata/mode keys that only mention auth/key',
    hasCredentialish({}) === false &&
      hasCredentialish({ version: 1 }) === false &&
      hasCredentialish({ accessibility: 'on', sessionId: 's-1', installedAt: '2026-01-01' }) === false &&
      hasCredentialish({ authMode: 'none', auth_method: 'chatgpt', apiKeyEnv: 'OPENAI_API_KEY', keybinding: 'vim' }) === false &&
      hasCredentialish({ auth: { mode: 'none', expiresAt: 12345 } }) === false &&
      hasCredentialish({ auth: { accessToken: 'tok-123' } }) === true &&
      hasCredentialish({ anthropic: { access: 'tok' } }) === true &&
      hasCredentialish({ step: { type: 'api_key', apiKey: 'k' } }) === true,
  );
  const dshYaml = join(base, '.dsh', '.credentials.yaml');
  const hugeFile = join(base, 'huge.json');
  const hugeFs = {
    stat: () => ({ isDirectory: () => false, size: 512 * 1024 }),
    read: () => {
      throw new Error('should not read oversized file');
    },
    readdir: () => [],
  };
  check(
    'evidenceOf handles JSON, YAML credentials, empty/comment YAML, missing, unreadable, and oversized files',
    evidenceOf(stepAuth, fakeFs({ [stepAuth]: '{}' })).state === 'empty' &&
      evidenceOf(stepAuth, fakeFs({ [stepAuth]: '{"step":{"apiKey":"k"}}' })).state === 'credentials' &&
      evidenceOf(stepAuth, noFiles).state === 'missing' &&
      evidenceOf(stepAuth, fakeFs({ [stepAuth]: 'not json' })).state === 'unreadable' &&
      evidenceOf(dshYaml, fakeFs({ [dshYaml]: '# comment\nversion: 1\nrecords:\n  a:\n    secret: sk-abc\n' })).state === 'credentials' &&
      evidenceOf(dshYaml, fakeFs({ [dshYaml]: '# empty\nversion: 1\n' })).state === 'empty' &&
      evidenceOf(hugeFile, hugeFs).state === 'unreadable',
  );

  const stepRun = (stdout) => () => ({ status: 0, stdout, stderr: '' });
  const step = (run, env = {}, files = {}) => probeAuth(drivers.stepcode, { env, home: base, install, fs: fakeFs(files, { [stepHome]: [] }), run });

  check('stepcode: the CLI saying it is not logged in is believed', step(stepRun('{"loggedIn":false,"loginMethod":null,"validity":"missing"}')).state === 'unauthenticated');
  const stepOk = step(stepRun('{"loggedIn":true,"loginMethod":"api_key","validity":"valid"}'), {}, { [stepAuth]: '{}' });
  check('stepcode: the CLI saying it is logged in wins, even over an empty auth.json', stepOk.state === 'authenticated' && stepOk.source === 'cli' && /validity=valid/.test(stepOk.detail));
  check('stepcode: a credential the CLI calls invalid is not a login', step(stepRun('{"loggedIn":true,"validity":"invalid"}'), { STEP_API_KEY: 'x' }).state === 'unauthenticated');
  check('stepcode: a credential that could not be checked still counts as logged in', step(stepRun('{"loggedIn":true,"validity":"unavailable"}')).state === 'authenticated');
  const stepTimeout = step(() => ({ error: new Error('ETIMEDOUT') }), { STEP_API_KEY: 'x' });
  check('stepcode: a status command that could not run falls back to the environment key', stepTimeout.state === 'authenticated' && stepTimeout.source === 'env');
  check('stepcode: no answer, no key and an empty auth.json is unknown, never "logged in"', step(stepRun('not json at all')).state === 'unknown');

  const pi = (stdout) => probeAuth(drivers.pi, { env: {}, home: base, install, fs: fakeFs({ [piAuth]: '{}' }, { [piDir]: [] }), run: stepRun(stdout) });
  check('pi: a model list means it has a credential, and no models means it has none', pi('provider   model      context\nanthropic  claude-x   1M\n').state === 'authenticated' && pi('Warning: No models available. Use /login to log in\n  /docs/providers.md\n').state === 'unauthenticated');
  check('pi: a status command that answers nothing useful is unknown', pi('').state === 'unknown');

  // Verified parsers for claude, codex, opencode, kimi, grok, mcode, dsh, qoder, agy
  const claudeOk = probeAuth(drivers.claude, { env: {}, home: base, install, fs: noFiles, run: stepRun('{"loggedIn":true,"authMethod":"api_key","apiKeySource":"ANTHROPIC_API_KEY"}') });
  const claudeNo = probeAuth(drivers.claude, { env: {}, home: base, install, fs: noFiles, run: () => ({ status: 1, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' }) });
  check('claude: auth status JSON distinguishes logged in vs logged out', claudeOk.state === 'authenticated' && claudeNo.state === 'unauthenticated');

  const codexNo = probeAuth(drivers.codex, { env: {}, home: base, install, fs: noFiles, run: () => ({ status: 1, stdout: 'Not logged in', stderr: '' }) });
  const codexKey = probeAuth(drivers.codex, { env: { OPENAI_API_KEY: 'sk-test-1' }, home: base, install, fs: noFiles, run: () => ({ status: 1, stdout: 'Not logged in', stderr: '' }) });
  const codexOk = probeAuth(drivers.codex, { env: {}, home: base, install, fs: noFiles, run: stepRun('Logged in using ChatGPT') });
  check('codex: login status detects ChatGPT login, Not logged in, and OPENAI_API_KEY env fallback', codexNo.state === 'unauthenticated' && codexKey.state === 'authenticated' && codexKey.source === 'env' && codexOk.state === 'authenticated');

  const ocOk = probeAuth(drivers.opencode, { env: {}, home: base, install, fs: noFiles, run: stepRun('\x1b[90m—\x1b[39m  3 credentials\n') });
  const ocNo = probeAuth(drivers.opencode, { env: {}, home: base, install, fs: noFiles, run: stepRun('—  0 credentials\n') });
  check('opencode: auth list parses positive and zero credential counts', ocOk.state === 'authenticated' && ocNo.state === 'unauthenticated');

  const kimiOk = probeAuth(drivers.kimi, { env: {}, home: base, install, fs: noFiles, run: stepRun('managed:kimi-code  type=kimi  models=6  source=oauth\n') });
  const kimiNo = probeAuth(drivers.kimi, { env: {}, home: base, install, fs: noFiles, run: stepRun('No providers configured.\n') });
  check('kimi: provider list parses configured providers vs none', kimiOk.state === 'authenticated' && kimiNo.state === 'unauthenticated');

  const grokDir = join(base, '.grok');
  const grokAuth = join(grokDir, 'auth.json');
  const grok = (env, files, run = () => ({ status: 1, stdout: '', stderr: '' })) => probeAuth(drivers.grok, { env, home: base, install, fs: fakeFs(files, { [grokDir]: [] }), run });
  check(
    'grok: models status detects unauthenticated/authenticated, and env/file fallbacks work',
    grok({}, {}, stepRun('You are not authenticated.\n\nAvailable models:\n')).state === 'unauthenticated' &&
      grok({}, {}, stepRun('You are using XAI_API_KEY.\n\nAvailable models:\n')).state === 'authenticated' &&
      grok({ XAI_API_KEY: 'x' }, {}).state === 'authenticated' &&
      grok({}, { [grokAuth]: '{}' }).state === 'unknown' &&
      grok({}, { [grokAuth]: '{"xai":{"apiKey":"k"}}' }).state === 'authenticated',
  );

  const mcodeHome = join(base, '.minimax');
  const mcodeAuth = join(mcodeHome, 'local-runtime.auth.json');
  const mcodeAuthHome = join(mcodeHome, 'auth');
  const mcodeBuildDir = join(mcodeAuthHome, 'prod');
  const mcodeRegionDir = join(mcodeBuildDir, 'cn');
  const mcodeNsDir = join(mcodeRegionDir, 'mcode-public');
  const mcodeNewAuth = join(mcodeNsDir, 'auth.json');
  const mcodeNewState = join(mcodeNsDir, 'auth-state.json');
  const mcodeNewLock = join(mcodeNsDir, 'auth.lock');
  const mcodeLegacyEnc = join(mcodeAuthHome, 'credentials.enc');
  const mcodeTree = (names = ['mcode-public'], entries = ['auth.json', 'auth-state.json', 'auth.lock']) => ({
    [mcodeAuthHome]: ['prod'],
    [mcodeBuildDir]: ['cn'],
    [mcodeRegionDir]: names,
    ...Object.fromEntries(names.map((n) => [join(mcodeRegionDir, n), entries])),
  });
  const mcodeProbe = (files = {}, dirs = {}) => probeAuth(drivers.mcode, { env: {}, home: base, install, fs: fakeFs(files, dirs) });
  const mcodeFiles = (probe) => probe.checks.find((c) => c.id === 'file').files;

  const mcodeNewOk = mcodeProbe(
    {
      [mcodeNewAuth]: '{"schemaVersion":1,"records":{"k":{"accessToken":"tok","refreshToken":"r"}}}',
      [mcodeNewState]: '{"status":"authenticated","region":"cn","clientId":"mcode-public"}',
      [mcodeNewLock]: '',
    },
    mcodeTree(),
  );
  check(
    'mcode: the 0.8.5 auth/<buildEnv>/<region>/<clientId>/auth.json layout counts as authenticated, and the report names the concrete file',
    mcodeNewOk.state === 'authenticated' && mcodeNewOk.source === 'file' && mcodeFiles(mcodeNewOk).join() === 'auth/prod/cn/mcode-public/auth.json',
    JSON.stringify(mcodeNewOk),
  );
  check(
    'mcode: a namespace holding only auth.lock and auth-state.json is never read as a login',
    mcodeProbe({ [mcodeNewState]: '{"status":"authenticated","region":"cn"}', [mcodeNewLock]: '' }, mcodeTree(['mcode-public'], ['auth-state.json', 'auth.lock'])).state === 'unknown',
  );
  check(
    'mcode: an auth.json without credential fields is not a login, while the legacy encrypted store still is',
    mcodeProbe({ [mcodeNewAuth]: '{"schemaVersion":1,"records":{}}' }, mcodeTree(['mcode-public'], ['auth.json'])).state === 'unknown' &&
      mcodeProbe({ [mcodeLegacyEnc]: 'encrypted-blob' }).state === 'authenticated',
  );
  check(
    'mcode: wildcard segments skip dot-entries, so only the real namespace is reported',
    mcodeFiles(
      mcodeProbe(
        {
          [mcodeNewAuth]: '{"records":{"k":{"accessToken":"tok"}}}',
          [join(mcodeRegionDir, '.tmp', 'auth.json')]: '{"records":{"k":{"accessToken":"tok"}}}',
        },
        mcodeTree(['mcode-public', '.tmp']),
      ),
    ).join() === 'auth/prod/cn/mcode-public/auth.json',
  );
  check(
    'mcode: local-runtime.auth.json with accessToken still counts as authenticated, and no files at all is unknown',
    mcodeProbe({ [mcodeAuth]: '{"auth":{"accessToken":"tok"}}' }).state === 'authenticated' && mcodeProbe().state === 'unknown',
  );

  const dshCred = join(base, '.dsh', '.credentials.yaml');
  check(
    'dsh: .credentials.yaml with secret or DEEPSEEK_API_KEY counts as authenticated',
    probeAuth(drivers.dsh, { env: {}, home: base, install, fs: fakeFs({ [dshCred]: 'records:\n  a:\n    secret: x\n' }) }).state === 'authenticated' &&
      probeAuth(drivers.dsh, { env: { DEEPSEEK_API_KEY: 'sk-test-1' }, home: base, install, fs: noFiles }).state === 'authenticated' &&
      probeAuth(drivers.dsh, { env: {}, home: base, install, fs: noFiles }).state === 'unknown',
  );

  const qoderDir = join(base, '.qoder');
  const qoderAuth = join(qoderDir, '.auth');
  const qoderUser = join(qoderAuth, 'user');
  const qoderLoggedOut = probeAuth(drivers.qoder, { env: {}, home: base, install, fs: fakeFs({ [join(qoderAuth, 'machine_id')]: 'id-1' }, { [qoderDir]: [], [qoderAuth]: ['machine_id'] }) });
  const qoderLoggedIn = probeAuth(drivers.qoder, { env: {}, home: base, install, fs: fakeFs({ [qoderUser]: 'encrypted-blob' }, { [qoderDir]: [], [qoderAuth]: ['user', 'machine_id'] }) });
  check('qoder: .auth/user indicates login while machine_id alone does not false-positive', qoderLoggedIn.state === 'authenticated' && qoderLoggedOut.state === 'unknown');

  const agyProbe = probeAuth(drivers.agy, { env: {}, home: base, install, fs: noFiles });
  check('agy: truthfully reports unknown with desktop/keychain explanation instead of false-positiving', agyProbe.state === 'unknown' && /钥匙串/.test(agyProbe.detail));

  let doubaoSeenEnv = null;
  const doubaoRun = (stdout, stderr = '', status = 0) => (_c, _a, opts) => {
    doubaoSeenEnv = opts?.env ?? null;
    return { status, stdout, stderr };
  };
  const doubaoOk = probeAuth(drivers.doubao, { env: {}, home: base, install, fs: noFiles, run: doubaoRun('登录成功，账号已通过验证\n用户 ID：u1\n') });
  const doubaoOut = probeAuth(drivers.doubao, { env: {}, home: base, install, fs: noFiles, run: doubaoRun('', 'login_required: 当前未登录，请运行 `doubao login` 登录\n', 4) });
  const doubaoOutEn = probeAuth(drivers.doubao, { env: {}, home: base, install, fs: noFiles, run: doubaoRun('not logged in\n', '', 1) });
  const doubaoUnk = probeAuth(drivers.doubao, { env: {}, home: base, install, fs: noFiles, run: doubaoRun('unexpected output') });
  check(
    'doubao: parses auth status output accurately (including English negation) and passes DOUBAO_CLI_NO_UPDATE_CHECK=1',
    doubaoOk.state === 'authenticated' &&
      doubaoOk.source === 'cli' &&
      doubaoOut.state === 'unauthenticated' &&
      doubaoOutEn.state === 'unauthenticated' &&
      doubaoUnk.state === 'unknown' &&
      doubaoSeenEnv?.DOUBAO_CLI_NO_UPDATE_CHECK === '1' &&
      doubaoOk.supportsProvider === false &&
      doubaoOk.deviceLogin === true,
    JSON.stringify({ doubaoOk, doubaoOut, doubaoOutEn, doubaoUnk, envFlag: doubaoSeenEnv?.DOUBAO_CLI_NO_UPDATE_CHECK }),
  );

  const cbInfoWin = join(base, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info');
  const cbFileOk = probeAuth(drivers.codebuddy, { env: {}, home: base, install, fs: fakeFs({ [cbInfoWin]: '{"auth":{"accessToken":"sk-test-cb"}}' }) });
  const cbEnvOk = probeAuth(drivers.codebuddy, { env: { CODEBUDDY_API_KEY: 'sk-test-cb-env' }, home: base, install, fs: noFiles });
  const cbNone = probeAuth(drivers.codebuddy, { env: {}, home: base, install, fs: noFiles });
  check(
    'codebuddy: detects Tencent-Cloud.coding-copilot.info or CODEBUDDY_API_KEY and reports OpenAI provider support',
    cbFileOk.state === 'authenticated' &&
      cbFileOk.source === 'file' &&
      cbEnvOk.state === 'authenticated' &&
      cbEnvOk.source === 'env' &&
      cbNone.state === 'unknown' &&
      cbFileOk.supportsProvider === true &&
      cbFileOk.providerProtocols.join() === 'openai' &&
      cbFileOk.deviceLogin === false &&
      authDirOf(drivers.codebuddy.auth, { CODEBUDDY_CONFIG_DIR: join(base, 'cb-cfg') }, base) === join(base, 'cb-cfg'),
    JSON.stringify({ cbFileOk, cbEnvOk, cbNone }),
  );

  const zcodeHome = join(base, '.zcode');
  const zcodeCredFile = join(zcodeHome, 'v2', 'credentials.json');
  const zcodePlanFile = join(zcodeHome, 'v2', 'acp-accounts.json');
  const zcCredOk = probeAuth(drivers.zcode, { env: {}, home: base, install, fs: fakeFs({ [zcodeCredFile]: '{"oauth":{"token":"enc:v2:os:mock"}}' }) });
  const zcPlanOk = probeAuth(drivers.zcode, { env: {}, home: base, install, fs: fakeFs({ [zcodePlanFile]: '{"version":1,"accounts":{"bigmodel":{"apiKey":"sk-test-zc"}}}' }) });
  const zcNone = probeAuth(drivers.zcode, { env: {}, home: base, install, fs: noFiles });
  check(
    'zcode: detects v2/credentials.json or v2/acp-accounts.json, stays native-only, and honors ZCODE_HOME',
    zcCredOk.state === 'authenticated' &&
      zcCredOk.source === 'file' &&
      zcPlanOk.state === 'authenticated' &&
      zcPlanOk.source === 'file' &&
      zcNone.state === 'unknown' &&
      zcCredOk.supportsProvider === false &&
      zcCredOk.deviceLogin === false &&
      authDirOf(drivers.zcode.auth, { ZCODE_HOME: join(base, 'alt-zcode') }, base) === join(base, 'alt-zcode'),
    JSON.stringify({ zcCredOk, zcPlanOk, zcNone }),
  );

  check('a CLI that is not installed is reported as such, without asking anything', probeAuth(drivers.stepcode, { installed: false }).state === 'not-installed');
  check('a driver without an auth spec is unknown rather than guessed', probeAuth({ type: 'x', label: 'X' }).state === 'unknown');
  check(
    'hasCredentialish rejects env template placeholders and probeAuth reports supportsProvider accurately',
    !hasCredentialish({ apiKey: '$SCAFFOLD_PROVIDER_KEY' }) &&
      !hasCredentialish({ apiKey: '${MY_API_KEY}' }) &&
      probeAuth(drivers.kimi, { env: {}, home: base, install, fs: noFiles }).supportsProvider === true &&
      probeAuth(drivers.codex, { env: {}, home: base, install, fs: noFiles }).supportsProvider === true &&
      probeAuth(drivers.agy, { env: {}, home: base, install, fs: noFiles }).supportsProvider === false &&
      probeAuth(drivers.qoder, { env: {}, home: base, install, fs: noFiles }).supportsProvider === false,
  );

  check(
    'authDirOf follows env override, parent mode (stepcode), and subdir mode (opencode)',
    authDirOf(drivers.stepcode.auth, { STEP_CODING_AGENT_DIR: join(base, 'sc', 'agent') }, base) === join(base, 'sc') &&
      authDirOf(drivers.opencode.auth, { XDG_DATA_HOME: join(base, 'xdg') }, base) === join(base, 'xdg', 'opencode') &&
      authDirOf(drivers.pi.auth, { PI_CODING_AGENT_DIR: join(base, 'pi2') }, base) === join(base, 'pi2') &&
      authDirOf(drivers.qoder.auth, { QODER_CONFIG_DIR: join(base, 'qoder-cfg'), QODER_HOME: join(base, 'qoder-home') }, base) === join(base, 'qoder-cfg') &&
      authDirOf(drivers.qoder.auth, { QODER_HOME: join(base, 'qoder-home') }, base) === join(base, '.qoder') &&
      authDirOf(drivers.claude.auth, {}, base) === join(base, '.claude'),
  );

  const guide = authGuidance(drivers.stepcode, step(stepRun('{"loggedIn":false}')));
  check('the guidance names the login command, the env key and the channel route, and says hbus does not log in for you', guide.length === 3 && /step login/.test(guide[0]) && /不会替你登录/.test(guide[0]) && /STEP_API_KEY/.test(guide[1]) && /hbus stop/.test(guide[1]) && /渠道/.test(guide[2]));
  check('a CLI that takes no channel is told so, and a logged-in CLI needs no guidance', authGuidance(drivers.qoder, qoderLoggedOut).some((l) => /不支持第三方渠道/.test(l)) && authGuidance(drivers.stepcode, stepOk).length === 0);

  // Install metadata surfaced from drivers into summarize() and formatReport()
  const emptyRows = summarize(drivers, {}, {}, null, {});
  const claudeMissing = emptyRows.find((r) => r.type === 'claude');
  const codexMissing = emptyRows.find((r) => r.type === 'codex');
  const doubaoMissing = emptyRows.find((r) => r.type === 'doubao');
  const grokMissing = emptyRows.find((r) => r.type === 'grok');
  const reportText = formatReport({ node: process.execPath, roots: [], rows: [claudeMissing, codexMissing, doubaoMissing, grokMissing] });
  check(
    'summarize and formatReport surface driver-derived installCommand, installNote, and installHint for missing CLIs',
    claudeMissing.kind === 'npm' &&
      claudeMissing.installCommand.includes('@agentclientprotocol/claude-agent-acp@') &&
      claudeMissing.installCommand.includes('@anthropic-ai/claude-code@') &&
      grokMissing.kind === 'binary' &&
      grokMissing.installCommand === null &&
      /GROK_BIN/.test(grokMissing.installHint) &&
      reportText.includes(`install: ${claudeMissing.installHint}`) &&
      reportText.includes(`install: ${codexMissing.repairCommand}（${codexMissing.installNote}）`) &&
      reportText.includes(`install: ${doubaoMissing.repairCommand}（${doubaoMissing.installNote}）`) &&
      reportText.includes(`install: ${grokMissing.installHint}`),
    JSON.stringify({ claudeMissing, codexMissing, doubaoMissing, grokMissing, reportText }),
  );
  // preflight install without --yes stays strictly read-only even when plan.packages is empty (e.g. binary-only CLI)
  {
    const isoData = join(base, 'readonly-install-data');
    const preflightBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'preflight.mjs');
    const selectionBin = join(base, 'selection-bin');
    mkdirSync(selectionBin);
    const run = (...args) => spawnSync(process.execPath, [preflightBin, ...args], {
      env: { HOME: base, USERPROFILE: base, PATH: selectionBin, AGENTD_DATA_DIR: isoData, AGENTD_BIN_PATH: selectionBin, AGENTD_NODE_MODULES: selectionBin },
      encoding: 'utf8',
      windowsHide: true,
    });
    const serviceCheck = run('check', '--type', 'omicos', '--json', '--with-auth');
    const serviceData = serviceCheck.status === 0 ? JSON.parse(serviceCheck.stdout) : null;
    check('service-only check bypasses package scans and login checks when no instance is configured',
      serviceData?.roots.length === 0 && serviceData.rows.length === 1 && serviceData.rows[0].kind === 'service' &&
      serviceData.rows[0].serviceStatus.state === 'unconfigured' && !serviceData.auth.results.length && !existsSync(isoData),
      serviceCheck.stderr);
    const serviceHealth = run('health', '--type', 'omicos', '--json');
    const unconfigured = JSON.parse(serviceHealth.stdout).results[0];
    check('targeted service health fails for missing configuration, not a missing package',
      serviceHealth.status === 1 && unconfigured.skipped && unconfigured.serviceStatus.state === 'unconfigured' &&
      !unconfigured.skipped.includes('not installed'), serviceHealth.stderr);
    const ro = run('install', '--type', 'agy');
    check(
      'preflight install without --yes stays read-only and never writes clis.json even when nothing is queued for npm install',
      ro.status === 0 && !existsSync(join(isoData, 'global', 'clis.json')),
      JSON.stringify({ status: ro.status, manifestExists: existsSync(join(isoData, 'global', 'clis.json')), stderr: ro.stderr }),
    );
    const preview = run('--type=codex', 'install', '--type', 'pi, codex', '--json');
    const plan = preview.status === 0 ? JSON.parse(preview.stdout) : null;
    check(
      'install previews exactly the union of repeated and comma-separated --type values',
      plan?.dryRun && plan.plan.packages.map((p) => p.name).sort().join(',') === '@agentclientprotocol/codex-acp,@earendil-works/pi-coding-agent',
      preview.stderr,
    );
    for (const args of [
      ['--types', 'codex'], ['codex'], ['--type', 'codex', 'pi'], ['--type', ', '],
      ['--type=pi', '--type='], ['--type', 'codex', '--type', 'unknown'], ['--type', 'constructor'],
      ['--type', 'agy', '--yes', '--typo'],
    ]) {
      const res = run('install', ...args, '--json');
      check(
        `install rejects invalid selection before planning or writing: ${args.join(' ')}`,
        res.status === 2 && !res.stdout && Boolean(res.stderr) && !existsSync(isoData),
        JSON.stringify({ status: res.status, stderr: res.stderr }),
      );
    }
    const scoped = run('check', '--type', 'codex,pi');
    check(
      'a scoped check preserves the selection in its suggested install command',
      scoped.status === 0 && scoped.stdout.includes('preflight install --type codex --type pi --yes'),
      scoped.stderr,
    );
    const nativeBin = join(selectionBin, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    writeFileSync(nativeBin, '', { mode: 0o755 });
    const auth = run('auth', '--type', 'codex', '--json');
    const result = auth.status === 0 ? JSON.parse(auth.stdout).results[0] : null;
    check(
      'auth keeps native installation and adapter repair details when dispatch is unavailable',
      result?.installed === false && result.native?.installed === true &&
        result.adapter === '@agentclientprotocol/codex-acp' && result.adapterStatus === 'missing' &&
        result.repairCommand?.includes(result.adapter) && !result.packages,
      JSON.stringify({ result, stderr: auth.stderr }),
    );
  }

  // P0-7: no-status-only falls back to credential files when status command is skipped/unknown, while explicit CLI verdict wins
  {
    const codexHome = join(base, 'codex-adapter-only');
    const codexAuthFile = join(codexHome, 'auth.json');
    const emptyInstall = { node: process.execPath, dir: () => null, version: () => null, bin: () => null, binVersion: () => null };
    const codexNoBin = await probeAuthAsync(drivers.codex, {
      env: { CODEX_HOME: codexHome, AGENTD_BIN_PATH: join(base, 'empty') },
      home: base,
      install: emptyInstall,
      fs: fakeFs({ [codexAuthFile]: '{"tokens":{"access_token":"tok-123"}}' }),
      checkFiles: 'no-status-only',
    });
    const stepMissingCmdFallback = probeAuth(drivers.stepcode, {
      env: {},
      home: base,
      install: emptyInstall,
      fs: fakeFs({ [stepAuth]: '{"step":{"apiKey":"k"}}' }, { [stepHome]: [] }),
      checkFiles: 'no-status-only',
    });
    const stepRanUnknown = probeAuth(drivers.stepcode, {
      env: {},
      home: base,
      install,
      fs: fakeFs({ [stepAuth]: '{"step":{"apiKey":"k"}}' }, { [stepHome]: [] }),
      run: () => ({ status: 1, stdout: 'garbled', stderr: '' }),
      checkFiles: 'no-status-only',
    });
    let readCalledOnDefinitive = false;
    const trackingFs = {
      stat: () => {
        readCalledOnDefinitive = true;
        return { isDirectory: () => false };
      },
      read: () => {
        readCalledOnDefinitive = true;
        return '{"step":{"apiKey":"k"}}';
      },
      readdir: () => [],
    };
    const stepDefinitive = probeAuth(drivers.stepcode, {
      env: {},
      home: base,
      install,
      fs: trackingFs,
      run: stepRun('{"loggedIn":false,"validity":"missing"}'),
      checkFiles: 'no-status-only',
    });
    check(
      'probeAuth(no-status-only) falls back to credential files when status command is skipped/unavailable, and leaves file-only credentials unverified once a status command ran',
      codexNoBin.state === 'authenticated' &&
        codexNoBin.source === 'file' &&
        stepMissingCmdFallback.state === 'authenticated' &&
        stepMissingCmdFallback.source === 'file' &&
        stepRanUnknown.state === 'unknown' &&
        !stepRanUnknown.checks.some((c) => c.id === 'file') &&
        stepDefinitive.state === 'unauthenticated' &&
        stepDefinitive.source === 'cli' &&
        readCalledOnDefinitive === false,
      JSON.stringify({ codexNoBin, stepMissingCmdFallback, stepRanUnknown, stepDefinitive, readCalledOnDefinitive }),
    );

    // End-to-end preflight check --json --with-auth with adapter-only codex + CODEX_HOME/auth.json
    const e2eNm = join(base, 'e2e-codex-nm');
    put(e2eNm, '@agentclientprotocol/codex-acp', want('@agentclientprotocol/codex-acp'));
    const e2eCodexHome = join(base, 'e2e-codex-home');
    mkdirSync(e2eCodexHome, { recursive: true });
    writeFileSync(join(e2eCodexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok-e2e' } }), 'utf8');
    const preflightBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'preflight.mjs');
    const e2eRes = spawnSync(process.execPath, [preflightBin, 'check', '--type=codex', '--json', '--with-auth'], {
      env: {
        ...process.env,
        AGENTD_DATA_DIR: join(base, 'e2e-codex-data'),
        AGENTD_NODE_MODULES: e2eNm,
        AGENTD_BIN_PATH: join(base, 'empty'),
        CODEX_HOME: e2eCodexHome,
        CODEX_BIN: '',
        CODEX_PATH: '',
        CODEX_BINARY_PATH: '',
        OPENAI_API_KEY: '',
        CODEX_API_KEY: '',
      },
      encoding: 'utf8',
      windowsHide: true,
    });
    const e2eAuth = e2eRes.status === 0 ? JSON.parse(e2eRes.stdout)?.auth?.results?.find((r) => r.type === 'codex') : null;
    check(
      'preflight check --json --with-auth reports adapter-only codex with CODEX_HOME/auth.json as authenticated',
      e2eRes.status === 0 && e2eAuth?.installed === true && e2eAuth?.state === 'authenticated' && e2eAuth?.source === 'file',
      JSON.stringify({ status: e2eRes.status, e2eAuth, stderr: e2eRes.stderr }),
    );
  }

  // P0-7: detectBinaries and probeAuth honor CODEX_PATH / CODEX_BINARY_PATH via catalog metadata
  {
    const customCodex1 = join(base, 'custom-codex-1');
    const customCodex2 = join(base, 'custom-codex-2');
    writeFileSync(customCodex1, '#!/bin/sh\n', 'utf8');
    writeFileSync(customCodex2, '#!/bin/sh\n', 'utf8');
    const codexOpt = [{ name: 'codex', types: ['codex'] }];
    const detPrimary = detectBinaries(codexOpt, [], { env: { CODEX_PATH: customCodex1, CODEX_BINARY_PATH: customCodex2 }, readVersion: () => null });
    const detFallback = detectBinaries(codexOpt, [], { env: { CODEX_BINARY_PATH: customCodex2 }, readVersion: () => null });
    const emptyInstall = { node: process.execPath, dir: () => null, version: () => null, bin: () => null, binVersion: () => null };
    let seenCodexCmd1 = null;
    let seenCodexCmd2 = null;
    const authPrimary = probeAuth(drivers.codex, {
      env: { CODEX_PATH: customCodex1, CODEX_BINARY_PATH: customCodex2 },
      home: base,
      install: emptyInstall,
      fs: noFiles,
      run: (cmd) => {
        seenCodexCmd1 = cmd;
        return { status: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' };
      },
    });
    const authFallback = probeAuth(drivers.codex, {
      env: { CODEX_BINARY_PATH: customCodex2 },
      home: base,
      install: emptyInstall,
      fs: noFiles,
      run: (cmd) => {
        seenCodexCmd2 = cmd;
        return { status: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' };
      },
    });
    check(
      'detectBinaries and probeAuth honor CODEX_PATH (primary) and CODEX_BINARY_PATH (fallback) from catalog metadata',
      detPrimary.codex?.dir === customCodex1 &&
        detPrimary.codex?.source === 'CODEX_PATH' &&
        detFallback.codex?.dir === customCodex2 &&
        detFallback.codex?.source === 'CODEX_BINARY_PATH' &&
        authPrimary.state === 'authenticated' &&
        seenCodexCmd1 === customCodex1 &&
        authFallback.state === 'authenticated' &&
        seenCodexCmd2 === customCodex2,
      JSON.stringify({ detPrimary: detPrimary.codex, detFallback: detFallback.codex, seenCodexCmd1, seenCodexCmd2 }),
    );
  }

  // P1-12e: auth.status passes update-check/telemetry suppression env vars for kimi, grok, and stepcode
  {
    const seenEnvs = {};
    for (const [type, stdout] of [
      ['kimi', 'managed:kimi-code  type=kimi  models=6  source=oauth\n'],
      ['grok', 'You are using XAI_API_KEY.\n'],
      ['stepcode', '{"loggedIn":true,"validity":"valid"}\n'],
    ]) {
      probeAuth(drivers[type], {
        env: {},
        home: base,
        install,
        fs: noFiles,
        run: (_c, _a, opts) => {
          seenEnvs[type] = opts?.env ?? {};
          return { status: 0, stdout, stderr: '' };
        },
      });
    }
    check(
      'probeAuth injects update-check and telemetry suppression env vars for kimi, grok, and stepcode status probes',
      seenEnvs.kimi?.KIMI_CODE_NO_AUTO_UPDATE === '1' &&
        seenEnvs.grok?.GROK_DISABLE_AUTOUPDATER === '1' &&
        seenEnvs.grok?.GROK_TELEMETRY_ENABLED === '0' &&
        seenEnvs.stepcode?.STEPCODE_DISABLE_UPDATE_CHECK === '1' &&
        seenEnvs.stepcode?.STEPCODE_DISABLE_TELEMETRY === '1',
      JSON.stringify(seenEnvs),
    );
  }
}
} finally {
  try {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  } catch {
  }
}

console.log(failed ? `\n=> ✗ ${failed} FAILED` : '\n=> ✓ PREFLIGHT OK');
process.exit(failed ? 1 : 0);
