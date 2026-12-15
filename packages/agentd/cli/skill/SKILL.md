---
name: harness-bus
description: 通过统一命令行 hbus 调度本机多款原生 AI 编程 Harness（Claude Code、Codex、DeepSeek、Antigravity、Kimi Code、MiniMax Code、Grok Build、Step Code、Qoder、Doubao、OpenCode、Pi）协同作业、并行评审与持续跟进子代理会话。用户要求跨工具派活、交叉评审、查子代理状态或管理本地协作总线时加载本技能。
---

# Harness Bus（`hbus`）协作指南

通过本机常驻协议总线调用其他原生 Harness，保留各家原装实力、自动避坑自愈、省主对话上下文。

## 一、何时派活与按需参考手册

- **不要杀鸡用牛刀**：简单单文件问答、微调改字由主控直接完成；遇到**异构交叉评审、卡壳排障、重要架构权衡、多方向并行探索**或用户指定调用其他工具时，再启动 `hbus`。
- **按需查阅同目录参考文档**（平时无需全读，按场景取用）：
  - `references/custom.md`：**用户个人偏好与覆盖规则（最高优先级，冲突时覆盖官方默认；初始化与升级永不覆盖）**。
  - `references/routing.md`：官方默认选型、原厂底座对照表，以及不同模型的协作特点与主代理、子代理如何避免互相干扰（随版本升级自动覆盖刷新）。
  - `references/playbooks.md`：编写高质量派活任务书、四套实战编排剧本（含 `--spec-file` 示例）、第三方渠道代配流程、异步长任务跟进与常见异常排障（随版本升级自动覆盖刷新）。

## 二、高频协作命令

1. **查看已安装工具、模型与会话**
   ```bash
   hbus list [-C <目录>]                          # 已安装/未安装 CLI、角色与该目录会话
   hbus models <cli> [--refresh] [--model <id>]   # 探测某工具实际可用模型（含 [默认] 标记）、推理强度与适配渠道
   ```
   - 派活前先核对 `hbus list` 中的**已安装工具**（登录与渠道可用性以 `hbus auth` 或已配置渠道为准），不向未安装工具盲目派活（新装的 CLI 会自动识别，无需重启总线）。
2. **单路派活（支持命名会话续聊）**
   ```bash
   hbus run [-C <目录>] --cli codex --role coder --topic auth [--model <id>] [--effort high] [--provider <id>|--native] [--sync-wait <秒>] [--timeout <秒>] "实现鉴权校验并跑通单测"
   ```
   - **长任务书首选 `--stdin <<'EOF'`（免临时文件、免引号转义）**：多行提示词、含代码块或特殊引号时，直接用 `--stdin <<'EOF' ... EOF` 传入标准输入，**不要每次先落临时文件再传 `--file`**（仅当任务书本身已是现成文件时才用 `--file <路径>`）。
   - **会话分工与压缩**：同一模块持续开发/修补传固定 `--topic <名称>` 复用上下文（每个目录自动按最近使用滚动保留 **15 个**命名会话，无需人工清理）；一次性问答、独立评审或临时评测直接**省略 `--topic`** 走临时会话，结束后在 `hbus ps` 自动折叠并过期回收。阶段收口且列表/回执显示上下文占用偏高（如超过 75%）时，可直接向该会话发送 `/compact` 穿透触发原生压缩（DeepSeek Harness 靠内置自动压缩，不发 `/compact`）；若方向跑偏或切全新任务，待会话**空闲**后用 `hbus thread reset <topic>` 或 `hbus run --reset` 重置上下文（忙碌或排队时拒绝改配与重置）。
   - **自然语言定根与省参技巧**：当用户口头指定某个子目录作为本次项目根目录时，统一使用短参数 `-C <该目录>`（等价 `--cwd`），或提前设置环境变量 `HBUS_CWD=<该目录>` 避免每条命令重复传长路径；只传 `jobId` 的 `wait` / `tail` / `cancel` 无需传目录参数。
   - **同步等待上限 vs 后台静默超时**：`hbus run` 默认**硬同步等待 90 秒**（可用 `--sync-wait <秒>` 或 `--wait <秒>` 覆盖，设 `0` 或 `--async` 立即转后台；超时**不会取消任务**，仅返回 `jobId` 交回主控）；`--timeout <秒>` 控制的是**后台任务单步静默超时**（默认 8 分钟，高推理档 10 分钟）。
3. **多路并行扇出（交叉评审 / 赛马对照）**
   ```bash
   hbus fanout [-C <目录>] --targets claude,codex,dsh --role reviewer "并行评审刚修改的鉴权逻辑，各列高危问题"
   ```
   - 默认硬同步等待 180 秒（可用 `--sync-wait <秒>` 调整）；给不同工具派不同任务时用 `--spec-file tasks.json`（写法见 `references/playbooks.md`）。
4. **查看轨迹、零延迟等待与取消**
   ```bash
   hbus tail <jobId|topic> [-C <目录>] --mode tools      # 只拉单行截断的工具轨迹、上游重连状态、思考活跃度与报错（加 --full 看完整命令）
   hbus wait <jobId1> [jobId2...]                        # 任一任务完成、报错或静默预警立即返回
   hbus cancel <jobId|topic> [-C <目录>] [--remove]      # 取消运行中的任务；加 --remove 支持直接传 jobId 一并移除所属会话
   ```
5. **会话与隔离工作树管理（统一收口至 `hbus thread`）**
   ```bash
   hbus thread <show|update|reset|probe|recover> <topic|key> [-C <目录>]     # 详情、空闲改配（--cli/--provider/--native/--model/--effort/--role）、重置上下文、探活或解除熔断
   hbus thread diff <topic|key> [-C <目录>] [--full]                         # 查看隔离房间相对起点快照的净改动清单与差异
   hbus thread absorb <topic|key> [-C <目录>]                                # 无痕三方收编净改动回当前分支并拆房（冲突时交回主目录就地解决）
   hbus thread discard <topic|key> [-C <目录>] [--force]                     # 放弃改动并拆除隔离房间（主目录零污染）
   hbus thread isolation [show|set|reset] [-C <目录>]                        # 查看或配置该工作区私有隔离选项（共享依赖快捷链接与私有 setup/cleanup 钩子）
   hbus thread transcript <topic|key> [-C <目录>] [--tail] [--limit <N>]     # 查看会话持久化完整对话历史
   hbus thread queue [list|clear|promote] <topic|key> [jobId] [-C <目录>]    # 查看、清空或置顶该会话的排队任务
   ```
   - 若某会话原绑定的第三方渠道被移除或不再支持当前 CLI，状态会标为 `reconfig`（需重选）：待空闲态运行 `hbus thread update <topic|key> --provider <新渠道> --model <模型>` 或加 `--native` 切回自带登录后即可恢复派活。

## 三、官方内置角色（`--role <id>`，不传亦可）

后台按需自动注入细则，不占主对话上下文（支持项目 `.harness-bus/roles/<id>.md` 覆盖）；运行 `hbus list` 或 `hbus role show <id>` 时会一并显示各角色的派活注意项，方便主控提前规避上下文干扰：

`architect`（架构方案） · `coder`（开发重构） · `debugger`（根因排障） · `reviewer`（只读审计） · `tester`（独立验收） · `researcher`（只读调研）

## 四、七条协作底线

<!-- BEGIN:SKILL_ORIGIN_RULE -->
1. **原厂底座优先**：有自家原生 Harness 的模型家族，无论走官方登录还是第三方兼容渠道，一律**优先使用该模型的原厂底座**（Claude → `claude`、GPT/Codex → `codex`、Gemini → `agy`、DeepSeek → `dsh`、Kimi → `kimi`、MiniMax → `mcode`、Grok → `grok`、Step → `stepcode`、Qoder → `qoder`、Doubao → `doubao`），以完整保留原装系统提示、思考格式与工具循环；仅当该模型没有原厂底座（如 GLM 等开放模型），或原厂未安装/未登录/渠道未配置该模型时，才退回到 `opencode` / `pi` 等通用底座，并在汇报时顺口说明回退原因。
<!-- END:SKILL_ORIGIN_RULE -->
2. **任务书说清楚，别硬贴整份源码**：派活交代清目标、关键路径、只读/改码边界与验收标准；子代理自己能读文件。
3. **同模块续聊复同名，独立审查开新会话**：连续改同一模块复用同一个 `--topic` 命中缓存；审查与验收不复用开发会话，避免写作偏见。
4. **写码默认自动隔离，主控三态闭环收口**：在 Git 仓库下，`coder` / `debugger` / `tester` 等写码角色（以及 `--worktree`）默认自动进入独立隔离工作树（只读角色继续直通主目录；极重依赖小改可传 `--no-worktree` 直通）。子代理交卷后，主控先用 `hbus thread diff` 复核净改动，再自主决定：① **返工**（同 `--topic` 续聊复用原房）、② **收编**（`hbus thread absorb` 无痕回流并自动拆房，若涉及依赖清单变动则顺手在主目录同步依赖；遇冲突时主控结合全局意图在主目录就地解决并重跑验收，再 `discard` 清理房间）、③ **放弃**（`hbus thread discard` 拆房，主目录一字节不动）。同目录确需并发写码时，先明确区分**赛马模式**（改同一目标 → 择优收编，**严禁端水强行融合，差方案果断 `discard`**）还是**分工模式**（改不同模块 → 逐一验收、依次 `absorb`）。拆房后下次唤醒同 `--topic` 会话会在原路径自动重铺主目录最新代码并续接长线记忆。
5. **禁止死循环轮询与盲等登录**：拿到后台 `jobId` 后用 `hbus wait` 收结果、用 `hbus tail --mode tools` 查进展；遇未登录或凭证失效报错时，按报错区分渠道鉴权还是原生登录，**直接把具体指引转告用户**（或改用其他已就绪工具/渠道），绝不擅自自动触发登录或原地重试；若用户明确要求发起设备码登录，先用 `hbus auth login <cli>` 拿到链接与设备码**立即转告用户**（Windows 短命令沙盒下先确保守护进程常驻并用 `hbus auth status <cli>` 复核后台存活），等用户确认后再查状态，绝不紧接着阻塞死等。`hbus auth` 的「无法判断」只代表没扫到已知凭证线索、**不等于未登录**：若用户刚完成设备码登录或已确认登录，不要反复催其重登，也**严禁翻读用户本地明文凭证文件**，可直接发起一次极简原生试跑（如 `hbus run --cli <cli> --native "只回复 OK"`）验证实际可用性。
6. **交卷必复核**：子代理回复“已完成”后，主控必须复核关键改动或亲自跑一遍验收再向用户汇报。
7. **对用户走极简人话，把命令藏在身后**：所有 `hbus` 命令、参数、包名版本号、进程号、管道名和内部路径都是**主控自己在后台干活用的工具**。无论是初次装完、刚替用户加装好某款新工具、配好渠道还是日常任务收口，向用户汇报一律保持**极简风**——只交代结论、当前可用的工具或模型以及确需用户拍板的事项，并给出 **1–2 句贴合用户本机现状的自然语言示例**（例如“试试直接对我说：让 MiniMax Code 帮我看看这个项目结构”）；**绝不向用户堆砌运维详情，也绝不把 `hbus run ...` 等命令当使用教程让用户自己敲**。需要补装或新增原生工具时，先口头询问用户意愿，征得同意后再由你代装，除非用户主动要求看底层命令或必须本人到终端授权登录。

## 五、观测、运维与无痛更新

- `hbus ps`（默认折叠已结束临时会话，加 `--all` 看全部，加 `--watch` 实时刷新）：查看活跃任务与命名会话的模型、强度、阶段（含 `reconnecting` 上游重连与 `reconfig` 渠道待重选）及静默时长；
- `hbus ui`：拉起本地仪表盘（左树全展开、人工接管会话、可视化配置第三方渠道与角色）；
<!-- BEGIN:SKILL_OPS_SUMMARY -->
- `hbus init`（自动体检 12 款原生 CLI 并向本机已存在的 **13 类客户端及共享技能目录**分发技能）/ `hbus thread recover <topic|key>` / `hbus doctor [--probe [cli]] [--json]`（查看 12 款工具本机版本、官方已验证版本与精确安装命令，含必需适配器；需要帮用户安装或修复某款工具时直接读此输出，勿凭记忆猜测包名）/ `hbus auth [cli...]`（探测各 CLI 可用与登录状态；已绑渠道直接可用不催登官方）与 `hbus auth login|status|wait|cancel <cli>`（仅在用户明确要求时，对 `codex`/`doubao`/`grok`/`kimi`/`mcode`/`opencode`/`qoder` 发起设备码交接并两步收口，详见 `references/playbooks.md`）/ `hbus logs [-n <N>]`（守护进程未启动时也可离线直读本地 `agentd.log` 末尾而不拉起进程）/ `hbus restart` / `hbus stop` / `hbus uninstall [--force]`（默认保留已修改的 `custom.md`）；
<!-- END:SKILL_OPS_SUMMARY -->
- **第三方渠道与角色管理（进程级无痕隔离，绝不改宿主全局配置）**：`hbus provider list | show <id> | discover | add | update <id> | test <id> | remove <id>` 与 `hbus role list | show <id> | add|save [id] --file <角色.md> | remove <id>`（用户写出角色 `.md` 文件后直接由你执行 `hbus role add --file <路径.md>` 一键导入，自动解析 frontmatter 与标题；运行 `hbus provider --help` / `hbus role --help` 或查阅 `references/playbooks.md`；**严禁在回复中回显任何明文密钥**）；
- **无痛更新规则**：`hbus` 最多每天在后台静默检查一次新版（离线跳过、绝不阻塞）。若你在命令输出末尾看到“发现新版本”提示，且当前无紧急任务，顺口询问用户是否升级；**经用户同意后**运行 `hbus upgrade`（自动确认无忙碌任务、升级包体、覆盖刷新官方 `SKILL.md` / `references/routing.md` / `references/playbooks.md`，并**保留用户的 `references/custom.md`**、平滑重启守护进程）。
