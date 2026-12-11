# AGENTS.md — Harness Bus 工程红线

> **分流提示**：如果你是在帮终端用户**首次安装、配置或接入** Harness Bus，请直接阅读 [SETUP_FOR_AI.md](SETUP_FOR_AI.md)，无需执行以下源码开发约束。

仓库级编码代理规则（完整架构见 `ARCHITECTURE.md`，评审核查表与验证报告见 `reports/report.md`）。

## 1. 模块分层与边界红线（由 `oxlint` 与 `layers-test.mjs` / `ops-test.mjs` / `static-guards-test.mjs` / `boot-purity-test.mjs` 静态与单测守卫）

- **全仓子目录单入口 + 零循环**：每个功能子目录必配唯一 `index.mjs`/`index.ts` 出口，外部禁绕过出口直引内部文件；全仓导入图严禁静态循环。
- **`packages/catalog`（Layer 0 零依赖上游清单）**：收口全部原生 CLI 的静态声明（包名/二进制与已验证版本、目录与环境变量、凭据与提示规则、技能分发目标、模型族正则、能力分组、协议与仪表盘主题色），仅允许导入 `node:path` 与自身相对模块，严禁文件/进程 I/O 或任何上层依赖。
- **`packages/drivers`**：按厂商一工具一子目录（`<cli>/index.mjs` 唯一出口，持续扩展），通过 `defineDriver()` 组合 `@harness-bus/catalog` 静态元信息与驱动自身运行时钩子（启动、规则、渠道配置、状态解析、告警解析等），共享跨平台二进制探测与公共辅助函数收口在 `shared/index.mjs`，对外仅经根 `index.mjs` 导出；仅允许依赖 Layer 0 `@harness-bus/catalog`，适配器路径由上层注入。`core/`、`daemon/` 与 `preflight/src/` 只查清单与驱动 `capabilities`/钩子，严禁硬编码 CLI 名称判断；驱动第三方渠道仅允许进程级无痕隔离（`scope: 'process'`），严禁改写用户宿主全局配置。
- **`packages/agentd/core`**：严格单向依赖——`base`；`records`、`prompts`、`pi`、`env`；`providers`；`pool`（内部三级单向 `support -> acp -> 顶层池管`）；`threads`（工作目录与按需自建命名会话）。严禁反向依赖 `daemon/`、`client/`、`cli/`、`pi-adapter/`。
- **单一写入者与外围隔离**：`daemon/` 禁直接读写业务数据（落盘、审计、日志读取与清理、指标与 3000 字回复截断统一收口在 `core/records`），`ops/`（`threads`、`run`、`providers`、`system`）互不导入；`cli/` 严禁导入任何 `core/` 模块，仅通过 `client/index.mjs` 通信；默认数据目录为 `~/.harness-bus`（`AGENTD_DATA_DIR` 覆盖）。
- **零导入期副作用**：模块导入不得隐式读盘、填池或挂进程退出钩子，统一由 `daemon/agentd.mjs` 显式 `boot()` 按序装配。
- **`packages/preflight` / `backend` / `web`**：`preflight` 无 `--yes` 只读探测；`backend` 只做路由、安全校验、SSE 转发与静态前端托管，不写调度逻辑；`web` 仅走 `/api`，禁原始 HTML 注入汇点。

## 2. 编码、测试与提交纪律

- **极简清爽原则（零死代码、零空转落盘、零提前抽象）**：全仓保持尽量清爽、直白，只保留当前真实被用户与运行主干依赖的最小代码与文件。严禁为假想的未来需求保留无人调用的辅助函数、空转透传层、桥接脚本或冗余配置；一旦旧机制停用（如废弃的兼容分支、不再生效的落盘账本或缓存文件），须在同一变更周期内彻底清理而非挂起留尾巴。
- **原生优先 + 代码即唯一真相**：后端、守护进程与 `hbus` CLI 用原生 ESM（`.mjs`），前端仪表盘用 TypeScript；非必要不加第三方运行时依赖。不写复述代码注释，不维护手工契约对照表，由 `ops-test.mjs` 全自动双向扫描源码校验 `cli` / `web` ↔ `backend` ↔ `daemon` 全链路。
- **测试隔离与门禁**：测试必须走隔离目录（`AGENTD_DATA_DIR` / `run-isolated.mjs`），严禁污染 `~/.harness-bus` 或宿主配置。`packages/agentd/test/unit/` 新增单测以 `-test.mjs` 结尾（由 `scripts/run-unit.mjs` 自动全量执行）。
- **分支开发纪律**：凡涉及代码逻辑变更、新增驱动/功能、架构重构或缺陷修复，一律从 `main` 切出独立短生命周期分支（如 `feat/*`、`fix/*`、`refactor/*`）开发与验证，严禁直接在 `main` 上堆砌未验完的改动；全部门禁与云端 CI 通过后经确认再合回 `main` 并清理分支。
- **提交前必跑**：`npm run check`（`oxlint` 零警告通用检查 + 安全扫描 + 驱动/预检 + 全部核心与静态守卫单测 + 前端全量类型检查，快速单查可跑 `npm run lint`，改动 `packages/catalog/clis.json` 后跑 `npm run catalog:sync` 同步全部派生文档/徽章/技能/主题）；改动前端或网关时额外跑 `npm test -w @harness-bus/web`、`npm run build -w @harness-bus/web` 与 `npm test -w @harness-bus/backend`；发版打 tag 前核验 `npm run release:check`、`npm run release:drivers` 与维护者零成本漂移巡检 `npm run audit:upstream`（仅以真机实测结果通过 `-- --from-probes` 回写已验证版本，或 `-- --update` 仅更新推荐版本号而不伪造实测日期）。提交采用 Conventional Commits。

## 3. 十条历史踩坑铁律

1. **会话与底层上下文严格一对一、唯一改配通路与忙碌态禁变更**：`session/resume` 必带 `cwd`，底层 CLI 恢复报错立即中断上抛，严禁静默复用旧上下文指针。每个会话与底层 CLI 上下文严格一对一（不提供会话内多历史上下文切换/列表/重命名/删除，派活禁传任意 `sessionId`，预检走隔离临时实例）；会话落盘配置（`threads.json`）是唯一真相，全仓禁做在线热切换，改配置一律走 `updateThread` 单一通路（忙碌或有排队时一律拒绝改配与重置上下文，空闲改配统一停旧进程、下次重拉生效）；队列仅排当前唯一会话内的待发消息。
2. **禁改写模型标识**：各 CLI 模型值原样透传，分组选项仅由 `describeModels()` 递归拍平。
3. **禁路径越出工作区根**：创建会话或指定子目录必经 `threads.resolveInside()`（含真实符号链接校验），拒绝对外逃逸。
4. **禁受管子代理越权**：受管子进程拉起时必注 `HARNESS_BUS_MANAGED_AGENT` 与一次性随机令牌 `HARNESS_BUS_MANAGED_TOKEN`（服务端仅存哈希、严禁落盘日志）；命令行入口以统一禁用表拦截受管子代理执行 `ui`/`init`/`upgrade`/`update`/`uninstall`/`restart`/`stop`/`logs`/`doctor`/`auth`/`__bg-update-check` 及 `thread recover`；守护进程入口经 `daemon/guard.mjs` fail-closed 白名单与工作区绑定过滤并落盘 `audit.jsonl`，无任务号全局事件仅推给非受管全局订阅者，深度与环路校验前置到建会话落盘之前。
5. **禁回显明文凭证**：API Key 只写不读（查询与 CLI 保存回执只返 `keyHint`，单测假密钥用 `sk-test-` 前缀），拒绝 `!` 开头密钥防命令注入。
6. **子进程整树回收**：停止/强杀 CLI 统一调用 `core/base` 的 `killTree`，防 Windows / POSIX 孤儿进程。
7. **崩溃任务禁静默重跑**：`journal.mjs` 启动对账未闭合任务只记 `interrupted` 回执并通知，绝不后台自动重投。
8. **双向 JSON-RPC 方法优先分流**：`transport.mjs` 中凡含 `method` 的入站帧必须先走入站请求/通知路由，不含 `method` 才匹配 `pending`，防双向编号碰撞。
9. **跨端调用防套娃与成环**：受管子进程必注 `HARNESS_BUS_MANAGED_AGENT`；默认 `maxDepth=1` 阻止递归派活，多跳时 `daemon/ops/run.mjs` 强制校验深度与祖先环。
10. **供应商兼容、进程级隔离与无头沙盒对齐**：按模型族保留/推导思考格式（如 `zai`/`deepseek`），禁硬编码关闭思考；无头驱动对齐完全访问并避开沙盒/审批阻塞（`dsh` 设 `DSH_PERMISSION_MODE=danger-full-access`，`codex` 设 `INITIAL_AGENT_MODE=agent-full-access`、关闭沙盒与自动审批并双通道透传 `PLAYWRIGHT_BROWSERS_PATH`，`stepcode` 经通用 RPC 适配器自动应答当前会话权限弹窗并以 `rules: 'prompt'` 注入规则，切模型/供应商须保留该基线）；第三方渠道注入一律限定为进程级无痕隔离（`scope: 'process'`，通过环境变量或 `~/.harness-bus` 隔离目录生效），严禁支持 `scope: 'global'` 或改写用户主目录下的宿主全局配置文件。

## 4. 模块细节边界（防越界写重）

1. **隔离配置单仓唯一**：Git 仓库内的工作树私有隔离配置只认仓库根目录唯一一份（在任意子目录查看、修改、重置均直接作用于所属仓库根目录的配置，共享依赖目录统一按仓库根写相对路径）；严禁实现父子目录分层继承、稀疏覆盖或子目录独立隔离钩子。
2. **任务编号精确匹配、禁靠猜删会话**：删除会话只认精确会话或本次守护进程内存里确切记录的活跃／近期任务编号，严禁靠字符串规律猜测去删除任何会话；守护进程重启后不再强行兼容重启前的旧任务编号，也不为此建磁盘任务索引表。
3. **旧数据只保轻量兜底、禁建迁移框架**：升级前留下的历史统计账本或旧格式配置文件仅保留最轻量的无害兼容读取，不为清洗旧脏数据造迁移引擎、回填脚本或专门清理子命令。
4. **跨终端多值传参靠机制、禁扫盘猜意图**：所有多值列表选项统一原生支持重复传入（帮助文档对 Windows 给出加引号或重复传入示例）；参数解析层严禁同步扫描文件系统或硬编码常见依赖目录名猜测用户是否漏打引号。
5. **底层工具怪癖关在自家驱动里**：单个原生 CLI 的协议怪癖（如漏发工具结束信号、返回数组型模型标识、特定重连告警）一律收口到该工具自己的驱动钩子／声明中处理，严禁为此修改全局状态机或往最底层通用模块写入字符串猜测。
6. **核心定真相、展示层保持极薄**：业务状态（运行或排队、真实项目目录与隔离房间路径、当前生效模型、取消或渠道不支持的结构化原因码）一律由核心层与守护进程一次算准；命令行与网页端严禁拿正则翻译底层英文、反推状态或伪造响应。网页端定位于轻量观察窗与应急操作，不搬运命令行的高级运维配置（如私有隔离钩子、多路扇出编排）。
7. **只修实测痛点、抽象须做减法或齐平**：除实测踩出的痛点与明确安全漏洞外，不为纯代码推演出的理论边界过度加防；收口重构旨在把多层叠加补丁融成清爽一层，若重构反而让生产代码大幅膨胀并引入一批新概念，必须先停下审视方向是否抽偏。

## 5. 品牌视觉、标志与手绘配图规范

- **统一手绘工程笔记本风格（禁回退暖炭陶土配色）**：所有标志、图标、使用图与架构图统一采用**方格纸手绘彩铅风**——米白方格底纸（`#fbfaf6`）配淡蓝工程网格（`#7d9cc4`）、深石墨黑手绘双遍铅笔轮廓（`#252932` / `#2b2f38`）与右下斜线排线阴影、蓝图钢笔蓝主强调（`#2b6cb0`，深色模式 `#63b3ed`）及柔和荧光笔底色（蓝 `#e7f1fc`、青绿 `#e2f5f0`、暖黄 `#fef6d8`），严禁回退暖炭/陶土橙配色。Web 仪表盘配色统一收口在 `packages/web/src/theme.css`（工程方格底纸 `#fbfaf6` 配柔和钢笔靛蓝 `#2c5896` / 深色 `#6da0e0`，支持浅色/深色/自动切换），组件严禁硬编码散落色值。
- **所用技能与底层笔触引擎**：
  - 核心手绘引擎：**`penciled`**（`~/.agents/skills/penciled`，复用 `src/stroke.js` 真实渐粗渐细铅笔描边算法 `strokeOutline` 与 `src/raster.js` 高清无头渲染管线）；
  - 辅助设计规范：**`SVG Logo Designer`**（`rknall/claude-skills@SVG Logo Designer`，矢量多尺寸与深浅模式标志规范）与 **`sketch`**（`bergside/awesome-design-skills@sketch`，方格纸手绘彩铅视觉体系）。
- **清晰度与文案红线**：不要直接导出素灰细字草图——架构图与使用图必须在 `penciled` 手绘轮廓上叠加清晰无衬线大号中文字体（主标题 28px、卡片标题 16–19px、说明 13–14.5px，2× 像素比高清导出），确保缩略图与移动端清晰可读；对外文档与配图统一使用 **Harness Bus**，不加版本号后缀；`README.md` 标配「日常使用图（`assets/usage.png`）」与「架构一览图（`assets/architecture.png`）」双图。

