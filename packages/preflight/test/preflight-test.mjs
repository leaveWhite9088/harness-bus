import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drivers, wantedBinaries, wantedPackages } from '@harness-bus/drivers';
import { dataDir, defaultRoots, detectBinaries, detectPackages, findMissingPlatformDeps, globalRoot, readBinaryVersion, readPackage } from '../src/detect.mjs';
import { installPlan, runInstall } from '../src/install.mjs';
import { buildManifest, writeManifest } from '../src/manifest.mjs';
import { authDirOf, authGuidance, evidenceOf, hasCredentialish, probeAuth } from '../src/auth.mjs';
import { behaviourOf, healthCheckDriver, readProbes, runProbes } from '../src/probe.mjs';
import { describeBehaviour, formatReport, hintsFor, summarize, worst } from '../src/report.mjs';
import { compareVersions } from '../src/version.mjs';

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : `  (${extra})`}`);
  if (!ok) failed++;
};
const put = (root, name, version, extra = {}) => {
  const dir = join(root, ...name.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, ...extra }));
  return dir;
};
const mkExec = (dir, name) => {
  const p = join(dir, process.platform === 'win32' ? `${name}.exe` : name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(p, '');
  if (process.platform !== 'win32') chmodSync(p, 0o755);
  return p;
};

console.log('\n=== preflight ===\n');

check('compareVersions orders semver, prereleases, v-prefixes, and rejects non-versions',
  compareVersions('0.7.6', '0.6.12') === 1 && compareVersions('0.1.5-rc.2', '0.1.5') === -1 &&
  compareVersions('0.1.5-rc.10', '0.1.5-rc.2') === 1 && compareVersions('1.19.1', '1.19.1') === 0 &&
  compareVersions('v1.5.9', '1.5.9') === 0 && compareVersions('latest', '1.0.0') === null && compareVersions(null, '1.0.0') === null,
);

const base = mkdtempSync(join(tmpdir(), 'preflight-'));
try {
  const [scaffold, global] = [join(base, 'scaffold', 'node_modules'), join(base, 'global', 'node_modules')];
  const wanted = wantedPackages();
  const want = (name) => wanted.find((w) => w.name === name).version;
  const roots = [{ label: 'scaffold', path: scaffold }, { label: 'global', path: global }];

  check('readPackage reads a version, and null for nothing', readPackage(global, 'nope') === null);
  for (const w of wanted) put(global, w.name, w.version);
  let d = detectPackages(wanted, roots);
  check('everything installed at the verified version is ok', Object.values(d).every((p) => p.status === 'ok' && p.source === 'global'));

  put(global, '@minimax-ai/code', '0.1.0');
  put(global, 'opencode-ai', '99.0.0');
  mkdirSync(join(base, 'empty'), { recursive: true });
  d = detectPackages(wanted, roots);
  const noGlobal = detectPackages(wanted, [{ label: 'global', path: join(base, 'empty') }]);
  check('detects older, newer, and missing packages', d['@minimax-ai/code'].status === 'older' && d['@minimax-ai/code'].version === '0.1.0' && d['opencode-ai'].status === 'newer' && noGlobal['@deepseek-ai/dsh'].status === 'missing' && noGlobal['@deepseek-ai/dsh'].dir === null);

  put(scaffold, '@minimax-ai/code', want('@minimax-ai/code'));
  put(scaffold, '@deepseek-ai/dsh', '0.0.1');
  d = detectPackages(wanted, roots);
  check('verified version wins regardless of scaffold vs global order',
    d['@minimax-ai/code'].status === 'ok' && d['@minimax-ai/code'].source === 'scaffold' && d['@minimax-ai/code'].others.length === 1 &&
    d['@deepseek-ai/dsh'].status === 'ok' && d['@deepseek-ai/dsh'].source === 'global',
  );

  // Binaries & Smallstep rejection
  const wantedBins = wantedBinaries();
  const binDir = join(base, 'bins');
  const [agyExe, grokExe, stepExe] = ['agy', 'grok', 'step'].map((n) => mkExec(binDir, n));
  const binVerByName = Object.fromEntries(wantedBins.map((b) => [b.name, b.version]));
  const bOk = detectBinaries(wantedBins, [{ label: 'PATH', path: binDir }], { env: {}, readVersion: (f) => binVerByName[f.includes('grok') ? 'grok' : f.includes('step') ? 'step' : 'agy'] });
  const bMissing = detectBinaries(wantedBins, [{ label: 'PATH', path: join(base, 'empty') }], { env: {}, readVersion: () => null });
  check('standalone binary detection reports ok and missing cleanly',
    bOk.agy.status === 'ok' && bOk.agy.source === 'PATH' && bOk.agy.dir === agyExe && bOk.grok.status === 'ok' && bOk.grok.dir === grokExe && bOk.step.status === 'ok' && bOk.step.dir === stepExe &&
    ['agy', 'grok', 'step'].every((n) => bMissing[n].status === 'missing' && bMissing[n].dir === null),
  );

  const smallstepDir = join(base, 'smallstep-bin');
  mkExec(smallstepDir, 'step');
  const bRejected = detectBinaries(wantedBins.filter((b) => b.name === 'step'), [{ label: 'PATH', path: smallstepDir }], {
    env: {}, readVersion: (f, match) => readBinaryVersion(f, () => ({ status: 0, stdout: 'Smallstep CLI/0.27.4 (windows/amd64)\n', stderr: '' }), match),
  });
  check('detectBinaries rejects Smallstep step PKI CLI instead of confusing it with Step Code', bRejected.step.status === 'missing' && bRejected.step.dir === null);

  // Summarize, hints, and manifest
  const rows = summarize(drivers, d, { CLAUDE_CONFIG_DIR: join(base, 'no-claude'), PI_CODING_AGENT_DIR: join(base, 'no-pi'), KIMI_CODE_HOME: join(base, 'no-kimi'), AGY_CONFIG_DIR: join(base, 'no-agy'), QODER_CONFIG_DIR: join(base, 'no-qoder'), GROK_HOME: join(base, 'no-grok'), STEP_CODING_AGENT_DIR: join(base, 'no-stepcode', 'agent') }, null, bOk);
  const row = (t) => rows.find((r) => r.type === t);
  check('a CLI is as bad as its worst package or binary', row('opencode').status === 'newer' && ['mcode', 'agy', 'qoder', 'grok', 'stepcode'].every((t) => row(t).status === 'ok') && worst(['ok', 'older', 'newer']) === 'older');
  check('hints for what no version check sees', ['claude', 'pi', 'kimi', 'agy', 'qoder', 'grok', 'stepcode'].every((t) => row(t).hints.length === 1) && row('mcode').hints.length === 0);

  const manifest = buildManifest({ node: 'N:\\node.exe', detected: noGlobal, binaries: bMissing, now: new Date('2026-11-10T00:00:00Z') });
  const manifest2 = buildManifest({ node: 'N:/node.exe', detected: d, binaries: bOk });
  const file = join(base, 'global', 'clis.json');
  writeManifest(file, manifest2);
  check('manifest omits missing entries, normalizes slashes, and writes JSON',
    Object.keys(manifest.packages).length === 0 && Object.keys(manifest.binaries).length === 0 && manifest.schema === 1 && manifest.node === 'N:/node.exe' &&
    manifest2.packages['@minimax-ai/code'].dir.endsWith('/scaffold/node_modules/@minimax-ai/code') && manifest2.packages['@minimax-ai/code'].source === 'scaffold' &&
    !manifest2.packages['@minimax-ai/code'].dir.includes('\\') && manifest2.binaries.agy.path.endsWith(process.platform === 'win32' ? '/bins/agy.exe' : '/bins/agy') &&
    !manifest2.binaries.agy.path.includes('\\') && manifest2.binaries.grok.path.endsWith(process.platform === 'win32' ? '/bins/grok.exe' : '/bins/grok') &&
    JSON.parse(readFileSync(file, 'utf8')).packages['@minimax-ai/code'].version === want('@minimax-ai/code'),
  );

  // Install plans & Windows cmd quoting
  const empty = detectPackages(wanted, [{ label: 'global', path: join(base, 'empty') }]);
  const all = installPlan({ detected: empty, prefix: join(base, 'tools') });
  const onlyPi = installPlan({ detected: empty, prefix: 'X', types: ['pi'] });
  const mixed = installPlan({ detected: d, prefix: 'X' });
  const pinned = installPlan({ detected: d, prefix: 'X', pin: true });
  const ran = [];
  check('installPlan pins missing packages into --prefix, filters --type, respects --pin, and runInstall skips empty plans',
    all.packages.length === 9 && all.command.args.includes(`@deepseek-ai/dsh@${want('@deepseek-ai/dsh')}`) && all.command.args.includes('--prefix') &&
    !all.command.args.includes('-g') && !all.command.args.includes('--global') &&
    onlyPi.packages.length === 1 && onlyPi.packages[0].name === '@earendil-works/pi-coding-agent' &&
    mixed.packages.length === 0 && mixed.command === null &&
    pinned.packages.some((p) => p.name === 'opencode-ai') && pinned.packages.every((p) => p.status !== 'ok') &&
    runInstall(mixed, { spawn: () => ran.push(1) }) === 0 && ran.length === 0,
  );
  const fakeRc = runInstall(installPlan({ detected: empty, prefix: join(base, 'tools2'), types: ['pi'] }), { spawn: (cmd, a) => { ran.push([cmd, a]); return { status: 0 }; } });
  check('running a plan calls npm once with those arguments', fakeRc === 0 && ran.length === 1 && JSON.stringify(ran[0]).includes(`@earendil-works/pi-coding-agent@${want('@earendil-works/pi-coding-agent')}`));

  const winCalls = [];
  const rc = runInstall({ prefix: join(base, 'Some One', 'tools'), packages: [{ name: '@a/b', version: '1.0.0', status: 'missing' }], command: { cmd: 'npm.cmd', args: ['install', '--prefix', 'C:/Some One/tools', 'x"y&echo BAD'] } }, { platform: 'win32', spawn: (cmd, a, opts) => { winCalls.push({ cmd, a, opts }); return { status: 0 }; } });
  const cmdLine = winCalls[0]?.a?.at(-1) ?? '';
  check('runInstall on Windows quotes paths with spaces and double-escapes cmd.exe metacharacters', rc === 0 && winCalls[0]?.opts?.windowsVerbatimArguments === true && cmdLine.includes('"C:/Some One/tools"') && cmdLine.includes('^^^&'));

  if (process.platform === 'win32') {
    const spaceDir = join(base, 'Program Files Tool');
    mkdirSync(spaceDir, { recursive: true });
    const [okCmd, badCmd] = [join(spaceDir, 'fake-tool.cmd'), join(spaceDir, 'broken-tool.cmd')];
    writeFileSync(okCmd, '@echo off\r\necho fake-tool 2.3.4\r\n');
    writeFileSync(badCmd, '@echo off\r\necho crashed at 9.9.9 1>&2\r\nexit /b 1\r\n');
    check('readBinaryVersion reads semver from Windows .cmd in spaced path and returns null on non-zero exit', readBinaryVersion(okCmd) === '2.3.4' && readBinaryVersion(badCmd) === null);
  }

  // Behaviour probes
  const pf = join(base, 'global', 'clis-probes.json');
  const fakeProbe = async ({ driver }) => ({
    type: driver.type, at: '2026-11-10T00:00:00.000Z',
    versions: Object.fromEntries(driver.packages.map((p) => [p.name, d[p.name].version])),
    ok: driver.type !== 'dsh', skipped: driver.type === 'codex' ? 'not installed: x' : undefined,
    checks: [{ id: 'rules.new', ok: driver.type !== 'dsh', detail: '' }, { id: 'mcp.new', ok: true, detail: '' }],
  });
  const got = await runProbes({ drivers: [drivers.mcode, drivers.dsh, drivers.codex], detected: d, node: process.execPath, probe: fakeProbe, file: pf });
  const rec = readProbes(pf);
  const pk = (t) => drivers[t].packages.map((p) => ({ name: p.name, version: d[p.name].version }));
  check('runProbes persists per-CLI results and behaviourOf classifies verified/failed/never/stale',
    got.length === 3 && Boolean(rec.results.mcode) && Boolean(rec.results.dsh) && !rec.results.codex &&
    behaviourOf(rec, 'mcode', pk('mcode')).state === 'verified' &&
    behaviourOf(rec, 'dsh', pk('dsh')).state === 'failed' && behaviourOf(rec, 'dsh', pk('dsh')).failed.join() === 'rules.new' &&
    behaviourOf(rec, 'opencode', pk('opencode')).state === 'never' && behaviourOf(null, 'mcode', pk('mcode')).state === 'never' &&
    behaviourOf(rec, 'mcode', [{ name: '@minimax-ai/code', version: '9.9.9' }]).state === 'stale' &&
    Object.keys(readProbes(join(base, 'nope.json')).results).length === 0 &&
    /verified/.test(describeBehaviour({ state: 'verified', at: '2026-11-10T01:00:00Z' })) &&
    /FAILED.*rules\.new/.test(describeBehaviour({ state: 'failed', at: '2026-11-10T01:00:00Z', failed: ['rules.new'] })) &&
    /other versions/.test(describeBehaviour({ state: 'stale', at: '2026-11-09T01:00:00Z' })) &&
    /never probed/.test(describeBehaviour({ state: 'never' })) &&
    summarize(drivers, d, {}, rec).find((r) => r.type === 'mcode').behaviour.state === 'verified',
  );

  delete process.env.AGENTD_DATA_DIR;
  check('default preflight dataDir without AGENTD_DATA_DIR is ~/.harness-bus', dataDir() === join(homedir(), '.harness-bus'));

  // Platform optional deps, pnpm symlinks, multi-path roots, preflight -h, hintsFor, and healthCheckDriver
  {
    const platRoot = join(base, 'plat-nm', 'node_modules');
    const codexAcpDir = put(platRoot, '@agentclientprotocol/codex-acp', want('@agentclientprotocol/codex-acp'), { dependencies: { '@openai/codex': '^0.172.0' } });
    put(platRoot, '@openai/codex', '0.172.0', { optionalDependencies: { '@openai/codex-win32-x64': '0.172.0', '@openai/codex-linux-x64': '0.172.0', '@openai/codex-darwin-arm64': '0.172.0' } });

    const fakeBin = join(base, 'custom-codex.exe');
    writeFileSync(fakeBin, '');
    const fakeDirAsBin = join(base, 'codex-dir-not-file');
    mkdirSync(fakeDirAsBin, { recursive: true });
    check('findMissingPlatformDeps flags missing optional dep, honors CODEX_PATH/CODEX_BINARY_PATH, and ignores dirs',
      findMissingPlatformDeps(codexAcpDir, platRoot, { platform: 'win32', arch: 'x64', env: {} }).join() === '@openai/codex-win32-x64' &&
      findMissingPlatformDeps(codexAcpDir, platRoot, { platform: 'win32', arch: 'x64', env: { CODEX_PATH: fakeBin } }).length === 0 &&
      findMissingPlatformDeps(codexAcpDir, platRoot, { platform: 'win32', arch: 'x64', env: { CODEX_BINARY_PATH: fakeBin } }).length === 0 &&
      findMissingPlatformDeps(codexAcpDir, platRoot, { platform: 'win32', arch: 'x64', env: { CODEX_PATH: fakeDirAsBin } }).length === 1,
    );

    const sharpRoot = join(base, 'alpine-nm', 'node_modules');
    const sharpDir = put(sharpRoot, 'sharp', '0.33.0', { optionalDependencies: { '@img/sharp-linux-x64': '0.33.0', '@img/sharp-linuxmusl-x64': '0.33.0', '@img/sharp-linux-arm': '0.33.0', '@img/sharp-linux-ppc64': '0.33.0', '@img/sharp-linux-riscv64': '0.33.0', '@img/sharp-linux-s390x': '0.33.0' } });
    put(sharpRoot, '@img/sharp-linuxmusl-x64', '0.33.0');
    check('findMissingPlatformDeps recognizes linuxmusl and excludes non-x64 arches on linux-x64', findMissingPlatformDeps(sharpDir, sharpRoot, { platform: 'linux', arch: 'x64', env: {} }).length === 0);

    const pnpmStoreNm = join(base, 'pnpm-store', '.pnpm', '@openai+codex@0.172.0', 'node_modules');
    const pnpmRealCodex = put(pnpmStoreNm, '@openai/codex', '0.172.0', { optionalDependencies: { '@openai/codex-win32-x64': '0.172.0' } });
    put(pnpmStoreNm, '@openai/codex-win32-x64', '0.172.0');
    const pnpmTopNm = join(base, 'pnpm-top', 'node_modules');
    mkdirSync(join(pnpmTopNm, '@openai'), { recursive: true });
    try {
      symlinkSync(pnpmRealCodex, join(pnpmTopNm, '@openai', 'codex'), process.platform === 'win32' ? 'junction' : 'dir');
      check('findMissingPlatformDeps resolves sibling optional deps inside pnpm symlinked store', findMissingPlatformDeps(join(pnpmTopNm, '@openai', 'codex'), pnpmTopNm, { platform: 'win32', arch: 'x64', env: {} }).length === 0);
    } catch {}

    const hostOpt = `@openai/codex-${process.platform}-${process.arch}`;
    const [brokenScaf, healthyGlob] = [join(base, 'broken-scaf', 'node_modules'), join(base, 'healthy-glob', 'node_modules')];
    put(brokenScaf, '@agentclientprotocol/codex-acp', want('@agentclientprotocol/codex-acp'), { dependencies: { '@openai/codex': '0.172.0' } });
    put(brokenScaf, '@openai/codex', '0.172.0', { optionalDependencies: { [hostOpt]: '0.172.0' } });
    put(healthyGlob, '@agentclientprotocol/codex-acp', want('@agentclientprotocol/codex-acp'));
    const healthyPick = detectPackages(wanted.filter((w) => w.name === '@agentclientprotocol/codex-acp'), [{ label: 'scaffold', path: brokenScaf }, { label: 'global', path: healthyGlob }]);
    check('detectPackages prefers a healthy copy over a broken copy in an earlier root', healthyPick['@agentclientprotocol/codex-acp'].status === 'ok' && healthyPick['@agentclientprotocol/codex-acp'].source === 'global');

    const [nmA, nmB] = [join(base, 'multi-nm-a'), join(base, 'multi-nm-b')];
    mkdirSync(nmB, { recursive: true });
    const sep = process.platform === 'win32' ? ';' : ':';
    const fakePrefix = join(base, 'custom-npm-prefix');
    const fakePosixNm = join(fakePrefix, 'lib', 'node_modules');
    mkdirSync(fakePosixNm, { recursive: true });
    let seenEnv = null;
    globalRoot(process.execPath, { env: { CUSTOM_ENV_MARKER: 'ok-123' }, platform: 'linux', spawn: (_c, _a, o) => { seenEnv = o?.env ?? null; return { status: 1, stdout: '' }; } });
    check('globalRoot/defaultRoots split multi-path AGENTD_NODE_MODULES, fall back to NPM_CONFIG_PREFIX on POSIX, and forward env',
      globalRoot(process.execPath, { env: { AGENTD_NODE_MODULES: `${nmA}${sep}${nmB}` } }) === nmB &&
      defaultRoots(process.execPath, { env: { AGENTD_NODE_MODULES: `${nmA}${sep}${nmB}` } }).some((r) => r.path === nmA) &&
      globalRoot('/nonexistent/bin/node', { env: { NPM_CONFIG_PREFIX: fakePrefix, HOME: base }, platform: 'linux', home: base, spawn: () => ({ status: 1, stdout: '' }) }) === fakePosixNm &&
      seenEnv?.CUSTOM_ENV_MARKER === 'ok-123',
    );

    const pfBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'preflight.mjs');
    const pfHelp = spawnSync(process.execPath, [pfBin, '-h'], { encoding: 'utf8', windowsHide: true });
    const claudeEnvDir = join(base, 'claude-with-dotfile');
    mkdirSync(claudeEnvDir, { recursive: true });
    writeFileSync(join(claudeEnvDir, '.claude.json'), '{}');
    const qoderCfgDir = join(base, 'qoder-cfg-dir');
    mkdirSync(join(qoderCfgDir, '.auth'), { recursive: true });
    writeFileSync(join(qoderCfgDir, '.auth', 'user'), 'encrypted');
    check('preflight -h, hintsFor(claude/qoder), partial summarize, and directory AGY_BIN rejection',
      pfHelp.status === 0 && /preflight \[check/.test(pfHelp.stdout) &&
      hintsFor('claude', { CLAUDE_CONFIG_DIR: join(base, 'no-claude'), ANTHROPIC_API_KEY: 'sk-test-1' }).length === 0 &&
      hintsFor('claude', { CLAUDE_CONFIG_DIR: join(base, 'no-claude'), ANTHROPIC_AUTH_TOKEN: 'sk-test-2' }).length === 0 &&
      hintsFor('claude', { CLAUDE_CONFIG_DIR: claudeEnvDir }).length === 0 &&
      hintsFor('qoder', { QODER_CONFIG_DIR: qoderCfgDir, QODER_HOME: join(base, 'no-qoder') }).length === 0 &&
      hintsFor('qoder', { QODER_CONFIG_DIR: join(base, 'no-qoder'), QODER_HOME: qoderCfgDir }).length === 1 &&
      summarize({ codex: drivers.codex }, {}, {}, null, {})[0]?.status === 'missing' &&
      detectBinaries(wantedBins.filter((b) => b.name === 'agy'), [], { env: { AGY_BIN: fakeDirAsBin }, readVersion: () => '1.5.9' }).agy.status === 'missing',
    );

    // Broken host platform dep lifecycle -> manifest exclusion -> repairPlan -> fixed ok
    put(platRoot, '@openai/codex', '0.172.0', { optionalDependencies: { [hostOpt]: '0.172.0' } });
    const brokenDet = detectPackages(wanted.filter((w) => w.name === '@agentclientprotocol/codex-acp'), [{ label: 'plat', path: platRoot }]);
    const brokenPkg = brokenDet['@agentclientprotocol/codex-acp'];
    const brokenRow = summarize({ codex: drivers.codex }, brokenDet, {}, null, {})[0];
    put(platRoot, hostOpt, '0.172.0');
    const fixedDet = detectPackages(wanted.filter((w) => w.name === '@agentclientprotocol/codex-acp'), [{ label: 'plat', path: platRoot }]);
    check('broken platform dep marks broken, excludes from manifest, queues repair plan, and recovers when installed',
      brokenPkg.status === 'broken' && brokenPkg.missingPlatformDeps?.includes(hostOpt) &&
      Object.keys(buildManifest({ node: 'N:/node.exe', detected: brokenDet, binaries: {} }).packages).length === 0 &&
      installPlan({ detected: brokenDet, prefix: join(base, 'repair-tools'), types: ['codex'] }).packages[0]?.status === 'broken' &&
      brokenRow.status === 'broken' && brokenRow.hints.some((h) => h.includes(hostOpt)) &&
      fixedDet['@agentclientprotocol/codex-acp'].status === 'ok',
    );

    // healthCheckDriver (ok, bad, missing pi entry) & readBinaryVersion v-prefix/rejectVersionRe
    const [okAdapter, badAdapter] = [join(base, 'fake-acp-ok.mjs'), join(base, 'fake-acp-bad.mjs')];
    writeFileSync(okAdapter, `process.stdin.on('data', (d) => { for (const l of String(d).split('\\n').filter(Boolean)) { const m = JSON.parse(l); if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { agentInfo: { name: 'fake-acp', version: '1.0' } } })); } });`);
    writeFileSync(badAdapter, `console.error('missing platform binary'); process.exit(1);`);
    const blankInstall = { node: process.execPath, dir: () => null, version: () => null, bin: () => null, binVersion: () => null };
    const okHealth = await healthCheckDriver({ driver: { type: 'codex', launch: () => ({ cmd: process.execPath, args: [okAdapter], env: {}, missing: [] }) }, install: blankInstall });
    const badHealth = await healthCheckDriver({ driver: { type: 'codex', launch: () => ({ cmd: process.execPath, args: [badAdapter], env: {}, missing: [] }) }, install: blankInstall });
    const brokenPiHealth = await healthCheckDriver({ driver: drivers.pi, install: { ...blankInstall, dir: (n) => (n === '@earendil-works/pi-coding-agent' ? join(base, 'missing-pi-pkg') : null), version: () => '1.8.0' } });
    check('healthCheckDriver passes valid initialize, catches adapter exit, and catches missing pi CLI entry',
      okHealth.ok && okHealth.agent === 'fake-acp 1.0' &&
      !badHealth.ok && /missing platform binary|exited/i.test(badHealth.error) &&
      !brokenPiHealth.ok && /pi CLI entry not found/i.test(brokenPiHealth.error ?? ''),
    );
    check('readBinaryVersion parses v-prefixed semver and fails closed on rejectVersionRe',
      readBinaryVersion('agy', () => ({ status: 0, stdout: 'agy v1.5.9\n', stderr: '' })) === '1.5.9' &&
      readBinaryVersion('step', () => ({ status: 1, stdout: '', stderr: 'Smallstep CLI error\n' }), { rejectVersionRe: /\bsmallstep\b/i })?.rejected === true &&
      readBinaryVersion('step', () => ({ status: 1, stdout: '', stderr: 'unknown failure\n' }), { rejectVersionRe: /\bsmallstep\b/i })?.rejected === true,
    );
  }

  // Auth probe across all 11 CLIs
  {
    const fakeFs = (files = {}, dirs = {}) => ({
      stat: (p) => (p in dirs ? { isDirectory: () => true } : p in files ? { isDirectory: () => false } : (() => { throw new Error(`ENOENT: ${p}`); })()),
      read: (p) => (p in files ? files[p] : (() => { throw new Error(`ENOENT: ${p}`); })()),
      readdir: (p) => dirs[p],
    });
    const install = { node: 'N:/node.exe', dir: (n) => `P:/modules/${n}`, version: () => '1.0.0', bin: (n) => `B:/bin/${n}.exe`, binVersion: () => '1.0.0' };
    const noFiles = fakeFs();
    const okRun = (stdout, status = 0) => () => ({ status, stdout, stderr: '' });
    const [stepHome, piDir, grokDir] = [join(base, '.stepcode'), join(base, '.pi', 'agent'), join(base, '.grok')];
    const [stepAuth, piAuth, grokAuth, dshYaml] = [join(stepHome, 'auth.json'), join(piDir, 'auth.json'), join(grokDir, 'auth.json'), join(base, '.dsh', '.credentials.yaml')];

    check('hasCredentialish rejects empty/metadata/env-placeholder objects and accepts real credentials',
      [{}, { version: 1 }, { accessibility: 'on', sessionId: 's-1', installedAt: '2026-01-01' }, { authMode: 'none', auth_method: 'chatgpt', apiKeyEnv: 'OPENAI_API_KEY', keybinding: 'vim' }, { auth: { mode: 'none', expiresAt: 12345 } }, { apiKey: '$SCAFFOLD_PROVIDER_KEY' }, { apiKey: '${MY_API_KEY}' }].every((o) => !hasCredentialish(o)) &&
      [{ auth: { accessToken: 'tok-123' } }, { anthropic: { access: 'tok' } }, { step: { type: 'api_key', apiKey: 'k' } }].every((o) => hasCredentialish(o)),
    );
    const hugeFs = { stat: () => ({ isDirectory: () => false, size: 512 * 1024 }), read: () => { throw new Error('should not read'); }, readdir: () => [] };
    check('evidenceOf handles JSON, YAML credentials, empty, missing, unreadable, and oversized files',
      evidenceOf(stepAuth, fakeFs({ [stepAuth]: '{}' })).state === 'empty' &&
      evidenceOf(stepAuth, fakeFs({ [stepAuth]: '{"step":{"apiKey":"k"}}' })).state === 'credentials' &&
      evidenceOf(stepAuth, noFiles).state === 'missing' &&
      evidenceOf(stepAuth, fakeFs({ [stepAuth]: 'not json' })).state === 'unreadable' &&
      evidenceOf(dshYaml, fakeFs({ [dshYaml]: '# comment\nversion: 1\nrecords:\n  a:\n    secret: sk-abc\n' })).state === 'credentials' &&
      evidenceOf(dshYaml, fakeFs({ [dshYaml]: '# empty\nversion: 1\n' })).state === 'empty' &&
      evidenceOf(join(base, 'huge.json'), hugeFs).state === 'unreadable',
    );

    const step = (run, env = {}, files = {}) => probeAuth(drivers.stepcode, { env, home: base, install, fs: fakeFs(files, { [stepHome]: [] }), run });
    const stepOk = step(okRun('{"loggedIn":true,"loginMethod":"api_key","validity":"valid"}'), {}, { [stepAuth]: '{}' });
    const stepTimeout = step(() => ({ error: new Error('ETIMEDOUT') }), { STEP_API_KEY: 'x' });
    check('stepcode: CLI status, validity, env fallback, and unknown handling',
      step(okRun('{"loggedIn":false,"loginMethod":null,"validity":"missing"}')).state === 'unauthenticated' &&
      stepOk.state === 'authenticated' && stepOk.source === 'cli' && /validity=valid/.test(stepOk.detail) &&
      step(okRun('{"loggedIn":true,"validity":"invalid"}'), { STEP_API_KEY: 'x' }).state === 'unauthenticated' &&
      step(okRun('{"loggedIn":true,"validity":"unavailable"}')).state === 'authenticated' &&
      stepTimeout.state === 'authenticated' && stepTimeout.source === 'env' &&
      step(okRun('not json at all')).state === 'unknown',
    );

    const pi = (stdout) => probeAuth(drivers.pi, { env: {}, home: base, install, fs: fakeFs({ [piAuth]: '{}' }, { [piDir]: [] }), run: okRun(stdout) });
    check('pi: model list distinguishes authenticated, unauthenticated, and unknown',
      pi('provider   model      context\nanthropic  claude-x   1M\n').state === 'authenticated' &&
      pi('Warning: No models available. Use /login to log in\n  /docs/providers.md\n').state === 'unauthenticated' &&
      pi('').state === 'unknown',
    );

    const grok = (env, files, run = okRun('', 1)) => probeAuth(drivers.grok, { env, home: base, install, fs: fakeFs(files, { [grokDir]: [] }), run });
    check('claude/codex/opencode/kimi/grok: CLI parsers and env/file fallbacks',
      probeAuth(drivers.claude, { env: {}, home: base, install, fs: noFiles, run: okRun('{"loggedIn":true,"authMethod":"api_key","apiKeySource":"ANTHROPIC_API_KEY"}') }).state === 'authenticated' &&
      probeAuth(drivers.claude, { env: {}, home: base, install, fs: noFiles, run: okRun('{"loggedIn":false,"authMethod":"none"}', 1) }).state === 'unauthenticated' &&
      probeAuth(drivers.codex, { env: {}, home: base, install, fs: noFiles, run: okRun('Not logged in', 1) }).state === 'unauthenticated' &&
      probeAuth(drivers.codex, { env: { OPENAI_API_KEY: 'sk-test-1' }, home: base, install, fs: noFiles, run: okRun('Not logged in', 1) }).source === 'env' &&
      probeAuth(drivers.codex, { env: {}, home: base, install, fs: noFiles, run: okRun('Logged in using ChatGPT') }).state === 'authenticated' &&
      probeAuth(drivers.opencode, { env: {}, home: base, install, fs: noFiles, run: okRun('\x1b[90m—\x1b[39m  3 credentials\n') }).state === 'authenticated' &&
      probeAuth(drivers.opencode, { env: {}, home: base, install, fs: noFiles, run: okRun('—  0 credentials\n') }).state === 'unauthenticated' &&
      probeAuth(drivers.kimi, { env: {}, home: base, install, fs: noFiles, run: okRun('managed:kimi-code  type=kimi  models=6  source=oauth\n') }).state === 'authenticated' &&
      probeAuth(drivers.kimi, { env: {}, home: base, install, fs: noFiles, run: okRun('No providers configured.\n') }).state === 'unauthenticated' &&
      grok({}, {}, okRun('You are not authenticated.\n\nAvailable models:\n')).state === 'unauthenticated' &&
      grok({}, {}, okRun('You are using XAI_API_KEY.\n\nAvailable models:\n')).state === 'authenticated' &&
      grok({ XAI_API_KEY: 'x' }, {}).state === 'authenticated' &&
      grok({}, { [grokAuth]: '{}' }).state === 'unknown' &&
      grok({}, { [grokAuth]: '{"xai":{"apiKey":"k"}}' }).state === 'authenticated',
    );

    const mcodeHome = join(base, '.minimax');
    const [mcodeAuth, mcodeAuthHome] = [join(mcodeHome, 'local-runtime.auth.json'), join(mcodeHome, 'auth')];
    const [mcodeBuildDir, mcodeRegionDir] = [join(mcodeAuthHome, 'prod'), join(mcodeAuthHome, 'prod', 'cn')];
    const mcodeNsDir = join(mcodeRegionDir, 'mcode-public');
    const [mcodeNewAuth, mcodeNewState, mcodeNewLock, mcodeLegacyEnc] = [join(mcodeNsDir, 'auth.json'), join(mcodeNsDir, 'auth-state.json'), join(mcodeNsDir, 'auth.lock'), join(mcodeAuthHome, 'credentials.enc')];
    const mcodeTree = (names = ['mcode-public'], entries = ['auth.json', 'auth-state.json', 'auth.lock']) => ({
      [mcodeAuthHome]: ['prod'], [mcodeBuildDir]: ['cn'], [mcodeRegionDir]: names,
      ...Object.fromEntries(names.map((n) => [join(mcodeRegionDir, n), entries])),
    });
    const mcodeProbe = (files = {}, dirs = {}) => probeAuth(drivers.mcode, { env: {}, home: base, install, fs: fakeFs(files, dirs) });
    const mcodeFiles = (p) => p.checks.find((c) => c.id === 'file').files;
    const mcodeNewOk = mcodeProbe({ [mcodeNewAuth]: '{"schemaVersion":1,"records":{"k":{"accessToken":"tok","refreshToken":"r"}}}', [mcodeNewState]: '{"status":"authenticated","region":"cn","clientId":"mcode-public"}', [mcodeNewLock]: '' }, mcodeTree());
    check('mcode: 0.8.5 auth tree, lock/state rejection, dot-entry skip, legacy encrypted store, and local-runtime auth',
      mcodeNewOk.state === 'authenticated' && mcodeNewOk.source === 'file' && mcodeFiles(mcodeNewOk).join() === 'auth/prod/cn/mcode-public/auth.json' &&
      mcodeProbe({ [mcodeNewState]: '{"status":"authenticated","region":"cn"}', [mcodeNewLock]: '' }, mcodeTree(['mcode-public'], ['auth-state.json', 'auth.lock'])).state === 'unknown' &&
      mcodeProbe({ [mcodeNewAuth]: '{"schemaVersion":1,"records":{}}' }, mcodeTree(['mcode-public'], ['auth.json'])).state === 'unknown' &&
      mcodeProbe({ [mcodeLegacyEnc]: 'encrypted-blob' }).state === 'authenticated' &&
      mcodeFiles(mcodeProbe({ [mcodeNewAuth]: '{"records":{"k":{"accessToken":"tok"}}}', [join(mcodeRegionDir, '.tmp', 'auth.json')]: '{"records":{"k":{"accessToken":"tok"}}}' }, mcodeTree(['mcode-public', '.tmp']))).join() === 'auth/prod/cn/mcode-public/auth.json' &&
      mcodeProbe({ [mcodeAuth]: '{"auth":{"accessToken":"tok"}}' }).state === 'authenticated' && mcodeProbe().state === 'unknown',
    );

    const [qoderDir, qoderAuth] = [join(base, '.qoder'), join(base, '.qoder', '.auth')];
    const qoderLoggedOut = probeAuth(drivers.qoder, { env: {}, home: base, install, fs: fakeFs({ [join(qoderAuth, 'machine_id')]: 'id-1' }, { [qoderDir]: [], [qoderAuth]: ['machine_id'] }) });
    const qoderLoggedIn = probeAuth(drivers.qoder, { env: {}, home: base, install, fs: fakeFs({ [join(qoderAuth, 'user')]: 'encrypted-blob' }, { [qoderDir]: [], [qoderAuth]: ['user', 'machine_id'] }) });
    const agyProbe = probeAuth(drivers.agy, { env: {}, home: base, install, fs: noFiles });
    check('dsh/qoder/agy/not-installed/missing-spec/supportsProvider/authDirOf/authGuidance',
      probeAuth(drivers.dsh, { env: {}, home: base, install, fs: fakeFs({ [dshYaml]: 'records:\n  a:\n    secret: x\n' }) }).state === 'authenticated' &&
      probeAuth(drivers.dsh, { env: { DEEPSEEK_API_KEY: 'sk-test-1' }, home: base, install, fs: noFiles }).state === 'authenticated' &&
      probeAuth(drivers.dsh, { env: {}, home: base, install, fs: noFiles }).state === 'unknown' &&
      qoderLoggedIn.state === 'authenticated' && qoderLoggedOut.state === 'unknown' &&
      agyProbe.state === 'unknown' && /钥匙串/.test(agyProbe.detail) &&
      probeAuth(drivers.stepcode, { installed: false }).state === 'not-installed' &&
      probeAuth({ type: 'x', label: 'X' }).state === 'unknown' &&
      probeAuth(drivers.kimi, { env: {}, home: base, install, fs: noFiles }).supportsProvider === true &&
      probeAuth(drivers.codex, { env: {}, home: base, install, fs: noFiles }).supportsProvider === true &&
      probeAuth(drivers.agy, { env: {}, home: base, install, fs: noFiles }).supportsProvider === false &&
      probeAuth(drivers.qoder, { env: {}, home: base, install, fs: noFiles }).supportsProvider === false &&
      authDirOf(drivers.stepcode.auth, { STEP_CODING_AGENT_DIR: join(base, 'sc', 'agent') }, base) === join(base, 'sc') &&
      authDirOf(drivers.opencode.auth, { XDG_DATA_HOME: join(base, 'xdg') }, base) === join(base, 'xdg', 'opencode') &&
      authDirOf(drivers.pi.auth, { PI_CODING_AGENT_DIR: join(base, 'pi2') }, base) === join(base, 'pi2') &&
      authDirOf(drivers.qoder.auth, { QODER_CONFIG_DIR: join(base, 'qoder-cfg'), QODER_HOME: join(base, 'qoder-home') }, base) === join(base, 'qoder-cfg') &&
      authDirOf(drivers.qoder.auth, { QODER_HOME: join(base, 'qoder-home') }, base) === join(base, '.qoder') &&
      authDirOf(drivers.claude.auth, {}, base) === join(base, '.claude'),
    );

    const guide = authGuidance(drivers.stepcode, step(okRun('{"loggedIn":false}')));
    check('authGuidance emits login/env/channel routes, flags native-only CLIs, and stays empty when authenticated',
      guide.length === 3 && /step login/.test(guide[0]) && /不会替你登录/.test(guide[0]) && /STEP_API_KEY/.test(guide[1]) && /hbus stop/.test(guide[1]) && /渠道/.test(guide[2]) &&
      authGuidance(drivers.qoder, qoderLoggedOut).some((l) => /不支持第三方渠道/.test(l)) &&
      authGuidance(drivers.stepcode, stepOk).length === 0,
    );

    const emptyRows = summarize(drivers, {}, {}, null, {});
    const [claudeMissing, grokMissing] = [emptyRows.find((r) => r.type === 'claude'), emptyRows.find((r) => r.type === 'grok')];
    const reportText = formatReport({ node: process.execPath, roots: [], rows: [claudeMissing, grokMissing] });
    check('summarize and formatReport surface driver-derived installCommand and installHint for missing CLIs',
      claudeMissing.kind === 'npm' && claudeMissing.installCommand.includes('@agentclientprotocol/claude-agent-acp@') && claudeMissing.installCommand.includes('@anthropic-ai/claude-code@') &&
      grokMissing.kind === 'binary' && grokMissing.installCommand === null && /GROK_BIN/.test(grokMissing.installHint) &&
      reportText.includes(`install: ${claudeMissing.installHint}`) && reportText.includes(`install: ${grokMissing.installHint}`),
    );

    const isoData = join(base, 'readonly-install-data');
    const preflightBin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'preflight.mjs');
    const ro = spawnSync(process.execPath, [preflightBin, 'install', '--type', 'agy'], { env: { ...process.env, AGENTD_DATA_DIR: isoData }, encoding: 'utf8' });
    check('preflight install without --yes stays read-only and never writes clis.json even when nothing is queued', ro.status === 0 && !existsSync(join(isoData, 'global', 'clis.json')));
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}

console.log(failed ? `\n=> ✗ ${failed} FAILED` : '\n=> ✓ PREFLIGHT OK');
process.exit(failed ? 1 : 0);
