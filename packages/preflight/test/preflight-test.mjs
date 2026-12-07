import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drivers, wantedBinaries, wantedPackages } from '@harness-bus/drivers';
import { dataDir, defaultRoots, detectBinaries, detectPackages, findMissingPlatformDeps, globalRoot, readBinaryVersion, readPackage } from '../src/detect.mjs';
import { installPlan, runInstall, windowsCommandLine } from '../src/install.mjs';
import { buildManifest, writeManifest } from '../src/manifest.mjs';
import { behaviourOf, healthCheckDriver, readProbes, runProbes } from '../src/probe.mjs';
import { describeBehaviour, hintsFor, summarize, worst } from '../src/report.mjs';
import { compareVersions } from '../src/version.mjs';

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : `  (${extra})`}`);
  if (!ok) failed++;
};

console.log('\n=== preflight ===\n');

check('0.7.6 is newer than 0.6.12', compareVersions('0.7.6', '0.6.12') === 1);
check('0.1.5-rc.2 is older than 0.1.5', compareVersions('0.1.5-rc.2', '0.1.5') === -1);
check('rc.10 is newer than rc.2 (numbers, not text)', compareVersions('0.1.5-rc.10', '0.1.5-rc.2') === 1);
check('equal versions', compareVersions('1.19.1', '1.19.1') === 0);
check('something that is not a version', compareVersions('latest', '1.0.0') === null && compareVersions(null, '1.0.0') === null);

const base = mkdtempSync(join(tmpdir(), 'preflight-'));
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
writeFileSync(agyExe, '');
writeFileSync(grokExe, '');
if (process.platform !== 'win32') {
  chmodSync(agyExe, 0o755);
  chmodSync(grokExe, 0o755);
}
const binVerByName = Object.fromEntries(wantedBins.map((b) => [b.name, b.version]));
const bOk = detectBinaries(wantedBins, [{ label: 'PATH', path: binDir }], {
  env: {},
  readVersion: (f) => binVerByName[f.includes('grok') ? 'grok' : 'agy'],
});
check('standalone binary at the verified version is ok', bOk.agy.status === 'ok' && bOk.agy.source === 'PATH' && bOk.agy.dir === agyExe && bOk.grok.status === 'ok' && bOk.grok.dir === grokExe);
const bMissing = detectBinaries(wantedBins, [{ label: 'PATH', path: join(base, 'empty') }], { env: {}, readVersion: () => null });
check('a missing standalone binary is missing, with no path', bMissing.agy.status === 'missing' && bMissing.agy.dir === null && bMissing.grok.status === 'missing' && bMissing.grok.dir === null);

const rows = summarize(
  drivers,
  d,
  {
    CLAUDE_CONFIG_DIR: join(base, 'no-claude'),
    PI_CODING_AGENT_DIR: join(base, 'no-pi'),
    KIMI_CODE_HOME: join(base, 'no-kimi'),
    AGY_CONFIG_DIR: join(base, 'no-agy'),
    QODER_HOME: join(base, 'no-qoder'),
    GROK_HOME: join(base, 'no-grok'),
  },
  null,
  bOk,
);
const row = (t) => rows.find((r) => r.type === t);
check('a CLI is as bad as its worst package or binary', row('opencode').status === 'newer' && row('mcode').status === 'ok' && row('agy').status === 'ok' && row('qoder').status === 'ok' && row('grok').status === 'ok' && worst(['ok', 'older', 'newer']) === 'older');
check('hints for what no version check sees (claude settings, pi credentials, kimi config, agy/qoder/grok login)', row('claude').hints.length === 1 && row('pi').hints.length === 1 && row('kimi').hints.length === 1 && row('agy').hints.length === 1 && row('qoder').hints.length === 1 && row('grok').hints.length === 1 && row('mcode').hints.length === 0);

const manifest = buildManifest({ node: 'N:\\node.exe', detected: noGlobal, binaries: bMissing, now: new Date('2026-11-10T00:00:00Z') });
check('the manifest leaves out what was not found', Object.keys(manifest.packages).length === 0 && Object.keys(manifest.binaries).length === 0 && manifest.schema === 1 && manifest.node === 'N:/node.exe');
const manifest2 = buildManifest({ node: 'N:/node.exe', detected: d, binaries: bOk });
check('the manifest holds dir, version and source of what was found, and path of standalone binaries', manifest2.packages['@minimax-ai/code'].dir.endsWith('/scaffold/node_modules/@minimax-ai/code') && manifest2.packages['@minimax-ai/code'].source === 'scaffold' && !manifest2.packages['@minimax-ai/code'].dir.includes('\\') && manifest2.binaries.agy.path.endsWith(process.platform === 'win32' ? '/bins/agy.exe' : '/bins/agy') && !manifest2.binaries.agy.path.includes('\\') && manifest2.binaries.grok.path.endsWith(process.platform === 'win32' ? '/bins/grok.exe' : '/bins/grok'));
const file = join(base, 'global', 'clis.json');
writeManifest(file, manifest2);
check('the manifest is written as JSON (folders created)', JSON.parse(readFileSync(file, 'utf8')).packages['@minimax-ai/code'].version === want('@minimax-ai/code'));

const empty = detectPackages(wanted, [{ label: 'global', path: join(base, 'empty') }]);
const all = installPlan({ detected: empty, prefix: join(base, 'tools') });
check('everything missing: all nine packages, pinned', all.packages.length === 9 && all.command.args.includes(`@deepseek-ai/dsh@${want('@deepseek-ai/dsh')}`) && all.command.args.includes('--prefix'));
check('the plan installs into the prefix, never globally', !all.command.args.includes('-g') && !all.command.args.includes('--global'));
const onlyPi = installPlan({ detected: empty, prefix: 'X', types: ['pi'] });
check('--type narrows it to the packages that CLI needs', onlyPi.packages.length === 1 && onlyPi.packages[0].name === '@earendil-works/pi-coding-agent');
const mixed = installPlan({ detected: d, prefix: 'X' });
check('what is installed at another version is left alone by default', mixed.packages.length === 0 && mixed.command === null);
const pinned = installPlan({ detected: d, prefix: 'X', pin: true });
check('--pin also installs the verified version of what differs', pinned.packages.some((p) => p.name === 'opencode-ai') && pinned.packages.every((p) => p.status !== 'ok'));
const ran = [];
check('running an empty plan does not call npm', runInstall(installPlan({ detected: d, prefix: 'X' }), { spawn: () => ran.push(1) }) === 0 && ran.length === 0);
const fake = runInstall(installPlan({ detected: empty, prefix: join(base, 'tools2'), types: ['pi'] }), { spawn: (cmd, a) => (ran.push([cmd, a]), { status: 0 }) });
check('running a plan calls npm once with those arguments', fake === 0 && ran.length === 1 && JSON.stringify(ran[0]).includes(`@earendil-works/pi-coding-agent@${want('@earendil-works/pi-coding-agent')}`));
check('on Windows a path with a space stays one argument', windowsCommandLine({ cmd: 'npm.cmd', args: ['install', '--prefix', 'C:/Some One/tools', '@a/b@1.0.0'] }) === 'npm.cmd install --prefix "C:/Some One/tools" @a/b@1.0.0');
{
  const cmdLine = windowsCommandLine({ cmd: 'npm.cmd', args: ['x"y&echo BAD'] });
  check('a quote or shell metacharacter in an argument is double-escaped for cmd.exe', !/(^|[^^])["&]/.test(cmdLine) && cmdLine.includes('^^^&'), cmdLine);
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
  check(
    'hintsFor(claude) recognizes ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, and .claude.json',
    hintsFor('claude', { CLAUDE_CONFIG_DIR: join(base, 'no-claude'), ANTHROPIC_API_KEY: 'sk-test-1' }).length === 0 &&
      hintsFor('claude', { CLAUDE_CONFIG_DIR: join(base, 'no-claude'), ANTHROPIC_AUTH_TOKEN: 'sk-test-2' }).length === 0 &&
      hintsFor('claude', { CLAUDE_CONFIG_DIR: claudeEnvDir }).length === 0,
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
}

console.log(failed ? `\n=> ✗ ${failed} FAILED` : '\n=> ✓ PREFLIGHT OK');
process.exit(failed ? 1 : 0);
