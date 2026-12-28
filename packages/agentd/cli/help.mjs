import { cliCapabilityGroups } from '@harness-bus/catalog';
import { providerHelpText } from './provider.mjs';
import { toolHelpText } from './tool.mjs';

const CLI_GROUPS = cliCapabilityGroups();
const STATUS_CLI_TEXT = CLI_GROUPS.statusCommandTypes.join('/');
const DEVICE_LOGIN_CLI_TEXT = CLI_GROUPS.deviceLoginTypes.join('/');

export function helpText() {
  return [
    'hbus (Harness Bus) — 本地原生 Harness 协作总线',
    '',
    '高频协作:',
    '  hbus list [-C|--cwd <dir>] [--json]             查看已安装/未安装原生工具、推荐角色与当前目录会话',
    '  hbus models [cli] [--refresh] [--model <id>]    查看原生工具支持的模型列表（含默认项）、推理强度与适配渠道',
    '  hbus run [选项] <任务>                          单路派活（支持 -C/--cwd --dir --thread --cli --role --topic --title --model --effort --provider --native --worktree|--no-worktree --base <ref> --stdin --file --async --reset --sync-wait|--wait <秒> --timeout <秒> --json）',
    '  hbus fanout --targets a,b [选项] <任务>         多路并行扇出并汇总对比（支持 -C/--cwd --dir --title --role --model --effort --provider --worktree|--no-worktree --base <ref> --spec-file --stdin --file --async --sync-wait|--wait <秒> --timeout <秒>）',
    '  hbus tail <jobId|topic> [-C <dir>] [--mode tools|summary|full] [--full]  查看运行进度与工具轨迹',
    '  hbus wait [jobId|topic...] [-C <dir>] [--timeout <秒>] [--stall-warn <秒>]  零延迟等待任一任务或主题完成/预警',
    '  hbus cancel <jobId|topic> [-C <dir>] [--remove] [--force] 取消运行中的任务，或加 --remove 一并移除所属会话（有未收编改动需 --force）',
    '',
    '会话管理（统一入口，运行 hbus thread --help 查看详情）:',
    '  hbus thread <show|update|reset|handoff|diff|absorb|discard|remove|isolation|probe|recover|transcript|queue> <topic|key> [选项]',
    '      查看详情、空闲改配、重置或无痕交接上下文、查隔离净改动/收编/放弃/移除会话/私有隔离配置、探活、解除熔断、查历史或管理排队',
    '',
    '初始化、渠道、角色与运维:',
    '  hbus init [--all] [--targets <a,b>] [--reset-custom] [--json]  一键体检本机工具、刷新官方技能与默认选型（保留个人 custom.md）',
    '  hbus upgrade [--check] [--tag|--to <ver>] [--reset-custom] [--force]  检查或一键升级到最新 npm 版本',
    '  hbus ps [--active] [--all] [--full] [--watch] [-C <dir>] [--json]  查看活跃任务与命名会话（--full 不截断长主题名）',
    '  hbus stats [-C <dir>] [--all] [--days <N>] [--limit <N>] [--json]  查看回执、耗时与 Token 汇总统计',
    '  hbus ui [--port <port>] [--no-open]             启动本地轻量仪表盘（左树全展开 + 渠道密钥配置）',
    '  hbus auth [cli...] [--json] [--strict]         探测各原生 CLI 可用/登录状态，或用 login/status/wait/cancel 交接设备码登录',
    '  hbus provider <list|show|discover|add|update|test|remove>  管理第三方渠道（hbus provider --help 查看详细用法）',
    '  hbus tool <list|show|add|test|remove>           管理自定义外部标准 ACP 工具（hbus tool --help 查看详细用法）',
    '  hbus role <list|show|add|save|remove>           查看或管理角色模板（支持从用户 .md 文件一键导入，hbus role --help 查看用法）',
    '  hbus doctor --fix --cli <cli> [--yes] [--json]  预览单个工具的私有修复，加 --yes 执行',
    '  hbus doctor [--probe [cli]] [--prune-worktrees] [--json]  体检本机工具、守护进程、孤儿工作树与技能状态',
    '  hbus logs [--lines <N>]                    查看守护进程日志（未启动时离线直读本地日志，不拉起进程）',
    '  hbus restart                               重启守护进程',
    '  hbus stop                                  停止守护进程',
    '  hbus uninstall [--force]                   清理已分发技能并停止守护进程（默认保留已修改的 custom.md）',
    '',
    '环境变量:',
    '  HBUS_CWD=<目录>   设置默认工作目录，避免在同一子项目下反复传 -C / --cwd',
    '  AGENTD_MAX_PROCESSES=<数量>        进程池最大常驻子进程上限（默认 12；高并发场景可调高）',
    '  AGENTD_NODE_MODULES=<目录[:目录]>  显式覆盖原生 CLI 的 node_modules 根（默认已自动从 PATH 推导；Windows 用 ; 分隔）',
    '  AGENTD_BIN_PATH=<目录[:目录]>      额外声明原生 CLI 可执行文件目录（默认已扫描 PATH）',
  ].join('\n');
}

const UPGRADE_HELP = `hbus upgrade — 检查或一键升级到最新 npm 版本

用法:
  hbus upgrade [--check] [--tag|--to <ver>] [--force] [--reset-custom] [--json]

说明:
  --check 只检查不安装；--tag / --to 指定目标版本。
  有会话正在运行或排队时默认暂停升级，--force 强制执行。
  升级后自动重启守护进程并重新分发技能；--reset-custom 会重置个人 custom.md。
  不接受位置参数。`;

const SUB_HELP = Object.assign(Object.create(null), {
  auth: `hbus auth — 探测原生 CLI 可用与登录状态，或交接设备码登录

用法:
  hbus auth [cli...] [--json] [--strict]
  hbus auth login <cli> [--region <r>] [--provider <p>] [--method <m>] [--timeout <秒>] [--json]
  hbus auth status [cli] [--json]
  hbus auth wait <cli> [--timeout <秒>] [--json]
  hbus auth cancel <cli> [--json]

说明:
  - 逐个 CLI 判断可用状态（先看能不能用，再谈登没登官方）：原生已登录或已绑定 hbus 第三方渠道均视为可用（渠道可用不催登官方）；
    原生探测优先问 CLI 自己（${STATUS_CLI_TEXT} 等零模型消耗状态命令），其次看凭证环境变量与真实凭证文件。
  - 派活用的是守护进程的环境，它在启动时继承；因此会额外提示“当前终端有、守护进程没有”的凭证变量。
  - hbus 不会替你登录，也不会在派活或体检时自动触发登录；支持无头登录交接的 CLI（${DEVICE_LOGIN_CLI_TEXT}）可显式运行
    "hbus auth login <cli>" 启动后台等待并获取官方授权链接、设备码或登录二维码，由你本人自行完成确认（仅留内存，绝不写盘或日志）。
  - --strict  有已安装的 CLI 既未原生登录也未绑定第三方渠道（未就绪）时以退出码 1 结束，便于脚本判断；状态「无法判断」同样按未就绪处理。`,

  thread: `hbus thread — 会话详情、改配、历史、队列与熔断恢复管理

子命令:
  hbus thread show <topic|key> [-C <dir>] [--json]        查看单个会话的完整配置与状态
  hbus thread update <topic|key> [-C <dir>] [选项] [--json]
      修改会话标题或空闲会话配置（仅改 --title 运行中也可直接生效；改底层配置需空闲态）：
      --title <文本> | --clear-title   设置或清空给人看的展示标题（不影响 topic 与上下文）
      --cli <cli>                      切换底层 CLI（会重置上下文）
      --provider <id> | --native | --clear-provider   切换第三方渠道，或切回自带登录
      --model <id> | --clear-model     设置或清空固定模型
      --effort <lvl> | --clear-effort  设置或清空推理强度
      --role <id> | --clear-role       设置或清空绑定角色
  hbus thread reset <topic|key> [-C <dir>] [--json]       不发任务直接清空会话上下文
  hbus thread handoff <topic|key> [-C <dir>] [--mode auto|summary|facts] [--reason <原因>] [--cli <cli>] [--model <id>] [--provider <id>|--native] [--effort <lvl>] [--timeout <秒>] [--json]
      Agent 内部无痕对话交接：原封不动保留隔离工作树与半成品改动，原地换全新干净上下文并暂存交接摘要（下次派活自动注入；支持故障/熔断态零消耗事实单兜底与顺手切换工具/模型）
  hbus thread diff <topic|key> [-C <dir>] [--full] [--json]   查看隔离房间相对起点快照的净改动
  hbus thread absorb <topic|key> [-C <dir>] [--json]      将隔离房间净改动无痕收编回主目录并拆房（冲突时交回主目录）
  hbus thread discard <topic|key> [-C <dir>] [--force] [--json]  放弃隔离房间改动并拆除房间
  hbus thread remove <topic|key|jobId> [-C <dir>] [--force] [--json]   移除会话（支持传 jobId，有未收编隔离改动需加 --force）
  hbus thread isolation [show|set|reset] [-C <dir>] [选项] [--json]
      查看或配置当前工作区私有隔离选项（存于本机数据目录，绝不写入代码仓库）：
      --symlink-dirs <a,b> | --clear-symlink-dirs  配置共享依赖快捷链接白名单（相对仓库根，如 node_modules；多目录可用引号包裹或重复传参）
      --setup <cmd> | --clear-setup                配置建房后私有初始化钩子
      --cleanup <cmd> | --clear-cleanup            配置拆房前私有清理钩子
      --hook-timeout <秒>                          钩子超时（5-600，默认 120）
      --cooldown-hours <小时>                      空闲空房间清理与冲突漂移提醒冷却期（默认 24，有未收编改动绝不自动删除）
      --ttl-days <天>                              超期提醒天数（默认 7，空房自动清理，未收编改动保留并提醒）
  hbus thread probe <topic|key> [-C <dir>] [--timeout <秒>] [--json]  在隔离临时实例上探活端到端连通性
  hbus thread recover <topic|key> [-C <dir>] [--json]     解除会话的不稳定熔断状态，恢复派活
  hbus thread transcript <topic|key> [-C <dir>] [--all] [--limit <N>] [--tail] [--after <seq>] [--json]
                                                          查看或导出会话持久化历史对话（默认返回前 50 条，加 --all 自动翻页导出全量）
  hbus thread queue [list] <topic|key> [-C <dir>] [--json]              查看当前运行及所有排队中任务
  hbus thread queue clear <topic|key> [-C <dir>] [--json]               清空该会话全部未开始排队任务
  hbus thread queue promote <topic|key> <jobId> [-C <dir>] [--json]     将指定排队任务置顶优先执行`,

  role: `hbus role — 角色模板管理（支持从用户编写的 .md 文件一键导入）

子命令:
  hbus role list [-C <dir>] [--json]                            列出全部内置、全局与当前目录角色
  hbus role show <id> [-C <dir>] [--json]                       查看单个角色详情与系统提示词
  hbus role add|save [id] (--file <角色.md> | --prompt <内容> | --stdin)
                          [--name <名称>] [--role <说明>] [--cautions <派活注意>] [--cli <cli>] [--model <m>] [--dir <d>] [--json]
      新增或更新用户级自定义角色：
      - 传入 --file <路径.md> 时，可省略 id（自动取文件名），并自动解析文档内 YAML frontmatter（name/role/cautions/cli/type/model/dir/isolate）与首行标题；设置 isolate: true 可为自定义写码角色自动开启 Git 隔离工作树；若需将已开启隔离的自定义角色改回直通，须在 frontmatter 显式写 isolate: false（仅删除该行会被局部更新保留原值；关闭内置写码角色隔离仍需显式传 --no-worktree）
      - cautions 仅在 hbus list / hbus role 中供主控派活参考，不会注入子代理提示词；省略时保留已有值，传 --cautions "" 可显式清空
      - 显式传入的 --name / --role / --cautions / --cli / --model / --dir 会覆盖 frontmatter 同名字段
  hbus role remove <id> [--json]                                删除用户级自定义角色`,

  list: `hbus list — 查看本机可用能力

用法:
  hbus list [-C|--cwd <dir>] [--json]

说明:
  列出已安装/未安装的原生工具、推荐角色、当前目录会话与已配置渠道（登录与渠道可用性请以 hbus auth 为准）。
  不接受位置参数；-C 指定工作目录（也可用环境变量 HBUS_CWD）。`,

  models: `hbus models — 查看原生工具支持的模型

用法:
  hbus models [--json]                              列出可查询模型的原生工具与已配置渠道
  hbus models <cli> [--refresh] [--json]            查看某一款的模型列表、默认项与推理强度
  hbus models <cli> --model <id> [--provider <id>]  同时查询该模型/渠道下的推理强度

说明:
  --refresh 强制刷新模型目录；最多接受 1 个位置参数（CLI 名称，也可用 --cli 指定）。`,

  run: `hbus run — 单路派活

用法:
  hbus run [选项] <任务>
  hbus run [选项] --stdin | --file <路径>

常用选项:
  -C, --cwd <dir>     工作目录（默认当前目录）
  --dir <dir>         任务限定目录
  --cli <cli>         指定原生工具（默认按角色与选型）
  --role <id>         绑定角色模板
  --topic <name>      命名会话（同一 topic 复用上下文）
  --title <text>      可选人类可读展示标题（仅用于展示，不影响 topic 寻址与上下文）
  --thread <key>      指定已有会话 key
  --model <id>        指定模型
  --effort <level>    推理强度
  --provider <id>     使用第三方渠道；--native / --clear-provider 切回自带登录
  --worktree          强制开启 Git 工作树隔离（写码角色 coder/debugger/tester 默认开启）
  --no-worktree       强制直通主目录（跳过自动隔离）
  --base <ref>        以指定 Git 提交/分支为干净起点开启隔离房间（默认拍主目录当前状态）
  --reset             派活前重置会话上下文
  --async             立即返回 jobId；--sync-wait|--wait <秒> 指定同步等待时长（0 等价 --async）
  --timeout <秒>      单次任务超时
  --json              输出 JSON

说明:
  位置参数整体作为任务提示词，不限个数；未知 flag 会被拒绝。`,

  fanout: `hbus fanout — 多路并行扇出并汇总对比

用法:
  hbus fanout --targets a,b [选项] <任务>
  hbus fanout --spec-file <json> [选项] [任务]

常用选项:
  --targets <a,b>     并行目标 CLI 列表
  --spec-file <json>  任务清单（JSON 数组，可为字符串或对象）
  -C, --cwd <dir>     工作目录
  --dir <dir>         任务限定目录
  --title <text>      统一设置展示标题（--spec-file 单项可单独覆盖 title）
  --role <id>         统一绑定角色模板
  --model <id>        统一指定模型
  --effort <level>    统一推理强度
  --provider <id>     统一使用第三方渠道；--native / --clear-provider 切回自带登录
  --worktree          强制为每路开启独立 Git 隔离工作树（写码角色默认每路独立隔离）
  --no-worktree       强制直通主目录
  --base <ref>        以指定 Git 提交/分支作为干净基线开启隔离
  --stdin | --file <路径>  从标准输入或文件读取任务
  --async             立即返回；--sync-wait|--wait <秒> 指定同步等待时长
  --timeout <秒>      单路任务超时
  --json              输出 JSON

说明:
  位置参数整体作为任务提示词，不限个数；--targets 与 --spec-file 二选一。`,

  tail: `hbus tail — 查看运行进度、回复预览与工具轨迹

用法:
  hbus tail <jobId|topic> [-C <dir>] [--mode tools|summary|full] [--full] [--json]

说明:
  最多接受 1 个位置参数；也可用 --job / --topic / --thread 指定目标。
  --mode 默认 summary（运行中会预览最近 1200 字回复片段，tools 模式显示已输出字数与工具轨迹），--full 等价 --mode full。`,

  wait: `hbus wait — 零延迟等待任务或会话完成与静默预警

用法:
  hbus wait [jobId|topic...] [-C <dir>] [--timeout <秒>] [--stall-warn <秒>] [--json]

说明:
  不传参数时等待当前所有运行中的任务；支持传多个 jobId，也支持直接传当前目录的会话主题名或 thread key。
  --timeout 默认 60 秒（长程任务可传更大值如 --timeout 300，超时绝不取消后台任务）；--stall-warn 默认 120 秒无进展即预警。`,

  cancel: `hbus cancel — 取消运行中的任务

用法:
  hbus cancel <jobId|topic> [-C <dir>] [--remove] [--force] [--json]

说明:
  最多接受 1 个位置参数；也可用 --topic / --thread 指定目标。
  --remove 一并移除所属会话；若会话仍有未收编隔离改动，需加 --force 强制丢弃。`,

  ps: `hbus ps — 查看活跃任务与命名会话

用法:
  hbus ps [--active] [--all] [--full] [--watch] [--interval <毫秒>] [-C <dir>] [--json]

说明:
  默认折叠已结束的临时会话，--active 仅显示运行或排队中的会话，--all 显示全部；--full 不截断长主题名、工作区与模型列；--watch 持续刷新（--interval 默认 1500，最小 500）。
  不接受位置参数。`,

  init: `hbus init — 一键体检本机工具并刷新官方技能

用法:
  hbus init [--all] [--targets <a,b>] [--reset-custom] [--json]

说明:
  体检 ${CLI_GROUPS.total} 款原生 CLI，并向本机已存在的客户端与共享技能目录分发技能。
  --reset-custom（或 --reset-routing）会重置个人 custom.md，默认保留。
  不接受位置参数。`,

  upgrade: UPGRADE_HELP,
  update: UPGRADE_HELP,

  ui: `hbus ui — 启动本地轻量仪表盘

用法:
  hbus ui [--port <port>] [--no-open]

说明:
  默认端口 8787（也可用环境变量 BACKEND_PORT）；--no-open 不自动打开浏览器。
  可在仪表盘里安全录入第三方渠道密钥。不接受位置参数。`,

  stats: `hbus stats — 查看回执、耗时与 Token 汇总统计

用法:
  hbus stats [-C <dir>] [--all] [--days <N>] [--limit <N>] [--json]

说明:
  汇总已落盘任务回执的总次数、成功率、平均/P50/P95 耗时、Token 用量以及按 CLI/模型的分布。
  -C / --cwd 限定单个工作区（--all 忽略 HBUS_CWD 统计全部工作区）；--days 限定最近天数；--limit / -n 控制最近回执条数。
  不接受位置参数。`,

  logs: `hbus logs — 查看守护进程日志

用法:
  hbus logs [--lines <N>] [--json]

说明:
  --lines 默认 80（也可用 -n <N>）。守护进程未启动时离线直读本地日志末尾，不拉起进程。
  不接受位置参数。`,

  restart: `hbus restart — 重启守护进程

用法:
  hbus restart

说明:
  顶层命令，不接受位置参数与额外 flag。`,

  stop: `hbus stop — 停止守护进程

用法:
  hbus stop [--json]

说明:
  顶层命令（不是 hbus doctor stop）；不接受位置参数。`,

  uninstall: `hbus uninstall — 卸载技能并停止守护进程

用法:
  hbus uninstall [--targets <a,b>] [--force] [--json]

说明:
  默认移除官方技能并停机，保留已修改的 custom.md 与 ~/.harness-bus 数据目录；--force 一并清除各端 custom.md。--targets 只卸载指定目标。
  如通过 npm 全局安装，另需执行 npm uninstall -g @leavewhite9088/harness-bus。不接受位置参数。`,

  version: `hbus version — 打印版本号

用法:
  hbus version
  hbus --version

说明:
  不接受位置参数。`,

  help: `hbus help — 查看帮助

用法:
  hbus help              全部命令
  hbus help <command>    指定命令的用法
  hbus <command> --help  同上

说明:
  最多接受 1 个位置参数；未知主题会提示并回落到全部命令。`,

  doctor: `hbus doctor — 本机体检与显式修复（默认只读，不派活）

用法:
  hbus doctor [--cli <cli>] [--json]    体检守护进程、Git 隔离支持、原生 CLI 探测、孤儿工作树与技能状态
  hbus doctor --probe [cli] [--json]    额外拉起适配器做零模型消耗的协议握手（可只测一个 CLI）
  hbus doctor --fix --cli <cli> [--yes] [--json]  只读预览单个工具的私有修复
  hbus doctor --prune-worktrees [--json]  安全清理异常宕机遗留的未登记孤儿隔离工作树（先解绑共享依赖链接，绝不误伤主仓）

说明:
  --fix 加 --yes 才会握手、按需安装 npm 包并验证切换。npm 可能执行安装脚本。独立二进制请按官方指引安装。
  doctor 不接受位置参数（--probe 除外，最多一个 CLI 名称）。
  生命周期命令是顶层命令：hbus logs / hbus restart / hbus stop / hbus uninstall。`,
});

export function subHelpText(sub) {
  if (sub === 'provider') return providerHelpText();
  if (sub === 'tool') return toolHelpText();
  return Object.hasOwn(SUB_HELP, sub) ? SUB_HELP[sub] : null;
}
