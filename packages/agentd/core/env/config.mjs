import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { driverTypes, getDriver } from '@harness-bus/drivers';
import { CONFIG } from '../base/index.mjs';
import { currentInstall } from './install.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
export const PI_ADAPTER_PATH = join(ROOT, 'pi-adapter', 'acp-adapter.mjs');

function specFor(driver) {
  const launch = () => driver.launch(currentInstall(), { piAdapterPath: PI_ADAPTER_PATH });
  return {
    type: driver.type,
    label: driver.label,
    description: driver.description,
    driver,
    launch,
    get cmd() {
      return launch().cmd;
    },
    get args() {
      return launch().args;
    },
    get env() {
      return launch().env;
    },
    envFn: driver.envFn,
  };
}

export const AGENTS = Object.fromEntries(driverTypes.map((t) => [t, specFor(getDriver(t))]));

export const driverOf = getDriver;

export const AUTH_ERROR_RE =
  /\b(401|403|unauthorized|unauthenticated|not logged in|login required|auth(?:entication)? (?:failed|required)|invalid api key|missing api key|credential|token expired)\b|未登录|认证失败|登录失效|请先登录/i;

export function authHintFor(type) {
  return AGENTS[type]?.driver?.authHint ?? null;
}

export function formatAuthHint(type, errMessage) {
  if (!AUTH_ERROR_RE.test(String(errMessage ?? ''))) return null;
  const hint = authHintFor(type);
  if (hint) return `登录提示（${type}）：${hint}`;
  const target = type || '该工具';
  return `登录提示（${target}）：可能尚未登录或凭证已失效，请在终端完成登录授权或运行 "hbus ui" 配置第三方兼容渠道`;
}

export function enrichAuthError(type, err) {
  if (!err) return err;
  const msg = String(err.message ?? err);
  if (msg.includes('登录提示（')) return err;
  const hint = formatAuthHint(type, msg);
  if (!hint) return err;
  if (err instanceof Error) {
    err.message = `${msg}\n${hint}`;
    return err;
  }
  return new Error(`${msg}\n${hint}`);
}

export function cliAvailability(install = currentInstall()) {
  return driverTypes.map((t) => {
    const driver = getDriver(t);
    const l = driver.launch(install, { piAdapterPath: PI_ADAPTER_PATH });
    const missing = Array.isArray(l?.missing) ? l.missing : [];
    return {
      type: t,
      label: driver.label,
      installed: missing.length === 0,
      missing,
      authHint: driver.authHint ?? null,
    };
  });
}

const HIGH_EFFORT_RE = /^(high|xhigh|max)$/i;

export const DEFAULT_STUCK_TOOL_MS = 300_000;
export const controlTimeoutMs = () => {
  const envMs = Number(process.env.AGENTD_CONTROL_TIMEOUT_MS);
  if (envMs > 0) return Math.max(5_000, envMs);
  return 60_000;
};
export const MAX_RUN_MS = Number(process.env.AGENTD_MAX_RUN_MS) || 2 * 60 * 60_000;
export const maxRunMs = () => {
  const envMs = Number(process.env.AGENTD_MAX_RUN_MS);
  if (envMs > 0) return envMs;
  const cfgMin = Number(CONFIG?.limits?.maxRunMin);
  if (cfgMin > 0) return cfgMin * 60_000;
  return MAX_RUN_MS;
};
export const idleRunMs = (effort = null) => {
  const cap = maxRunMs();
  const envMs = Number(process.env.AGENTD_IDLE_RUN_MS);
  if (envMs > 0) return Math.min(cap, envMs);
  const cfgMin = Number(CONFIG?.limits?.idleRunMin);
  if (cfgMin > 0) return Math.min(cap, cfgMin * 60_000);
  return Math.min(cap, HIGH_EFFORT_RE.test(String(effort ?? '').trim()) ? 600_000 : 480_000);
};
export const stuckToolMs = ({ idleMs = null, explicitTimeout = false, hardCapMs = maxRunMs() } = {}) => {
  const cap = Number.isFinite(hardCapMs) && hardCapMs > 0 ? hardCapMs : maxRunMs();
  const envMs = Number(process.env.AGENTD_STUCK_TOOL_MS);
  if (envMs > 0) return Math.min(cap, envMs);
  const cfgMin = Number(CONFIG?.limits?.stuckToolMin);
  if (cfgMin > 0) return Math.min(cap, cfgMin * 60_000);
  if (explicitTimeout && Number.isFinite(idleMs) && idleMs > 0) {
    return Math.min(cap, idleMs);
  }
  return Math.min(cap, DEFAULT_STUCK_TOOL_MS);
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

export function normPath(p) {
  return String(p ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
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
