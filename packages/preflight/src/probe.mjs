import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpProcess, probeDriver } from '@harness-bus/drivers';
import { dataDir } from './detect.mjs';

export const probesPath = () => process.env.AGENTD_PROBES_FILE || join(dataDir(), 'global', 'clis-probes.json');

export const piAdapterPath = () =>
  process.env.AGENTD_PI_ADAPTER_PATH ||
  join(process.env.AGENTD_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'agentd'), 'pi-adapter', 'acp-adapter.mjs');

export const installFrom = (detected, node, binaries = {}) => ({
  node,
  dir: (name) => detected[name]?.dir ?? null,
  version: (name) => detected[name]?.version ?? null,
  bin: (name) => binaries[name]?.dir ?? null,
  binVersion: (name) => binaries[name]?.version ?? null,
});

export function readProbes(file = probesPath()) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && data.results ? data : { schema: 1, results: {} };
  } catch {
    return { schema: 1, results: {} };
  }
}

export function saveProbes(record, file = probesPath()) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
    }
    throw err;
  }
  return file;
}

export async function runProbes({ drivers, detected, binaries = {}, node, log = () => {}, probe = probeDriver, file = probesPath() }) {
  const install = installFrom(detected, node, binaries);
  const results = await Promise.all(
    drivers.map(async (driver) => {
      const workRoot = mkdtempSync(join(tmpdir(), `preflight-probe-${driver.type}-`));
      try {
        return await probe({
          driver,
          install,
          piAdapterPath: piAdapterPath(),
          workRoot,
          log: (line) => log(`[${driver.type}] ${line}`),
        });
      } finally {
        try {
          rmSync(workRoot, { recursive: true, force: true });
        } catch {
        }
      }
    }),
  );
  const record = readProbes(file);
  for (const r of results) if (!r.skipped) record.results[r.type] = r;
  record.schema = 1;
  saveProbes(record, file);
  return results;
}

export async function healthCheckDriver({ driver, install, piAdapterPath: adapter = piAdapterPath(), workRoot = null, timeoutMs = 15_000 }) {
  const t0 = Date.now();
  const launch = driver.launch(install, { piAdapterPath: adapter });
  if (launch.missing?.length) {
    return { type: driver.type, ok: false, skipped: `not installed: ${launch.missing.join(', ')}`, ms: 0 };
  }
  const ownRoot = !workRoot;
  const rootDir = workRoot || mkdtempSync(join(tmpdir(), `preflight-health-${driver.type}-`));
  const cwd = join(rootDir, 'work');
  mkdirSync(cwd, { recursive: true });
  let proc = null;
  try {
    proc = AcpProcess.start({
      cmd: launch.cmd,
      args: [...launch.args],
      cwd,
      env: {
        ...process.env,
        ...launch.env,
        ...(driver.instanceEnv?.({ id: `health-${driver.type}`, sessionsDir: join(rootDir, 'conv') }) ?? {}),
        ...(driver.envFn?.() ?? {}),
        ...(driver.spawnEnv?.({ cwd }) ?? {}),
      },
    });
    const init = await proc.request(
      'initialize',
      { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } },
      timeoutMs,
    );
    const ms = Date.now() - t0;
    if (init.error) {
      const stderr = proc.stderr.slice(-3).join(' | ');
      return { type: driver.type, ok: false, ms, error: `${init.error.message}${stderr ? ` | ${stderr}` : ''}` };
    }
    const info = init.result?.agentInfo;
    return {
      type: driver.type,
      ok: true,
      ms,
      agent: [info?.name, info?.version].filter(Boolean).join(' ') || driver.type,
    };
  } catch (err) {
    const stderr = proc?.stderr?.slice(-3).join(' | ') ?? '';
    return { type: driver.type, ok: false, ms: Date.now() - t0, error: `${err?.message ?? String(err)}${stderr ? ` | ${stderr}` : ''}` };
  } finally {
    await proc?.stop().catch(() => {});
    if (ownRoot) {
      try {
        rmSync(rootDir, { recursive: true, force: true });
      } catch {
      }
    }
  }
}

export async function runHealthChecks({ drivers, detected, binaries = {}, node, timeoutMs = 15_000 }) {
  const install = installFrom(detected, node, binaries);
  return Promise.all(
    drivers.map(async (driver) => {
      const workRoot = mkdtempSync(join(tmpdir(), `preflight-health-${driver.type}-`));
      try {
        return await healthCheckDriver({ driver, install, workRoot, timeoutMs });
      } finally {
        try {
          rmSync(workRoot, { recursive: true, force: true });
        } catch {
        }
      }
    }),
  );
}

export function behaviourOf(record, type, packages) {
  const r = record?.results?.[type];
  if (!r) return { state: 'never' };
  const now = Object.fromEntries(packages.map((p) => [p.name, p.version]));
  const same = Object.keys(now).length === Object.keys(r.versions ?? {}).length && Object.entries(now).every(([n, v]) => r.versions?.[n] === v);
  if (!same) return { state: 'stale', at: r.at, was: r.versions };
  return r.ok ? { state: 'verified', at: r.at } : { state: 'failed', at: r.at, failed: r.checks.filter((c) => !c.ok).map((c) => c.id) };
}
