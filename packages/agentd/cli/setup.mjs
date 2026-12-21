import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { CLI_TYPES, getCliSpec } from '@harness-bus/catalog';
import { repairPlan, repairTool, scanInstall } from '@harness-bus/preflight';
import { isRunning } from '../client/index.mjs';
import { isManagedCliEnv, withDaemon } from './common.mjs';

export function interactive(flags) {
  return !flags.json && !flags.stdin && !process.env.CI && process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY && !isManagedCliEnv();
}

function describe(plan) {
  const specs = plan.packages.map((p) => p.name + '@' + p.version);
  return specs.length ? '将在 ' + plan.prefix + ' 安装 ' + specs.join(', ') + '。npm 可能执行安装脚本。' : '无需补包，执行时将验证握手。';
}

async function confirm(plan) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(describe(plan) + ' 继续？[y/N] ')).trim());
  } finally { rl.close(); }
}

async function ensureIdle(type) {
  if (!await isRunning()) return;
  const list = await withDaemon((c) => c.call('thread.list', { onlyBusy: true }), { start: false });
  if (!Array.isArray(list.threads) || list.threads.some((t) => !t.type || t.type === type)) {
    throw new Error(type + ' 仍有活跃任务或无法确认状态，已暂停替换');
  }
}

async function checkDaemon(type, plan) {
  if (!await isRunning()) return;
  const hello = await withDaemon((c) => c.call('hello', { verifyCli: type }), { start: false });
  if (plan && !plan.packages.every((p) => hello.resolvedPackages?.[p.name] &&
      resolve(hello.resolvedPackages[p.name]) === join(plan.prefix, 'node_modules', p.name))) {
    throw new Error('守护进程未使用新安装的 ' + type + '，请检查启动环境或运行 hbus restart');
  }
  if (!hello.clis?.some((c) => c.type === type && c.installed)) throw new Error('守护进程未识别 ' + type + '，请检查环境或运行 hbus restart');
}

export async function ensureTool(type, flags) {
  const repairCommand = 'hbus doctor --fix --cli ' + type + ' --yes';
  try {
    const result = await repairTool(type, {
      authorize: async (plan) => {
        if (isManagedCliEnv() || !(flags.yes || (interactive(flags) && await confirm(plan)))) return false;
        await ensureIdle(type);
        return true;
      },
      beforeSwitch: ensureIdle,
      afterSwitch: checkDaemon,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    if (!result.ok) return { ...result, error: '需要安装或修复 ' + type + '，请运行 ' + repairCommand };
    if (!result.changed) await checkDaemon(type);
    return result;
  } catch (error) {
    return { type, ok: false, changed: false, error: error.message };
  }
}

export async function runFix(type, { flags, print }) {
  if (!flags.yes) {
    const state = scanInstall();
    const plan = repairPlan(type, state);
    const onFailure = plan.command ? null : repairPlan(type, state, { rebuild: true });
    const manual = !getCliSpec(type).packages.length ? getCliSpec(type).install?.note : null;
    const detail = onFailure?.command ? ' 如需重装，' + describe(onFailure) : '';
    print({ ok: true, dryRun: true, type, plan, manual, onFailure }, (manual || describe(plan) + detail) + '\n仅预览。执行检查及修复请加 --yes。');
    return 0;
  }
  const r = await ensureTool(type, flags);
  print(r, r.ok ? '✓ ' + type + (r.changed ? ' 已修复' : ' 已可用') + '，握手通过。登录状态请用 hbus auth ' + type + ' 确认。' : r.error);
  return r.ok ? 0 : 1;
}

export function managedTools(rows) {
  return rows.filter((r) => r.packages.some((p) => ['managed', 'scaffold'].includes(p.source))).map((r) => r.type);
}

export async function verifyTools(types, flags) {
  const results = [];
  for (const type of new Set(types)) {
    if (!CLI_TYPES.includes(type)) results.push({ type, ok: false, error: '新版本不支持 ' + type });
    else results.push(await ensureTool(type, flags));
  }
  return results;
}
