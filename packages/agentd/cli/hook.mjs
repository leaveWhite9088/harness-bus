import { callerMeta, readStdinText, strVal, withDaemon } from './common.mjs';

const EVENT_LABELS = {
  'job.done': '任务完成',
  'job.failed': '任务失败',
  'job.interrupted': '异常中断',
};

function splitList(raw) {
  return [...new Set(String(raw ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))];
}

function formatHookList({ hooks = [] } = {}) {
  if (!hooks.length) {
    return '尚未配置外部通知钩子。\n可用 "hbus hook add <id> --url <https://...>" 添加，或在 "hbus ui" 设置中可视化管理。';
  }
  const lines = [`外部通知钩子 (${hooks.length}):`];
  for (const h of hooks) {
    const state = h.enabled ? '已启用' : '已停用';
    const evs = (h.events ?? []).map((e) => EVENT_LABELS[e] || e).join(', ');
    const sig = h.hasSecret ? ` | 签名 ${h.secretHint}` : '';
    const ws = h.workspaces?.length ? ` | 工作区 ${h.workspaces.join(',')}` : '';
    lines.push(`  - ${h.id.padEnd(14)} ${h.name} [${state}] (${evs})${sig}${ws}`);
    lines.push(`    URL: ${h.url} (超时 ${h.timeoutMs}ms)`);
  }
  return lines.join('\n');
}

function formatHookShow(h) {
  const lines = [
    `=== 外部通知钩子: ${h.name} (${h.id}) ===`,
    `状态: ${h.enabled ? '已启用' : '已停用'}`,
    `URL: ${h.url}`,
    `订阅事件: ${(h.events ?? []).join(', ')}`,
    `签名密钥: ${h.hasSecret ? `已配置 (${h.secretHint})` : '未设置'}`,
    `限定工作区: ${h.workspaces?.length ? h.workspaces.join(', ') : '全部工作区'}`,
    `请求超时: ${h.timeoutMs}ms`,
  ];
  return lines.join('\n');
}

export function hookHelpText() {
  return `hbus hook — 管理任务完成/失败/中断外部 Webhook 通知

子命令:
  hbus hook list [--json]
      列出全部外部通知钩子（密钥仅显示尾号掩码）
  hbus hook show <id> [--json]
      查看单个通知钩子详情
  hbus hook add <id> --url <http(s)://...> [选项] [--json]
      新增或保存通知钩子
  hbus hook update <id> [选项] [--json]
      更新已有通知钩子（未传 --secret 时保留原签名密钥）
  hbus hook test <id> [--json]
      发送一条 hook.test 测试通知以验证端点连通性
  hbus hook remove <id> [--json]
      删除指定通知钩子

常用选项:
  --url <http(s)://...>        Webhook 接收地址（仅支持 http/https）
  --name <名称>                显示名称
  --events <a,b>               订阅事件（job.done, job.failed, job.interrupted；默认 job.done,job.failed）
  --secret <密钥>              可选 HMAC-SHA256 签名密钥（发往 X-Harness-Bus-Signature）
  --secret-stdin               从标准输入安全读入签名密钥
  --clear-secret               更新时清除已保存的签名密钥
  --workspaces <id1,id2>       仅对指定工作区触发（留空为全部工作区）
  --enable / --disable         启用或停用该钩子
  --timeout <毫秒>             单次推送超时（1000–15000ms，默认 5000）`;
}

async function resolveSecret(flags) {
  if (flags['secret-stdin']) {
    const raw = (await readStdinText()).trim();
    if (!raw) throw new Error('--secret-stdin 未读取到有效密钥');
    return raw;
  }
  return strVal(flags.secret);
}

export async function runHookCli({ cmd, rest, flags, io, print }) {
  if (cmd !== 'hook') return null;
  const sub = rest[0] || 'list';
  const fail = (msg) => {
    io.err(msg);
    return 2;
  };
  if (sub === 'help') {
    io.out(hookHelpText());
    return 0;
  }
  if (sub === 'list' || sub === 'ls') {
    const res = await withDaemon((c) => c.call('hook.list', { ...callerMeta() }));
    print(res, formatHookList(res));
    return 0;
  }
  if (sub === 'show' || sub === 'get') {
    const id = rest[1] || strVal(flags.id);
    if (!id) return fail('请指定要查看的钩子 id，例如: hbus hook show notify');
    const res = await withDaemon((c) => c.call('hook.list', { ...callerMeta() }));
    const found = (res.hooks ?? []).find((h) => h.id === String(id).trim().toLowerCase());
    if (!found) {
      io.err(`未找到钩子: "${id}"`);
      return 1;
    }
    print(found, formatHookShow(found));
    return 0;
  }
  if (sub === 'add' || sub === 'save' || sub === 'update' || sub === 'set' || sub === 'edit') {
    const id = rest[1] || strVal(flags.id);
    if (!id) return fail(`请指定钩子 id，例如: hbus hook ${sub} notify --url https://example.com/hook`);
    if (flags.enable && flags.disable) return fail('--enable 与 --disable 不能同时使用。');
    const isUpdate = sub === 'update' || sub === 'set' || sub === 'edit';
    const url = strVal(flags.url);
    if (!isUpdate && !url) return fail('新增通知钩子必须提供 --url <http(s)://...>');
    const secret = await resolveSecret(flags);
    const spec = { id: String(id), ...callerMeta() };
    if (strVal(flags.name)) spec.name = strVal(flags.name);
    if (url) spec.url = url;
    if (secret) spec.secret = secret;
    if (flags['clear-secret']) spec.clearSecret = true;
    if (strVal(flags.events)) spec.events = splitList(flags.events);
    if (flags.workspaces !== undefined) spec.workspaces = splitList(strVal(flags.workspaces));
    if (flags.enable) spec.enabled = true;
    if (flags.disable) spec.enabled = false;
    if (strVal(flags.timeout)) {
      const t = Number(strVal(flags.timeout));
      if (!Number.isFinite(t) || t <= 0) return fail(`无效超时时间: "${flags.timeout}"`);
      spec.timeoutMs = t;
    }
    const saved = await withDaemon((c) => c.call('hook.save', spec));
    print(saved, `已保存外部通知钩子: ${saved.name} (${saved.id}) -> ${saved.url}`);
    return 0;
  }
  if (sub === 'remove' || sub === 'rm') {
    const id = rest[1] || strVal(flags.id);
    if (!id) return fail('请指定要删除的钩子 id。');
    const res = await withDaemon((c) => c.call('hook.remove', { id: String(id), ...callerMeta() }));
    print(res, `已移除外部通知钩子: ${res.removed}`);
    return 0;
  }
  if (sub === 'test') {
    const id = rest[1] || strVal(flags.id);
    if (!id) return fail('请指定要测试的钩子 id，例如: hbus hook test notify');
    const res = await withDaemon((c) => c.call('hook.test', { id: String(id), ...callerMeta() }));
    print(res, res.ok ? `✓ ${res.name} (${res.id}) 连通正常 (${res.detail}, ${res.ms}ms)` : `✗ ${res.name} (${res.id}) 推送失败 (${res.detail}, ${res.ms}ms)`);
    return res.ok ? 0 : 1;
  }
  return fail(`未知 hook 子命令: ${sub}。运行 "hbus hook --help" 查看可用子命令。`);
}
