# Harness Bus 实战编排与排障剧本

> 本文件位于 `harness-bus` 技能目录的 `references/playbooks.md`，由官方随版本更新自动维护。组织多步协作、异步长任务或遇到异常时按需查阅。

---

## 一、派活任务书的标准写法

把模糊需求直接甩给子代理最容易返工。派活前先按下面五项收束指令（简单只读询问可精简，但改码任务务必写齐）：

1. **明确目标**：这一步到底要产出什么结论、修复什么缺陷或实现什么功能。
2. **关键路径与范围**：直接点出相关目录、核心文件或入口，**不要把整份源码全文贴进提示词**（子代理自己能读文件，贴全文只会浪费上下文）。
3. **写码边界**：明确说明是**严格只读**（如审查、调研）还是**允许改动哪些文件/目录**，禁止波及无关模块。
4. **验收标准与不做清单**：给出需要跑通的测试命令、构建检查或边界用例；涉及审查或复杂方案时，顺手交代已经拍板的取舍和本次明确不做的事项，防止严密型模型在无关边角上无休止挑刺。
5. **期望回报格式**：要求先给结论，再列改动文件清单与验证结果；审查与核查类任务要求把有实据且直接影响结果的问题，和顺手可采纳的建议分开汇报。独立审查或反证场景不要把主控的猜测和倾向塞进任务书，详见 `references/routing.md` 中的模型协作特点与防带偏说明。

长提示词、含代码块或多行说明时，**优先直接用 `--stdin <<'EOF'` 传参（无需先创建临时文件，也完全避免引号转义问题）**；仅当任务书本身已是现成文件时再传 `--file <路径>`：

```bash
hbus run -C ./subproject --cli codex --role coder --topic auth-fix --title "修复空 Token 误放行" --stdin <<'EOF'
目标：修复鉴权中间件在空 Token 场景下误放行的问题。
范围：仅修改 src/auth/middleware.ts 与对应单测。
验收：运行 npm test 确认全绿。
回报：先给根因与修改结论，再列改动文件和测试结果。
EOF
```

在同一个子目录下连续执行多条命令时，也可以在当前 Shell 提前导出 `export HBUS_CWD=/abs/path/to/subproject`（PowerShell 用 `$env:HBUS_CWD = '...'`），后续命令即可省去重复传 `-C` / `--cwd`。

### 命名持久会话 vs 一次性临时会话

派活前先判断任务是否需要后续续聊，再决定传不传 `--topic`：

| 会话类型 | 参数用法 | 适用场景 | 纪律与回收机制 |
| --- | --- | --- | --- |
| **命名持久会话** | 必须传固定 `--topic <简短语义名>`（如 `auth-fix`、`billing-api`） | 同一模块多轮开发/返工、分阶段推进的长任务、后续需要续聊复用上下文与提示词缓存的任务 | **禁止**顺手拼日期或时间戳造一次性唯一名（如 `review-1218-1430`）；每目录滚动保留 15 个命名会话，同模块后续回合复用同一个短名 |
| **一次性临时会话** | **必须省略 `--topic`**（可顺手带 `--title "<简短中文目标>"`） | 一次性问答与核查、独立只读审查/盲审、单轮对比、批量跑分或模型快评 | 避免挤占每目录 15 个命名会话额度并刷屏侧栏；任务结束后在 `hbus ps` 与仪表盘默认折叠，并按 LRU 自动回收 |

> 提示：`--title` 是纯展示给人类看的简短标题，与机器续聊寻址的 `--topic` 相互独立（命名和临时会话均可携带，且运行中也可通过 `hbus thread update --title` 或仪表盘随时修改，不影响上下文）。

---

## 二、五套经典实战编排流程

### 1. 高稳交付流（架构 → 实现 → 交叉评审 → 定点收口）
1. 选架构强项工具戴上 `--role architect` 产出边界与接口方案；
2. 选单一主力写码工具绑定**独立的新 `--topic <模块名>`** 和 `--role coder` 落地实现与自测（不要复用只读讨论主题，以免沿用直通模式跳过隔离工作树；后续修补继续复用同一写码 `--topic`）；
3. **验收、评审与自动收编**：先看 `hbus thread diff <模块名>` 核对改动范围；若在收编前评审，把隔离工作树路径和改动清单（或 `diff`）写进任务书给只读 `reviewer`（仍传 `-C <主项目目录>`，不要把隔离路径传给 `-C`），或主控确认无误后直接 `hbus thread absorb <模块名>` 收编回当前分支并拆房，再对主目录发起 `hbus fanout --targets claude,codex --role reviewer` 交叉评审，并要求评审回执标明核查的目录与改动文件；
4. **返修闭环与自动收口**：主控过滤误报，把确认要修的问题发回原 `--topic` 会话定点修复并复测；验收通过后由主控直接 `hbus thread absorb <模块名>` 自动收编并拆房（不留未收编工作树给用户手动点收编）。

### 2. 卡壳急诊流（Fresh Eyes 排障）
当主力工具在同一个 Bug 上连续两轮未定位根因时，立刻换另一家完全不同的原生工具，**不复用旧会话**，戴上 `--role debugger`，只给复现步骤、报错现象和已排除的假设，让它从干净视角独立查因。

### 3. 异构多路交叉会审与独立盲审（高危改动必用，关键论证可用）
涉及权限、资金、并发、数据迁移、公共契约变更，或主控需要核实关键结论与实验证据时，用 `hbus fanout` 并发拉起 2–3 个不同模型族的原生工具做 `--role reviewer` 只读审查。独立审查务必另开新会话（单路派活不传 `--topic` 或 `--thread`，使用 `fanout --spec-file` 时也不在目标项中指定已有会话），只交代客观背景、一手文件路径和通过线，避免把主控的偏好带进任务书。收卷后由主控亲自核对原始代码或运行结果，确认成立且直接影响结果的问题优先处理，脱离现实约束的过度防御直接放过，同一问题返修复审控制在 1 到 2 轮，没有新证据时直接交由用户拍板。

### 4. 隔离工作树写码闭环、多方案赛马与异构批量任务
- **单路/多路写码隔离自动闭环**：Git 仓库下，写码角色（`coder` / `debugger` / `tester`）默认自动启用独立隔离工作树（基于主目录当下含未提交改动的起点快照，可用 `--base <ref>` 指定干净基线，或 `--no-worktree` 强制直通）。子代理交卷后，**主控默认自主走完「验收 → 收编并拆房」闭环**：先看回执里的改动文件清单与 `hbus thread diff <topic>`（`.gitignore` 忽略的构建或数据产物不会随代码自动收编）并跑必要验证；确认干净通过且无越界后，直接执行 `hbus thread absorb <topic>` 无痕收编回当前分支并自动拆房，只在存在需要拍板的冲突、大文件或赛马多选一时停下来问用户（不让用户为了收编而切去网页；网页端按钮仍保留作为手动兜底）。若确认为废案或净改动为空且不再续聊，及时执行 `hbus thread discard <topic>` 拆房。带有未收编改动的隔离房间不会被后台定时清理静默销毁，删除会话前也会先拦截提醒。
- **并发写码铁律（赛马 vs 分工）**：平时同目录仍优先单写码者；若并发多路写码，务必先明确是**赛马模式**（多工具解同一难题 → 对比后交用户拍板或择优只收编最优方案，**严禁端水强融，落选方案果断 `discard`**）还是**分工模式**（各改不同模块 → 主控逐一验收并依次自动 `absorb` 拆房）。若 `absorb` 报行级冲突（流派 A），主控能明确安全解决的直接在主目录解完冲突标记、跑通终验并 `discard` 清理房间，拿不准业务取舍时交回用户决策；若回执提示依赖清单变动，主目录跑测前按需同步依赖。
- **依赖加速、独占端口段与孤儿巡检**：大型仓库（如 Node.js `node_modules` 或 Python `.venv`）可通过 `hbus thread isolation set -C <目录> --symlink-dirs node_modules` 配置本机私有共享依赖链接白名单或 `--setup` / `--cleanup` 私有钩子（存于 `~/.harness-bus`，绝不写入代码仓库）；每个隔离房间自动分得 10 个独占端口（注入 `HARNESS_BUS_PORT` / `HARNESS_BUS_PORT_END`）；异常断电若遗留未登记孤儿工作树，可通过 `hbus doctor --prune-worktrees` 一键安全清理。
- **异构批量任务（`--spec-file tasks.json`）**：给不同工具分派不同子任务时使用任务清单文件（单项支持 `"worktree": true|false`、`"base": "HEAD"`）：

```json
[
  { "cli": "claude", "role": "reviewer", "title": "审查鉴权越权漏洞", "prompt": "只读审查 src/auth/ 权限越权与边界漏洞" },
  { "cli": "codex", "role": "tester", "title": "梳理鉴权异常单测清单", "prompt": "只读梳理 src/auth/ 缺失的异常路径并列出需补单测清单" }
]
```
```bash
hbus fanout --spec-file tasks.json
```

### 5. 科研论证、实验方案复核与长程防跑偏

- **两路分开独立复核**：重要研究假设、实验设计或消融结论拍板前，用 `hbus fanout` 挑选两款不同模型族的工具挂 `--role advisor` 各自只读核查。第一轮不要把主控的结论、猜测或自造叫法写进任务书，也不要把一家的初稿转给另一家，免得互相附和或靠多数意见盖过少数正确发现。
- **出现分歧时的二次对照**：两家模型结论明显相反、需要第三家再核查时，主控先去掉模型名字和争论语气，把双方主张整理成方案一和方案二，附上原始论文片段、源码路径或实验日志，交给干净新会话对照判断。同一问题在模型间返修复审控制在 1 到 2 轮，没有新证据就停下来交给用户拍板。
- **科研优化任务书模板与防跑偏**：委托子代理跑实验或迭代算法时，按下面五项写清边界，并在阶段切换、执行 `/compact`（`dsh` 依赖内置自动压缩）或中断恢复续聊后重新核对一次；验收实验产出前先看 `hbus thread diff`，确认评测脚本和测试划分没有被误改。

```text
原始目标：在既有训练预算下降低验证集误报率，不低于现有召回率基线。
核心假设与推翻条件：假设难样本重加权可改善长尾分布；若在 3 组随机种子上验证集指标无稳定提升，就放弃该方向。
允许改动范围：仅允许修改 src/loss.py 与 configs/train.yaml，并写出可复现日志。
不可改动的评测边界：未经明确授权，不得修改 eval/score.py、测试集划分与算分口径，不得跳过失败样本。
回报要求：先给结论与 3 组种子的原始指标，再列出失败样本、反例与尚未验证的前提。
```

- **长程实验分阶段推进**：守护进程对单次任务设有静默超时（默认 8 到 10 分钟，可用 `--timeout` 调整）和总时长上限（默认 2 小时）。跨数小时的训练、批量消融或参数搜索不要塞进一次调用里，应拆成数据校验、小样本冒烟、正式运行和结果汇总等阶段，每步将中间产物与日志落盘，再复用同一 `--topic` 接力推进。
- **大文件与多媒体产物约定**：隔离工作树的 Git 快照默认会跳过超过 5 MiB 的未追踪新文件，且主对话只适合回传文字结论。凡涉及生成图片、视频、模型权重、大体积数据表或三维资产，任务书里要明确写清输出路径，收卷时核对目标文件是否真实落盘且规格、尺寸和校验结果符合预期；在隔离工作树里产出的大文件，先从工作树目录取出再执行清理。

---

## 三、异步长任务的标准跟进循环

`hbus run` 默认硬同步等待 **90 秒**、`hbus fanout` 默认硬同步等待 **180 秒**（均可用 `--sync-wait <秒>` 覆盖，按真实墙钟时间计，不会被工具活动无限延长；超时**不会取消后台任务**，而是返回 `jobId` 与当前阶段）。收到后台任务后遵守以下节奏：

1. **禁止写死循环反复轮询状态**：浪费回合和上下文。
2. **用 `hbus wait` 零延迟收结果**：传入一个或多个 `jobId`，任一任务完成、报错或触发静默预警会立刻返回（默认等待 60 秒，长程任务可显式传 `--timeout <秒>`，超时不会取消后台任务）。
3. **中途想看进展只看轨迹**：执行 `hbus tail <jobId> --mode tools`，默认将多行命令折叠截断为单行并展示思考活跃度（近 60 秒思考增量与末尾摘要）及上游重连提示，极省上下文；确需看完整多行命令再加 `--full`。
4. **随时全局盘点与排班历史**：用 `hbus ps` 一眼查看活跃任务与命名会话的模型、强度、阶段（含 `reconnecting` / `reconfig`）与静默时长（已结束的一次性临时会话默认折叠，加 `--all` 查看全部，加 `--full` 不截断长主题名）；调整同一会话的排队顺序用 `hbus thread queue list|promote|clear <topic>`，回顾最近历史用 `hbus thread transcript <topic> --tail`，归档导出全量历史务必加 `--all`。

---

## 四、常见异常处置剧本

| 异常现象 | 排查动作 | 推荐处理 |
| --- | --- | --- |
| 触发静默预警 / 长时间无输出 | 查看静默预警或 `hbus tail <jobId> --mode tools` 中的「思考活跃度」与「进行中工具」 | 若近 60 秒思考字数仍在持续增长或正在跑合法慢测试，可继续 `hbus wait`；若近 60 秒无新增且卡在常驻服务或假死，直接 `hbus cancel <jobId>`（或加 `--remove` 一并移除临时会话）并补强提示词重跑 |
| `hbus ps` / `tail` 显示 `reconnecting`（上游重连中） | 观察重连次数与原因提示（来自 ACP `session_info_update`） | 守护进程在连续重连达到阈值（`AGENTD_MAX_UPSTREAM_RETRIES`，默认 `3` 次）且无进展时会自动熔断取消并重启重挂会话自愈；若自愈后仍失败，检查网络/中转站状态或改用替代渠道与其他已就绪工具 |
| 会话提示 `reconfig` / 原绑定渠道已移除或不再支持 | 运行 `hbus thread show <topic\|key>` 查看解绑原因（`providerDetached`） | 删改渠道会自动解绑空闲会话并禁止沿用失效配置启动；运行 `hbus thread update <topic\|key> --provider <新渠道> --model <模型>` 重绑，或加 `--native` 切回原生自带登录即可恢复 |
| 报错未登录 / Authentication required / 401 | 核对命令行返回的「渠道鉴权提示」或「登录提示」与 `hbus provider list` | 走第三方渠道报错只排查渠道密钥/端点（`hbus provider test <id>`），不催登官方；走原生登录报错时，**直接把登录指引转告用户**或改用已配渠道（用户明确要求官方登录且工具支持设备码时，按下方「六、设备码官方登录两步交接」执行）；**不要擅自自动发起登录或反复重试** |
| 工具看似已安装但派活或查模型报错 / 用户想补装其他原生工具 | 运行 `hbus doctor [--probe <cli>]` 或离线查看 `hbus logs [-n 80]` | `hbus doctor` 会列出全部 14 款工具的本机版本、推荐版本与精确安装命令（含 Claude/Codex 所需适配器与独立二进制获取提示），同时排查当前平台缺失的可选依赖包（Codex 亦支持 `CODEX_PATH` 覆盖）与适配器握手异常；`hbus logs` 在守护进程未启动时也可离线直读本地日志末尾而不拉起后台进程 |
| 子项目目录没独立成组 / 找不到刚建的会话 | 检查是否在父目录执行且忘了传 `-C <子目录>` 或设置 `HBUS_CWD` | 当用户口头指定某个子目录为工作根时，统一传 `-C <该子目录>` 或设置环境变量 `HBUS_CWD`；仅传 `jobId` 的 `wait` / `tail` / `cancel` 无需传目录 |
| Windows 短命令退出后守护进程反复冷重启 | 宿主代理命令沙盒在短命令结束时回收了子进程树 | 建议用户在独立常驻终端运行 `hbus ui` 保持守护进程长驻，短命令直接连入复用 |
| 长期会话上下文占用偏高（如 >75%）或回执提示「建议交接」 | 查看 `hbus list`、`hbus thread show <topic>` 或回执中的 `ctx` 与建议交接提示 | 阶段收口可先向原会话发 `/compact` 压缩（`dsh` 靠内置自动压缩）；若压缩后仍高、思路跑偏、熔断或想中途换工具/模型继续当前工作树里的未竟改动，直接运行 `hbus thread handoff <topic> [--cli <新cli>] [--model <新模型>] [--reason <原因>]` 无痕交接（正常让旧上下文写干货单，故障/熔断态零消耗从转录与工作树净改动自动拼事实单，下轮 `hbus run --topic <topic>` 自动带入新上下文，全程不打扰用户）；仅彻底换全新任务时再用 `--reset` |
| 限流 / 配额不足 / 上游超时 | 查 `hbus models <cli>` 或 `references/routing.md` | 切换同档位替代模型、第三方渠道或另一款原生工具接力，保留已产出成果 |
| 多次修改同一目录担心冲突 / 隔离收编出现冲突 | 运行 `hbus ps` 或 `hbus thread diff <topic>` 检查隔离状态与净改动 | Git 仓库下写码角色默认各自隔离、互不覆盖；收编若报冲突（流派 A），由主控结合全局意图在主目录就地解决冲突标记并重跑验证，再 `hbus thread discard <topic>` 清理房间；若确认方案方向不佳，直接 `discard` 放弃 |

---

## 五、第三方兼容渠道代配剧本（模型直接代劳）

当用户给出第三方中转站的 `baseUrl` 和 `apiKey` 希望由你代配时，直接使用 `hbus provider` 命令完成全流程（全部写入 `~/.harness-bus` 并以进程级隔离注入子进程，**严禁改写宿主全局配置，也严禁在回复中复述明文 API Key**）：

<!-- BEGIN:PLAYBOOKS_PROVIDER_PROTOCOLS -->
1. **先摸清协议对应关系**：运行 `hbus provider list` 可见支持第三方渠道的原生 CLI 及其协议要求（`claude` 需 `--anthropic`；`codebuddy`/`codex`/`dsh`/`kimi`/`opencode`/`pi` 需 `--openai`；`grok`/`mcode`/`stepcode` 双协议均支持；`agy`/`qoder`/`doubao`/`zcode` 仅走自带登录）。
<!-- END:PLAYBOOKS_PROVIDER_PROTOCOLS -->
2. **只给了地址和密钥、不知精确模型 ID 时，先探测或直接加 `--discover`**：
   ```bash
   # 先探测远端模型与上下文长度（支持 --openai / --anthropic / --base-url；密钥可用 --api-key、--api-key-env 或 --api-key-stdin）
   hbus provider discover --openai https://relay.example/v1 --api-key <key>

   # 一键拉取模型并保存（也可手动指定 --models m1,m2 与 --contexts m1=200k；加 --test 顺手验收）
   hbus provider add my-relay --name "我的中转" --openai https://relay.example/v1 --api-key <key> --discover --test
   ```
   - 若同一中转站同时提供 OpenAI 与 Anthropic 入口，可在同一条 `add` 命令里同时传 `--openai <url> --anthropic <url>`，一次配置覆盖全部支持工具。
   - 若用户已在 Shell 导出环境变量，优先用 `--api-key-env RELAY_API_KEY` 避免明文进入命令行历史。
3. **增量维护已有渠道（绝不误清空未传字段或原密钥）**：
   ```bash
   hbus provider show my-relay                                                 # 查看完整地址、模型、上下文与 CLI 适配矩阵
   hbus provider update my-relay --api-key <新密钥>                             # 仅更换密钥，保留所有旧地址与模型
   hbus provider update my-relay --anthropic https://relay.example/anthropic   # 补配 Anthropic 端点，保留原 OpenAI 端点
   hbus provider update my-relay --add-models gpt-5,deepseek-r1 --contexts gpt-5=1m
   hbus provider test my-relay --types codex,dsh                               # 针对指定工具实测连通性
   ```
4. **派活选用与解绑恢复**：`hbus run --cli codex --provider my-relay --model <id> "任务内容"`（详细参数随时运行 `hbus provider --help` 查询）。删除渠道或移出某 CLI 支持时，若存在忙碌/排队中的绑定会话会被安全拒绝；空闲绑定会话则自动解绑并标记 `reconfig`，下次启用前通过 `hbus thread update <topic|key> --provider <新渠道> --model <模型>` 或 `--native` 重选即可。
5. **自定义角色由代理一键代配（免人工开网页）**：当用户写好一份角色 `.md` 文件（支持标准 YAML frontmatter 写 `name` / `role` / `cautions` / `cli` / `model` / `dir` / `isolate`，或普通 Markdown 带首行 `# 标题`）时，直接运行 `hbus role add --file <路径.md>`（自动按文件名或 frontmatter 提取角色 ID 并剥离 frontmatter 避免重复包装，也可用 `--name` / `--cautions` / `--cli` / `--model` 覆盖），即可立即在 `hbus run --role <id>` 中使用。

---

## 六、设备码官方登录两步交接（仅用户明确要求时使用）

<!-- BEGIN:PLAYBOOKS_DEVICE_LOGIN_SUPPORTED -->
`hbus` 绝不会替用户自动登录，也不会在体检或派活报错时自动触发登录；仅当用户明确要求登录支持无头设备码的 7 款工具（`codex` / `doubao` / `grok` / `kimi` / `mcode` / `opencode` / `qoder`）时，严格按下面两步配合（避免代理一边阻塞等待、用户一边看不到链接而卡死）：
<!-- END:PLAYBOOKS_DEVICE_LOGIN_SUPPORTED -->

1. **第一步（立刻交接链接/设备码或登录二维码）**：运行 `hbus auth login <cli>`（可选参数：`kimi` 支持 `--region mainland-cn|global`，`mcode` 支持 `--region cn|global`，`opencode` 默认 `openai` 无头预设或显式传 `--provider <p> --method <m>`）。命令几秒内即返回官方授权链接与一次性设备码（`qoder` 为一键远程确认链接，无单独设备码；`doubao` 输出本地临时二维码图片路径 `qrImage` 供豆包 App 扫码确认）。**拿到输出后立刻把链接/设备码或二维码图片路径发给用户，停下来等待用户自行完成确认——切勿在用户还没看到链接或二维码时紧接着调用 `hbus auth wait`。**
   - **Windows 沙盒防呆**：在 Windows 宿主代理的短命令沙盒里，若本机尚未运行常驻守护进程，短命令退出时会连带回收刚顺带拉起的守护进程与登录轮询子进程；发起前先以常驻后台方式拉起守护进程（或请用户在独立终端运行 `hbus ui` 保持常驻），并在发完链接后顺手执行一次 `hbus auth status <cli>` 确认后台确实处于 `waiting` 状态再把链接交给用户。
2. **第二步（用户确认后验收或取消）**：用户告知已在浏览器点完确认后，运行 `hbus auth status <cli>`（或 `hbus auth wait <cli> --timeout 60`）确认状态为已完成即可继续派活；若用户中途放弃或需切换区域，运行 `hbus auth cancel <cli>` 立即结束并回收后台进程。
<!-- BEGIN:PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED -->
3. **边界与不支持的工具**：授权链接与设备码仅暂存守护进程内存、终态立即擦除、绝不写盘或日志；`agy` / `claude` / `codebuddy` / `dsh` / `pi` / `stepcode` / `zcode` 不支持无头设备码交接，直接指引用户在原终端完成官方登录或改用第三方渠道；受管子代理无权执行任何 `hbus auth` 命令。
<!-- END:PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED -->

---

## 七、交卷复核铁律

子代理返回“已完成”**不等于最终验收通过**。主控在向用户汇报前务必完成：
1. 核对关键改动文件与变更范围，确认没有改坏无关代码或留下遗留调试文件；
2. 必要时由主控亲自执行一次测试/构建命令，或独立派 `--role tester` 做二次验证；
3. 向用户汇报时先给结论，明确交代改动内容、验证结果以及任何残余风险。
