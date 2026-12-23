import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpProcess, buildProbeEnv, probeDriver, readJsonSafe } from '@harness-bus/drivers';
import { dataDir } from './detect.mjs';
import { writeManifest } from './manifest.mjs';

const HEALTH_TIMEOUT_MS = 60_000;

const probesPath = () => process.env.AGENTD_PROBES_FILE || join(dataDir(), 'global', 'clis-probes.json');

export const piAdapterPath = () =>
  process.env.AGENTD_PI_ADAPTER_PATH ||
  join(process.env.AGENTD_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'agentd'), 'pi-adapter', 'acp-adapter.mjs');

export const installFrom = (detected, node, binaries = {}) => ({
  node,
  dir: (name) => detected[name]?.status === 'broken' ? null : detected[name]?.dir ?? null,
  broken: (name) => detected[name]?.missingPlatformDeps,
  version: (name) => detected[name]?.version ?? null,
  bin: (name) => binaries[name]?.dir ?? null,
  binVersion: (name) => binaries[name]?.version ?? null,
});

export function readProbes(file = probesPath()) {
  const data = readJsonSafe(file);
  return data && typeof data === 'object' && data.results ? data : { schema: 1, results: {} };
}

async function withTempWorkRoot(prefix, fn) {
  const workRoot = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(workRoot);
  } finally {
    try { rmSync(workRoot, { recursive: true, force: true }); } catch {}
  }
}

export async function runProbes({ drivers, detected, binaries = {}, node, log = () => {}, probe = probeDriver, file = probesPath() }) {
  const install = installFrom(detected, node, binaries);
  const results = await Promise.all(
    drivers.map((driver) => {
      if (driver.install?.kind === 'service') return { type: driver.type, ok: false, skipped: 'read-only service; use preflight health' };
      return withTempWorkRoot(`preflight-probe-${driver.type}-`, (workRoot) =>
        probe({ driver, install, piAdapterPath: piAdapterPath(), workRoot, log: (line) => log(`[${driver.type}] ${line}`) }),
      );
    }),
  );
  if (results.every((r) => r.skipped)) return results;
  const record = readProbes(file);
  for (const r of results) if (!r.skipped) record.results[r.type] = r;
  record.schema = 1;
  writeManifest(file, record);
  return results;
}

export async function healthCheckDriver({ driver, install, piAdapterPath: adapter = piAdapterPath(), workRoot = null, timeoutMs = HEALTH_TIMEOUT_MS }) {
  const t0 = Date.now();
  if (driver.install?.kind === 'service') {
    const serviceStatus = await driver.serviceStatus();
    const { state, detail, version } = serviceStatus;
    const result = { type: driver.type, serviceStatus, ok: state === 'online', ms: Date.now() - t0 };
    if (result.ok) return { ...result, agent: [driver.label, version].filter(Boolean).join(' ') };
    return state === 'unconfigured' ? { ...result, skipped: detail } : { ...result, error: detail };
  }
  const launch = driver.launch(install, { piAdapterPath: adapter });
  if (launch.missing?.length) {
    const missing = launch.missing.flatMap((name) => install.broken?.(name) ?? []);
    const skipped = missing.length ? 'missing platform dependencies: ' + missing.join(', ') : 'not installed: ' + launch.missing.join(', ');
    return { type: driver.type, ok: false, skipped, ms: 0 };
  }
  const error = driver.setupError?.();
  if (error) return { type: driver.type, ok: false, error, ms: 0 };
  const runIn = async (rootDir) => {
    const cwd = join(rootDir, 'work');
    mkdirSync(cwd, { recursive: true });
    let proc = null;
    try {
      proc = AcpProcess.start({
        cmd: launch.cmd,
        args: [...launch.args],
        cwd,
        env: {
          ...buildProbeEnv(driver, launch, rootDir, cwd, 'health', { includeDriverEnv: true }),
          AGENTD_VERIFY_BACKEND: '1',
          AGENTD_VERIFY_BACKEND_TIMEOUT_MS: String(Math.max(3_000, timeoutMs - 1_500)),
        },
      });
      const init = await proc.request(
        'initialize',
        { protocolVersion: 1, clientInfo: { name: 'harness-bus', version: '1.0.0' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, ...driver.clientCapabilities } },
        timeoutMs,
      );
      const ms = Date.now() - t0;
      if (init.error) {
        const stderr = proc.stderr.slice(-3).join(' | ');
        return { type: driver.type, ok: false, ms, error: `${init.error.message}${stderr ? ` | ${stderr}` : ''}` };
      }
      const info = init.result?.agentInfo;
      return { type: driver.type, ok: true, ms, agent: [info?.name, info?.version].filter(Boolean).join(' ') || driver.type };
    } catch (err) {
      const stderr = proc?.stderr?.slice(-3).join(' | ') ?? '';
      return { type: driver.type, ok: false, ms: Date.now() - t0, error: `${err?.message ?? String(err)}${stderr ? ` | ${stderr}` : ''}` };
    } finally {
      await proc?.stop().catch(() => {});
    }
  };
  return workRoot ? runIn(workRoot) : withTempWorkRoot(`preflight-health-${driver.type}-`, runIn);
}

export function runHealthChecks({ drivers, detected, binaries = {}, node, timeoutMs = HEALTH_TIMEOUT_MS }) {
  const install = installFrom(detected, node, binaries);
  return Promise.all(drivers.map((driver) => healthCheckDriver({ driver, install, timeoutMs })));
}

export function behaviourOf(record, type, packages) {
  const r = record?.results?.[type];
  if (!r) return { state: 'never' };
  const now = Object.fromEntries(packages.map((p) => [p.name, p.version]));
  const same = Object.keys(now).length === Object.keys(r.versions ?? {}).length && Object.entries(now).every(([n, v]) => r.versions?.[n] === v);
  if (!same) return { state: 'stale', at: r.at, was: r.versions };
  return r.ok ? { state: 'verified', at: r.at } : { state: 'failed', at: r.at, failed: r.checks.filter((c) => !c.ok).map((c) => c.id) };
}
