import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describeDriverInstall, drivers, managedRoot, wantedPackages } from '@harness-bus/drivers';
import { defaultBinDirs, defaultRoots, detectBinaries, detectPackages, manifestPath, ownPrefix } from './detect.mjs';
import { installPlan, runInstall } from './install.mjs';
import { buildManifest, writeManifest } from './manifest.mjs';
import { healthCheckDriver, installFrom } from './probe.mjs';

export function samePackagePath(actual, prefix, name, platform = process.platform) {
  if (!actual || !prefix) return false;
  const path = platform === 'win32' ? win32 : posix;
  const normalize = (dir) => platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
  return normalize(actual) === normalize(path.join(prefix, 'node_modules', name));
}

function scan(driver) {
  const node = process.env.MCODE_NODE_BIN || process.execPath;
  const wanted = wantedPackages().filter((p) => p.types.includes(driver.type));
  const roots = defaultRoots(node);
  const bin = driver.auth?.status?.optionalBin;
  const binaries = bin ? detectBinaries([{ name: bin, types: [driver.type] }], defaultBinDirs(), { readVersion: () => null }) : {};
  return { node, wanted, roots, binaries, detected: detectPackages(wanted, roots) };
}

function replacementPlan(driver, state, prefix) {
  // A replacement must stand on its own even if part of the old installation works.
  const detected = Object.fromEntries(state.wanted.map(({ name }) => [name, { ...state.detected[name], status: 'missing' }]));
  const plan = installPlan({ detected, prefix, binaries: state.binaries, drivers: { [driver.type]: driver } });
  for (const pkg of plan.packages) pkg.status = state.detected[pkg.name].status;
  return plan;
}

function installStage(plan) {
  const { args } = plan.command;
  for (const flag of ['--include=optional', '--save-exact']) {
    if (!args.includes(flag)) args.push(flag);
  }
  const code = runInstall(plan, {
    stdio: ['ignore', 'ignore', 'inherit'],
    spawn: (cmd, argv, opts) => spawnSync(cmd, argv, { ...opts, cwd: plan.prefix }),
  });
  if (code !== 0) throw new Error('npm 安装失败，退出码 ' + code);
}

function probe(driver, state) {
  return healthCheckDriver({ driver, install: installFrom(state.detected, state.node, state.binaries) });
}

async function verify(driver, state, plan) {
  for (const { name } of plan.packages) {
    const pkg = state.detected[name];
    if (pkg?.status !== 'ok' || !samePackagePath(pkg.dir, plan.prefix, name)) {
      throw new Error('安装校验失败 ' + name + ' (' + (pkg?.missingPlatformDeps?.join(', ') || pkg?.status || 'missing') + ')');
    }
  }
  const health = await probe(driver, state);
  if (!health.ok) throw new Error('握手失败 ' + (health.error || health.skipped));
  return health;
}

function publish({ node, detected }, plan) {
  const file = manifestPath();
  let previous;
  try { previous = JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  const selected = Object.fromEntries(plan.packages.map(({ name }) => [name, detected[name]]));
  const next = buildManifest({ node, detected: selected });
  writeManifest(file, { ...previous, ...next, packages: { ...previous?.packages, ...next.packages }, binaries: previous?.binaries ?? {} });
}

async function move(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return renameSync(from, to); }
    catch (err) {
      if (attempt >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await delay(50 * (attempt + 1));
    }
  }
}

export async function rollback(error, { target, stage, backup, activated }, rename = move) {
  const failures = [];
  if (activated) {
    try { await rename(target, stage); }
    catch (err) { failures.push('移出新目录失败 ' + err.message); }
  }
  if (backup) {
    try { await rename(backup, target); }
    catch (err) { failures.push('恢复旧目录失败 ' + err.message + '，旧目录保留在 ' + backup); }
  }
  if (failures.length) throw new Error([error.message, ...failures].join('\n'), { cause: error });
  throw error;
}

function cleanup(dir) {
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  catch { return dir; }
}

export async function repairTool(type, { yes = false, ensureIdle, checkDaemon } = {}) {
  if (!Object.hasOwn(drivers, type)) throw new Error('未知工具 ' + type);
  const driver = drivers[type];
  const result = { type, changed: false, dryRun: !yes };
  if (!driver.packages.length) return { ...result, ok: !yes, manual: describeDriverInstall(driver).installHint };
  const configError = driver.setupError?.();
  if (configError) throw new Error(configError);
  const state = scan(driver);
  const base = ownPrefix();
  const target = join(base, type);
  const plan = replacementPlan(driver, state, target);
  const needed = plan.packages.some((p) => ['missing', 'broken'].includes(p.status));
  if (!yes) {
    return { ...result, ok: true, needed, plan: { prefix: target, packages: plan.packages },
      repairCommand: 'hbus doctor --fix --cli ' + type + ' --yes' };
  }
  if (process.env.HARNESS_BUS_MANAGED_AGENT || process.env.HARNESS_BUS_MANAGED_TOKEN) throw new Error('受管子代理禁止安装工具');
  if (!needed) {
    const health = await probe(driver, state);
    if (health.ok) {
      await checkDaemon?.(type);
      return { ...result, ok: true, health };
    }
    if (/unauthenticated|unauthorized|not logged in|login required|timed? ?out|rate limit|EACCES/i.test(health.error ?? '')) {
      throw new Error(health.error);
    }
  }
  await ensureIdle?.(type);
  mkdirSync(base, { recursive: true });
  const lock = join(base, '.install-lock');
  try { mkdirSync(lock); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new Error('工具正在安装，请稍后重试。若上次安装异常退出，请检查 ' + lock);
  }
  let stage;
  let backup;
  let activated = false;
  try {
    const previous = lstatSync(target, { throwIfNoEntry: false });
    if (previous && !managedRoot(base, type)) throw new Error('目标目录并非由 Harness Bus 管理，已保留 ' + target);
    stage = mkdtempSync(join(base, '.' + type + '-'));
    const staged = replacementPlan(driver, state, stage);
    installStage(staged);
    const detected = detectPackages(state.wanted, [{ label: 'managed', path: join(stage, 'node_modules') }], { env: {}, fallback: null });
    await verify(driver, { ...state, detected }, staged);
    writeFileSync(join(stage, '.hbus-managed'), type);
    await ensureIdle?.(type);
    if (previous) {
      const saved = stage + '.previous';
      await move(target, saved);
      backup = saved;
    }
    await move(stage, target);
    activated = true;
    const live = { ...state, detected: detectPackages(state.wanted, state.roots) };
    const health = await verify(driver, live, plan);
    await checkDaemon?.(type, plan);
    publish(live, plan);
    // Publication commits the switch. A locked backup can be removed later.
    const retainedBackup = cleanup(backup);
    return { ...result, ok: true, changed: true, prefix: target, packages: plan.packages, health, retainedBackup };
  } catch (error) {
    await rollback(error, { target, stage, backup, activated });
  } finally {
    cleanup(stage);
    cleanup(lock);
  }
}
