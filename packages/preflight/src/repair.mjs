import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { drivers, wantedBinaries, wantedPackages } from '@harness-bus/drivers';
import { defaultBinDirs, defaultRoots, detectBinaries, detectPackages, manifestPath, ownPrefix } from './detect.mjs';
import { installPlan, runInstall } from './install.mjs';
import { buildManifest, writeManifest } from './manifest.mjs';
import { healthCheckDriver, installFrom } from './probe.mjs';

export function scanInstall(node = process.env.MCODE_NODE_BIN || process.execPath) {
  const roots = defaultRoots(node);
  const detected = detectPackages(wantedPackages(), roots);
  const dirs = defaultBinDirs();
  const binaries = detectBinaries(wantedBinaries(), dirs);
  const optional = Object.values(drivers).flatMap((d) => {
    const name = d.auth?.status?.optionalBin;
    return name ? [{ name, types: [d.type] }] : [];
  });
  for (const b of Object.values(detectBinaries(optional, dirs, { readVersion: () => null }))) {
    if (b.dir) binaries[b.name] = b;
  }
  return { node, roots: roots.map((r) => ({ ...r, exists: existsSync(r.path) })), detected, binaries };
}

export function repairPlan(type, state, { pin = false, rebuild = false } = {}) {
  if (!Object.hasOwn(drivers, type)) throw new Error('Unknown CLI: ' + type);
  const prefix = join(ownPrefix(), type);
  const options = { ...state, drivers, types: [type], prefix, pin };
  const plan = installPlan(options);
  if (!plan.command && !rebuild) return plan;
  // Build a complete standalone prefix, without borrowing dependencies from the old slot.
  const detected = { ...state.detected };
  for (const { name } of drivers[type].packages) detected[name] = { ...detected[name], status: 'missing' };
  const full = installPlan({ ...options, detected });
  for (const pkg of full.packages) pkg.status = state.detected[pkg.name].status;
  return full;
}

async function check(type, state) {
  const install = installFrom(state.detected, state.node, state.binaries);
  return healthCheckDriver({ driver: drivers[type], install });
}

async function verify(type, state, plan, prefix) {
  for (const p of plan.packages) {
    const pkg = state.detected[p.name];
    if (pkg?.dir !== join(prefix, 'node_modules', p.name) || pkg.status !== 'ok') {
      throw new Error('安装校验失败 ' + p.name + ' (' + (pkg?.missingPlatformDeps?.join(', ') || pkg?.status || 'missing') + ')');
    }
  }
  const health = await check(type, state);
  if (!health.ok) throw new Error('握手失败 ' + (health.error || health.skipped));
  return health;
}

export async function repairTool(type, { pin = false, authorize, beforeSwitch, afterSwitch, stdio = 'inherit' } = {}) {
  const state = scanInstall();
  let plan = repairPlan(type, state, { pin });
  const configError = drivers[type].setupError?.();
  if (configError) throw new Error(configError);
  if (!plan.command) {
    const health = await check(type, state);
    if (health.ok) return { type, ok: true, changed: false, health };
    if (!drivers[type].packages.length || /unauthenticated|unauthorized|not logged in|login required|timed? ?out|rate limit|EACCES/i.test(health.error ?? '')) {
      throw new Error(health.error || drivers[type].install?.note || health.skipped);
    }
    plan = repairPlan(type, state, { pin, rebuild: true });
  }
  if (!plan.command || !await authorize?.(plan)) {
    return { type, ok: false, changed: false, plan, repairCommand: 'hbus doctor --fix --cli ' + type + ' --yes' };
  }
  if (process.env.HARNESS_BUS_MANAGED_AGENT || process.env.HARNESS_BUS_MANAGED_TOKEN) throw new Error('受管子代理禁止安装工具');
  const base = ownPrefix();
  mkdirSync(base, { recursive: true });
  const lock = join(base, '.install-lock');
  try { mkdirSync(lock); } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new Error('工具正在安装，请稍后重试。若上次安装异常退出，请检查 ' + lock);
  }
  const target = plan.prefix;
  let stage;
  let backup;
  let activated = false;
  try {
    const owner = join(target, '.hbus-managed');
    const previousDir = lstatSync(target, { throwIfNoEntry: false });
    if (previousDir && (!previousDir.isDirectory() || !existsSync(owner) || readFileSync(owner, 'utf8') !== type)) {
      throw new Error('目标目录并非由 Harness Bus 管理，已保留 ' + target);
    }
    stage = mkdtempSync(join(base, '.' + type + '-'));
    const args = [...plan.command.args];
    args[args.indexOf('--prefix') + 1] = stage;
    const code = runInstall({ ...plan, prefix: stage, command: { ...plan.command, args } }, { stdio });
    if (code !== 0) throw new Error('npm 安装失败，退出码 ' + code);
    const detected = detectPackages(wantedPackages(), [{ label: 'managed', path: join(stage, 'node_modules') }], { env: {}, fallback: null });
    await verify(type, { ...state, detected }, plan, stage);
    writeFileSync(join(stage, '.hbus-managed'), type);
    await beforeSwitch?.(type);
    if (existsSync(target)) {
      const previous = stage + '.previous';
      renameSync(target, previous);
      backup = previous;
    }
    renameSync(stage, target);
    activated = true;
    const live = scanInstall();
    const health = await verify(type, live, plan, target);
    await afterSwitch?.(type, plan);
    writeManifest(manifestPath(), buildManifest(live));
    // Manifest publication commits the switch. Never undo it because backup cleanup failed.
    if (backup) {
      try { rmSync(backup, { recursive: true, force: true }); }
      catch { return { type, ok: true, changed: true, prefix: target, health, retainedBackup: backup }; }
    }
    return { type, ok: true, changed: true, packages: plan.packages, prefix: target, health };
  } catch (err) {
    if (activated) renameSync(target, stage);
    if (backup) renameSync(backup, target);
    throw err;
  } finally {
    try { if (stage) rmSync(stage, { recursive: true, force: true }); }
    finally { rmSync(lock, { recursive: true, force: true }); }
  }
}
