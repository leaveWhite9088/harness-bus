---
name: harness-bus
description: 通过统一命令行 hbus 调度本机多款原生 AI 编程 Harness（Claude Code、Codex、DeepSeek、Antigravity、Kimi Code、MiniMax Code、Grok Build、Step Code、Qoder、Doubao、CodeBuddy、ZCode、OpenCode、Pi）协同作业、并行评审、科研论证复核、跨视角调研与持续跟进子代理会话。用户要求跨工具派活、交叉评审、科研复核、查子代理状态或管理本地协作总线时加载本技能。
---

# Harness Bus（`hbus`）协作指南

通过本机常驻协议总线调用其他原生 Harness，保留各家原装实力、自动避坑自愈、省主对话上下文。

> **主控自检提醒** 开展关键论证、方案拍板或异构复核前，请按当前实际运行的模型查阅 `references/routing.md` 第三、四节校准判断，把已经核实的事实和尚未验证的推断分开说明。

## 一、何时派活与按需参考手册

- **不要杀鸡用牛刀**：简单单文件问答、微调改字由主控直接完成；遇到**异构交叉评审、科研论证复核、卡壳排障、重要架构权衡、多方向并行探索**或用户口头要求换模型查因、找另一个 AI 独立验收时（即使未点名 `hbus`），再启动 `hbus`。
- **开工与拍板前按需校准**：遇到科研论证、方案拍板、关键验收、异构复核或长程任务交接时，先按需查阅 `references/routing.md` 第三、四节。
- **按需查阅同目录参考文档**（平时无需全读，按场景取用）：
  - 用户个人偏好覆盖（可选）：本适配包随包附带 `references/routing.md` 与 `references/playbooks.md`，不预置空白模板；若本机已运行 `hbus init`，用户技能目录中自行维护的 `references/custom.md` 仍享有最高优先级。
  - `references/routing.md`：官方默认选型、原厂底座对照表，以及各模型协作特点、主控自检对照表与避免互相带偏的做法（随版本升级自动刷新）。
  - `references/playbooks.md`：任务书写法、五套实战编排流程（含科研复核与 `--spec-file` 示例）、第三方渠道代配、异步跟进与常见排障（随版本升级自动刷新）。

## 二、高频协作命令

1. **查看已安装工具、模型与会话**
   ```bash
   hbus list [-C <目录>]                          # 已安装/未安装 CLI、角色与该目录会话
   hbus models <cli> [--refresh] [--model <id>]   # 探测某工具实际可用模型（含 [默认] 标记）、推理强度与适配渠道
   ```
   - 派活前先核对 `hbus list` 中的**已安装工具**（登录与渠道可用性以 `hbus auth` 或已配置渠道为准），不向未安装工具盲目派活（新装的 CLI 会自动识别，无需重启总线）。
2. **单路派活（支持命名会话续聊）**
   ```bash
   hbus run [-C <目录>] --cli codex --role coder --topic auth --title "实现鉴权校验" [--model <id>] [--effort high] [--provider <id>|--native] [--sync-wait <秒>] [--timeout <秒>] "实现鉴权校验并跑通单测"
   ```
   - **长任务书首选 `--stdin <<'EOF'`**：多行提示词、含代码块或特殊引号时直接走标准输入，不必先建临时文件再传 `--file`（已有现成文件时再传 `--file <路径>`）。
   - **人话标题与机器标识分离**：派活（无论命名会话还是临时会话，含 `fanout`）顺手带简短中文 `--title "<10字左右目标>"` 供用户在仪表盘一眼看懂，与机器寻址的 `--topic` 彻底分离，绝不影响上下文复用；`--topic` 仍只用于同模块多轮续聊。
   - **会话分工、压缩与无痕交接**：仅同模块多轮开发/返工、分阶段长任务或需续聊复用上下文时传固定 `--topic <简短语义名>`（禁止顺手拼日期/时间戳造一次性唯一名；每目录滚动保留 **15 个**命名会话）；一次性问答核查、独立只读审查/盲审、单轮对比、批量跑分或模型快评务必省略 `--topic` 走临时会话（避免挤占名额并刷屏侧栏，结束后在 `hbus ps` 与仪表盘默认折叠回收，判定对照见 `references/playbooks.md`）。上下文占用偏高（如超过 75%）且阶段收口时可先发 `/compact` 压缩（DeepSeek Harness 靠内置自动压缩，不发 `/compact`）；若**压缩后上下文仍高、思路跑偏、发生熔断或需中途换工具/模型继续同一件事**，直接执行 `hbus thread handoff <topic>`（内部无人无痕交接：原封不动保留隔离工作树与半成品改动、自动总结或故障态零消耗拼事实单并随下一轮自动注入新上下文，不打扰用户）；仅换全新无关任务时，空闲后用 `hbus thread reset <topic>` 或 `--reset` 清空重来。
   - **自然语言定根与省参技巧**：当用户口头指定某个子目录作为本次项目根目录时，统一使用短参数 `-C <该目录>`（等价 `--cwd`），或提前设置环境变量 `HBUS_CWD=<该目录>` 避免每条命令重复传长路径；只传 `jobId` 的 `wait` / `tail` / `cancel` 无需传目录参数。
   - **同步等待上限 vs 后台静默超时**：`hbus run` 默认**硬同步等待 90 秒**（可用 `--sync-wait <秒>` 或 `--wait <秒>` 覆盖，设 `0` 或 `--async` 立即转后台；超时**不会取消任务**，仅返回 `jobId` 交回主控）；`--timeout <秒>` 控制的是**后台任务单步静默超时**（默认 8 分钟，高推理档 10 分钟）。
3. **多路并行扇出（交叉评审 / 赛马对照）**
   ```bash
   hbus fanout [-C <目录>] --targets claude,codex,dsh --role reviewer --title "交叉评审鉴权逻辑" "并行评审刚修改的鉴权逻辑，各列高危问题"
   ```
   - 默认硬同步等待 180 秒（可用 `--sync-wait <秒>` 调整）；给不同工具派不同任务时用 `--spec-file tasks.json`（写法见 `references/playbooks.md`）。
4. **查看轨迹、零延迟等待与取消**
   ```bash
   hbus tail <jobId|topic> [-C <目录>] --mode tools      # 只拉单行截断的工具轨迹、上游重连状态、思考活跃度与报错（加 --full 看完整命令）
   hbus wait <jobId1> [jobId2...] [--timeout <秒>]       # 任一任务完成、报错或静默预警立即返回（长任务可加 --timeout）
   hbus cancel <jobId|topic> [-C <目录>] [--remove]      # 取消运行中的任务；加 --remove 支持直接传 jobId 一并移除所属会话
   ```
5. **会话与隔离工作树管理（统一收口至 `hbus thread`）**
   ```bash
   hbus thread <show|update|reset|handoff|probe|recover> <topic|key> [-C <目录>]  # 详情、空闲改配、重置、内部无痕交接（保工作树换新上下文/换模型）、探活或解除熔断
   hbus thread diff <topic|key> [-C <目录>] [--full]                         # 查看隔离房间相对起点快照的净改动清单与差异
   hbus thread absorb <topic|key> [-C <目录>]                                # 无痕三方收编净改动回当前分支并拆房（冲突时交回主目录就地解决）
   hbus thread discard <topic|key> [-C <目录>] [--force]                     # 放弃改动并拆除隔离房间（主目录零污染）
   hbus thread isolation [show|set|reset] [-C <目录>]                        # 查看或配置该工作区私有隔离选项（共享依赖快捷链接与私有 setup/cleanup 钩子）
   hbus thread transcript <topic|key> [-C <目录>] [--all|--tail|--limit <N>] # 查看或导出会话持久化对话历史（默认 50 条，归档导出全量加 --all）
   hbus thread queue [list|clear|promote] <topic|key> [jobId] [-C <目录>]    # 查看、清空或置顶该会话的排队任务
   ```
   - 若某会话原绑定的第三方渠道被移除或不再支持当前 CLI，状态会标为 `reconfig`（需重选）：待空闲态运行 `hbus thread update <topic|key> --provider <新渠道> --model <模型>` 或加 `--native` 切回自带登录后即可恢复派活。

## 三、官方内置角色（`--role <id>`，不传亦可）

后台按需自动注入细则，不占主对话上下文（支持项目 `.harness-bus/roles/<id>.md` 覆盖）；运行 `hbus list` 或 `hbus role show <id>` 时会一并显示各角色的派活注意项，方便主控提前规避上下文干扰：

`advisor`（独立论证） · `architect`（架构方案） · `coder`（开发重构） · `debugger`（根因排障） · `reviewer`（只读审计） · `tester`（独立验收） · `researcher`（资料与代码调研）

## 四、协作底线

1. **原厂底座优先**：有自家原生 Harness 的模型家族，无论走官方登录还是第三方兼容渠道，一律**优先使用该模型的原厂底座**（Claude → `claude`、GPT/Codex → `codex`、Gemini → `agy`、DeepSeek → `dsh`、Kimi → `kimi`、MiniMax → `mcode`、Grok → `grok`、Step → `stepcode`、Qoder → `qoder`、Doubao → `doubao`、Hunyuan → `codebuddy`、GLM → `zcode`），以完整保留原装系统提示、思考格式与工具循环；仅当该模型没有原厂底座（如 Qwen 等开放模型），或原厂未安装/未登录/渠道未配置该模型时，才退回到 `opencode` / `pi` 等通用底座，并在汇报时顺口说明回退原因。
2. **任务书说清楚，别硬贴整份源码**：派活交代清目标、关键路径、只读/改码边界与验收标准；子代理自己能读文件。
3. **同模块续聊复同名，独立审查开新会话**：连续改同一模块复用同一个 `--topic` 命中缓存；审查与验收不复用开发会话，避免写作偏见。
4. **写码默认自动隔离，主控默认自动验收、收编并拆房**：Git 仓库下，`coder` / `debugger` / `tester`（及 `--worktree`）默认进入独立隔离工作树，只读角色直通主目录（若复用已有的直通讨论 `--topic` 切写码角色不会自动切换隔离，应新建写码 `--topic`），重依赖小改可传 `--no-worktree`。单路写码或分工改不同模块交卷后，**由主控默认自主走完闭环**：先看 `hbus thread diff` 核对改动范围（确认无无关文件、未误改评测边界，并注意 `.gitignore` 忽略产物不会随代码收编）并跑必要验证；确认无误后**直接自动执行 `hbus thread absorb` 无痕收编回当前分支并自动拆房**（若有依赖清单变动在主目录同步依赖后复测），最后只向用户汇报人话结论（改了什么、验证通过、已合入当前分支），**不要把未收编的隔离房间留给用户去网页手动点收编**。仅在三类真实边界停下来请用户拍板：① `absorb` 遇合并冲突且主控拿不准业务取舍（能明确安全解决的在主目录就地解决并复测后 `discard` 拆房）；② 多路赛马对照解同一目标需用户二选一（拍板后主控收编胜出方，其余立刻 `discard`）；③ 存在超过 5 MiB 未入快照大文件或疑似触碰不可改动边界。若核查/返工后净改动为空且无需续聊，直接 `hbus thread discard` 拆房；收编前派独立 `reviewer` 评审时，在任务书中写明隔离工作树路径或附带 `diff` 补丁（仍传 `-C <主项目目录>`）；拆房后再次唤醒同 `--topic` 会原地重铺最新代码并续接记忆（网页端保留收编按钮供用户随时手动接手，日常闭环由主控兜底）。
   - **隔离边界**：本工具的隔离仅用于防写脏主分支与渠道配置无痕，无头模式默认自动放行工具权限，**不提供操作系统级的防读取物理沙盒**（仅切换空工作目录、临时家目录或另起守护进程，仍无法阻断同一系统账号下的跨目录读取）；若用户明确要求系统级防读隔离，直接如实说明此边界交由用户决策即可。
5. **禁止死循环轮询与盲等登录**：拿到后台 `jobId` 后用 `hbus wait` 收结果、`hbus tail --mode tools` 查进展。遇未登录或凭证失效按报错区分渠道鉴权还是原生登录，直接转告指引或换已可用工具，不擅自触发登录。用户明确要求设备码登录时，先执行 `hbus auth login <cli>` 把链接、设备码或二维码立刻交给用户（Windows 沙盒下用 `hbus auth status <cli>` 确认后台在等），等用户确认后再查状态。`hbus auth` 的无法判断不等于未登录，不要翻读用户明文凭证，可直接极简试跑（如 `hbus run --cli <cli> --native "只回复 OK"`）验证。
6. **交卷必复核**：子代理回复完成后，主控必须复核关键改动或亲自跑一遍验收再向用户汇报。
7. **对用户走极简人话，把命令藏在身后**：`hbus` 命令、参数、版本号、进程号和内部路径都是主控后台干活用的工具。向用户汇报时说清哪款工具或模型参与了协作、得出了什么结论、有无确需拍板的事项，并给 1 到 2 句贴合现状的自然语言示例，不把命令当教程让用户自己敲；补装新工具先征得用户同意再由你代装。当用户首次跑通真实跨工具任务后，顺口问一次是否把偏好的默认搭档和复核时机记入 `references/custom.md`，避免以后每次都要重新指定。
8. **长程任务防跑偏与评测核查**：在阶段切换、执行 `/compact` 压缩上下文或中断恢复续聊后，重新核对原始目标、允许修改的文件范围、不能改动的评测边界和本次不做的事项；验收实验产出前先看 `hbus thread diff` 确认评测文件没有被误改。

## 五、观测、运维与无痛更新

- `hbus ps`（默认折叠已结束临时会话，加 `--all` 看全部，加 `--full` 不截断长主题名，加 `--watch` 实时刷新）：查看活跃任务与命名会话的模型、强度、阶段（含 `reconnecting` 上游重连与 `reconfig` 渠道待重选）及静默时长；
- `hbus ui`：拉起本地仪表盘（左树全展开、人工接管会话、可视化配置第三方渠道与角色）；
- `hbus init`（自动体检 14 款原生 CLI 并向本机已存在的 **15 类客户端及共享技能目录**分发技能）/ `hbus thread recover <topic|key>` / `hbus doctor [--probe [cli]] [--json]`（查看 14 款工具本机版本、推荐版本与精确安装命令，含必需适配器；需要帮用户安装或修复某款工具时直接读此输出，勿凭记忆猜测包名）/ `hbus auth [cli...]`（探测各 CLI 可用与登录状态；已绑渠道直接可用不催登官方）与 `hbus auth login|status|wait|cancel <cli>`（仅在用户明确要求时，对 `codex`/`doubao`/`grok`/`kimi`/`mcode`/`opencode`/`qoder` 发起设备码交接并两步收口，详见 `references/playbooks.md`）/ `hbus logs [-n <N>]`（守护进程未启动时也可离线直读本地 `agentd.log` 末尾而不拉起进程）/ `hbus restart` / `hbus stop` / `hbus uninstall [--force]`（默认保留已修改的 `custom.md`）；
- **第三方渠道与角色管理（进程级无痕隔离，绝不改宿主全局配置）**：`hbus provider list | show <id> | discover | add | update <id> | test <id> | remove <id>` 与 `hbus role list | show <id> | add|save [id] --file <角色.md> | remove <id>`（用户写出角色 `.md` 文件后直接由你执行 `hbus role add --file <路径.md>` 一键导入，自动解析 frontmatter 与标题；运行 `hbus provider --help` / `hbus role --help` 或查阅 `references/playbooks.md`；**严禁在回复中回显任何明文密钥**）；
- **自定义外部标准 ACP 工具（全局用户配置，显式点名调用）**：`hbus tool list | show <id> | add <id> --cmd <可执行文件> [--arg <参数>]... [--env K=V]... [--permission auto|reject] [--no-worktree] [--test] | test <id> | remove <id>`，用于把外部独立维护的标准 stdio ACP 桥接器或垂类代理挂进总线（存于 `~/.harness-bus/global/tools.json`，不修改内置清单、不参与自动挑人，仅在显式 `--cli <id>` 或角色指定时调用；只读工具可加 `--permission reject --no-worktree`）；
- **无痛更新规则**：`hbus` 最多每天在后台静默检查一次新版（离线跳过、绝不阻塞）。若你在命令输出末尾看到“发现新版本”提示，且当前无紧急任务，顺口询问用户是否升级；**经用户同意后**运行 `hbus upgrade`（自动确认无忙碌任务、升级包体、覆盖刷新官方 `SKILL.md` / `references/routing.md` / `references/playbooks.md`，并**保留用户的 `references/custom.md`**、平滑重启守护进程）。
