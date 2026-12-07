import { providerHelpText } from './provider.mjs';

export function helpText() {
  return [
    'hbus (Harness Bus) — 本地原生 Harness 协作总线',
    '',
    '高频协作:',
    '  hbus list [-C|--cwd <dir>] [--json]             查看已就绪/未安装原生工具、推荐角色与当前目录工作线',
    '  hbus models [cli] [--refresh] [--model <id>]    查看原生工具支持的模型列表（含默认项）、推理强度与适配渠道',
    '  hbus run [选项] <任务>                          单路派活（支持 -C/--cwd --dir --thread --cli --role --topic --model --effort --provider --native --stdin --file --async --reset --sync-wait|--wait <秒> --timeout <秒> --json）',
    '  hbus fanout --targets a,b [选项] <任务>         多路并行扇出并汇总对比（支持 -C/--cwd --dir --role --model --effort --provider --spec-file --stdin --file --async --sync-wait|--wait <秒> --timeout <秒>）',
    '  hbus tail <jobId|topic> [-C <dir>] [--mode tools|summary|full] [--full]  查看运行进度与工具轨迹',
    '  hbus wait [jobId...] [--timeout <秒>] [--stall-warn <秒>]                零延迟等待任一任务完成或静默预警',
    '  hbus cancel <jobId|topic> [-C <dir>] [--remove] 取消运行中的任务，或加 --remove 一并移除所属工作线',
    '',
    '工作线管理（统一入口，运行 hbus thread --help 查看详情）:',
    '  hbus thread <show|update|reset|probe|recover|transcript|queue> <topic|key> [选项]',
    '      查看详情、空闲改配（含 --native 切回自带登录）、重置上下文、探活、解除熔断、查持久化历史或管理排队',
    '',
    '初始化、渠道、角色与运维:',
    '  hbus init [--all] [--targets <a,b>] [--reset-custom] [--json]  一键体检本机工具、刷新官方技能与默认选型（保留个人 custom.md）',
    '  hbus upgrade [--check] [--tag|--to <ver>] [--reset-custom] [--force]  检查或一键升级到最新 npm 版本',
    '  hbus ps [--all] [--watch] [-C <dir>] [--json]   查看活跃任务与命名工作线（默认折叠已结束临时线，加 --all 显示全部）',
    '  hbus ui [--port <port>] [--no-open]             启动本地轻量仪表盘（左树全展开 + 渠道密钥配置）',
    '  hbus provider <list|show|discover|add|update|test|remove>  管理第三方渠道（hbus provider --help 查看详细用法）',
    '  hbus role <list|show|add|save|remove>           查看或管理角色模板（支持从用户 .md 文件一键导入，hbus role --help 查看用法）',
    '  hbus doctor [--probe [cli]] | logs [--lines <N>] | restart | stop | uninstall [--force]',
    '',
    '环境变量:',
    '  HBUS_CWD=<目录>   设置默认工作目录，避免在同一子项目下反复传 -C / --cwd',
  ].join('\n');
}

export function subHelpText(sub) {
  if (sub === 'provider') return providerHelpText();
  if (sub === 'thread') {
    return [
      'hbus thread — 工作线详情、改配、历史、队列与熔断恢复管理',
      '',
      '子命令:',
      '  hbus thread show <topic|key> [-C <dir>] [--json]        查看单条工作线的完整配置与状态',
      '  hbus thread update <topic|key> [-C <dir>] [选项] [--json]',
      '      修改空闲工作线配置（忙碌或排队中拒绝修改，空闲修改自动停旧进程、下次重拉生效）：',
      '      --cli <cli>                      切换底层 CLI（会重置会话）',
      '      --provider <id> | --native | --clear-provider   切换第三方渠道，或切回自带登录',
      '      --model <id> | --clear-model     设置或清空固定模型',
      '      --effort <lvl> | --clear-effort  设置或清空推理强度',
      '      --role <id> | --clear-role       设置或清空绑定角色',
      '  hbus thread reset <topic|key> [-C <dir>] [--json]       不发任务直接清空会话上下文',
      '  hbus thread probe <topic|key> [-C <dir>] [--timeout <秒>] [--json]  原地探活并刷新模型列表',
      '  hbus thread recover <topic|key> [-C <dir>] [--json]     解除工作线的不稳定熔断状态，恢复派活',
      '  hbus thread transcript <topic|key> [-C <dir>] [--limit <N>] [--tail] [--after <seq>] [--json]',
      '                                                          查看工作线持久化完整历史对话',
      '  hbus thread queue [list] <topic|key> [-C <dir>] [--json]              查看当前运行及所有排队中任务',
      '  hbus thread queue clear <topic|key> [-C <dir>] [--json]               清空该工作线全部未开始排队任务',
      '  hbus thread queue promote <topic|key> <jobId> [-C <dir>] [--json]     将指定排队任务置顶优先执行',
    ].join('\n');
  }
  if (sub === 'role') {
    return [
      'hbus role — 角色模板管理（支持从用户编写的 .md 文件一键导入）',
      '',
      '子命令:',
      '  hbus role list [-C <dir>] [--json]                            列出全部内置、全局与当前目录角色',
      '  hbus role show <id> [-C <dir>] [--json]                       查看单个角色详情与系统提示词',
      '  hbus role add|save [id] (--file <角色.md> | --prompt <内容> | --stdin)',
      '                          [--name <名称>] [--role <说明>] [--cli <cli>] [--model <m>] [--dir <d>] [--json]',
      '      新增或更新用户级自定义角色：',
      '      - 传入 --file <路径.md> 时，可省略 id（自动取文件名），并自动解析文档内 YAML frontmatter（name/role/cli/type/model/dir）与首行标题',
      '      - 显式传入的 --name / --role / --cli / --model / --dir 会覆盖 frontmatter 同名字段',
      '  hbus role remove <id> [--json]                                删除用户级自定义角色',
    ].join('\n');
  }
  return null;
}
