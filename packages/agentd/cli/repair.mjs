import { repairTool, samePackagePath } from '@harness-bus/preflight';
import { isRunning } from '../client/index.mjs';
import { withDaemon } from './common.mjs';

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
  if (plan && !plan.packages.every(({ name }) => samePackagePath(hello.resolvedPackages?.[name], plan.prefix, name))) {
    throw new Error('守护进程未使用新安装的 ' + type + '，请检查启动环境或运行 hbus restart');
  }
  if (!hello.clis?.some((c) => c.type === type && c.installed)) {
    throw new Error('守护进程未识别 ' + type + '，请检查环境或运行 hbus restart');
  }
}

function describe(result) {
  if (result.manual) return result.manual;
  if (result.dryRun) {
    const packages = result.plan.packages.map((p) => p.name + '@' + p.version).join(', ');
    const action = result.needed ? '需要修复' : '执行时先验证握手，如有必要再修复';
    return '只读预览。' + action + '。\n安装目录 ' + result.plan.prefix + '\n安装包 ' + packages +
      '\nnpm 可能执行安装脚本。确认后运行 ' + result.repairCommand;
  }
  const backup = result.retainedBackup ? '\n旧目录未能清理，保留在 ' + result.retainedBackup : '';
  return '✓ ' + result.type + (result.changed ? ' 已修复' : ' 已可用') + '，握手通过。' + backup;
}

export async function runFix(type, { flags, print }) {
  const result = await repairTool(type, { yes: flags.yes, ensureIdle, checkDaemon });
  print(result, describe(result));
  return result.ok ? 0 : 1;
}
