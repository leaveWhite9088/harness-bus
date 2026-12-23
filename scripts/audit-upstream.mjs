import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCliSpec, platformDepsBypassEnvFor } from '../packages/catalog/index.mjs';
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
const DEFAULT_PI_ADAPTER = join(DEFAULT_ROOT, 'packages', 'agentd', 'pi-adapter', 'acp-adapter.mjs');

const QUIET_HELP_ENV = {
  KIMI_CODE_NO_AUTO_UPDATE: '1',
  GROK_DISABLE_AUTOUPDATER: '1',
  GROK_TELEMETRY_ENABLED: '0',
  STEPCODE_DISABLE_TELEMETRY: '1',
  STEPCODE_DISABLE_UPDATE_CHECK: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  DOUBAO_CLI_NO_UPDATE_CHECK: '1',
  NO_UPDATE_NOTIFIER: '1',
};

export const CLI_FLAG_CONTRACTS = {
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
  // qodercli uses Commander hideHelp() on --acp/--yolo/--append-system-prompt-file; handshake exercises them live.
  qoder: [{ args: ['--help'], expect: ['login', '--config-dir', '--append-system-prompt'] }],
  grok: [
    { args: ['--help'], expect: ['agent', 'login', 'models'] },
    { args: ['agent', '--help'], expect: ['stdio', '--always-approve', '--no-leader'] },
  ],
  stepcode: [
    {
      args: ['--help'],
      expect: ['--mode', '--include-live-events', '--approval-mode', '--non-interactive-approval', '--no-approve', '--no-update-check', 'login'],
      target: 'binary',
    },
  ],
  doubao: [
    { args: ['--help'], expect: ['acp', 'login', 'auth'] },
    { args: ['acp', 'serve', '--help'], expect: ['--yolo', '--permission-mode', '--model', '--effort'] },
    { args: ['login', '--help'], expect: ['--qr='] },
  ],
  codebuddy: [
    { args: ['--help'], expect: ['--acp', '--permission-mode', '--append-system-prompt', '--effort'] },
  ],
  zcode: [
    { args: ['--help'], expect: ['server', 'setup', 'doctor', '--backend'] },
  ],
};

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  } catch {
  }
}

export function auditEntryPaths(driver, install, { piAdapterPath = DEFAULT_PI_ADAPTER } = {}) {
  const launch = driver.launch(install, piAdapterPath ? { piAdapterPath } : {});
  if (launch.missing?.length) {
    return { status: 'skip', detail: `not installed (${launch.missing.join(', ')})`, issues: [] };
  }
  const issues = [];
  if (!isFileSafe(launch.cmd)) issues.push(`launch cmd missing: ${launch.cmd}`);
  const firstScript = launch.args?.[0];
  const isNodeScript = Boolean(firstScript && !firstScript.startsWith('-') && (/\.(?:m?js|cjs)$/i.test(firstScript) || launch.cmd === install.node));
  if (isNodeScript && !isFileSafe(firstScript)) {
    issues.push(`launch script missing: ${firstScript}`);
  }
  for (const key of ['PI_RPC_BIN', 'CLAUDE_CODE_EXECUTABLE']) {
    const val = launch.env?.[key];
    if (val && !isFileSafe(val)) issues.push(`launch env ${key} missing: ${val}`);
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
    const pkgBin = dir ? packageBin(dir, statusSpec.bin, statusSpec.fallback) : null;
    const optBin =
      !pkgBin && statusSpec.optionalBin
        ? (install.bin?.(statusSpec.optionalBin) ?? findBinaryInDirs(statusSpec.optionalBin, defaultBinDirs()))
        : null;
    const bin = pkgBin || optBin;
    if (!bin || !isFileSafe(bin)) issues.push(`auth status bin missing: ${bin ?? statusSpec.bin}`);
  }
  if (typeof driver.paths === 'function') {
    const cliFile = driver.paths(install)?.cli;
    if (!cliFile || !isFileSafe(cliFile)) {
      issues.push(`driver.paths().cli missing: ${cliFile ?? 'null'}`);
    }
  }
  if (typeof driver.auditEntries === 'function') {
    issues.push(...(driver.auditEntries(install) ?? []));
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
    if (dir) {
      const bin = packageBin(dir, st.bin, st.fallback);
      if (isFileSafe(bin)) {
        return /\.(?:m?js|cjs)$/i.test(bin) ? { cmd: install.node, prefixArgs: [bin] } : { cmd: bin, prefixArgs: [] };
      }
    }
    if (st.optionalBin) {
      const bin = install.bin?.(st.optionalBin) ?? findBinaryInDirs(st.optionalBin, defaultBinDirs());
      return bin && isFileSafe(bin) ? { cmd: bin, prefixArgs: [] } : null;
    }
    return null;
  }
  if (targetKind === 'optionalBin') {
    const name = driver.auth?.status?.optionalBin;
    if (!name) return null;
    const spec = getCliSpec(driver.type);
    const bypassKeys = [...new Set((spec?.platformDepsBypass ?? []).flatMap((b) => platformDepsBypassEnvFor(b.pkg)))];
    for (const key of bypassKeys) {
      const override = process.env[key];
      if (override && isFileSafe(override)) return { cmd: override, prefixArgs: [] };
    }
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
  if (firstScript && !firstScript.startsWith('-') && (/\.(?:m?js|cjs)$/i.test(firstScript) || launch.cmd === install.node)) {
    return isFileSafe(firstScript) ? { cmd: launch.cmd, prefixArgs: [firstScript] } : null;
  }
  return { cmd: launch.cmd, prefixArgs: [] };
}

export function auditCliFlags(driver, install, { run = spawnSync, timeoutMs = 8_000, cwd = null, env = null } = {}) {
  const contracts = CLI_FLAG_CONTRACTS[driver.type];
  if (!contracts?.length) return { status: 'skip', detail: 'no flag contract defined', missing: [] };

  const launch = driver.launch(install, {});
  const runEnv = env ?? { ...process.env, ...(launch.env ?? {}), ...QUIET_HELP_ENV };
  const runCwd = cwd || tmpdir();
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
      cwd: runCwd,
      env: runEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    if (r?.error) {
      missing.push(`${item.args.join(' ')} spawn error: ${r.error.message}`);
      continue;
    }
    if (r?.signal) {
      missing.push(`${item.args.join(' ')} terminated by signal ${r.signal}`);
      continue;
    }
    if (r?.status != null && r.status !== 0) {
      missing.push(`${item.args.join(' ')} exited with status ${r.status}`);
      continue;
    }
    const text = `${r?.stdout ?? ''}\n${r?.stderr ?? ''}`;
    for (const token of item.expect) {
      if (!text.toLowerCase().includes(token.toLowerCase())) {
        missing.push(`"${token}" not found in "${item.args.join(' ')}"`);
      }
    }
  }
  if (!ranAny) {
    const onlyOptional = contracts.every((c) => c.target === 'optionalBin');
    return { status: 'skip', detail: onlyOptional ? 'optional binary not installed' : 'CLI not installed locally', missing: [] };
  }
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

export function auditProviderConfigs(driver, { endpointBase = 'http://127.0.0.1:1', workRoot = null, install = null } = {}) {
  if (!driver?.provider) return { status: 'n/a', detail: 'no third-party provider support', issues: [] };
  const protocols = [...new Set((driver.provider.protocols ?? [driver.provider.protocol]).filter(Boolean))];
  const ownRoot = !workRoot;
  const dirRoot = workRoot || mkdtempSync(join(tmpdir(), `hbus-audit-prov-${driver.type}-`));
  const baseEnv = install && typeof driver.providerEnv === 'function' ? (driver.providerEnv(install, {}) ?? {}) : {};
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
      let ap;
      try {
        ap = applyProvider({ driver, provider: prov, model: 'deepseek-v4', dir: cfgDir, env: baseEnv });
      } catch (err) {
        issues.push(`${proto}: applyProvider threw (${err?.message ?? String(err)})`);
        continue;
      }
      if (!ap.ok) {
        issues.push(`${proto}: applyProvider failed (${ap.skipped})`);
        continue;
      }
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
    if (ownRoot) safeRm(dirRoot);
  }
  return {
    status: issues.length ? 'fail' : 'ok',
    detail: issues.length ? issues.join('; ') : `process-isolated (${protocols.join('/')})`,
    issues,
  };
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
  const knownTypes = new Set(Object.keys(allDrivers));
  if (types?.length) {
    const unknown = types.filter((t) => !knownTypes.has(t));
    if (unknown.length) throw new Error(`unknown CLI type(s): ${unknown.join(', ')}`);
  }
  const chosen = Object.values(allDrivers).filter((d) => !types?.length || types.includes(d.type));
  const hasCli = chosen.some((d) => d.install?.kind !== 'service');
  const detected = hasCli ? detectPackages(wantedPackages(), defaultRoots(node)) : {};
  const dirs = hasCli ? defaultBinDirs() : [];
  const binaries = hasCli ? detectBinaries(wantedBinaries(), dirs) : {};
  const optionalBins = chosen.flatMap((d) => {
    const name = d.auth?.status?.optionalBin;
    return name ? [{ name, types: [d.type] }] : [];
  });
  for (const b of Object.values(detectBinaries(optionalBins, dirs, { readVersion: () => null }))) {
    if (b.dir) binaries[b.name] = b;
  }
  const install = installFrom(detected, node, binaries);
  const versionReport = online && hasCli
    ? await checkDriverVersions(root, { ...(fetchLatest ? { fetchLatest } : {}), inspectLocalBinaries: false })
    : { entries: [], companions: [], staleVerified: findStaleVerifications(root) };

  const npmLatestByName = new Map(versionReport.entries.map((e) => [e.name, e]));
  const staleByType = new Map(versionReport.staleVerified.map((s) => [s.driver, s]));
  const piAdapterPath = join(root, 'packages', 'agentd', 'pi-adapter', 'acp-adapter.mjs');

  const workRoot = mkdtempSync(join(tmpdir(), 'hbus-upstream-audit-'));
  try {
    const results = await Promise.all(
      chosen.map(async (driver) => {
        if (driver.install?.kind === 'service') {
          const na = { status: 'n/a', detail: 'local service; no external CLI' };
          return {
            type: driver.type, label: driver.label, installed: null, items: [], stale: null,
            checks: { version: na, entries: na, flags: na, handshake: na, provider: na },
          };
        }
        const nativeName = driver.auth?.status?.optionalBin;
        const nativePkg = driver.auth?.status?.pkg;
        const nativeBin = nativeName ? binaries[nativeName]?.dir ?? null : null;
        const pkgRows = driver.packages.map((p) => {
          const det = detected[p.name] ?? { status: 'missing', version: null };
          const providedBy = nativeBin && p.name === nativePkg && (det.status === 'missing' || det.status === 'broken') ? nativeBin : null;
          const reg = npmLatestByName.get(p.name) ?? null;
          return {
            name: p.name,
            pinned: p.version,
            local: det.version ?? null,
            localStatus: providedBy ? 'unknown' : det.status,
            ...(providedBy ? { providedBy } : {}),
            localDrift: !providedBy && (det.status === 'newer' || det.status === 'older'),
            latest: reg?.latest ?? null,
            outdated: Boolean(reg?.outdated),
            lookupError: reg?.error ?? null,
            missingPlatformDeps: providedBy ? [] : (det.missingPlatformDeps ?? []),
          };
        });
        const binRows = (driver.binaries ?? []).map((b) => {
          const det = binaries[b.name] ?? { status: 'missing', version: null };
          return {
            name: b.name,
            pinned: b.version,
            local: det.version ?? null,
            localStatus: det.status,
            localDrift: det.status === 'newer' || det.status === 'older',
            latest: null,
            outdated: false,
            lookupError: null,
            missingPlatformDeps: [],
          };
        });
        const items = [...pkgRows, ...binRows];
        const broken = items.some((i) => i.localStatus === 'broken');
        const installed = items.every((i) => i.localStatus !== 'missing' && i.localStatus !== 'broken');
        const outdated = items.some((i) => i.outdated);
        const localDrift = items.some((i) => i.localDrift);
        const lookupError = items.some((i) => Boolean(i.lookupError));
        const stale = staleByType.get(driver.type) ?? null;

        const versionStatus = broken
          ? 'fail'
          : outdated || stale || localDrift || lookupError
            ? 'warn'
            : !installed
              ? 'skip'
              : 'ok';
        const entries = auditEntryPaths(driver, install, { piAdapterPath });
        const helpCwd = join(workRoot, 'help', driver.type);
        mkdirSync(helpCwd, { recursive: true });
        const flags = auditCliFlags(driver, install, { cwd: helpCwd });
        const provider = auditProviderConfigs(driver, {
          endpointBase: 'http://127.0.0.1:1',
          workRoot: join(workRoot, 'prov', driver.type),
          install,
        });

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
    safeRm(workRoot);
  }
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
    const notes = r.installed === null ? [c.version.detail] : [];
    for (const it of r.items) {
      const localStr = it.local ? `local ${it.local}${it.localDrift ? ` ${it.localStatus}` : ''}` : 'missing';
      const latStr = it.outdated && it.latest ? ` -> npm ${it.latest}` : it.lookupError ? `, npm lookup failed: ${it.lookupError}` : '';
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
  const clis = report.results.filter((r) => r.installed !== null);
  lines.push('', `Summary: ${report.failCount} failed, ${report.warnCount} warnings, ${clis.filter((r) => r.installed).length}/${clis.length} installed locally.`);
  return lines.join('\n');
}

export function parseAuditArgs(argv) {
  let help = false;
  let online = true;
  let runHandshake = true;
  let asJson = false;
  const cliArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') {
      help = true;
    } else if (tok === '--offline') {
      online = false;
    } else if (tok === '--skip-handshake') {
      runHandshake = false;
    } else if (tok === '--json') {
      asJson = true;
    } else if (tok === '--cli' || tok === '--type' || tok.startsWith('--cli=') || tok.startsWith('--type=')) {
      const flag = tok.startsWith('--type') ? '--type' : '--cli';
      const val = tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : argv[++i];
      if (!val || val.startsWith('--')) throw new Error(`${flag} requires a comma-separated list of CLI types`);
      cliArgs.push(val);
    } else {
      throw new Error(`unknown option: ${tok}`);
    }
  }
  const types = cliArgs.length
    ? [...new Set(cliArgs.flatMap((v) => v.split(',').map((s) => s.trim()).filter(Boolean)))]
    : null;
  if (cliArgs.length > 0 && (!types || types.length === 0)) throw new Error('--cli requires at least one CLI type');
  return { help, online, runHandshake, asJson, types };
}

if (isMainScript(import.meta.url)) {
  let opts;
  try {
    opts = parseAuditArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
  if (opts.help) {
    console.log(`Harness Bus Upstream Drift Audit (Maintainer-Only, Zero Model Tokens)

Usage:
  node scripts/audit-upstream.mjs [--cli a,b] [--offline] [--skip-handshake] [--json]
      Inspect installed CLIs in isolated temp directories (never modifies ~/.harness-bus):
      1. Compare pinned versions vs local installs, npm latest, companion packages, and verification age.
      2. Verify internal launch/auth/device-login entry files and driver-specific internal catalogs exist.
      3. Check critical headless CLI flags and subcommands via --help in isolated temp cwd/env.
      4. Run real zero-token ACP/RPC startup handshake (including real pi/step backend launch).
      5. Validate process-isolated provider config generation, secret non-leakage, and endpoint wiring.
`);
    process.exit(0);
  }

  auditUpstream({ types: opts.types, online: opts.online, runHandshake: opts.runHandshake })
    .then((report) => {
      console.log(opts.asJson ? JSON.stringify(report, null, 2) : formatAuditReport(report));
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    });
}
