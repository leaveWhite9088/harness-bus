# Harness Bus 架构手册

## 一、总体拓扑

![Harness Bus 架构一览](assets/architecture.png)

一个本地单例常驻守护进程（`agentd`）统一托管全部原生编码代理的协议连接池、命名工作线与运行记录，向上服务**统一命令行主入口（`hbus` + 一主两辅分层技能）**与**按需随开随关的轻量仪表盘（Web）**，向下通过可插拔原生协议驱动层（ACP / RPC）直连**多款原生编码 Harness（按厂商独立子目录持续扩展）**。

```
┌───────────────────────────────────────────────┐    ┌───────────────────────────────────────────┐
│ 唯一主入口：hbus 统一命令行 + 分层技能          │    │ 按需轻量仪表盘（React + Vite 左树全展开）   │
│ · 高频协作：list / models / run / fanout       │    │   ── /api + SSE ──► backend（单进程静态托管）│
│             tail / wait / cancel / role       │    │ · 全局活跃透视 · 人工接管 · 渠道/角色配置  │
│ · 运维升级：init / ps / ui / provider / doctor │    │                                           │
│             logs / restart / stop / upgrade   │    │                                           │
│             uninstall                         │    │                                           │
└───────────────────────┬───────────────────────┘    └─────────────────────┬─────────────────────┘
                        │                                                  │
                        └────────────────────────┬─────────────────────────┘
                                                 │ 本地命名管道 / Unix Socket（@harness-bus/agentd/client）
                                                 ▼
┌───────────────────────────────────────────────────────────────────────────────────────────────┐
│ agentd（单例常驻守护进程，按需后台自启，空闲回收，有在途任务拒绝停机）                              │
│                                                                                               │
│  · core/threads    工作目录防逃逸、按需自建命名工作线（中文/英文 topic）、临时并发工作线、换型    │
│  · core/pool       AcpClient 常驻进程池（串行排队、活跃会话集、渠道热注入、断连与僵尸锁自愈）     │
│  · core/prompts    精简执行者基础守则 + 6 套官方内置角色 + 工作区/全局多级覆盖                    │
│  · core/providers  第三方兼容渠道一次配置、跨多端透明注入、模型族思考格式推导与明文脱敏          │
│  · core/records    会话转录 JSONL、预写日志（journal）、长回复头尾裁剪、审计与 Prometheus 指标  │
│  · daemon/         精简 4 模块操作表（threads / run / providers / system）、受管子代理护栏、事件环│
└────┬────────┬────────┬────────┬────────┬────────┬────────┬────────┬────────┬────────┬────────┬───────┘
     │ ACP    │ ACP    │ ACP    │ ACP    │ ACP    │ ACP→RPC│ ACP    │ ACP    │ ACP    │ ACP    │ ...
     ▼        ▼        ▼        ▼        ▼        ▼        ▼        ▼        ▼        ▼        ▼
   mcode     dsh   opencode  claude   codex     pi      kimi     agy     qoder    grok    (持续扩展)
```

### 为什么采用「统一命令行 + 分层技能」直连单例守护进程
1. **免改私有配置、免重启、平时零上下文税**：`hbus` 作为系统普通可执行命令被任意具备终端能力的原生客户端直接调用，配合分层渐进式技能（随升级自动刷新的 `SKILL.md` + 官方默认选型 `references/routing.md` + 实战剧本 `references/playbooks.md`，以及最高优先级、升级永不覆盖的用户定制 `references/custom.md`）按需触发；
2. **原生继承子进程环境与工作目录**：命令行子进程天然携带当前目录与 `HARNESS_BUS_MANAGED_AGENT` 标记，实现免建项委托、防套娃成环与受管子代理权限隔离；
3. **超时自动体面转异步**：`hbus run` 默认短时同步等待（90s），超时绝不取消后台任务，体面退出并返回 `jobId` 与当前阶段，随后由 `hbus wait` / `hbus tail` 零延迟事件收结果；
4. **单包零依赖发行与无打扰更新**：通过 `npm run release:build` 将运行时四包与预构建静态仪表盘收口为单一公开 npm 包 `@leavewhite9088/harness-bus`（提供 `hbus` 与 `harness-bus` 命令）；终端交互内置 24 小时缓存的后台更新检测，并支持 `hbus upgrade` 一键升级与技能刷新。

---

## 二、开发态五包与单向分层

| 包名 | 入口 | 职责边界 |
| --- | --- | --- |
| `@harness-bus/drivers` | `packages/drivers/index.mjs` | 零依赖可插拔驱动层：按厂商一工具一子目录（`<cli>/index.mjs`），公共探测与辅助函数收口在 `shared/`，封装启动命令、无头沙盒对齐、规则注入、第三方渠道配置生成、模型探活与用量读取 |
| `@harness-bus/preflight` | `packages/preflight/bin/preflight.mjs` | 只读离线体检与清单落盘，探测本机 Node 包与独立二进制版本 |
| `@harness-bus/agentd` | `daemon/agentd.mjs`、`client/index.mjs`、`cli/hbus.mjs` | 核心常驻守护进程、管道客户端、`hbus` 统一命令行、分层技能分发器与平滑升级器 |
| `@harness-bus/backend` | `packages/backend/src/server.mjs` | 仅监听本地回环的 HTTP + SSE 薄网关，执行 `Host`/`Origin` 校验、守护进程断线自动重连并支持单进程静态托管 `web/dist` |
| `@harness-bus/web` | `packages/web/src/main.tsx` | 左树全展开极简实时仪表盘：全局透视各目录活跃工作线、人工插话接管与强停、第三方渠道与角色管理 |

### `packages/agentd/core` 单向有向无环依赖（由 `layers-test.mjs` 静态守卫）

```
core/base                                        ◄── records, prompts, pi, env
core/base + core/env                             ◄── providers
core/base + core/records + core/env + providers  ◄── pool（support -> acp -> 顶层池管）
core/base + prompts + records + env + providers + pool ◄── threads
```

---

## 三、命名工作线与会话连续性模型（`core/threads`）

- **按需自建、去固定席位**：不再要求手工建项目或固定席位。派活时以当前工作目录 `cwd` 自动归一化归属 `workspaceId`；
- **命名工作线（`--topic`）**：同目录首次提及主题名（支持中英文）自动建线并落盘 `workspaces/<wsId>/threads.json`，后续同模块连续问题点名同一主题即自动命中原装原生会话续聊、稳稳命中上游提示词缓存；忙碌时自动排队；
- **一次性临时工作线**：不传 `--topic` 自动创建临时工作线支持同目录并发扇出，近期最多保留 20 条（24 小时）供仪表盘复盘，超出上限或空闲超时自动停机并从进程池与内存转录缓存同步回收；
- **改配置、切会话与排队的极简铁律（单一真相 + 仅限空闲）**：
  - 工作线落盘配置（`threads.json`）是工具、角色、模型、推理强度与供应商的**唯一真相**，会话标签文件不再保留覆盖型的旧模型/旧配置；
  - 工作线处于运行中或有排队任务时，**禁止修改配置、切换历史会话或重置上下文**（需先停止当前任务或等本轮结束）；
  - 空闲态修改上述任一配置后，统一安静停掉旧进程，下一轮发消息时按新配置干净重拉并续接原对话，不做脆弱的在线热切换；
  - 队列插队仅调整**当前同一会话内**待发任务的先后顺序，绝不在队列里夹带隐形跨会话来回切换。
- **换工具简洁策略**：工作线原地切换 CLI 时（仅限空闲态）停旧进程、清空旧 `sessionId`、兼容清理不匹配渠道并由新工具开干净会话，旧转录日志保留在磁盘供查；
- **多级角色覆写**：读取优先级为工作区 `.harness-bus/roles/<id>.md` → 全局 `~/.harness-bus/global/roles/<id>.md` → 全局 `~/.harness-bus/global/templates/<id>.md` → 官方 6 套内置角色；通过接口或网页保存角色时原子写入 `global/templates/` 并自动清理 `global/roles/` 中同名旧文件，避免旧文件遮蔽更新；点名 `--role` 由守护进程自动注入执行者，不占总控上下文。

---

## 四、产品边界与零侵入原则（只做外围，不改宿主）

- **外围编排定位**：Harness Bus 是多款原生编码代理的轻量协同总线，所有工作线、转录、审计与渠道凭据均独立保存在 `~/.harness-bus`（可用 `AGENTD_DATA_DIR` 覆盖），支持随时无痕卸载；
- **第三方渠道严格限定进程级无痕隔离（`scope: 'process'`）**：驱动层为子进程注入第三方中转渠道时，仅允许通过当前子进程环境变量或 `~/.harness-bus` 下的独立临时配置目录生效，**严禁注册、改写或清理任何 CLI 在用户主目录下的真实全局配置文件**（如 `~/.claude`、`~/.codex`、`~/.minimax`、`~/.kimi-code` 等），且严禁在配置或日志中回显明文 API Key；
- **不支持进程隔离的工具一律走自带配置**：若某款原生 CLI 暂不支持第三方中转，或上游仅允许修改用户全局配置文件，Harness Bus 不做侵入式接管；用户在对应 CLI 自身完成官方登录或三方配置后，在 Harness Bus 中保持「自带登录」即可原样自由调用其全部模型。

---

## 五、高可靠底层机制（完整继承与加固）

1. **双向 JSON-RPC 方法优先分流**：`transport.mjs` 与驱动探活层 `probes/acp.mjs` 均优先分流含 `method` 的入站帧（如权限审批），再匹配挂起响应，避免双向编号碰撞；
2. **四层异常自愈**：僵尸会话锁自动重启重挂载、上游闪断指数退避续跑、纯思考/伪文本工具调用半途停摆自动追问、软硬双阶段超时（15s 宽限 + `killTree` 整树回收 + 3 次熔断）；
3. **预写日志崩溃对账**：未闭合任务重启仅记 `interrupted` 通知，绝不后台静默重投带副作用的编码任务；
4. **安全隔离与运行防阻塞**：受管子代理 fail-closed 护栏（含工作区作用域锁定、禁止修改已有命名线与防越权升级/重启）+ `audit.jsonl` 审计 + Prometheus 指标与重复越权告警；Windows 本地管道按 `AGENTD_DATA_DIR` 自动哈希隔离；事件广播对通配与按任务订阅自动去重并在任务完结时回收订阅表；所有渠道注入与测试均在隔离临时目录内完成，不阻塞守护进程、不污染宿主环境。
