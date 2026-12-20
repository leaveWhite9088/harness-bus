# 项目报告 · Harness Bus

- **项目**：Harness Bus——本地原生 AI 编程 Harness 运行时与协议协作总线
- **仓库地址**：`https://github.com/leaveWhite9088/harness-bus.git`
- **接入与使用的 Harness（11 款）**：MiniMax Code（`mcode`）、DeepSeek Harness（`dsh`）、OpenCode（`opencode`）、Claude Code（`claude`）、OpenAI Codex（`codex`）、Pi（`pi`）、Kimi Code（`kimi`）、Google Antigravity（`agy`）、Qoder（`qoder`）、Grok Build（`grok`）、Step Code（`stepcode`）——其中 8 款经 npm 分发、3 款为独立二进制（`agy`、`grok`、`stepcode`）；9 款支持进程级隔离的第三方兼容渠道（`claude` 走 Anthropic，`codex`/`dsh`/`kimi`/`opencode`/`pi` 走 OpenAI，`mcode`/`grok`/`stepcode` 支持双协议），`agy` 与 `qoder` 走原生自带登录
- **快照日期**：2026-12-07

> 本文档为 2026-12-07 阶段的全仓质量、评审、安全与交付历史快照报告，保留当时的门禁与实测基线记录；最新架构红线与当前源码状态请以根目录 [AGENTS.md](../AGENTS.md) 为准。

---

## 1. 一句话介绍

Harness Bus 将 11 款异构原生编码 CLI 统一收编至同一个本地常驻守护进程池，通过统一命令行（`hbus`）+ 一主三辅分层渐进技能（`SKILL.md` + `references/routing.md` / `playbooks.md` / `custom.md`，自动覆盖 12 类客户端及共享技能目录并尊重各 CLI 自定义主目录环境变量）+ 按需启动的工程方格纸笔记本风格轻量仪表盘（`hbus ui`，支持浅色/深色/自动切换），在零侵入宿主客户端的前提下提供有记忆的命名工作线、多路并行会审、模型探测、上游重连熔断自愈、平滑升级与随时人工接管。

---

## 2. AI 写了什么与工程治理体系

除业务代码外，工程治理与自动化验证体系如下：

- **规则与架构手册**：根目录 [AGENTS.md](../AGENTS.md)、[README.md](../README.md) 与 [SETUP_FOR_AI.md](../SETUP_FOR_AI.md)。
- **自动化测试与安全反例套件**：
  - `packages/agentd/test/unit/`（**44 套**自动发现单元与契约测试，由 `scripts/run-unit.mjs` 全量执行）：含 `layers-test.mjs`（严格单向分层、`cli/` 零 `core/`、`daemon/` 零业务 `fs`、全图零静态循环）、`ops-test.mjs`（**40 项**守护进程操作表 + **30 条**后端 `/api` 路由与 **26 处**前端调用全自动双向扫描）、`boot-purity-test.mjs`（零导入期副作用守卫）、`threads-test.mjs`（命名与临时工作线、并发锁、1:1 会话、唯一改配通路、`providerDetached` 解绑重选、队列与防套娃/防成环回归）、`cli-test.mjs` / `cli-arg-guard-test.mjs` / `auth-probe-test.mjs` / `open-browser-test.mjs`（`hbus` 全子命令、按命令参数守卫与防漂移校验、11 端登录状态探测与守护进程环境变量缺口提示、无浏览器打开器与命令行子进程异常事件容错、离线 `logs`、角色 `.md` 导入、12 端分层技能分发与自定义主目录环境变量、每日缓存升级回归）、`security-audit-test.mjs`（**32 项**越权、令牌鉴权、跨源密钥隔离、跨工作区拦截、符号链接防逃逸与审计告警反例）、`hardening-p0-test.mjs` / `hardening-batch2-test.mjs` / `hardening-batch3-test.mjs`（崩溃快速失败、停机防孤儿进程、断管与异常 JSON 防护、排空停机时序、空闲停机竞态、冷启动可取消、子目录锚定续聊、工具轨迹防误报卡死、事件环重置信号、运行期残缺依赖实时拦截、断连定时器回收、命令行参数/管道与退出码一致性回归）、`stepcode-adapter-test.mjs`（Step Code 独立二进制 RPC 适配、无头权限弹窗自动应答、`agent_settled.failure` 失败上报与流式增量回归）、`run-tracker-test.mjs` & `nudge-test.mjs`（上游重连可见性、`AGENTD_MAX_UPSTREAM_RETRIES` 熔断与静默卡死自愈）、`data-layout-test.mjs`（两棵顶层目录与 `agentd.log` 5 MB 轮转 / 512 KB 有界尾读）、`release-script-test.mjs`（版本同步与驱动 npm 最新版巡检）、`unix-socket-path-test.mjs` / `apfs-case-path-test.mjs` / `upgrade-prefix-test.mjs`（macOS / POSIX / Windows 安全启动跨平台兼容回归）、`interrupted-recovery-test.mjs`、`atomic-fs-test.mjs`、`stuck-tool-test.mjs`、`forced-stop-test.mjs`、`stop-guard-test.mjs`、`queue-test.mjs` 等。
  - `packages/drivers/test/drivers-test.mjs`（11 端驱动契约、子目录单入口守卫、探活双向编号防碰撞与渠道协议回归）。
  - `packages/preflight/test/preflight-test.mjs`（只读离线包/独立二进制探测、平台可选依赖核验、`CODEX_PATH` 覆盖、Step Code 与 Smallstep 重名区分及认证提示回归）。
  - `packages/backend/test/api-test.mjs`（**39 项**本地网关路由、安全头、静态资源托管、`no-store` 防旧包缓存、SSE 断连保活、端口占用友好提示与缺产物 `503` 引导测试）。
  - `packages/web/test/web.test.ts`（**9 项**前端存储容错、会话块分组/窗口裁剪、防抖调度、端点提示、格式化、主题切换、Markdown 本地路径链接分类、实时事件总线与 `X-Harness-Bus` 请求头单元测试）。
- **压测、安全门禁、独立发包与容器编排**：
  - `scripts/release.mjs`（全仓版本一致性门禁 `release:check`、五步门禁发版编排 `release:prepare`）、`scripts/release-drivers.mjs`（驱动推荐 npm 版本巡检与一键更新 `release:drivers`）、`scripts/build-release.mjs`（零运行时依赖公开单包 `@leavewhite9088/harness-bus` 构建器）、`scripts/bench.mjs`（工作线与回执接口压测）、`scripts/check-security.mjs`、`scripts/security-allowlist.json`、`Makefile`、`docker/`（`Dockerfile`、`Dockerfile.dockerignore`、`docker-compose.yml`、`nginx.conf`）、`.github/workflows/ci.yml`。

---

## 3. AI 生成代码审核标准与闭环记录

### 3.1 七类核查问题与自动化判据

| 核查类 | 具体核查问题 | 检查手段 | 可观测判据 |
| --- | --- | --- | --- |
| **1. 接口入口** | 参数必填项与类型是否校验？是否拦截非本地 `Host`、跨站 `Sec-Fetch-Site` 与缺少 `X-Harness-Bus: 1` 的写请求？受管子代理是否经一次性令牌核验、`MANAGED_AGENT_ALLOWED` fail-closed 白名单与工作区绑定？返回体是否剔除明文凭证？ | `packages/backend/test/api-test.mjs`、`ops-test.mjs`、`security-audit-test.mjs`、`cli-test.mjs`、`cli-arg-guard-test.mjs` | 缺必填参数返回 `400`；未知路由 `404`；非本地 `Host` / 跨站写请求 / 缺自定义头 `403`；非 JSON 写请求 `415`；**30 条**后端 `/api` 路由、**26 处**前端调用与 **40 项**守护进程操作 100% 对齐；越权、跨工作区、超深度与自环委托一律拒绝并记入 `audit.jsonl` |
| **2. 业务逻辑** | 按需命名工作线（1:1 会话 + `updateThread` 唯一空闲改配通路）、多路并行扇出、软等待平滑转异步、`providerDetached` 安全解绑重选、单向核心依赖与零导入副作用是否完整？ | 对照 `AGENTS.md` + `layers-test.mjs`、`boot-purity-test.mjs`、`threads-test.mjs`、`cli-test.mjs` | `layers-test.mjs` 越界与静态循环均为 `0`；导入期零隐式读盘/填池；忙碌或排队态改配/重置/删渠道一律拒绝，空闲态解绑后强制重选再启用 |
| **3. 数据与持久化** | 落盘是否统一复用 `core/base/fs.mjs` 原子写盘或预写日志（`journal.mjs`）对账？`daemon/` 是否零业务磁盘读写？`agentd.log` 是否有界轮转与截尾？用户 `custom.md` 是否升级/默认卸载均保留？ | `atomic-fs-test.mjs`、`data-layout-test.mjs`、`interrupted-recovery-test.mjs`、`cli-test.mjs` | 原子落盘零残余临时文件；`agentd.log` 超过 5 MB 自动轮转单份 `.1` 备份，线上/离线读取统一限制 512 KB 尾窗；`SKILL.md` / `routing.md` / `playbooks.md` 随升级刷新而 `custom.md` 永不覆盖；崩溃重启仅记 `interrupted` |
| **4. 公共函数** | 进程树销毁（`killTree`）、共享客户端工具箱（`client/`）、跨平台二进制探测（`drivers/shared/`）、跨平台 IPC 管道隔离、僵尸感知存活探针与模型目录推导是否收敛且未吞异常？ | `packages/agentd/test/unit/`、`drivers-test.mjs`、`preflight-test.mjs` | `cli/` 仅经 `client/index.mjs` 通信；Windows 隔离数据目录自动哈希命名管道；Linux 容器 `init: true` 配合僵尸感知探针避免误判存活；边界值与空输入单测全绿 |
| **5. 错误处理** | CLI 启动重试、上游闪断退避续跑、上游重连告警透传与 `AGENTD_MAX_UPSTREAM_RETRIES` 熔断自愈、僵尸会话锁重启重挂、双向审批防碰撞、工具卡死强停与在途停机保护是否闭环？ | `forced-stop-test.mjs`、`stuck-tool-test.mjs`、`nudge-test.mjs`、`run-tracker-test.mjs`、`start-retry-test.mjs`、`drivers-test.mjs` | `session_info_update` 重连告警实时呈现在 `ps`/`tail`/Web UI；连续重连达阈值（默认 3 次）或中途静默卡死触发有界重启续接；卡死触发强停与整树回收；双向帧严格 `method` 优先分流 |
| **6. 安全** | 是否防范跨工作区越权、受管代理篡改工作线/重置上下文/重启守护进程、悬空符号链接逃逸与 `!` 前缀命令注入？第三方渠道是否严守进程级隔离（`scope: 'process'`）？凭证落盘与返回是否脱敏？ | `npm run check:security`（`check-security.mjs` + `security-audit-test.mjs`） | 未登记高危/严重漏洞 `0` 条；历史/源码/前端产物/日志明文密钥 `0` 命中；接口仅返回掩码 `keyHint`；严禁 `scope: 'global'` 或改写宿主配置 |
| **7. 性能** | 长对话与超长回复是否支持游标分页与 3000 字头尾裁剪（`core/records/reply.mjs`）？前端长对话是否窗口切片渲染？事件广播是否去重并清理完结任务订阅？进程池与双 LRU 工作线是否有上限？ | `reply-test.mjs`、`compaction-test.mjs`、`threads-test.mjs`、`packages/web/test/web.test.ts`、`scripts/bench.mjs` | 严格受 `maxProcesses()` 与双 LRU（15 命名 / 20 临时）限制；订阅去重无双倍刷新；`GET /api/receipts` P95 `< 16 ms`、错误率 `0%` |

### 3.2 闭环代码审核记录（十三份实证）

| # | 用什么手段查 | 查了什么 | 怎么判的 | 发现与闭环结果 |
| --- | --- | --- | --- | --- |
| **01** | 单测 `queue-test.mjs` | 并发排队取消收尾状态与进程退出清理 | 取消并排空后 `inflight === 0` 且等待队列为空 | 修复旧私有字段引用与同步退出句柄异常，队列断言常驻全绿 |
| **02** | 自审 + `security-audit-test.mjs` | 多工作区回执隔离、受管代理令牌鉴权与权限白名单 | 0 跨工作区泄漏、越权拒绝 100% 写入 `audit.jsonl` | 升级 `guard.mjs` 为一次性随机令牌哈希校验 + `MANAGED_AGENT_ALLOWED` fail-closed 白名单并补全告警联动 |
| **03** | `scripts/bench.mjs` 并发压测 | 千条历史回执高并发检索延迟 | 错误率 `0%`、P95 `< 25 ms` | 为 `readReceipts` 引入 `(size, mtimeMs)` 写穿缓存，吞吐提升 5 倍+，工作线与回执接口压测 P95 `7.6–21.2 ms`、错误率 `0%` |
| **04** | 人工确认 + `journal.mjs` 恢复对账 | 异常中断未闭合编码任务的重启策略 | 严禁静默重投带副作用任务，幂等记 `interrupted` | 固化为 `AGENTS.md` 铁律第 7 条并由 `interrupted-recovery-test.mjs` 守卫 |
| **05** | 架构瘦身与 PR #1 全量验证 | 移除旧重型 `projects`/`dispatcher`/`mcp`/`specs`，落地 `core/threads`、`hbus` CLI、左树全展开仪表盘与零依赖发布包 | 全仓净瘦身 6,400+ 行，单测 + 安全门禁 + Docker/Compose CI 全绿 | 经 GitHub Actions `gate-and-build` 绿灯合入 `main` |
| **06** | 独立只读架构审计 + 18 项实虫复现清零（PR #2） | 深查主干命令行、探活、权限隔离、实时事件、进程池回收与真实浏览器交互 | 18/18 复现脚本全数转绿并固化为永久回归单测，CI 纳入后端与前端类型检查 | 一次修复 `hbus tail/cancel` 真实 `jobId` 误判、`cli.effort` 传参错位、`probe.mjs` 未捕获拒绝、受管代理三处越权绕过、事件回调回接与订阅去重、超 20 临时线程池回收、`wait` 误报失败及网页端 4 项交互缺陷 |
| **07** | Batch 1 回归与多端实测（PR #22） | 驱动兼容性、第三方渠道协议探测、`fanout`、升级时序与空闲定时器 | 覆盖 `claude`/`dsh`/`mcode`/`opencode`/`pi` 驱动、协议降级与升级回归 | 补齐 OpenAI `/responses` 与 `max_completion_tokens` 预检兼容、修复 `hbus upgrade` 先重启旧守护进程再执行新 `init` 防协议错配覆盖技能、修正 `fanout` 与空闲回收边界缺陷 |
| **08** | Batch 2 易用性与状态一致性加固（PR #23） | CLI 工作线/历史/队列/角色管理补齐、渠道删除解绑、离线日志与 Web SSE 重连 | 新增 `cli-test.mjs`、`threads-test.mjs`、`api-test.mjs` 对应回归全绿 | 新增 `hbus thread`（后统一收口 `recover`/`transcript`/`queue`）、`role add|save|remove`（支持 `.md` 一键导入）及 `--native`；实现 `providerDetached` 安全解绑并提示重选；支持守护进程停机时离线读 `hbus logs`；补齐端口占用友好提示与缺 `web/dist` 的 `503` 构建指引；修复 Web SSE 断线重连后状态同步 |
| **09** | Layer 2 上游重连观测与有界自愈（PR #24） | `codex` 等上游频繁静默重连导致长耗时挂起且外界不可见 | `run-tracker-test.mjs`、`nudge-test.mjs`、`cli-test.mjs` 全绿 | 在 `RunTracker` 解析 ACP `session_info_update` 重连告警并透传至 `hbus ps` / `hbus tail` / Web `ChatHeader`（`reconnecting` 阶段与重连次数）；新增 `AGENTD_MAX_UPSTREAM_RETRIES`（默认 `3`）熔断器与有界重启重挂自愈（网络/上游重连上限 2 次、静默卡死上限 1 次） |
| **10** | Batch 3 全面加固、日志有界化与视觉/发版对齐（PR #25） | 日志增长治理、11 端技能分发、蓝图蓝视觉统一、驱动版本巡检与受管审计闭环 | 34 套核心单测 + 36 项后端测试 + 7 项前端单测 + 安全门禁全绿 | 落地 `agentd.log` 5 MB 启动轮转与 512 KB 有界尾读；技能分发扩至 11 端（补 `dsh`/`mcode` 并全面尊重自定义主目录环境变量）；Web 仪表盘配色统一为蓝图蓝（`#2b6cb0`/`#63b3ed`）并清理残留陶土色与死代码；新增 `npm run release:drivers` 与 `prepare --sync-drivers` 自动巡检/更新推荐 CLI 版本；补齐受管代理深度/环路/改配拒绝审计、`CODEX_PATH` 预检识别与 `pi` 适配器启动自检 |
| **11** | 脚本拆分与命令行模块拆薄收敛（PR #27） | 发版脚本职责解耦、工作线顶层命令收口、角色 `.md` 导入与 1251 行单文件拆分 | `layers-test.mjs` + `ops-test.mjs` + 34 套单测 + 独立包校验全绿 | 将推荐驱动巡检拆出至 `scripts/release-drivers.mjs`；将 `recover`/`transcript`/`queue` 收口至 `hbus thread`；支持 `hbus role add --file <角色.md>` 自动解析 frontmatter/标题/文件名 ID；将 `cli/commands.mjs` 拆薄为 6 个平级模块 |
| **12** | macOS 与 POSIX 跨平台四项修复（PR #26，社区贡献） | Unix 套接字 104 字节上限、APFS 大小写路径归一化、自定义 npm `--prefix` 升级与 POSIX `+x` 探测 | 新增 3 套跨平台回归（共 **37 套**核心单测），macOS / Windows / Linux 三端 CI 全绿 | 超长数据目录自动哈希回退短 socket 路径；优先 `realpathSync.native` 兼容大小写不敏感 APFS 卷；升级自动保留原安装前缀并用当前本地入口拉起重启/初始化；POSIX `findBinary` 校验 `X_OK` 执行权限并补齐 Windows `junction` 测试兼容 |
| **13** | Step Code 接入、前端统一视觉重塑与 20+ 缺陷清零（PR #28，v0.2.4） | Step Code 独立二进制 RPC 适配与无头规则生效、Web UI 工程方格纸笔记本主题统一、跨线程草稿/SSE 重连/懒加载旧块 404/Markdown 本地链接误开标签页等深度排查 | 38 套核心单测（新增 `stepcode-adapter-test.mjs`）+ 39 项后端测试 + 9 项前端单测 + 全栈 CI 与 npm 发包全绿 | 接入第 11 款驱动 `stepcode`（含双协议进程隔离渠道、Smallstep 重名区分与第 12 类技能目录）；收口 Web 主题至 `theme.css`（支持浅/深/自动切换）；改为静态打包面板、网关 `index.html` 加 `no-store` 防旧块 404，Markdown 本地路径改为一键复制提示，修复跨线程草稿串联、排队消息重复、模型/渠道保存竞态及 SSE 502 假死等 20+ 缺陷 |

---

## 4. 高风险三查（并发 · 事务崩溃一致性 · 权限隔离）

### 4.1 并发核查（单实例串行单飞、按需工作线串行锁与防环拦截）
- **检查脚本**：`queue-test.mjs`、`prompt-queue-test.mjs`、`start-retry-test.mjs`、`threads-test.mjs`、`packages/backend/test/api-test.mjs`
- **核查场景**：
  1. 同实例并发投递串行化与中途取消排队项，验证严格单飞、`ahead` 序号准确、结束后 `inflight === 0`。
  2. 多路并发调用 `thread.resolve` 与 `fanout` 同轮并发派发多客户端任务，验证 `withResolveLock` 守护进程级串行锁，确保同目录不重创工作区、临时线各获独立线程键且并发互不抢占。
  3. 跨端嵌套深度（默认 `maxDepth=1`）与调用链自环（`A -> B -> A`）在建线落盘前 100% 拦截且不遗留孤儿工作线；子进程冷启动最多重试 `3` 次防重试风暴。
- **关键通过输出**：
  ```text
    ✓ both finish in order & the second really started only after the first finished
    ✓ a waiting run can be cancelled & the cancelled prompt never reached the CLI
    ✓ concurrent thread.resolve calls share one workspace without duplicate creation
    ✓ daemon refuses circular self/ancestor delegation even when maxDepth=2 is enabled
  => ✓ QUEUED PROMPTS OK / ✓ START RETRY OK / ✓ THREADS OK
  ```

### 4.2 事务与崩溃一致性核查（预写日志对账、原子写盘与停机保护）
- **检查脚本**：`interrupted-recovery-test.mjs`、`atomic-fs-test.mjs`、`stop-guard-test.mjs`、`data-layout-test.mjs`、`audit-fixes-test.mjs`
- **核查场景**：
  1. 任务启动先写 `journal.jsonl` 的 `start` 帧，结束写 `end` 与 `receipts.jsonl`；启动对账先原子落盘 `interrupted.json` 再截断 `journal.jsonl`，注入强杀与半截损坏 JSON 行并连续两次重启验证幂等对账（仅生成 1 条 `interrupted` 回执与 1 次会话提示，二次重启绝不重复记账）。
  2. 全仓配置、模型列表、工作线元信息（`threads.json`）、供应商配置、用户角色及 12 端技能文件统一经原子写盘（PID+序号临时文件加原子 `renameSync`，失败清理残留）；`agentd.log` 启动前超 5 MB 自动轮转单份 `.1` 备份，线上与离线日志读取统一限制 512 KB 尾部字节预算。
  3. 存在活跃或排队任务时拒绝不安全停机、热重启、配置变更、重置上下文与删除占用渠道，保护在途现场。
- **关键通过输出**：
  ```text
    ✓ only tasks without an end are reported  (j1,j3)
    ✓ a half-written line is ignored
    ✓ the daemon records the lost task as an interrupted receipt  ([["lost-1","interrupted"]])
    ✓ a second restart does not record it again  (1)
    ✓ repeated atomic overwrites keep latest value and leave zero temp files
  => ✓ INTERRUPTED RECOVERY OK / ✓ ATOMIC FS OK / ✓ STOP GUARD OK
  ```

### 4.3 权限隔离核查（跨工作区零越权、符号链接防逃逸与默认拒绝留痕）
- **检查脚本**：`security-audit-test.mjs`（32 项断言，随 `npm run check:security` 与 `npm run check` 常驻执行）、`audit-fixes-test.mjs`
- **核查场景**：
  1. 跨工作区访问与目录逃逸防护：受管子进程拉起时注入 `HARNESS_BUS_MANAGED_AGENT` 与一次性随机令牌 `HARNESS_BUS_MANAGED_TOKEN`（服务端仅存哈希、日志零泄漏）；尝试访问其他工作区线程/回执/任务、传入 `../outside-dir` 或通过悬空符号链接/联接点逃逸工作区根，均由 `daemon/guard.mjs` 与 `threads.resolveInside()` 拦截。
  2. 多工作区回执与 `provider.list` 单侧过滤：`wsA` 与 `wsB` 并存时受管子代理查询回执、线程列表、健康状态与渠道占用 `usedBy` 均严格锁定在本工作区，实现 `0` 跨工作区泄漏；无任务号全局事件仅推给显式订阅的非受管全局连接。
  3. 默认拒绝白名单与审计落盘：`daemon/guard.mjs` 采用 `MANAGED_AGENT_ALLOWED`（19 项）闭环白名单，无令牌受管声明、热池空闲后滞留派活与直调 `thread.resolve` 建线一律拒绝；CLI 入口通过 `MANAGED_BLOCKED_COMMANDS` 及 `managedBlockedLabel` 拦截 `ui`/`init`/`upgrade`/`update`/`uninstall`/`restart`/`stop`/`logs`/`doctor`/`__bg-update-check` 及 `thread recover`；越权、超深度、自环、重置上下文与篡改现有工作线 100% 拒绝并单行 JSON 落盘至 `~/.harness-bus/global/audit.jsonl`。
- **关键通过输出**：
  ```text
    ✓ SEC-01 non-local Host is refused with 403 across all 5 protected endpoints
    ✓ SEC-02 receipts query scoped by workspace returns only that workspace records (0 cross-workspace leak)
    ✓ SEC-03 & SEC-08 managed child agent is blocked from provider/role/thread-delete/shutdown/audits ops
    ✓ Gate 2a: managed token attests identity, blocks mismatched/invalid/revoked tokens, and never leaks callerToken
    ✓ Gate 2d: refused managed run/fanout at maxDepth=1 creates zero orphan threads and audits depth/cycle/resolve-mutate denials
    ✓ P0-5: dangling symlink/junction escaping workspace root is refused while in-workspace symlink stays allowed
    ✓ SEC-07 rejected unauthorized calls are recorded in audit.jsonl with actor, op and denied status
  => ✓ SECURITY & AUDIT OK
  ```

---

## 5. 安全审计基线与门禁「先红后绿」证据

### 5.1 密钥泄漏扫描与依赖漏洞审计基线（SEC-05 & SEC-06）
- **统一门禁入口**：安全门禁 `npm run check:security`（等价 `make check-security`）与质量总门禁 `npm run check`（等价 `make check`），底层脚本为 `scripts/check-security.mjs` 与 `scripts/security-allowlist.json`。
- **明文凭证扫描与脱敏**：全量扫描 **Git 全提交历史（`git log -p --all`）**、**跟踪源码**、**前端构建产物（`packages/web/dist/`）** 与**运行日志（`~/.harness-bus/global/*.log` 及遗留目录）**，全部 **0 命中**。供应商密钥仅存于用户主目录私有数据目录，所有查询接口仅返回尾号掩码 `keyHint`，并拒绝 `!` 开头密钥防命令注入。
- **依赖漏洞审计与受控基线**：`agentd`、`backend`、`drivers`、`preflight` 四个运行时包零第三方运行时依赖；最新 `npm run check:security` 实测未登记高危/严重漏洞 **0 条**。`scripts/security-allowlist.json` 保留了前端构建链历史 `picomatch`（`GHSA-fc5q-39xc-vjpf`）离线回退基线记录（复审截止 `2027-03-01`），若未来出现任何未登记高危/严重依赖漏洞将立即以退出码 `1` 阻断门禁：

| 根因包与传导链 | 通报编号 / CWE | 登记原因 | 隔离与盯防措施 | 复审截止日 |
| --- | --- | --- | --- | --- |
| `picomatch`（`<=4.0.7`）→ `fdir`、`tinyglobby`、`vite`、`@vitejs/plugin-react`、`@tailwindcss/vite` | `GHSA-fc5q-39xc-vjpf` / `CWE-1333`（extglob 正则回溯 ReDoS） | 历史登记时上游无补丁；保留作为受控构建期离线回退基线 | ① 四个运行时包零引用，仅前端编译期加载；② 构建期只扫仓库固定目录，无外部不可信输入；③ 写入 `security-allowlist.json` 自动校验有效期，任何未登记高危/严重项立即以退出码 `1` 阻断 | `2027-03-01` |

### 5.2 安全门禁「先红后绿」实测证据
1. **红灯阻断**（历史在 `picomatch <= 4.0.7` 状态下忽略豁免登记表运行 `node scripts/check-security.mjs --no-allowlist`，退出码 `1`）：
   ```text
   === [2/3] SEC-06 依赖漏洞基线审计 ===
     ✗ 发现未登记处置的高危/严重依赖项 6 条: picomatch(high), fdir(high), tinyglobby(high), vite(high), @vitejs/plugin-react(high), @tailwindcss/vite(high)
   => ✗ CHECK-SECURITY FAILED (退出码 1)
   ```
2. **绿灯放行**（2026-12-07 实跑 `npm run check:security`，退出码 `0`）：
   ```text
   === [1/3] SEC-05 明文密钥泄漏扫描 ===
     ✓ 扫描提交历史 …… 通过（0 命中）
     ✓ 扫描工作区与前端产物 …… 通过（0 命中）
     ✓ 扫描运行日志 …… 通过（0 命中）
   === [2/3] SEC-06 依赖漏洞基线审计 ===
     ✓ 未登记高危/严重漏洞 0 条（已书面登记受控构建期依赖 0 条，复审有效期内）
   === [3/3] SEC-01..04 / SEC-07..08 与注入反例回归 ===
   => ✓ SECURITY & AUDIT OK
   => ✓ CHECK-SECURITY PASSED (退出码 0)
   ```

### 5.3 质量总门禁与云端 CI「先红后绿」实测证据
1. **本地流式分片红灯拦截 → 转绿**：流式裁剪改造初期 `pieces-test.mjs` 失配（退出码 `1`），提交 `7ff86b0` 对齐运行态增量 `pendingText` 契约后全绿。
2. **云端 Linux CI 竞态红灯拦截 → 转绿**：早期架构重构推送至 GitHub Actions（Ubuntu runner）时，Run `#46877608923` 精准拦出无 `codex` 环境下的并发时序竞态；修复确定性并发预热、跨平台 IPC（`e1da76f`）与真懒加载配置（`7b73609`）后，Run **`#46900889451`** 全栈转绿；随后 PR #10/#13/#20 进一步在 Linux CI 中暴露并根治了非 PID 1 环境下子进程变僵尸导致的存活误判，最终沉淀为共享僵尸感知探针与 Docker `init: true` 标配。

---

## 6. 容器交付、CI 流水线、观测告警与演示清单

### 6.1 多阶段容器构建与三服务就绪链
- **编排文件**：`docker/Dockerfile`、`docker/Dockerfile.dockerignore`、`docker/docker-compose.yml`、`docker/nginx.conf`
- **构建与零密钥隔离**：`Stage 1 (web-builder)` 基于 `node:22-alpine` 编译静态前端产物；`Stage 2 (runtime)` 仅拷入零第三方运行时依赖的四个后端包与静态产物，以非特权用户 `node` 运行。`docker/Dockerfile.dockerignore` 排除 `.git`、`.env*` 与本地数据目录，凭证仅在运行期经环境变量或卷挂载注入。
- **Compose 健康探针依赖链**：各服务均开启 `init: true`（tini 回收孤儿进程）；`agentd`（`hello` 协议握手探针）→ `gateway`（`depends_on: service_healthy`，探针校验 `/api/health`，默认禁用按需拉起防双脑）→ `web`（Nginx 非特权入口，在 `127.0.0.1:8080` 暴露看板与 `/api` 流式反代）。
- **干净环境一键启动命令**：
  ```bash
  GIT_SHA=$(git rev-parse --short HEAD) docker compose -f docker/docker-compose.yml up -d --wait
  curl -fsS http://127.0.0.1:8080/api/health
  # 返回 {"threads":[],"ok":true,"gitSha":"<当前提交号>"}
  ```

### 6.2 持续集成流水线与提交号反查（`.github/workflows/ci.yml`）
每次推送 `main` 或发起 `pull_request` 自动顺序执行：① 全量历史检出（`fetch-depth: 0` 供历史密钥扫描）→ ② `npm run release:check` 校验全仓版本一致 → ③ `npm run check` 质量总门禁（安全门禁 + `drivers` + `preflight` + 全部 **44 套**核心单测）→ ④ `web` 类型检查、`web` **9 项**单元测试与 `backend` **39 项**网关接口测试 → ⑤ `npm run release:build` 构建公开单包并运行 `node scripts/release.mjs verify-bundle` 产物与 CLI 冒烟校验 → ⑥ 构建镜像写入 OCI 标签 `org.opencontainers.image.revision=${{ github.sha }}` → ⑦ `docker compose -f docker/docker-compose.yml up -d --wait` 拉起整栈并断言 `/api/health` 返回的 `gitSha` 与当前提交号严格一致，同时校验 `/api/metrics?format=prom` 抓取正常。持久化字段演进统一采用向后兼容扩展步（Expand），读写双侧兼容历史存量记录。

### 6.3 运行观测指标与三段式告警验证
观测指标由 `core/records/metrics.mjs` 聚合自 `receipts.jsonl`、`audit.jsonl` 与执行者池实时队列（`GET /api/metrics` 与 `GET /api/metrics?format=prom`），由 `security-audit-test.mjs` 常驻核验：
- **核心指标**：各执行者分状态计数 `agent_invocations_total{agent,status}`、耗时分位数 `agent_invocation_p95_ms`、实时队列深度 `agent_queue_depth{agent}`、窗口越权拦截数 `security_audit_denied_recent`。
- **三段式告警规则**：最近 `5 分钟`（`windowSec=300`）内 `越权拒绝 >= 3 次` 或样本 `>= 5` 时 `任务错误率 > 5%` → `system_alert_firing` 置 `1`、状态切为 `FIRING`，并输出动作指引 `notify-maintainer: inspect /api/audits and /api/receipts`。
- **故障注入实测**：连续重放跨工作区越权调用后查询 `/api/metrics`，状态准确跳变为 `"state": "FIRING"` 且 Prometheus 输出 `system_alert_firing 1`。

### 6.4 本地验证命令与 3 分钟演示顺序
- **同源验证命令**：
  - 安全门禁：`npm run check:security`（`make check-security`）
  - 质量总门禁：`npm run check`（`make check`，安全门禁 + `drivers` + `preflight` + `agentd` 全部 **44 套**单元与契约套件）
  - 前端与网关验证：`npm run typecheck -w @harness-bus/web`、`npm test -w @harness-bus/web`（**9 项**）、`npm run build -w @harness-bus/web`、`npm test -w @harness-bus/backend`（**39 项**）
  - 版本与驱动巡检：`npm run release:check`、`npm run release:drivers`
  - 本机体检与状态核验：`hbus doctor [--probe]` / `hbus list` / `hbus ps` / `hbus logs`
- **3 分钟演示顺序**：① 开场展示 `README.md` 双图说明 11 款原生 CLI 协作总线与按需命名工作线定位（15s）→ ② 终端实跑 `npm run check:security`、`npm run check`、`npm test -w @harness-bus/web`、`npm test -w @harness-bus/backend` 与 `hbus doctor` 展示全绿门禁（75s）→ ③ 在客户端经 `hbus` 发起单路命名工作线派活与 `hbus fanout` 异构并行会审，再按需打开 `hbus ui` 展示工程方格纸笔记本左树全展开仪表盘、浅深主题切换、进程级第三方渠道配置与 `/api/metrics` 观测告警视图（90s）。

---

## 7. 真实试用反馈闭环与工程复盘

### 7.1 真实试用与跨端编排反馈闭环

| 编号与场景 | 观察到的现象（期望 vs 实际） | 闭环去向（提交 / 常驻用例） |
| --- | --- | --- |
| **FB-01** 看板配置第三方自定义供应商 | 早期将「CLI 原生不支持自定义供应商」与「连通性失败」混同展示，易被误判为网络故障 | 提交 `0e6fd69` 拆分明确状态说明，在 `packages/backend/test/api-test.mjs` 固化断言 |
| **FB-02** 多工作区并行查询历史回执 | 查询单个工作区回执时混入了另一工作区的回执条目 | 提交 `467348c` 修复漏传作用域参数，写入 `security-audit-test.mjs` 常驻回归 |
| **FB-03** 移动端浏览长对话与千条回执 | 超长对话渲染发卡，且历史回执超千条后高频刷新延迟升至约 `60 ms` | 提交 `2834ea7` 限制单屏节点数（`packages/web/test/web.test.ts` 守卫）；`2ec6bd6` 引入 `(size, mtimeMs)` 写穿缓存，P95 降至 `15.71 ms` |
| **FB-04** 多模型并行跑长程评测基准 | 智谱自定义通道丢失思考格式断连、Kimi 异常停摆锁死会话、上游连续静默重连不可见导致长挂起 | 补齐思考格式推导、断连续跑与重启自愈（`nudge-test.mjs`）；PR #24 透传 `session_info_update` 重连告警并引入 `AGENTD_MAX_UPSTREAM_RETRIES` 熔断器与有界静默卡死自愈（`run-tracker-test.mjs`、`nudge-test.mjs`） |
| **FB-05** Windows 下调用 `dsh` 多次提权 | 默认低完整性容器阻断命名管道与临时目录；前四次提权秒过，第五次提权永久卡死 | 定位到 `transport.mjs` 未先判 `!msg.method` 致双向 JSON-RPC 审批 `id` 与在途 `session/prompt` 重合吞包；修复分流顺序、为无头 `dsh` 默认注入免审批全权限并透出 `openToolMs`（固化于 `stuck-tool-test.mjs` 与 `AGENTS.md`） |
| **FB-06** 无头 Codex 跑浏览器测试与跨平台交付 | 无头 `codex` 受沙盒与审批阻塞且丢失 Playwright 浏览器路径；早期复审还暴露跨平台套接字、模板目录与顶层提前读配置问题 | 提交 `64660df` 对齐 Codex 全权限无头基线与 Playwright 环境变量双通道透传；经单向分层重构、多端驱动子目录化与 Batch 1–3 加固后，全栈门禁与 Linux 容器 CI 持续全绿 |
| **FB-07** 看板交互细节与 Step Code 接入验收 | 升级后偶发设置面板懒加载旧块 404；点击对话里蓝色本地文件链接误开新空白仪表盘标签页；Step Code 长系统提示稀释 `--append-system-prompt` 规则 | PR #28（v0.2.4）改为静态打包面板并给 `index.html` 加 `no-store`；新增 `lib/links.ts` 将本地路径链接改为点击复制并拦截危险协议；`stepcode` 切换 `rules: 'prompt'` 通过 `probeDriver` 3/3 实测并固化于 `stepcode-adapter-test.mjs` 与 `web.test.ts` |

### 7.2 两次最深刻的工程复盘

- **代价最大的一次性能返工**：历史回执查询 `GET /api/receipts` 与运行态流式轮询最初采用「每次请求全量同步读盘 `receipts.jsonl` 逐行 `JSON.parse`、每次 `tail` 携带完整累积文本」的直白实现；预置 1,200 条回执、20 并发压测下，`GET /api/receipts` 阻塞事件循环，吞吐跌至 `464.5 QPS`、P95 升至 `61.34 ms`。返工将运行中 `tail` 改为仅返回未落盘增量 `pendingText`，并在 `core/records/receipts.mjs` 为 `readReceipts` 引入 `(size, mtimeMs)` 校验与写穿失效的工作区级内存缓存；用同一脚本 `scripts/bench.mjs`（`VUS=20`）复测，吞吐提升至 `2,465.0 QPS`（提升 **5.31 倍**），P95 降至 `15.71 ms`（下降 **74.4%**）。
- **最隐蔽的一次协议层缺陷排查**：多轮跨客户端真实评测中，`dsh` 执行器前四次提权 1 秒内放行，第五次永久挂死。溯源 `transport.mjs` 发现双向 JSON-RPC 中客户端与子进程各自独立递增请求 `id`，原接收分支未先判断 `!msg.method` 即查询 `pending` 挂起表——子进程发出的 `session/request_permission` 编号追平当前在途 `session/prompt` 编号时被误判为空响应吞掉。修复后严格按 `method` 优先分流入站请求，并为无头 `dsh`/`codex` 对齐免审批全权限基线，固化为 `AGENTS.md` 铁律第 8、10 条及 `stuck-tool-test.mjs` / `drivers-test.mjs` 永久回归用例。
