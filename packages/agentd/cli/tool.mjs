import { callerMeta, findDisallowedSubFlags, parseNumberFlag, strVal, withDaemon } from './common.mjs';

const TOOL_WRITE_FLAGS = new Set([
  'id',
  'name',
  'desc',
  'cmd',
  'arg',
  'env',
  'clear-env',
  'permission',
  'worktree',
  'no-worktree',
  'test',
  'timeout',
]);

const TOOL_SUB_FLAGS = {
  help: new Set(),
  list: new Set(),
  ls: new Set(),
  show: new Set(['id']),
  get: new Set(['id']),
  remove: new Set(['id']),
  rm: new Set(['id']),
  test: new Set(['id', 'timeout']),
  add: TOOL_WRITE_FLAGS,
  save: TOOL_WRITE_FLAGS,
};

export function toolHelpText() {
  return `hbus tool — 管理自定义外部标准 ACP 工具（存于 ~/.harness-bus/global/tools.json）

子命令:
  hbus tool list [--json]                        列出已配置的自定义外部 ACP 工具
  hbus tool show <id> [--json]                   查看单个自定义工具详情（敏感环境变量自动脱敏）
  hbus tool add|save <id> --cmd <可执行文件> [选项] [-- <启动参数...>] [--json]
      新增或更新自定义外部标准 ACP 工具（不污染官方 14 款内置清单，仅显式 --cli <id> 调用）：
      --cmd <命令|路径>              启动命令或可执行文件路径（不经 shell 拼接）
      --arg <参数>                   单个启动参数（可重复传入，如 --arg bridge.mjs --arg=--readonly；也可放 -- 之后）
      --env <KEY=VALUE>              子进程环境变量（可重复传入；省略保留原值，--clear-env 清空）
      --name <名称>                  展示名称（默认与 id 相同）
      --desc <说明>                  简短用途说明
      --permission <auto|reject>     工具权限策略：auto 默认自动放行；reject 拒绝工具权限请求（适配只读桥接）
      --no-worktree | --worktree     默认跳过/沿用 Git 自动工作树隔离（只读科研或查询工具建议 --no-worktree）
      --test [--timeout <秒>]        保存后立即做一次标准 ACP 握手测试（零模型消耗）
  hbus tool test <id> [--timeout <秒>] [--json]  在隔离目录执行标准 ACP 握手测试（验证启动、协议与模型清单）
  hbus tool remove|rm <id> [--json]              移除指定自定义工具`;
}

function listFlagValues(raw) {
  if (raw === undefined || raw === null || raw === false) return [];
  return Array.isArray(raw) ? raw.map((x) => String(x)) : [String(raw)];
}

function parseEnvFlags(rawList) {
  const out = {};
  for (const item of rawList) {
    const eq = item.indexOf('=');
    if (eq <= 0) {
      throw new Error(`--env 格式无效: "${item}"（应为 KEY=VALUE）`);
    }
    const key = item.slice(0, eq).trim();
    const val = item.slice(eq + 1);
    if (!key) throw new Error(`--env 缺少变量名: "${item}"`);
    out[key] = val;
  }
  return out;
}

function formatToolSummaryLine(t) {
  const status = t.installed ? '就绪' : '命令未找到';
  const tags = [
    t.permission === 'reject' ? '只读拒权' : '自动放行',
    t.worktree === false ? '直通不拆房' : '',
  ].filter(Boolean);
  const cmdDisplay = [t.command, ...(t.args ?? [])].join(' ');
  return `  - ${t.id} (${t.name}) [${status}${tags.length ? ` | ${tags.join(' / ')}` : ''}] -> ${cmdDisplay}${t.description ? ` — ${t.description}` : ''}`;
}

function formatToolList(tools = []) {
  if (!tools.length) {
    return '暂无自定义外部 ACP 工具。运行 "hbus tool add <id> --cmd <可执行文件>" 或查看 "hbus tool --help"。';
  }
  return [`自定义外部 ACP 工具 (${tools.length}):`, ...tools.map(formatToolSummaryLine)].join('\n');
}

function formatToolShow(t) {
  const envEntries = Object.entries(t.env ?? {});
  return [
    `=== 自定义外部工具: ${t.id} ===`,
    `名称: ${t.name}`,
    ...(t.description ? [`说明: ${t.description}`] : []),
    `状态: ${t.installed ? `就绪 (${t.resolvedCommand})` : `命令未找到 (${t.command})`}`,
    `命令: ${t.command}`,
    `参数: ${t.args?.length ? JSON.stringify(t.args) : '(无)'}`,
    `权限策略: ${t.permission === 'reject' ? 'reject（拒绝工具权限请求）' : 'auto（自动放行）'}`,
    `工作树隔离: ${t.worktree === false ? '默认跳过（直通）' : '沿用角色与全局规则'}`,
    `环境变量: ${envEntries.length ? envEntries.map(([k, v]) => `${k}=${v}`).join(', ') : '(无)'}`,
  ].join('\n');
}

function formatToolTest(res) {
  if (!res?.ok) {
    return [
      `✗ 自定义工具 "${res?.id ?? ''}" ACP 握手失败（${res?.ms ?? 0}ms）`,
      `错误: ${res?.error ?? '未知错误'}`,
    ].join('\n');
  }
  const agentName = res.agentInfo?.name
    ? `${res.agentInfo.name}${res.agentInfo.version ? ` ${res.agentInfo.version}` : ''}`
    : '(未声明)';
  const models = Array.isArray(res.models) ? res.models : [];
  return [
    `✓ 自定义工具 "${res.id}" ACP 握手通过（${res.ms}ms）`,
    `命令: ${res.resolvedCommand || res.command}`,
    `代理标识: ${agentName}`,
    `权限策略: ${res.permission === 'reject' ? 'reject' : 'auto'} | 工作树隔离: ${res.worktree === false ? '默认跳过' : '默认沿用'}`,
    `暴露模型 (${models.length}): ${models.length ? models.map((m) => m.value).join(', ') : '(由外部工具自行决定)'}`,
  ].join('\n');
}

export async function runToolCli({ cmd, rest, afterDash = [], flags, io, print }) {
  if (cmd !== 'tool') return null;

  const sub = rest[0] || 'list';
  if (sub === 'help') {
    io.out(toolHelpText());
    return 0;
  }

  const allowedSub = TOOL_SUB_FLAGS[sub];
  if (!allowedSub) {
    io.err(`未知 tool 子命令: "${sub}"。运行 "hbus tool --help" 查看用法。`);
    return 2;
  }
  const disallowed = findDisallowedSubFlags(flags, allowedSub);
  if (disallowed.length) {
    io.err(`命令 "hbus tool ${sub}" 不支持参数: ${disallowed.map((k) => `--${k}`).join(', ')}。运行 "hbus tool --help" 查看用法。`);
    return 2;
  }

  if (sub === 'list' || sub === 'ls') {
    const data = await withDaemon((c) => c.call('tool.list', { ...callerMeta() }));
    print(data, formatToolList(data.tools ?? []));
    return 0;
  }

  if (sub === 'show' || sub === 'get') {
    const id = strVal(flags.id) || rest[1];
    if (!id) {
      io.err('缺少自定义工具标识。用法: hbus tool show <id>');
      return 2;
    }
    const data = await withDaemon((c) => c.call('tool.list', { ...callerMeta() }));
    const found = (data.tools ?? []).find((t) => t.id === id.toLowerCase());
    if (!found) {
      io.err(`未找到自定义工具 "${id}"`);
      return 1;
    }
    print(found, formatToolShow(found));
    return 0;
  }

  if (sub === 'remove' || sub === 'rm') {
    const id = strVal(flags.id) || rest[1];
    if (!id) {
      io.err('缺少自定义工具标识。用法: hbus tool remove <id>');
      return 2;
    }
    const data = await withDaemon((c) => c.call('tool.remove', { id, ...callerMeta() }));
    print(data, `已移除自定义外部工具: ${data.id}`);
    return 0;
  }

  if (sub === 'test') {
    const id = strVal(flags.id) || rest[1];
    if (!id) {
      io.err('缺少自定义工具标识。用法: hbus tool test <id> [--timeout <秒>]');
      return 2;
    }
    const timeout = parseNumberFlag(flags.timeout, '--timeout');
    if (!timeout.ok) {
      io.err(timeout.error);
      return 2;
    }
    const timeoutMs = timeout.value !== undefined ? timeout.value * 1000 : undefined;
    const res = await withDaemon((c) => c.call('tool.test', { id, ...(timeoutMs ? { timeoutMs } : {}), ...callerMeta() }));
    print(res, formatToolTest(res));
    return res.ok ? 0 : 1;
  }

  if (sub === 'add' || sub === 'save') {
    const id = strVal(flags.id) || rest[1];
    if (!id) {
      io.err('缺少自定义工具标识。用法: hbus tool add <id> --cmd <可执行文件> [--arg <参数>]... [--env K=V]...');
      return 2;
    }
    if (flags.worktree && flags['no-worktree']) {
      io.err('参数冲突：不能同时指定 --worktree 与 --no-worktree。');
      return 2;
    }
    if (flags['clear-env'] && flags.env !== undefined) {
      io.err('参数冲突：不能同时指定 --clear-env 与 --env。');
      return 2;
    }
    const timeout = parseNumberFlag(flags.timeout, '--timeout');
    if (!timeout.ok) {
      io.err(timeout.error);
      return 2;
    }

    const command = strVal(flags.cmd);
    const hasArgs = flags.arg !== undefined || afterDash.length > 0;
    const args = [...listFlagValues(flags.arg), ...afterDash];
    let env;
    if (flags['clear-env']) {
      env = {};
    } else if (flags.env !== undefined) {
      try {
        env = parseEnvFlags(listFlagValues(flags.env));
      } catch (err) {
        io.err(err.message);
        return 2;
      }
    }

    const spec = {
      id,
      ...(command ? { command } : {}),
      ...(hasArgs ? { args } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(flags.name !== undefined ? { name: strVal(flags.name) } : {}),
      ...(flags.desc !== undefined ? { description: strVal(flags.desc) } : {}),
      ...(flags.permission !== undefined ? { permission: strVal(flags.permission) } : {}),
      ...(flags['no-worktree'] ? { worktree: false } : flags.worktree ? { worktree: true } : {}),
    };

    const saved = await withDaemon((c) => c.call('tool.save', { ...spec, ...callerMeta() }));
    if (flags.test) {
      const timeoutMs = timeout.value !== undefined ? timeout.value * 1000 : undefined;
      const tested = await withDaemon((c) => c.call('tool.test', { id: saved.tool.id, ...(timeoutMs ? { timeoutMs } : {}), ...callerMeta() }));
      const combined = { tool: saved.tool, test: tested };
      print(combined, [formatToolShow(saved.tool), '', formatToolTest(tested)].join('\n'));
      return tested.ok ? 0 : 1;
    }
    print(saved, formatToolShow(saved.tool));
    return 0;
  }

  return 2;
}
