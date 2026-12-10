import { providerHelpText } from './provider.mjs';

export function helpText() {
  return [
    'hbus (Harness Bus) — 本地原生 Harness 协作总线',
    '',
    '高频协作:',
    '  hbus list [-C|--cwd <dir>] [--json]             查看已就绪/未安装原生工具、推荐角色与当前目录会话',
    '  hbus models [cli] [--refresh] [--model <id>]    查看原生工具支持的模型列表（含默认项）、推理强度与适配渠道',
    '  hbus run [选项] <任务>                          单路派活（支持 -C/--cwd --dir --thread --cli --role --topic --model --effort --provider --native --stdin --file --async --reset --sync-wait|--wait <秒> --timeout <秒> --json）',
    '  hbus fanout --targets a,b [选项] <任务>         多路并行扇出并汇总对比（支持 -C/--cwd --dir --role --model --effort --provider --spec-file --stdin --file --async --sync-wait|--wait <秒> --timeout <秒>）',
    '  hbus tail <jobId|topic> [-C <dir>] [--mode tools|summary|full] [--full]  查看运行进度与工具轨迹',
    '  hbus wait [jobId...] [--timeout <秒>] [--stall-warn <秒>]                零延迟等待任一任务完成或静默预警',
    '  hbus cancel <jobId|topic> [-C <dir>] [--remove] 取消运行中的任务，或加 --remove 一并移除所属会话',
    '',
    '会话管理（统一入口，运行 hbus thread --help 查看详情）:',
    '  hbus thread <show|update|reset|probe|recover|transcript|queue> <topic|key> [选项]',
    '      查看详情、空闲改配（含 --native 切回自带登录）、重置上下文、探活、解除熔断、查持久化历史或管理排队',
    '',
    '初始化、渠道、角色与运维:',
    '  hbus init [--all] [--targets <a,b>] [--reset-custom] [--json]  一键体检本机工具、刷新官方技能与默认选型（保留个人 custom.md）',
    '  hbus upgrade [--check] [--tag|--to <ver>] [--reset-custom] [--force]  检查或一键升级到最新 npm 版本',
    '  hbus ps [--all] [--watch] [-C <dir>] [--json]   查看活跃任务与命名会话（默认折叠已结束临时会话，加 --all 显示全部）',
    '  hbus ui [--port <port>] [--no-open]             启动本地轻量仪表盘（左树全展开 + 渠道密钥配置）',
    '  hbus auth [cli...] [--json] [--strict]         探测各原生 CLI 可用/登录状态，或用 login/status/wait/cancel 交接设备码登录',
    '  hbus provider <list|show|discover|add|update|test|remove>  管理第三方渠道（hbus provider --help 查看详细用法）',
    '  hbus role <list|show|add|save|remove>           查看或管理角色模板（支持从用户 .md 文件一键导入，hbus role --help 查看用法）',
    '  hbus doctor [--probe [cli]] [--json]       体检本机工具、守护进程与技能安装状态（--probe 拉起适配器做零消耗握手）',
    '  hbus logs [--lines <N>]                    查看守护进程日志（未启动时离线直读本地日志，不拉起进程）',
    '  hbus restart                               重启守护进程',
    '  hbus stop                                  停止守护进程',
    '  hbus uninstall [--force]                   清理已分发技能并停止守护进程（默认保留已修改的 custom.md）',
    '',
    '环境变量:',
    '  HBUS_CWD=<目录>   设置默认工作目录，避免在同一子项目下反复传 -C / --cwd',
  ].join('\n');
}

export function subHelpText(sub) {
  if (sub === 'provider') return providerHelpText();
  if (sub === 'auth') {
    return [
      'hbus auth — 探测原生 CLI 可用与登录状态，或交接设备码登录',
      '',
      '用法:',
      '  hbus auth [cli...] [--json] [--strict]',
      '  hbus auth login <cli> [--region <r>] [--provider <p>] [--method <m>] [--timeout <秒>] [--json]',
      '  hbus auth status [cli] [--json]',
      '  hbus auth wait <cli> [--timeout <秒>] [--json]',
      '  hbus auth cancel <cli> [--json]',
      '',
      '说明:',
      '  - 逐个 CLI 判断可用状态（先看能不能用，再谈登没登官方）：原生已登录或已绑定 hbus 第三方渠道均视为可用（渠道可用不催登官方）；',
      '    原生探测优先问 CLI 自己（claude/codex/stepcode/pi/opencode/kimi/grok 等零模型消耗状态命令），其次看凭证环境变量与真实凭证文件。',
      '  - 派活用的是守护进程的环境，它在启动时继承；因此会额外提示“当前终端有、守护进程没有”的凭证变量。',
      '  - hbus 不会替你登录，也不会在派活或体检时自动触发登录；支持设备码的 CLI（codex/grok/kimi/mcode/qoder/opencode）可显式运行',
      '    "hbus auth login <cli>" 启动后台等待并获取官方授权链接与一次性设备码，由你本人在任意浏览器自行完成确认（链接与设备码仅留内存，绝不写盘或日志）。',
      '  - --strict  有已安装的 CLI 既未原生登录也未绑定第三方渠道（未就绪）时以退出码 1 结束，便于脚本判断。',
    ].join('\n');
  }
  if (sub === 'thread') {
    return [
      'hbus thread — 会话详情、改配、历史、队列与熔断恢复管理',
      '',
      '子命令:',
      '  hbus thread show <topic|key> [-C <dir>] [--json]        查看单个会话的完整配置与状态',
      '  hbus thread update <topic|key> [-C <dir>] [选项] [--json]',
      '      修改空闲会话配置（忙碌或排队中拒绝修改，空闲修改自动停旧进程、下次重拉生效）：',
      '      --cli <cli>                      切换底层 CLI（会重置上下文）',
      '      --provider <id> | --native | --clear-provider   切换第三方渠道，或切回自带登录',
      '      --model <id> | --clear-model     设置或清空固定模型',
      '      --effort <lvl> | --clear-effort  设置或清空推理强度',
      '      --role <id> | --clear-role       设置或清空绑定角色',
      '  hbus thread reset <topic|key> [-C <dir>] [--json]       不发任务直接清空会话上下文',
      '  hbus thread probe <topic|key> [-C <dir>] [--timeout <秒>] [--json]  原地探活并刷新模型列表',
      '  hbus thread recover <topic|key> [-C <dir>] [--json]     解除会话的不稳定熔断状态，恢复派活',
      '  hbus thread transcript <topic|key> [-C <dir>] [--limit <N>] [--tail] [--after <seq>] [--json]',
      '                                                          查看会话持久化完整历史对话',
      '  hbus thread queue [list] <topic|key> [-C <dir>] [--json]              查看当前运行及所有排队中任务',
      '  hbus thread queue clear <topic|key> [-C <dir>] [--json]               清空该会话全部未开始排队任务',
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
  if (sub === 'list') {
    return [
      'hbus list — 查看本机可用能力',
      '',
      '用法:',
      '  hbus list [-C|--cwd <dir>] [--json]',
      '',
      '说明:',
      '  列出已就绪/未安装的原生工具、推荐角色、当前目录会话与已配置渠道。',
      '  不接受位置参数；-C 指定工作目录（也可用环境变量 HBUS_CWD）。',
    ].join('\n');
  }
  if (sub === 'models') {
    return [
      'hbus models — 查看原生工具支持的模型',
      '',
      '用法:',
      '  hbus models [--json]                              列出可查询模型的原生工具与已配置渠道',
      '  hbus models <cli> [--refresh] [--json]            查看某一款的模型列表、默认项与推理强度',
      '  hbus models <cli> --model <id> [--provider <id>]  同时查询该模型/渠道下的推理强度',
      '',
      '说明:',
      '  --refresh 强制刷新模型目录；最多接受 1 个位置参数（CLI 名称，也可用 --cli 指定）。',
    ].join('\n');
  }
  if (sub === 'run') {
    return [
      'hbus run — 单路派活',
      '',
      '用法:',
      '  hbus run [选项] <任务>',
      '  hbus run [选项] --stdin | --file <路径>',
      '',
      '常用选项:',
      '  -C, --cwd <dir>     工作目录（默认当前目录）',
      '  --dir <dir>         任务限定目录',
      '  --cli <cli>         指定原生工具（默认按角色与选型）',
      '  --role <id>         绑定角色模板',
      '  --topic <name>      命名会话（同一 topic 复用上下文）',
      '  --thread <key>      指定已有会话 key',
      '  --model <id>        指定模型',
      '  --effort <level>    推理强度',
      '  --provider <id>     使用第三方渠道；--native / --clear-provider 切回自带登录',
      '  --reset             派活前重置会话上下文',
      '  --async             立即返回 jobId；--sync-wait|--wait <秒> 指定同步等待时长（0 等价 --async）',
      '  --timeout <秒>      单次任务超时',
      '  --json              输出 JSON',
      '',
      '说明:',
      '  位置参数整体作为任务提示词，不限个数；未知 flag 会被拒绝。',
    ].join('\n');
  }
  if (sub === 'fanout') {
    return [
      'hbus fanout — 多路并行扇出并汇总对比',
      '',
      '用法:',
      '  hbus fanout --targets a,b [选项] <任务>',
      '  hbus fanout --spec-file <json> [选项] [任务]',
      '',
      '常用选项:',
      '  --targets <a,b>     并行目标 CLI 列表',
      '  --spec-file <json>  任务清单（JSON 数组，可为字符串或对象）',
      '  -C, --cwd <dir>     工作目录',
      '  --dir <dir>         任务限定目录',
      '  --role <id>         统一绑定角色模板',
      '  --model <id>        统一指定模型',
      '  --effort <level>    统一推理强度',
      '  --provider <id>     统一使用第三方渠道；--native / --clear-provider 切回自带登录',
      '  --stdin | --file <路径>  从标准输入或文件读取任务',
      '  --async             立即返回；--sync-wait|--wait <秒> 指定同步等待时长',
      '  --timeout <秒>      单路任务超时',
      '  --json              输出 JSON',
      '',
      '说明:',
      '  位置参数整体作为任务提示词，不限个数；--targets 与 --spec-file 二选一。',
    ].join('\n');
  }
  if (sub === 'tail') {
    return [
      'hbus tail — 查看运行进度与工具轨迹',
      '',
      '用法:',
      '  hbus tail <jobId|topic> [-C <dir>] [--mode tools|summary|full] [--full] [--json]',
      '',
      '说明:',
      '  最多接受 1 个位置参数；也可用 --job / --topic / --thread 指定目标。',
      '  --mode 默认 summary，--full 等价 --mode full。',
    ].join('\n');
  }
  if (sub === 'wait') {
    return [
      'hbus wait — 零延迟等待任务完成或静默预警',
      '',
      '用法:',
      '  hbus wait [jobId...] [--timeout <秒>] [--stall-warn <秒>] [--json]',
      '',
      '说明:',
      '  不传 jobId 时等待当前所有运行中的任务；可传多个 jobId。',
      '  --timeout 默认 60 秒；--stall-warn 默认 120 秒无进展即预警。',
    ].join('\n');
  }
  if (sub === 'cancel') {
    return [
      'hbus cancel — 取消运行中的任务',
      '',
      '用法:',
      '  hbus cancel <jobId|topic> [-C <dir>] [--remove] [--json]',
      '',
      '说明:',
      '  最多接受 1 个位置参数；也可用 --topic / --thread 指定目标。',
      '  --remove 一并移除所属会话。',
    ].join('\n');
  }
  if (sub === 'ps') {
    return [
      'hbus ps — 查看活跃任务与命名会话',
      '',
      '用法:',
      '  hbus ps [--all] [--watch] [--interval <毫秒>] [-C <dir>] [--json]',
      '',
      '说明:',
      '  默认折叠已结束的临时会话，--all 显示全部；--watch 持续刷新（--interval 默认 1500，最小 500）。',
      '  不接受位置参数。',
    ].join('\n');
  }
  if (sub === 'init') {
    return [
      'hbus init — 一键体检本机工具并刷新官方技能',
      '',
      '用法:',
      '  hbus init [--all] [--targets <a,b>] [--reset-custom] [--json]',
      '',
      '说明:',
      '  体检 11 款原生 CLI，并向本机已存在的客户端与共享技能目录分发技能。',
      '  --reset-custom（或 --reset-routing）会重置个人 custom.md，默认保留。',
      '  不接受位置参数。',
    ].join('\n');
  }
  if (sub === 'upgrade' || sub === 'update') {
    return [
      'hbus upgrade — 检查或一键升级到最新 npm 版本',
      '',
      '用法:',
      '  hbus upgrade [--check] [--tag|--to <ver>] [--force] [--reset-custom] [--json]',
      '',
      '说明:',
      '  --check 只检查不安装；--tag / --to 指定目标版本。',
      '  有会话正在运行或排队时默认暂停升级，--force 强制执行。',
      '  升级后自动重启守护进程并重新分发技能；--reset-custom 会重置个人 custom.md。',
      '  不接受位置参数。',
    ].join('\n');
  }
  if (sub === 'ui') {
    return [
      'hbus ui — 启动本地轻量仪表盘',
      '',
      '用法:',
      '  hbus ui [--port <port>] [--no-open]',
      '',
      '说明:',
      '  默认端口 8787（也可用环境变量 BACKEND_PORT）；--no-open 不自动打开浏览器。',
      '  可在仪表盘里安全录入第三方渠道密钥。不接受位置参数。',
    ].join('\n');
  }
  if (sub === 'logs') {
    return [
      'hbus logs — 查看守护进程日志',
      '',
      '用法:',
      '  hbus logs [--lines <N>] [--json]',
      '',
      '说明:',
      '  --lines 默认 80（也可用 -n <N>）。守护进程未启动时离线直读本地日志末尾，不拉起进程。',
      '  不接受位置参数。',
    ].join('\n');
  }
  if (sub === 'restart') {
    return [
      'hbus restart — 重启守护进程',
      '',
      '用法:',
      '  hbus restart',
      '',
      '说明:',
      '  顶层命令，不接受位置参数与额外 flag。',
    ].join('\n');
  }
  if (sub === 'stop') {
    return [
      'hbus stop — 停止守护进程',
      '',
      '用法:',
      '  hbus stop [--json]',
      '',
      '说明:',
      '  顶层命令（不是 hbus doctor stop）；不接受位置参数。',
    ].join('\n');
  }
  if (sub === 'uninstall') {
    return [
      'hbus uninstall — 卸载技能并停止守护进程',
      '',
      '用法:',
      '  hbus uninstall [--targets <a,b>] [--force] [--json]',
      '',
      '说明:',
      '  默认保留已修改的 custom.md；--force 一并清除。--targets 只卸载指定目标。',
      '  不接受位置参数。',
    ].join('\n');
  }
  if (sub === 'version') {
    return [
      'hbus version — 打印版本号',
      '',
      '用法:',
      '  hbus version',
      '  hbus --version',
      '',
      '说明:',
      '  不接受位置参数。',
    ].join('\n');
  }
  if (sub === 'help') {
    return [
      'hbus help — 查看帮助',
      '',
      '用法:',
      '  hbus help              全部命令',
      '  hbus help <command>    指定命令的用法',
      '  hbus <command> --help  同上',
      '',
      '说明:',
      '  最多接受 1 个位置参数；未知主题会提示并回落到全部命令。',
    ].join('\n');
  }
  if (sub === 'doctor') {
    return [
      'hbus doctor — 本机体检（只读，不派活）',
      '',
      '用法:',
      '  hbus doctor [--json]                体检守护进程状态、原生 CLI 探测与技能安装状态',
      '  hbus doctor --probe [cli] [--json]  额外拉起适配器做零模型消耗的协议握手（可只测一个 CLI）',
      '',
      '说明:',
      '  doctor 不接受位置参数（--probe 除外，最多一个 CLI 名称）。',
      '  生命周期命令是顶层命令：hbus logs / hbus restart / hbus stop / hbus uninstall。',
    ].join('\n');
  }
  return null;
}
