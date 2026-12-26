import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeDriverInstall, driverTypes, getDriver } from '@harness-bus/drivers';
import { CONFIG } from '../base/index.mjs';
import { customToolIds, customToolSpec, listCustomTools } from './custom-tools.mjs';
import { currentInstall } from './install.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
export const PI_ADAPTER_PATH = join(ROOT, 'pi-adapter', 'acp-adapter.mjs');

function brokenInfoFor(driver, install) {
  if (typeof install?.broken !== 'function') return null;
  const deps = [];
  for (const p of driver.packages ?? []) {
    const info = install.broken(p.name);
    if (info?.missingPlatformDeps?.length) {
      deps.push(...info.missingPlatformDeps);
    }
  }
  const missingPlatformDeps = [...new Set(deps)];
  if (!missingPlatformDeps.length) return null;
  return {
    missingPlatformDeps,
    hint: `缺少当前平台原生可选依赖 (${missingPlatformDeps.join(', ')})，请先运行 hbus doctor --fix --cli ${driver.type} 预览修复`,
  };
}

function specFor(driver) {
  const launch = () => {
    const install = currentInstall();
    const res = driver.launch(install, { piAdapterPath: PI_ADAPTER_PATH });
    if (res?.missing?.length) {
      const broken = brokenInfoFor(driver, install);
      if (broken) return { ...res, brokenHint: broken.hint, missingPlatformDeps: broken.missingPlatformDeps };
      const installHint = driver.packages.length
        ? `请运行 hbus doctor --fix --cli ${driver.type} 预览修复`
        : describeDriverInstall(driver).installHint;
      return { ...res, installHint };
    }
    return res;
  };
  return {
    type: driver.type,
    label: driver.label,
    description: driver.description,
    driver,
    launch,
    envFn: driver.envFn,
  };
}

const BUILTIN_AGENTS = Object.fromEntries(driverTypes.map((t) => [t, specFor(getDriver(t))]));

function lookupAgent(prop) {
  if (typeof prop !== 'string') return Reflect.get(BUILTIN_AGENTS, prop);
  if (Object.hasOwn(BUILTIN_AGENTS, prop)) return BUILTIN_AGENTS[prop];
  return customToolSpec(prop) ?? undefined;
}

export const AGENTS = new Proxy(BUILTIN_AGENTS, {
  get: (_target, prop) => lookupAgent(prop),
  set: (target, prop, value) => Reflect.set(target, prop, value),
  has: (_target, prop) => (typeof prop === 'string' ? Object.hasOwn(BUILTIN_AGENTS, prop) || Boolean(customToolSpec(prop)) : Reflect.has(BUILTIN_AGENTS, prop)),
  ownKeys: () => [...Reflect.ownKeys(BUILTIN_AGENTS), ...customToolIds()],
  getOwnPropertyDescriptor: (target, prop) => {
    if (Object.hasOwn(target, prop)) return Reflect.getOwnPropertyDescriptor(target, prop);
    if (typeof prop === 'string') {
      const spec = customToolSpec(prop);
      if (spec) return { enumerable: true, configurable: true, writable: false, value: spec };
    }
    return undefined;
  },
});

const AUTH_ERROR_RE =
  /\b(401|403|unauthorized|unauthenticated|not logged in|login[_ ]required|auth(?:entication)? (?:failed|required)|invalid api key|missing api key|no api key found|credential|token expired)\b|未登录|认证失败|登录失效|请先登录/i;

function authHintFor(type) {
  return AGENTS[type]?.driver?.authHint ?? null;
}

function deviceLoginHintFor(type) {
  if (!type || !AGENTS[type]?.driver?.auth?.deviceLogin) return '';
  return `支持无头登录交接: 运行 "hbus auth login ${type}" 获取官方授权链接或设备码，由用户确认后即可派活。`;
}

export function hasAuthHint(text) {
  const s = String(text ?? '');
  return s.includes('登录提示（') || s.includes('渠道鉴权提示（');
}

export function formatAuthHint(type, errMessage, { providerId = null, channels = [] } = {}) {
  if (!AUTH_ERROR_RE.test(String(errMessage ?? ''))) return null;
  const target = type || '该工具';
  if (providerId) {
    return `渠道鉴权提示（${target} / 渠道 ${providerId}）：当前任务走的是第三方渠道 "${providerId}"，与 ${target} 官方登录无关；请检查该渠道的 API Key、端点地址、模型权限或额度（可运行 "hbus provider test ${providerId}" 排查，或改用其他渠道 / 加 "--native" 切回原生登录）。`;
  }
  const hint = authHintFor(type);
  const channelNote =
    Array.isArray(channels) && channels.length
      ? `（已配可用渠道：${channels.join(', ')}，也可直接加 "--provider ${channels[0]}" 派活）`
      : '';
  const deviceNote = deviceLoginHintFor(type);
  const deviceNoteText = deviceNote ? `\n${deviceNote}` : '';
  if (hint) return `登录提示（${type}）：当前任务走的是原生自带登录。${hint}${channelNote}${deviceNoteText}`;
  return `登录提示（${target}）：当前任务走的是原生自带登录，可能尚未登录或凭证已失效，请在终端完成登录授权或运行 "hbus ui" 配置第三方兼容渠道${channelNote}${deviceNoteText}`;
}

export function enrichAuthError(type, err, opts = {}) {
  if (!err) return err;
  const msg = String(err.message ?? err);
  if (hasAuthHint(msg)) return err;
  const hint = formatAuthHint(type, msg, opts);
  if (!hint) return err;
  if (err instanceof Error) {
    err.message = `${msg}\n${hint}`;
    return err;
  }
  return new Error(`${msg}\n${hint}`);
}

export function cliAvailability(install = currentInstall()) {
  const builtin = driverTypes.map((t) => {
    const driver = getDriver(t);
    const l = driver.launch(install, { piAdapterPath: PI_ADAPTER_PATH });
    const missing = Array.isArray(l?.missing) ? l.missing : [];
    const broken = missing.length > 0 ? brokenInfoFor(driver, install) : null;
    return {
      type: t,
      label: driver.label,
      installed: missing.length === 0,
      broken: Boolean(broken),
      ...(broken ? { missingPlatformDeps: broken.missingPlatformDeps, brokenHint: broken.hint } : {}),
      missing,
      authHint: driver.authHint ?? null,
    };
  });
  const custom = listCustomTools({ masked: true }).map((t) => ({
    type: t.id,
    label: t.name,
    custom: true,
    installed: t.installed,
    broken: false,
    missing: t.installed ? [] : [t.command],
    permission: t.permission,
    worktree: t.worktree,
    authHint: null,
  }));
  return [...builtin, ...custom];
}

const HIGH_EFFORT_RE = /^(high|xhigh|max)$/i;

const DEFAULT_STUCK_TOOL_MS = 300_000;
const DEFAULT_RECOVERY_FIRST_SIGNAL_MS = 120_000;
export const controlTimeoutMs = () => {
  const envMs = Number(process.env.AGENTD_CONTROL_TIMEOUT_MS);
  if (envMs > 0) return Math.max(5_000, envMs);
  return 60_000;
};
export const recoveryFirstSignalTimeoutMs = () => {
  const envMs = Number(process.env.AGENTD_RECOVERY_FIRST_SIGNAL_TIMEOUT_MS);
  if (Number.isFinite(envMs) && envMs > 0) return Math.max(500, envMs);
  return DEFAULT_RECOVERY_FIRST_SIGNAL_MS;
};
const resolveLimitMs = (envKey, cfgKey, fallback) => {
  const envMs = Number(process.env[envKey]);
  if (envMs > 0) return envMs;
  const cfgMin = Number(CONFIG?.limits?.[cfgKey]);
  return cfgMin > 0 ? cfgMin * 60_000 : fallback;
};

export const MAX_RUN_MS = Number(process.env.AGENTD_MAX_RUN_MS) || 2 * 60 * 60_000;
export const maxRunMs = () => resolveLimitMs('AGENTD_MAX_RUN_MS', 'maxRunMin', MAX_RUN_MS);
export const idleRunMs = (effort = null) =>
  Math.min(maxRunMs(), resolveLimitMs('AGENTD_IDLE_RUN_MS', 'idleRunMin', HIGH_EFFORT_RE.test(String(effort ?? '').trim()) ? 600_000 : 480_000));
export const stuckToolMs = ({ idleMs = null, explicitTimeout = false, hardCapMs = maxRunMs() } = {}) => {
  const cap = Number.isFinite(hardCapMs) && hardCapMs > 0 ? hardCapMs : maxRunMs();
  const fallback = explicitTimeout && Number.isFinite(idleMs) && idleMs > 0 ? idleMs : DEFAULT_STUCK_TOOL_MS;
  return Math.min(cap, resolveLimitMs('AGENTD_STUCK_TOOL_MS', 'stuckToolMin', fallback));
};
export const CANCEL_GRACE_MS = Number(process.env.AGENTD_CANCEL_GRACE_MS) || 15_000;
export const START_ATTEMPTS = 3;

export const log = (...a) => process.stderr.write(`[agent-pool] ${a.join(' ')}\n`);

export { CONFIG };

export const forcedStopLimit = () => Number(CONFIG?.limits?.forcedStopLimit) || 3;
export const forcedStopWindowMs = () => (Number(CONFIG?.limits?.forcedStopWindowMin) || 30) * 60_000;

export function defaultModelFor(type) {
  return CONFIG?.defaultModels?.[type] ?? null;
}

export function flattenOptions(opts = []) {
  return opts.flatMap((o) =>
    Array.isArray(o.options) ? flattenOptions(o.options) : [{ value: o.value, name: o.name, description: o.description }],
  );
}

export const isEffortOption = (o) =>
  Boolean(o) && o.id !== 'model' && (o.category === 'thought_level' || /^(thinking|thought|effort|reasoning)/i.test(String(o.id ?? '')));

export function effortOf(configOptions) {
  const o = (configOptions ?? []).find(isEffortOption);
  if (!o) return null;
  return { id: o.id, current: o.currentValue ?? null, options: flattenOptions(o.options).map((x) => ({ value: x.value, name: x.name ?? x.value })) };
}
