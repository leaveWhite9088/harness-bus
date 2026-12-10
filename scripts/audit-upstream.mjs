import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  applyProvider,
  drivers as allDrivers,
  findBinaryInDirs,
  isFileSafe,
  packageBin,
  spawnCommandSpec,
  wantedBinaries,
  wantedPackages,
} from '../packages/drivers/index.mjs';
import {
  defaultBinDirs,
  defaultRoots,
  detectBinaries,
  detectPackages,
  healthCheckDriver,
  installFrom,
} from '../packages/preflight/src/index.mjs';
import { DEFAULT_ROOT, isMainScript } from './catalog-sync.mjs';
import { checkDriverVersions, findStaleVerifications } from './release-drivers.mjs';

// Maintainer-only zero-token upstream drift audit.
// Never run on end-user machines and never modifies ~/.harness-bus or host CLI configs.

const AUDIT_FAKE_KEY = 'sk-test-audit-secret-key-9999';

const CLI_FLAG_CONTRACTS = {
  mcode: [
    { args: ['--help'], expect: ['acp', 'login'] },
    { args: ['acp', '--help'], expect: ['--append-system-prompt-file'] },
  ],
  dsh: [{ args: ['--help'], expect: ['--profile', '--patch'] }],
  opencode: [{ args: ['--help'], expect: ['acp', 'auth'] }],
  claude: [{ args: ['--help'], expect: ['auth'], target: 'status' }],
  codex: [{ args: ['login', '--help'], expect: ['status', '--device-auth'], target: 'optionalBin' }],
  pi: [{ args: ['--help'], expect: ['--mode', '--list-models', '--append-system-prompt'], target: 'piCli' }],
  kimi: [{ args: ['--help'], expect: ['acp', 'login', 'provider'] }],
  agy: [{ args: ['acp', '--help'], expect: ['--dangerously-skip-permissions'] }],
  qoder: [{ args: ['--help'], expect: ['login', '--config-dir', '--append-system-prompt'] }],
  grok: [{ args: ['--help'], expect: ['agent', 'login', 'models'] }],
  stepcode: [{ args: ['--help'], expect: ['--mode', '--include-live-events', 'login'], target: 'binary' }],
};

function findPiAiCatalogDir(piCliPath) {
  const pkg = String(piCliPath ?? '').replace(/[\\/]dist[\\/]bundle[\\/]cli\.js$/, '');
  if (!piCliPath || pkg === piCliPath) return null;
  const dirs = [
    join(pkg, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data'),
    join(dirname(pkg), 'pi-ai', 'dist', 'providers', 'data'),
    join(dirname(pkg), 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data'),
    join(dirname(dirname(pkg)), '@earendil-works', 'pi-ai', 'dist', 'providers', 'data'),
  ];
  for (const dir of dirs) {
    try {
      const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
      if (files.length > 0) return { dir, count: files.length };
    } catch {
    }
  }
  return null;
}

export function auditEntryPaths(driver, install, { piAdapterPath = null } = {}) {
  const launch = driver.launch(install, piAdapterPath ? { piAdapterPath } : {});
  if (launch.missing?.length) {
    return { status: 'skip', detail: `not installed (${launch.missing.join(', ')})`, issues: [] };
  }
  const issues = [];
  if (!isFileSafe(launch.cmd)) issues.push(`launch cmd missing: ${launch.cmd}`);
  const firstScript = launch.args?.[0];
  if (firstScript && /\.(?:m?js|cjs)$/i.test(firstScript) && !isFileSafe(firstScript)) {
    issues.push(`launch script missing: ${firstScript}`);
  }
  const devLogin = driver.auth?.deviceLogin;
  if (devLogin?.pkg && devLogin?.entry) {
    const dir = install.dir(devLogin.pkg);
    const entry = dir ? join(dir, devLogin.entry) : null;
    if (!entry || !isFileSafe(entry)) issues.push(`deviceLogin entry missing: ${entry ?? devLogin.entry}`);
  }
  const statusSpec = driver.auth?.status;
  if (statusSpec?.pkg && statusSpec?.bin) {
    const dir = install.dir(statusSpec.pkg);
    const bin = dir ? packageBin(dir, statusSpec.bin, statusSpec.fallback) : null;
    if (!bin || !isFileSafe(bin)) issues.push(`auth status bin missing: ${bin ?? statusSpec.bin}`);
  }
  if (typeof driver.paths === 'function') {
    const cliFile = driver.paths(install)?.cli;
    if (!cliFile || !isFileSafe(cliFile)) {
      issues.push(`driver.paths().cli missing: ${cliFile ?? 'null'}`);
    } else if (driver.type === 'pi') {
      const catalog = findPiAiCatalogDir(cliFile);
      if (!catalog) issues.push('internal @earendil-works/pi-ai/dist/providers/data catalog not found');
    }
  }
  return {
    status: issues.length ? 'fail' : 'ok',
    detail: issues.length ? issues.join('; ') : 'all launch/auth/internal entry files present',
    issues,
  };
}

function resolveFlagTarget(driver, install, targetKind) {
  if (targetKind === 'piCli') {
    const cli = driver.paths?.(install)?.cli;
    return cli && isFileSafe(cli) ? { cmd: install.node, prefixArgs: [cli] } : null;
  }
  if (targetKind === 'status') {
    const st = driver.auth?.status;
    if (!st?.pkg) return null;
    const dir = install.dir(st.pkg);
    if (!dir) return null;
    const bin = packageBin(dir, st.bin, st.fallback);
    if (!isFileSafe(bin)) return null;
    return /\.(?:m?js|cjs)$/i.test(bin) ? { cmd: install.node, prefixArgs: [bin] } : { cmd: bin, prefixArgs: [] };
  }
  if (targetKind === 'optionalBin') {
    const name = driver.auth?.status?.optionalBin;
    if (!name) return null;
    const bin = install.bin?.(name) ?? findBinaryInDirs(name, defaultBinDirs());
    return bin && isFileSafe(bin) ? { cmd: bin, prefixArgs: [] } : null;
  }
  if (targetKind === 'binary') {
    const name = driver.binaries?.[0]?.name;
    const bin = name ? install.bin?.(name) : null;
    return bin && isFileSafe(bin) ? { cmd: bin, prefixArgs: [] } : null;
  }
  const launch = driver.launch(install, {});
  if (launch.missing?.length || !isFileSafe(launch.cmd)) return null;
  const firstScript = launch.args?.[0];
  if (firstScript && /\.(?:m?js|cjs)$/i.test(firstScript)) {
    return isFileSafe(firstScript) ? { cmd: launch.cmd, prefixArgs: [firstScript] } : null;
  }
  return { cmd: launch.cmd, prefixArgs: [] };
}

export function auditCliFlags(driver, install, { run = spawnSync, timeoutMs = 8_000 } = {}) {
  const contracts = CLI_FLAG_CONTRACTS[driver.type];
  if (!contracts?.length) return { status: 'skip', detail: 'no flag contract defined', missing: [] };

  const missing = [];
  let ranAny = false;
  let checkedCount = 0;
  for (const item of contracts) {
    const target = resolveFlagTarget(driver, install, item.target ?? 'launch');
    if (!target) continue;
    ranAny = true;
    checkedCount += item.expect.length;
    const spec = spawnCommandSpec(target.cmd, [...target.prefixArgs, ...item.args]);
    const r = run(spec.cmd, spec.args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const text = `${r?.stdout ?? ''}\n${r?.stderr ?? ''}`;
    if (r?.error) {
      missing.push(`${item.args.join(' ')} spawn error: ${r.error.message}`);
      continue;
    }
    for (const token of item.expect) {
      if (!text.toLowerCase().includes(token.toLowerCase())) {
        missing.push(`"${token}" not found in "${item.args.join(' ')}"`);
      }
    }
  }
  if (!ranAny) return { status: 'skip', detail: 'CLI not installed locally', missing: [] };
  return {
    status: missing.length ? 'warn' : 'ok',
    detail: missing.length ? missing.join('; ') : `verified ${checkedCount} flags/subcommands`,
    missing,
  };
}

function validateGeneratedFile(name, content) {
  if (!String(content ?? '').trim()) return `${name} is empty`;
  if (content.includes(AUDIT_FAKE_KEY)) return `${name} leaked plaintext API key`;
  if (name.endsWith('.json')) {
    try {
      JSON.parse(content);
    } catch (err) {
      return `${name} invalid JSON: ${err.message}`;
    }
  } else if (name.endsWith('.toml')) {
    const hasKv = content.split(/\r?\n/).some((l) => /^\s*[A-Za-z0-9_.-]+\s*=/.test(l));
    if (!hasKv) return `${name} contains no TOML key-value pairs`;
  } else if (name.endsWith('.yaml') || name.endsWith('.yml')) {
    const hasKv = content.split(/\r?\n/).some((l) => /^\s*[A-Za-z0-9_.-]+\s*:/.test(l));
    if (!hasKv) return `${name} contains no YAML key-value pairs`;
  }
  return null;
}

export function auditProviderConfigs(driver, { endpointBase = 'http://127.0.0.1:1', workRoot = null } = {}) {
  if (!driver?.provider) return { status: 'n/a', detail: 'native login only', issues: [] };
  const protocols = [...new Set((driver.provider.protocols ?? [driver.provider.protocol]).filter(Boolean))];
  const ownRoot = !workRoot;
  const dirRoot = workRoot || mkdtempSync(join(tmpdir(), `hbus-audit-prov-${driver.type}-`));
  const issues = [];
  try {
    if (driver.provider.scope !== 'process') issues.push(`forbidden scope "${driver.provider.scope}"`);
    for (const proto of protocols) {
      const url = proto === 'anthropic' ? `${endpointBase}/anthropic` : `${endpointBase}/v1`;
      const prov = {
        id: 'audit-relay',
        apiKey: AUDIT_FAKE_KEY,
        endpoints: { [proto]: url },
        models: ['deepseek-v4', 'glm-5', 'qwen3-coder'],
        contexts: { 'deepseek-v4': 200000 },
      };
      const cfgDir = join(dirRoot, proto);
      const ap = applyProvider({ driver, provider: prov, model: 'deepseek-v4', dir: cfgDir, env: {} });
      if (!ap.ok) {
        issues.push(`${proto}: applyProvider failed (${ap.skipped})`);
        continue;
      }
      if (ap.applied?.global) issues.push(`${proto}: returned forbidden global hook`);
      let sawEndpoint = Object.values(ap.env ?? {}).some((v) => String(v ?? '').includes(endpointBase));
      for (const f of ap.applied?.files ?? []) {
        const disk = readFileSync(join(cfgDir, f.name), 'utf8');
        const fileErr = validateGeneratedFile(f.name, disk);
        if (fileErr) issues.push(`${proto}: ${fileErr}`);
        if (disk.includes(endpointBase)) sawEndpoint = true;
      }
      if (!sawEndpoint) issues.push(`${proto}: endpoint ${endpointBase} not referenced in env or files`);
    }
  } finally {
    if (ownRoot) rmSync(dirRoot, { recursive: true, force: true });
  }
  return {
    status: issues.length ? 'fail' : 'ok',
    detail: issues.length ? issues.join('; ') : `process-isolated (${protocols.join('/')})`,
    issues,
  };
}

async function withMockHttpEndpoint(fn) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

export async function auditUpstream({
  root = DEFAULT_ROOT,
  types = null,
  online = true,
  runHandshake = true,
  handshakeTimeoutMs = 35_000,
  node = process.env.MCODE_NODE_BIN || process.execPath,
  fetchLatest = undefined,
} = {}) {
  const chosen = Object.values(allDrivers).filter((d) => !types?.length || types.includes(d.type));
  const roots = defaultRoots(node);
  const detected = detectPackages(wantedPackages(), roots);
  const binaries = detectBinaries(wantedBinaries(), defaultBinDirs());
  const install = installFrom(detected, node, binaries);
  const versionReport = online
    ? await checkDriverVersions(root, { ...(fetchLatest ? { fetchLatest } : {}), inspectLocalBinaries: false })
    : { entries: [], companions: [], staleVerified: findStaleVerifications(root) };

  const npmLatestByName = new Map(versionReport.entries.map((e) => [e.name, e]));
  const staleByType = new Map(versionReport.staleVerified.map((s) => [s.driver, s]));
  const piAdapterPath = join(root, 'packages', 'agentd', 'pi-adapter', 'acp-adapter.mjs');

  return withMockHttpEndpoint(async (mockBase) => {
    const workRoot = mkdtempSync(join(tmpdir(), 'hbus-upstream-audit-'));
    try {
      const results = await Promise.all(
        chosen.map(async (driver) => {
          const pkgRows = driver.packages.map((p) => {
            const det = detected[p.name] ?? { status: 'missing', version: null };
            const reg = npmLatestByName.get(p.name) ?? null;
            return {
              name: p.name,
              pinned: p.version,
              local: det.version ?? null,
              localStatus: det.status,
              latest: reg?.latest ?? null,
              outdated: Boolean(reg?.outdated),
              missingPlatformDeps: det.missingPlatformDeps ?? [],
            };
          });
          const binRows = (driver.binaries ?? []).map((b) => {
            const det = binaries[b.name] ?? { status: 'missing', version: null };
            return {
              name: b.name,
              pinned: b.version,
              local: det.version ?? null,
              localStatus: det.status,
              latest: null,
              outdated: false,
              missingPlatformDeps: [],
            };
          });
          const items = [...pkgRows, ...binRows];
          const broken = items.some((i) => i.localStatus === 'broken');
          const installed = items.every((i) => i.localStatus !== 'missing' && i.localStatus !== 'broken');
          const outdated = items.some((i) => i.outdated);
          const stale = staleByType.get(driver.type) ?? null;

          const versionStatus = broken ? 'fail' : !installed ? 'skip' : outdated || stale ? 'warn' : 'ok';
          const entries = auditEntryPaths(driver, install, { piAdapterPath });
          const flags = auditCliFlags(driver, install);
          const provider = auditProviderConfigs(driver, { endpointBase: mockBase, workRoot: join(workRoot, 'prov', driver.type) });

          let handshake;
          if (!runHandshake) {
            handshake = { status: 'skip', detail: 'skipped (--skip-handshake)' };
          } else if (!installed) {
            handshake = { status: 'skip', detail: 'not installed locally' };
          } else {
            const h = await healthCheckDriver({
              driver,
              install,
              piAdapterPath,
              workRoot: join(workRoot, 'health', driver.type),
              timeoutMs: handshakeTimeoutMs,
            });
            handshake = h.skipped
              ? { status: 'skip', detail: h.skipped }
              : h.ok
                ? { status: 'ok', detail: `${h.agent} (${h.ms}ms)`, ms: h.ms }
                : { status: 'fail', detail: h.error, ms: h.ms };
          }

          return {
            type: driver.type,
            label: driver.label,
            installed,
            items,
            stale,
            checks: {
              version: { status: versionStatus, items, stale },
              entries,
              flags,
              handshake,
              provider,
            },
          };
        }),
      );

      const failCount = results.filter((r) =>
        Object.values(r.checks).some((c) => c.status === 'fail'),
      ).length;
      const warnCount = results.filter((r) =>
        !Object.values(r.checks).some((c) => c.status === 'fail') &&
        Object.values(r.checks).some((c) => c.status === 'warn'),
      ).length;

      return {
        ok: failCount === 0,
        at: new Date().toISOString(),
        online,
        runHandshake,
        companions: versionReport.companions ?? [],
        failCount,
        warnCount,
        results,
      };
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });
}

const MARK = { ok: '✓', warn: '!', fail: '✗', skip: '·', 'n/a': '-' };

export function formatAuditReport(report) {
  const lines = [
    `=== Harness Bus Upstream Drift Audit (zero-token, maintainer-only) ===`,
    `Mode: ${report.online ? 'online npm + local' : 'offline local only'} | Handshake: ${report.runHandshake ? 'on' : 'skipped'}`,
    '',
    'CLI        Ver  Entry  Flags  Shake  Prov   Summary',
    '---------  ---  -----  -----  -----  ----   -------',
  ];
  for (const r of report.results) {
    const c = r.checks;
    const notes = [];
    for (const it of r.items) {
      const localStr = it.local ? `local ${it.local}` : 'missing';
      const latStr = it.outdated && it.latest ? ` -> npm ${it.latest}` : '';
      notes.push(`${it.name} pin ${it.pinned} (${localStr}${latStr})`);
    }
    if (r.stale) notes.push(`verified ${r.stale.ageDays}d ago`);
    if (c.entries.status === 'fail') notes.push(`entries: ${c.entries.detail}`);
    if (c.flags.status === 'warn') notes.push(`flags: ${c.flags.detail}`);
    if (c.handshake.status === 'fail') notes.push(`handshake: ${c.handshake.detail}`);
    if (c.provider.status === 'fail') notes.push(`provider: ${c.provider.detail}`);
    lines.push(
      `${r.type.padEnd(9)}  ${MARK[c.version.status]}    ${MARK[c.entries.status]}      ${MARK[c.flags.status]}      ${MARK[c.handshake.status]}      ${MARK[c.provider.status]}      ${notes.join(' | ')}`,
    );
  }
  if (report.companions?.length) {
    lines.push('', 'Companion packages:');
    for (const comp of report.companions) {
      lines.push(`  · ${comp.driver.padEnd(9)} ${comp.name.padEnd(28)} ${comp.error ? `lookup failed: ${comp.error}` : `latest ${comp.latest}`}`);
    }
  }
  lines.push('', `Summary: ${report.failCount} failed, ${report.warnCount} warnings, ${report.results.filter((r) => r.installed).length}/${report.results.length} installed locally.`);
  return lines.join('\n');
}

if (isMainScript(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(`Harness Bus Upstream Drift Audit (Maintainer-Only, Zero Model Tokens)

Usage:
  node scripts/audit-upstream.mjs [--cli a,b] [--offline] [--skip-handshake] [--json]
      Inspect installed CLIs in isolated temp directories (never modifies ~/.harness-bus):
      1. Compare pinned versions vs local installs, npm latest, companion packages, and verification age.
      2. Verify internal launch/auth/device-login entry files and Pi pi-ai catalog path exist.
      3. Check critical headless CLI flags and subcommands via --help.
      4. Run real zero-token ACP/RPC startup handshake (including real pi/step backend launch).
      5. Validate process-isolated provider config generation against a local 127.0.0.1 mock endpoint.
`);
    process.exit(0);
  }
  const argVal = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith('--') ? argv[idx + 1] : null;
  };
  const cliArg = argVal('--cli');
  if (argv.includes('--cli') && !cliArg) {
    console.error('✗ --cli requires a comma-separated list of CLI types');
    process.exit(1);
  }
  const types = cliArg?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
  const online = !argv.includes('--offline');
  const runHandshake = !argv.includes('--skip-handshake');
  const asJson = argv.includes('--json');

  auditUpstream({ types, online, runHandshake })
    .then((report) => {
      console.log(asJson ? JSON.stringify(report, null, 2) : formatAuditReport(report));
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    });
}
