# Harness Bus 架构手册

## 一、总体拓扑

![Harness Bus 架构一览](assets/architecture.png)

一个本地单例常驻守护进程（`agentd`）统一托管全部原生编码代理的协议连接池、命名会话与运行记录，向上服务**统一命令行主入口（`hbus` + 一主三辅分层技能，自动分发至 12 类客户端及共享技能目录）**与**按需随开随关的轻量仪表盘（Web）**，向下通过可插拔原生协议驱动层（ACP / RPC）直连 **11 款原生编码 Harness**（8 款 npm 分发 + 3 款独立二进制 `agy`/`grok`/`stepcode`，按厂商独立子目录持续扩展）。

```
┌───────────────────────────────────────────────────┐    ┌───────────────────────────────────────────┐
│ 唯一主入口：hbus 统一命令行 + 一主三辅分层技能      │    │ 按需轻量仪表盘（React + Vite 左树全展开）   │
│ · 高频协作：list / models / run / fanout           │    │   ── /api (34) + SSE ──► backend（单进程）  │
│             tail / wait / cancel                   │    │ · 全局活跃透视 · 隔离收编 · 渠道/角色配置  │
│ · 会话管理：thread（含 diff/absorb/discard/isolation│    │ · 工程方格纸笔记本主题（浅/深/自动切换）  │
│             /recover/transcript/queue）            │    │                                           │
│ · 运维升级：role / init / ps / ui / provider       │    │                                           │
│             doctor / logs(离线) / restart / stop   │    │                                           │
│             upgrade / uninstall                    │    │                                           │
└────────────────────────┬──────────────────────────┘    └─────────────────────┬─────────────────────┘
                         │                                                     │
                         └──────────────────────────┬──────────────────────────┘
                                                    │ 本地命名管道 / Unix Socket（@harness-bus/agentd/client）
                                                    ▼
┌─────────────────────────────────────────────────────────────────────────────────────────────────┐
│ agentd（单例常驻守护进程，按需后台自启，空闲回收，有在途任务拒绝停机）                                │
│                                                                                                 │
│  · core/threads    工作目录防逃逸、按需自建命名会话（15/20 双 LRU）、1:1 上下文、自动工作树隔离      │
│  · core/pool       AcpClient 常驻进程池（串行排队、进程级渠道隔离、上游重连可见性与有界熔断自愈）    │
│  · core/prompts    精简执行者基础守则 + 6 套官方内置角色 + 工作区/全局多级覆盖                      │
│  · core/providers  9 款 CLI 进程级第三方渠道透明注入、模型族思考格式推导与明文脱敏                 │
│  · core/records    转录 JSONL、预写日志、3000 字裁剪、5 MB 日志轮转/512 KB 尾读、审计与指标       │
│  · daemon/         4 模块 50 项操作表（threads 19 / run 4 / providers 5 / system 22）、护栏与事件环│
└────┬────────┬────────┬────────┬────────┬────────┬────────┬────────┬────────┬────────┬────────┬────┘
     │ ACP    │ ACP    │ ACP    │ ACP    │ ACP    │ ACP→RPC│ ACP    │ ACP    │ ACP    │ ACP    │ ACP→RPC
     ▼        ▼        ▼        ▼        ▼        ▼        ▼        ▼        ▼        ▼        ▼
   mcode     dsh   opencode  claude   codex     pi      kimi     agy     qoder    grok   stepcode (11 款，持续扩展)
```

### 为什么采用「统一命令行 + 一主三辅分层技能」直连单例守护进程
1. **免改私有配置、免重启、平时零上下文税**：`hbus` 作为系统普通可执行命令被任意具备终端能力的原生客户端直接调用；一主三辅分层渐进式技能由随升级自动刷新的 **3 份官方文件**（`SKILL.md`、`references/routing.md`、`references/playbooks.md`）与最高优先级、升级永不覆盖的 **1 份个人定制文件**（`references/custom.md`）组成，由 `skill-install.mjs` 自动识别并分发至 **12 类目标**（`shared` `~/.agents`、`agy`、`claude`、`codex`、`dsh`、`kimi`、`mcode`、`opencode`、`pi`、`qoder`、`grok`、`stepcode`，全面尊重 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`DSH_HOME`、`KIMI_CODE_HOME`、`MINIMAX_DATA_DIR`/`MINIMAX_CONFIG_DIR`、`XDG_CONFIG_HOME`/`XDG_DATA_HOME`、`PI_CODING_AGENT_DIR`、`QODER_CONFIG_DIR`、`GROK_HOME`、`STEP_CODING_AGENT_DIR` 等自定义主目录环境变量）；
2. **原生继承子进程环境与工作目录**：命令行子进程天然携带当前目录（亦支持 `-C`/`--cwd` 与 `HBUS_CWD`）与 `HARNESS_BUS_MANAGED_AGENT` / `HARNESS_BUS_MANAGED_TOKEN` 标记，实现免建项委托、防套娃成环与受管子代理权限隔离；
3. **超时自动体面转异步**：`hbus run` 默认短时同步等待（90s）、`hbus fanout` 默认 180s（可用 `--sync-wait` 覆盖），超时绝不取消后台任务，体面退出并返回 `jobId` 与当前阶段，随后由 `hbus wait` / `hbus tail` 零延迟事件收结果；
4. **单包零依赖发行与驱动版本保鲜**：通过 `npm run release:build` 将运行时五包与预构建静态仪表盘收口为单一公开 npm 包 `@leavewhite9088/harness-bus`（提供 `hbus` 与 `harness-bus` 命令）；由 `scripts/release.mjs` 负责全仓版本校验（`npm run release:check`）与五步门禁发版流水线（`npm run release:prepare <ver> -- --sync-drivers`），由独立脚本 `scripts/release-drivers.mjs` 负责推荐 CLI npm 版本在线巡检与批量同步（`npm run release:drivers [-- --update]`）；终端交互内置 24 小时缓存的后台更新检测，并支持 `hbus upgrade` 一键平滑升级与技能刷新。

---

## 二、开发态六包与单向分层

| 包名 | 入口 | 职责边界 |
| --- | --- | --- |
| `@harness-bus/catalog` | `packages/catalog/index.mjs` | Layer 0 纯数据零依赖上游清单：集中声明全部 **11 款**原生 CLI 的包名/独立二进制及已验证版本、目录与环境变量规则、凭据与提示线索、12 类技能分发目标、模型族正则、能力分组、渠道协议与仪表盘主题色，零文件/进程 I/O |
| `@harness-bus/drivers` | `packages/drivers/index.mjs` | 可插拔原生驱动层（仅依赖 `@harness-bus/catalog`）：按厂商一工具一子目录（`<cli>/index.mjs`），当前收录 **11 款**原生 CLI（8 款 npm 分发 + `agy`/`grok`/`stepcode` 3 款独立二进制），公共探测与辅助函数收口在 `shared/`，协议与渠道探活收口在 `probes/`，封装启动命令、无头沙盒对齐、规则注入、进程级第三方渠道配置生成、登录状态解析、上游告警解析、模型探活与用量读取 |
| `@harness-bus/preflight` | `packages/preflight/bin/preflight.mjs` | 只读离线体检与清单落盘，探测本机 Node 包、平台可选依赖（支持 `CODEX_PATH` / `CODEX_BINARY_PATH` 覆盖）与独立二进制版本（含 Step Code 与 Smallstep 重名区分），支持 `--probe` 零消耗握手校验 |
| `@harness-bus/agentd` | `daemon/agentd.mjs`、`client/index.mjs`、`cli/hbus.mjs` | 核心常驻守护进程（**50 项**操作）、管道客户端（含离线 `agentd.log` 512 KB 尾读与启动 5 MB 轮转）、自动 Git 工作树隔离引擎、`hbus` 统一命令行、12 端分层技能分发器与平滑升级器 |
| `@harness-bus/backend` | `packages/backend/src/server.mjs` | 仅监听本地回环的 HTTP + SSE 薄网关（**34 条** `/api` 端点：33 条 REST + `GET /api/events` SSE），执行 `Host`/`Origin`/`Sec-Fetch-Site`/`X-Harness-Bus` 校验、守护进程断线自动重连，并支持单进程静态托管 `web/dist`（缺产物返回带构建命令提示的 `503`） |
| `@harness-bus/web` | `packages/web/src/main.tsx` | 采用工程方格纸笔记本与钢笔靛蓝统一主题配置（`theme.css`，`#2c5896` / 深色 `#6da0e0`，支持浅色 / 深色 / 自动切换）的左树全展开极简实时仪表盘：全局透视各目录活跃会话与上游重连状态、隔离工作树角标与净改动收编/放弃、人工插话接管与强停、Markdown 本地路径一键复制、静态合并面板防旧块缓存失效、第三方渠道与角色管理 |

### `packages/agentd/core` 单向有向无环依赖（由 `layers-test.mjs` 静态守卫）

```
core/base                                        ◄── records, prompts, pi, env
core/base + core/env                             ◄── providers
core/base + core/records + core/env + providers  ◄── pool（support -> acp -> 顶层池管）
core/base + prompts + records + env + providers + pool ◄── threads
```

### 守护进程 50 项操作表与后端 34 条 `/api` 端点（由 `ops-test.mjs` 全自动双向校验）

- **`daemon/ops/`（4 模块互不导入，共 50 项）**：
  - `threads.mjs`（19）：`thread.list`、`thread.get`、`thread.resolve`、`thread.update`、`thread.remove`、`thread.start`、`thread.probe`、`thread.recover`、`thread.new`、`thread.diff`、`thread.absorb`、`thread.discard`、`thread.isolation`、`thread.orphans`、`thread.transcript`、`thread.cancel`、`thread.queue`、`thread.queue.clear`、`thread.promote`
  - `run.mjs`（4）：`run`、`fanout`、`tail`、`wait`
  - `providers.mjs`（5）：`provider.list`、`provider.discover`、`provider.save`、`provider.remove`、`provider.test`
  - `system.mjs`（22）：`hello`、`events.since`、`receipts`、`stats`、`audits`、`metrics`、`health`、`logs`、`cli.models`、`cli.effort`、`auth.check`、`auth.login.start`、`auth.login.status`、`auth.login.wait`、`auth.login.cancel`、`role.list`、`role.get`、`role.save`、`role.remove`、`subscribe`、`unsubscribe`、`daemon.shutdown`
- **`packages/backend/src/server.mjs`（共 34 条，前端调用与后端路由 100% 匹配）**：
  - 系统与元数据（7）：`GET /api/health`、`GET /api/metrics`（支持 `?format=prom`）、`GET /api/receipts`、`GET /api/stats`、`GET /api/audits`、`GET /api/models`、`GET /api/effort`
  - 会话、调度与隔离工作树（18）：`GET/POST /api/threads`、`GET/PATCH/DELETE /api/threads/:key`、`POST /api/threads/:key/{run,start,probe,recover,cancel,promote,queue/clear,reset,absorb,discard}`、`GET /api/threads/:key/{tail,transcript,diff}`
  - 第三方渠道（5）：`GET/POST /api/providers`、`POST /api/providers/discover`、`DELETE /api/providers/:id`、`POST /api/providers/:id/test`
  - 角色模板（3）：`GET /api/roles`、`PUT/DELETE /api/roles/:id`
  - 实时事件流（1）：`GET /api/events`（SSE，20s 心跳、8 MB 背压断连与断线自动重连同步）

---

## 三、命名会话与上下文连续性模型（`core/threads`）

- **按需自建、去固定席位**：派活时以当前工作目录 `cwd` 自动归一化归属 `workspaceId`；
- **命名会话（`--topic`）与双 LRU 生命周期**：同目录首次提及主题名（支持中英文）自动创建会话并落盘 `workspaces/<wsId>/threads.json`，每个目录滚动保留最多 **15 个**活跃命名会话；后续同模块连续问题点名同一主题自动命中原生上下文续聊与上游提示词缓存，忙碌时自动排队；
- **一次性临时会话**：不传 `--topic` 自动创建临时会话支持同目录并发扇出，近期最多保留 **20 个**（24 小时）供复盘，超出上限或空闲超时自动停机并从进程池与内存转录缓存同步回收；
- **会话与底层上下文严格一对一 + 唯一改配通路（单一真相 + 仅限空闲）**：
  - **严格一对一**：每个会话永远只绑定唯一一个底层上下文编号（记录在 `threads.json`），不存在会话内跨历史上下文切换、列表、重命名或删除单个历史上下文，也不允许在派活请求中指定任意 `sessionId`；需要新话题直接新建命名会话，需要在原会话上清空记忆则仅在空闲态执行「重置上下文」（`hbus thread reset` 或 `hbus run --reset`）；
  - **唯一配置真相与唯一改配通路**：会话落盘配置（`threads.json`）是工具、角色、模型、推理强度与供应商的唯一真相，全仓彻底禁用在线热切换；无论来自仪表盘设置、`hbus thread update` 还是带配置参数的 `hbus run`，统一走 `updateThread` 单一通路——忙碌或有排队任务时一律拒绝修改配置与重置上下文，空闲态修改后安静停掉旧进程、下一轮按新配置干净重拉并续接原对话；
  - **渠道解绑重选保护（`providerDetached`）**：当用户删除某第三方渠道，或修改渠道导致其不再支持某 CLI/协议时，若绑定会话正处于忙碌或排队中则拒绝变更；若全部空闲则自动停旧进程、清理隔离配置目录并在会话落盘 `providerDetached` 标记（`hbus ps` 显示 `reconfig`，Web 界面与 CLI 显式提示）；在用户通过 `hbus thread update <topic|key> --provider <id> --model <m>` / `--native` 或仪表盘重新选定供应商和模型前，`assertThreadConfigured()` 会阻止该会话误以错误配置启动；
  - **同会话纯队列**：队列仅串行排布当前唯一会话的待发消息（支持 `hbus thread queue list|clear|promote` 管理），插队只调先后顺序；连通性预检在独立临时进程内完成，绝不污染真实会话。
- **换工具简洁策略**：会话原地切换 CLI 时（仅限空闲态）停旧进程、清空旧 `sessionId`、兼容清理不匹配渠道并由新工具开干净上下文，旧转录日志保留在磁盘供查；
- **多级角色覆写**：读取优先级为工作区 `.harness-bus/roles/<id>.md` → 全局 `~/.harness-bus/global/roles/<id>.md` → 历史 `~/.harness-bus/global/templates/<id>.md`（只读兜底）→ 官方 6 套内置角色；通过接口、CLI（`hbus role add|save [id] --file <角色.md>`，自动解析 Markdown frontmatter 与标题）或网页保存角色时原子写入 `global/roles/` 并自动清理 `global/templates/` 同名历史副本；
- **自动 Git 工作树隔离（`core/threads/worktree.mjs`、`git.mjs`、`copy-ignored.mjs`、`workspace-config.mjs`、`ports.mjs`、`hooks.mjs`、`orphans.mjs`）**：Git 仓库下 `coder`/`debugger`/`tester` 等写码角色（或显式 `--worktree`/`--base`）默认进入外置固定槽位（`<DATA_DIR>/workspaces/<wsId>/worktrees/<threadId>`），基于主目录当下含未提交改动的起点快照隔离开发；支持 `.worktreeinclude`/`.env*` 双条件小配置拷贝、本机私有 `isolation.json` 共享依赖快捷链接（拆房一律先解绑全部链接再删工作树）与 `setup`/`cleanup` 钩子、独占 10 端口段分配、零锁净改动查看、三方无痕收编回当前分支（含防误伤回退点与流派 A 冲突交回）、拆后同路径按需重铺保持长线 `sessionId`、后台零落盘只读漂移冲突与超期自动清理以及 `hbus doctor --prune-worktrees` 宕机孤儿安全修剪；受管子代理在隔离房间内被严格锚定到自身槽位且无权执行收编、放弃、隔离配置或孤儿清理。
- **两棵顶层数据目录与有界日志**：本地数据目录（默认 `~/.harness-bus`，支持 `AGENTD_DATA_DIR` 覆盖）顶层仅保留 `global/`（全局渠道、角色、体检清单、更新缓存与 `agentd.log`）与 `workspaces/<wsId>/`（会话清单、转录、运行日志、预写日志、回执与长回复附件），旧版 `projects/` 目录在守护进程启动时自动无损迁移合入 `workspaces/`；`agentd.log` 在后台拉起守护进程前自动检测 **5 MB** 上限（`DAEMON_LOG_MAX_BYTES`）并轮转为单份 `agentd.log.1` 备份，线上 `logs` 操作与离线 `hbus logs` 共享 `readTailLines`（单次最多读取末尾 **512 KB**，`LOG_TAIL_MAX_BYTES`），守护进程未启动时也可离线查日志而不拉起守护进程。

---

## 四、产品边界与零侵入原则（只做外围，不改宿主）

- **外围编排定位**：Harness Bus 是多款原生编码代理的轻量协同总线，所有会话、转录、审计与渠道凭据均独立保存在 `~/.harness-bus`（可用 `AGENTD_DATA_DIR` 覆盖），支持随时无痕卸载（默认 `hbus uninstall` 会保留用户修改过的 `references/custom.md`，加 `--force` 彻底清理）；
- **第三方渠道严格限定进程级无痕隔离（`scope: 'process'`）**：当前 **9 款 CLI** 支持进程级第三方渠道注入（`claude` 走 Anthropic；`codex`/`dsh`/`kimi`/`opencode`/`pi` 走 OpenAI；`mcode`/`grok`/`stepcode` 双协议均支持），仅允许通过当前子进程环境变量或 `~/.harness-bus` 下的独立临时配置目录生效，**严禁注册、改写或清理任何 CLI 在用户主目录下的真实全局配置文件**，且严禁在配置或日志中回显明文 API Key；
- **不支持进程隔离的工具一律走自带配置**：`agy` 与 `qoder`（以及后续暂不支持进程隔离的新增工具）在 Harness Bus 中保持原生自带登录，由用户在对应 CLI 自身完成授权后即可原样自由调用其全部模型。

---

## 五、高可靠底层机制（完整继承与加固）

1. **双向 JSON-RPC 方法优先分流**：`transport.mjs` 与驱动探活层 `probes/acp.mjs` 均优先分流含 `method` 的入站帧（如权限审批），再匹配挂起响应，避免双向编号碰撞；
2. **上游重连可见性与有界异常自愈**：
   - **上游重连透视与熔断**：`RunTracker` 实时解析 ACP `session_info_update` 中的上游重连告警（含 Codex / JetBrains Air / 通用 `willRetry` 元信息），立即在 `hbus ps`、`hbus tail` 与 Web `ChatHeader` 展示 `reconnecting` 阶段、重连次数与原因；若连续重连无实质产出达到阈值（`AGENTD_MAX_UPSTREAM_RETRIES`，默认 `3` 次），传输层主动熔断取消并触发受控重启重挂自愈，防止后台无限静默重试；
   - **四层异常自愈**：僵尸会话锁自动重启重挂、上游闪断与上游重连熔断指数退避续跑（上限 `MAX_NET_RETRIES = 2`）、中途静默卡死有界重启续接（上限 `1` 次）、纯思考/伪文本工具调用半途停摆自动追问（上限 `2` 次），以及软硬双阶段超时（15s 宽限 + `killTree` 整树回收 + 3 次熔断，`hbus thread recover` 手动解除）；
3. **预写日志崩溃对账**：未闭合任务重启仅记 `interrupted` 通知，绝不后台静默重投带副作用的编码任务；
4. **最外层三道统一总闸门与运行防阻塞**：
   - **本地网页入口总闸**：容器反代透传原始 `Host` 并拒接非本机域名；本地网关在最外层统一校验本机域名（容器内部名仅按 `BACKEND_ALLOW_GATEWAY_HOST=1` 显式开启）、`Sec-Fetch-Site` 跨站拦截，并对全部状态变更请求强制要求 `application/json` 与 `X-Harness-Bus: 1` 自定义请求头，一步封堵浏览器跨站与跨端口伪造执行；
   - **受管子代理身份与权限总闸**：拉起受管子进程时注入一次性随机令牌（服务端仅存哈希、日志自动脱敏），请求进守护进程最外层由 `daemon/guard.mjs` 核验并强制锁定身份与唯一工作区、先于落盘执行深度与环路校验并将所有拒绝事件写入 `audit.jsonl`；命令行入口统一拦截受管代理执行 `ui`/`init`/`upgrade`/`update`/`uninstall`/`restart`/`stop`/`logs` 及 `thread recover`；无任务编号全局变更事件仅推给显式订阅的非受管连接，绝不跨区广播（信任边界：面向本机同系统账号下的协作防呆、提示词注入防越权与跨区伪造防护，并非操作系统级硬沙盒）；
   - **守护进程单例抢占与停机排空总闸**：启动严格遵循「先独占抢占通信管道（POSIX 失效管道清理加互斥锁文件），再执行日志清理与崩溃对账」，并发败出进程不触碰磁盘；容器拆分网关默认关闭按需拉起守护进程防双脑；停机立即关闭监听入口进入排空态后再整树回收子进程；所有渠道注入与测试均在隔离临时目录内完成，不阻塞守护进程、不污染宿主环境。
