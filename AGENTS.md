# AGENTS.md — Harness Bus 架构与工程红线

> **分流提示**：如果你是在帮终端用户**首次安装、配置或接入** Harness Bus，请直接阅读 [SETUP_FOR_AI.md](SETUP_FOR_AI.md)，无需执行以下源码开发约束。

仓库级架构总览与编码代理红线（外部人类贡献者指南见 [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md)，历史评审核查与验证报告见 [reports/report.md](reports/report.md)）。

## 1. 系统架构与模块分层

本地单例守护进程 `agentd` 通过命名管道 / Unix Socket 向上服务 `hbus`（统一命令行 + 自动分发至客户端与共享目录的一主三辅分层技能，其中 `references/custom.md` 升级永不覆盖）和按需随开随关的轻量浏览器仪表盘（Web + 薄网关 `backend`），向下经可插拔原生协议驱动层（ACP / RPC）直连各原生编码 CLI（全部静态清单统一收口在 `packages/catalog/clis.json`）。

### 六包边界与静态守卫（由 `oxlint`、`layers-test.mjs`、`ops-test.mjs`、`static-guards-test.mjs`、`boot-purity-test.mjs` 守卫）

- **单入口 + 零循环 + 零导入副作用**：每个功能子目录必配唯一 `index.mjs`/`index.ts` 出口，外部禁绕过出口直引内部文件；全仓导入图严禁静态循环；模块导入不得隐式读盘、填池或挂进程退出钩子，统一由 `daemon/agentd.mjs` 显式 `boot()` 按序装配。
- **`packages/catalog`（Layer 0 零依赖上游清单）**：集中声明全部原生 CLI 的包名/独立二进制及已验证版本、目录与环境变量、凭据与提示规则、技能分发目标、模型族正则、能力分组、渠道协议与仪表盘主题色；仅允许导入 `node:path` 与自身相对模块，严禁文件/进程 I/O 或任何上层依赖。
- **`packages/drivers`**：按厂商一工具一子目录（`<cli>/index.mjs` 唯一出口），经 `defineDriver()` 组合 `@harness-bus/catalog` 与运行时钩子，公共探测收口在 `shared/index.mjs`，协议与渠道探活收口在 `probes/`，对外仅经根 `index.mjs` 导出；仅允许依赖 Layer 0 `@harness-bus/catalog`，严禁直接写入文件系统。`core/`、`daemon/` 与 `preflight/src/` 只查清单与驱动 `capabilities`/钩子，严禁硬编码 CLI 名称判断。
- **`packages/agentd/core`**：严格单向依赖——`base` ← `records`/`prompts`/`pi`/`env` ← `providers` ← `pool`（内部三级单向 `support -> acp -> 顶层池管`）← `threads`。严禁反向依赖 `daemon/`、`client/`、`cli/`、`pi-adapter/`。
- **单一写入者与外围隔离**：`daemon/` 禁直接读写业务数据（落盘、审计、`agentd.log` 5 MB 轮转与 512 KB 离线/在线尾读、指标与 3000 字回复裁剪统一收口在 `core/records`）；`daemon/ops/`（`threads`、`run`、`providers`、`system`）互不导入；`cli/` 严禁导入任何 `core/` 模块，仅经 `client/index.mjs` 通信。
- **`packages/preflight` / `backend` / `web`**：`preflight` 无 `--yes` 只读探测；`backend` 仅监听本地回环，做 `Host`/`Origin`/`Sec-Fetch-Site`/`X-Harness-Bus: 1` 安全校验、路由、SSE 转发与静态托管，不写调度逻辑；`web` 仅经 `src/lib/api.ts` 或 SSE 走 `/api`，禁原始 HTML 注入汇点，主题配色统一收口在 `packages/web/src/theme.css`（禁组件硬编码散落色值）。

### 核心运行机制

- **两棵顶层数据目录**：默认 `~/.harness-bus`（`AGENTD_DATA_DIR` 覆盖），顶层仅保留 `global/`（全局渠道、角色、体检清单、更新缓存与 `agentd.log`）与 `workspaces/<wsId>/`（会话、转录、预写日志、回执、长回复与工作树）。
- **命名会话、自动工作树隔离与平滑转异步**：同目录按 `--topic` 自建命名会话（每工作区 LRU 15）命中原生上下文与提示词缓存，临时会话并发执行（LRU 20 / 24h）；Git 仓写码角色默认进入外置固定工作树槽位，支持净改动查看、带回退点的无痕收编与冲突交回（拆房必先解绑共享依赖快捷链接）；`run`/`fanout` 软等待超时体面转异步返回 `jobId`，绝不取消后台任务。
- **角色覆写顺序**：工作区 `.harness-bus/roles/<id>.md` → 全局 `global/roles/<id>.md` → 历史 `global/templates/<id>.md`（只读兜底）→ 官方内置角色。
- **可观测与有界自愈**：上游重连告警实时透传至 `ps`/`tail`/Web，连续重连超 `AGENTD_MAX_UPSTREAM_RETRIES` 或静默卡死走有界重启续接，超限熔断后由 `hbus thread recover` 解除；守护进程按「独占抢占管道 → 日志轮转与崩溃对账」顺序启动，停机先关监听排空再整树回收子进程。

## 2. 编码、测试与提交纪律

- **极简清爽原则（零死代码、零空转落盘、零提前抽象）**：全仓保持尽量清爽直白，只保留当前真实被用户与运行主干依赖的最小代码与文件。严禁为假想需求保留无人调用的辅助函数、空转透传层或冗余配置；旧机制停用须在同一变更周期内彻底清理。
- **原生优先 + 代码即唯一真相**：后端、守护进程与 `hbus` CLI 使用原生 Node.js 22 ESM（`.mjs`），核心运行时包保持零第三方依赖；前端仪表盘使用 TypeScript。不写复述代码注释，不维护手工接口/操作对照表（由 `ops-test.mjs` 全自动双向扫描源码校验）。对外文档与产品文案统一使用 **Harness Bus**，不加版本号后缀。
- **测试隔离与分支纪律**：测试必走隔离目录（`AGENTD_DATA_DIR` / `run-isolated.mjs`），严禁污染 `~/.harness-bus` 或宿主配置；`packages/agentd/test/unit/` 新增单测以 `-test.mjs` 结尾。所有改动从 `main` 切出独立短生命周期分支开发与验证，严禁直接在 `main` 堆改动；门禁与云端 CI 通过后经确认合回并清理分支。提交采用 Conventional Commits。
- **提交前必跑**：
  - 通用门禁：`npm run check`（快速单查 `npm run lint`）与 `npm run release:check`；
  - 改动 `packages/catalog/clis.json` 后：`npm run catalog:sync`；
  - 改动前端或网关：`npm test -w @harness-bus/web`、`npm run build -w @harness-bus/web`、`npm test -w @harness-bus/backend`；改动官网：`npm run site:build`；
  - 发版打 tag 前：`npm run release:drivers` 与 `npm run audit:upstream`（仅以真机结果 `-- --from-probes` 回写已验证版本，或 `-- --update` 只更新推荐版本号而不伪造实测日期）。

## 3. 九条历史踩坑铁律

1. **会话与底层上下文严格 1:1、唯一改配通路与忙碌态禁变更**：`session/resume` 必带 `cwd`，恢复报错立即中断上抛，严禁静默复用旧上下文指针。每个会话严格绑定唯一底层上下文（不提供会话内多历史切换/列表/重命名/删除，派活禁传任意 `sessionId`，预检走隔离临时实例）；`threads.json` 是唯一配置真相，全仓禁在线热切换，改配置统一走 `updateThread`（忙碌或有排队时一律拒绝改配与重置，空闲改配停旧进程下次重拉生效）；渠道移除或不兼容时置 `providerDetached` 强制重选后方可启动；队列仅排当前唯一会话内的待发消息。
2. **禁改写模型标识**：各 CLI 模型值原样透传，分组选项仅由 `describeModels()` 递归拍平。
3. **禁路径越出工作区根**：创建会话或指定子目录必经 `threads.resolveInside()`（含真实与悬空符号链接校验），拒绝对外逃逸。
4. **受管子代理鉴权、防越权与防套娃成环**：受管子进程拉起必注 `HARNESS_BUS_MANAGED_AGENT` 与一次性随机令牌 `HARNESS_BUS_MANAGED_TOKEN`（服务端仅存哈希、严禁落盘日志）；CLI 统一禁用表拦截运维/生命周期命令及 `thread recover`；守护进程经 `daemon/guard.mjs` fail-closed 白名单与工作区/隔离槽位锁定并落盘 `audit.jsonl`，无任务号全局事件仅推非受管全局订阅者；默认 `maxDepth=1` 阻止递归派活，多跳时深度与祖先环校验前置到建会话落盘之前。
5. **禁回显明文凭证**：API Key 只写不读（查询与保存回执只返 `keyHint`，单测假密钥用 `sk-test-` 前缀），拒绝 `!` 开头密钥防命令注入。
6. **子进程整树回收**：停止/强杀 CLI 统一调用 `core/base` 的 `killTree`（驱动层用 `killProcessTree`），防 Windows / POSIX 孤儿进程。
7. **崩溃任务禁静默重跑**：`journal.mjs` 启动对账未闭合任务只记 `interrupted` 回执并通知，绝不后台自动重投带副作用的编码任务。
8. **双向 JSON-RPC 方法优先分流**：`transport.mjs` 与驱动探活层凡含 `method` 的入站帧必先走入站请求/通知路由，不含 `method` 才匹配 `pending`，防双向编号碰撞。
9. **进程级渠道隔离、思考格式保留与无头对齐**：第三方渠道注入一律限定 `scope: 'process'`（通过环境变量或 `~/.harness-bus` 隔离目录生效），严禁支持 `scope: 'global'` 或改写宿主全局配置文件；不支持进程隔离的工具保持自带登录；按模型族保留/推导思考格式，禁硬编码关闭思考；各无头驱动须在自家实现中对齐完全访问并避开沙盒/审批阻塞，切换模型或渠道时须保留该基线。

## 4. 模块细节边界（防越界写重）

1. **隔离配置单仓唯一**：Git 仓库内的工作树私有隔离配置只认仓库根目录唯一一份（任意子目录操作均作用于所属仓库根配置，共享依赖目录按仓库根写相对路径）；严禁实现父子目录分层继承、稀疏覆盖或子目录独立隔离钩子。
2. **任务编号精确匹配、禁靠猜删会话**：删除会话只认精确会话或本次守护进程内存里确切记录的活跃／近期任务编号，严禁靠字符串规律猜测去删除任何会话；守护进程重启后不强行兼容旧任务编号，也不为此建磁盘任务索引表。
3. **旧数据只保轻量兜底、禁建迁移框架**：升级前留下的历史统计账本或旧格式配置文件仅保留最轻量的无害兼容读取，不为清洗旧脏数据造迁移引擎、回填脚本或专门清理子命令。
4. **跨终端多值传参靠机制、禁扫盘猜意图**：所有多值列表选项统一原生支持重复传入（帮助文档对 Windows 给出加引号或重复传入示例）；参数解析层严禁同步扫描文件系统或硬编码常见依赖目录名猜测用户是否漏打引号。
5. **底层工具怪癖关在自家驱动里**：单个原生 CLI 的协议怪癖（如漏发工具结束信号、返回数组型模型标识、特定重连告警）一律收口到该工具自己的驱动钩子／声明中处理，严禁为此修改全局状态机或往通用模块写入字符串猜测。
6. **核心定真相、展示层保持极薄**：业务状态（运行或排队、真实项目目录与隔离房间路径、当前生效模型、取消或渠道不支持的结构化原因码）一律由核心层与守护进程一次算准；命令行与网页端严禁拿正则翻译底层英文、反推状态或伪造响应。网页端定位于轻量观察窗与应急操作，不搬运命令行的高级运维配置（如私有隔离钩子、多路扇出编排）。
7. **只修实测痛点、抽象须做减法或齐平**：除实测踩出的痛点与明确安全漏洞外，不为纯代码推演出的理论边界过度加防；收口重构旨在把多层叠加补丁融成清爽一层，若重构反而让生产代码大幅膨胀并引入一批新概念，必须先停下审视方向是否抽偏。
