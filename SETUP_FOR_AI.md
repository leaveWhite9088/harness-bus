# Harness Bus — AI 全自动安装与接入指南

> **适用对象**：受用户委托、负责在本机安装、初始化并验证 Harness Bus（`hbus`）的编码代理。  
> **设计原则（Agent-First）**：全流程非阻塞、幂等，尽可能由你替用户一次性办妥，无需让用户手动敲命令。  
> **如果你要修改本仓库源码**，请改为阅读 [AGENTS.md](AGENTS.md)。

---

## 执行前必守的四条准则

1. **优先零折腾路径**：Harness Bus 已正式发布公开 npm 包 [`@leavewhite9088/harness-bus`](https://www.npmjs.com/package/@leavewhite9088/harness-bus)（零运行时依赖单包，装完即提供 `hbus` 命令），默认直接全局安装公开包，无需克隆仓库；仅当当前本身处于本地源码开发目录时，才使用仓库内 `npm install` + `npm run hbus --`。
2. **第三方渠道安全提醒**：若用户需要配置第三方兼容 API 渠道，既可引导通过 `hbus ui` 在本地浏览器录入，也可在用户直接给出地址和密钥后由你使用 `hbus provider`（`discover` / `add` / `update` / `test`）一步代配与验收；无论哪种方式都**严禁在回复中回显任何明文 API Key**，且严禁改写宿主全局配置。
3. **不擅自替用户安装全局 CLI 或消耗模型额度**：体检只做离线只读探测；发现某款原生 CLI 尚未安装、缺连接组件或尚未登录时，先用大白话询问用户意愿，**征得用户同意后再由你代装**，或把官方登录提示交由用户完成授权。
4. **对用户走极简风、只说人话、把命令行藏在身后**：本指南里的所有 `hbus` 命令、包名、版本号、进程号、命名管道与技能目录路径都是**你自己在后台干活用的工具**，不是给用户看的运维报告。交付结果时只用三五句大白话说清“现在谁能用、有无需要用户拍板的卡点、接下来直接对我说什么”，**不要向用户罗列常用命令表，也不要让用户自己敲 `hbus run` 等命令**（除非用户主动追问底层细节，或确实需要用户亲自在终端执行登录授权）。

---

## 黄金 60 秒全自动安装流程

### 第 1 步：核查 Node.js 与 npm 环境

```bash
node -v && npm -v
```
- 要求 **Node.js 22.12+ 且 `npm` 命令可用**。若未安装、版本过低，或本机有 `node` 但缺少 `npm`（未加入 PATH），先暂停并提醒用户修复 Node.js / npm 环境后再继续。

### 第 2 步：安装公开 npm 包 `@leavewhite9088/harness-bus`（二选一）

- **标准公开包方式（推荐，已上架 npm，无需克隆源码）**：
  ```bash
  npm install -g @leavewhite9088/harness-bus
  ```
  > 若用户本机配置了第三方镜像源且提示 `404`（刚发新版尚未同步），自动改用官方源重试：
  > `npm install -g @leavewhite9088/harness-bus --registry=https://registry.npmjs.org`
- **源码仓库方式（仅当你当前就在克隆下来的仓库目录内）**：
  ```bash
  npm install
  npm run build -w @harness-bus/web   # 启动 hbus ui 或本地网关前务必先构建前端静态产物，否则页面会提示 503
  ```
  > 源码模式下，下文 `hbus <子命令>` 均可用 `npm run hbus -- <子命令>` 替代，或执行 `npm link` 全局挂出 `hbus`。

### 第 3 步：一键初始化（完全幂等，一次串联四件事）

```bash
hbus init --json
```
该命令会自动完成：
<!-- BEGIN:CLI_SUMMARY_BULLETS -->
1. 只读离线体检本机已安装的 **14 款原生编码工具**（11 款 npm 分发：`claude`、`codebuddy`、`codex`、`doubao`、`dsh`、`kimi`、`mcode`、`opencode`、`pi`、`qoder`、`zcode`；3 款独立二进制：`agy`、`grok`、`stepcode`；其中 10 款支持进程级第三方渠道，`agy` 与 `qoder` 与 `doubao` 与 `zcode` 走自带登录）并落盘清单；若用户以自定义路径放置 Codex 二进制，体检会自动识别 `CODEX_PATH` / `CODEX_BINARY_PATH` 环境变量，独立二进制亦支持 `AGY_BIN` / `GROK_BIN` / `STEP_BIN` 覆盖。`omicos`：只读连接已运行的本地服务；同时设置 HBUS_OMICOS_URL（http://127.0.0.1:端口）和 HBUS_OMICOS_PROCESS_ID。
2. 自动识别本机已存在的 **15 类客户端及共享技能目录**（`~/.agents` 必装，按需覆盖 `agy`、`claude`、`codex`、`dsh`、`kimi`、`mcode`、`opencode`、`pi`、`qoder`、`grok`、`stepcode`、`doubao`、`codebuddy`、`zcode`，并尊重 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`DSH_HOME`、`KIMI_CODE_HOME`、`MINIMAX_DATA_DIR` / `MINIMAX_CONFIG_DIR`、`XDG_CONFIG_HOME` / `XDG_DATA_HOME`、`PI_CODING_AGENT_DIR`、`QODER_CONFIG_DIR`、`GROK_HOME`、`STEP_CODING_AGENT_DIR`、`CODEBUDDY_CONFIG_DIR`、`ZCODE_HOME` 等自定义主目录环境变量），幂等分发**一主三辅分层技能**：精简主入口 `SKILL.md`、官方默认选型手册 `references/routing.md`、官方实战排障手册 `references/playbooks.md`（3 份官方文件每次 `hbus init` 或 `hbus upgrade` 均自动覆盖刷新），以及供用户自由定制的 `references/custom.md`（最高优先级，初始化与升级永不覆盖，除非显式传 `--reset-custom`）；
<!-- END:CLI_SUMMARY_BULLETS -->
3. 自动按需拉起本地单例守护进程 `agentd` 并做握手自检；
4. 按本机实际已就绪的工具与模型，生成因人而异的自然语言破冰引导（`onboarding`）。

- **非标准宿主技能目录兜底**：若你当前所处的客户端不自动扫描通用共享技能目录（`~/.agents/skills`），而是只读取该客户端自有的技能目录，请顺手将 `~/.agents/skills/harness-bus` 整目录复制或链接一份到当前客户端自己的用户技能目录下，确保用户新开对话可直接触发技能。
- **沙盒回收与独立运行环境兜底**：若当前客户端在单条命令结束后会自动回收同组后台子进程（导致 `agentd` 握手超时或跨命令提示守护进程未运行），或客户端内置了独立 Node 运行环境遮蔽了用户系统全局安装的原生 CLI，**不要反复死循环重启守护进程或全盘盲搜**——直接向用户如实说明原因即可（单次同步派活仍可正常使用；需要常驻异步协作或多路盯盘时，提醒用户在系统终端中启动 `hbus ui` 或常驻守护进程即可复用）。
- **自定义 npm 前缀兜底**：若你用 `npm install -g --prefix <前缀>` 代装原生 CLI（沙箱/容器常见），hbus 会**自动从 `PATH` 里的 bin 目录推导**出 `<前缀>/lib/node_modules`（Windows 为 `<前缀>\node_modules`），且 preflight 与守护进程共用同一份推导结果，`doctor` / `list` / `run` 的探测口径一致；如需显式覆盖，再把该目录导出为 `AGENTD_NODE_MODULES`（多个目录 macOS/Linux 用冒号 `:` 分隔、Windows 用分号 `;`），并运行 `hbus stop` 让守护进程按新环境重拉。

上述体检详情供你在后台确认环境，**不要把技能目录列表、进程号或管道路径原样粘贴给用户**。

### 第 4 步：可选 —— 配置第三方渠道或弹开仪表盘

- 若用户提到需要配第三方中转 API：
  - **模型直接代配（用户已给出 baseUrl 和 Key 时推荐）**：先 `hbus provider discover --openai <url>|--anthropic <url> --api-key <key>` 查看可用模型与上下文长度（或直接在 `add` 中加 `--discover` 自动拉取），再用 `hbus provider add <id> --openai <url> [--anthropic <url>] --api-key <key> (--models m1,m2 | --discover) [--contexts m1=200k] [--types codex,dsh] [--test]` 完成配置与验收；后续改密钥、补协议或增删模型使用 `hbus provider update <id>`（局部更新，自动保留原字段；也支持 `--api-key-env <VAR>` / `--api-key-stdin`；输出仅显示脱敏尾号，绝不复述明文密钥）。
  - **本地浏览器表单**：`hbus ui`（默认 `http://127.0.0.1:8787`）是**前台常驻进程**（按 Ctrl+C 停止），**切勿同步阻塞运行导致你的终端工具超时**——请以异步/后台方式拉起它（或提醒用户在独立终端执行 `hbus ui`），并引导用户在「设置 → 第三方渠道」填写与测试。

### 第 5 步：最小验证与极简风交付收尾

1. 在后台运行 `hbus list --json` 确认守护进程正常返回可用工具与角色，分清“本地检测已就绪”和“实际调用已跑通”；如果存在与当前宿主不同的就绪工具，或有状态未确认的工具，征得用户同意后带用户跑通一次极轻量的只读试跑，确认链路真正可用。
2. **用极简三五句向用户交付**，不列命令速查表，也不晒进程号、管道名、系统目录或包名版本号，直接依据 `hbus init --json` 返回的 `onboarding` 状态因人而异收尾：
   - **已就绪 2 款及以上工具**：一句话告知哪几款已就绪，结合用户当前目录和手头任务给出 1 到 2 句自然语言示例（不要在空目录让用户“审查当前项目”），并顺口提醒一句：以后换新对话时带上“用 Harness Bus”更容易触发（部分客户端首次装入技能需新开一次对话生效）。
   - **仅就绪 1 款工具**：一句话告知该工具已就绪（走第三方渠道且有明确模型时可顺口带出模型名）。若当前宿主客户端本身就是这一款工具，**不要让用户“自己调自己”**；若 `onboarding.askExpand` 提示本机已有其他已装但待激活工具（缺连接组件、未登录或状态未确认），先引导激活已有工具，再询问是否需要加装其他工具来配合。
   - **暂无就绪工具**：不编造不可用的试跑口令，也不要甩一堆安装命令让用户自己敲：
     - 若本机已装有工具但未登录、状态未确认或缺少连接组件，直接用大白话告知现状，询问用户是要走官方登录、直接试跑确认、由你补装连接组件，还是把第三方接口地址和密钥发给你代配（仅对支持第三方渠道的工具提渠道选项）；
     - 若本机尚未安装任何原生编程工具，直接列举几款常见工具名（如 Claude Code、Codex、DeepSeek、MiniMax Code、Kimi Code 等），**询问用户想先接入哪一款，等用户同意后再由你代装并验通**；
   - 仅当存在真正需要用户介入的卡点（例如某工具官方登录已过期、需重开终端刷新环境）时，用通俗中文点出那一项即可；其余查询模型、记录偏好、加装工具、配置渠道、打开网页看板等全部由你口头承接代劳。等用户第一次跑通真实跨工具任务后，顺口问一次是否把默认搭档和复核习惯记入 `references/custom.md`。

---

## 日常运维与故障自愈速查（均可由你替用户执行）

| 需求 / 现象 | 执行命令 |
| --- | --- |
| 探测某款原生工具实际可用模型与推理强度 | `hbus models` / `hbus models <cli> [--refresh]` |
| 一眼看清当前运行着几个子代理、有没有卡顿或上游重连 | `hbus ps`（或人工实时盯盘 `hbus ps --watch`） |
| 查看/修改会话配置、历史对话、排队任务或解除熔断 | `hbus thread <show\|update\|reset\|probe\|recover\|transcript\|queue> <topic>` |
| 从用户编写的角色 `.md` 文件一键导入自定义角色 | `hbus role add --file <路径.md>`（自动解析 frontmatter、首行标题与文件名 ID） |
| 修复单个 npm 工具 | 先用 `hbus doctor --fix --cli <cli>` 只读预览。向用户说明 npm 可能执行安装脚本，经确认后加 `--yes`。修复在 `global/tools/<cli>` 隔离安装，验证握手后切换。独立二进制请按官方指引安装。 |
| 排查本机环境、CLI 推荐版本与安装命令、本地服务配置、平台可选依赖（支持 `CODEX_PATH` 覆盖）与技能状态 | `hbus doctor` / `hbus doctor --probe [cli]` / `hbus doctor --json`（含缺包安装命令，加 `--probe` 做零消耗适配器握手实测） |
| 用户明确指定本地 OmicOS | 确认守护进程的 `HBUS_OMICOS_URL` 和 `HBUS_OMICOS_PROCESS_ID` 来自同一实例（`/api/process/info` 的 `process_id`）。仅派发只读任务；不扫端口、不代装或启动服务、不分发技能、不配第三方渠道，不传 `--model` 或 `--effort`。 |
| 某个 CLI 到底有没有登录、该去哪登录 | `hbus auth [cli...]`（探测登录状态并给出登录指引；hbus 不会替用户登录） |
| 检查或一键平滑升级到最新公开版（刷新 3 份官方技能，保留个人 `custom.md`） | `hbus upgrade --check` / `hbus upgrade` |
| 查看守护进程最近日志或热重启（守护进程未启动时也可离线读日志，不拉起进程） | `hbus logs [-n 80]` / `hbus restart` |
| 原绑定渠道被移除/不再支持，会话提示 `reconfig` 需重选 | `hbus thread update <topic\|key> --provider <新渠道> --model <模型>`，或加 `--native` 切回自带登录 |
| 某款原生工具派活报未登录 / 401 | 提示用户在独立终端运行该工具官方登录命令，或通过 `hbus ui` / `hbus provider add` 配置渠道 |
| 一秒无痕卸载（移除官方技能并停机；默认保留改过的 `custom.md`，加 `--force` 彻底删除） | `hbus uninstall [--force]`（若全局装包可再执行 `npm uninstall -g @leavewhite9088/harness-bus`） |

---

## 14 款原生 CLI 与 1 个本地服务接入速查（自动同步）

> 下表由 `packages/catalog/clis.json` 在发版与门禁阶段自动生成并校验一致性（零手工维护），表中版本号为当前推荐版本，各 CLI 最近一次真机验证记录见同文件的 `verified` 字段。已安装 `hbus` 后也可随时运行 `hbus doctor`（或 `hbus doctor --json`）获取本机版本对比及精确安装命令。

<!-- BEGIN:CLI_VERSIONS_TABLE -->
| CLI | 工具名 | 推荐版本 | 推荐安装命令 / 获取方式 | 登录命令 |
| --- | --- | --- | --- | --- |
| `mcode` | MiniMax Code | `0.8.9` | `npm install -g @minimax-ai/code@0.8.9` | `mcode login` |
| `dsh` | DeepSeek Harness | `0.3.0-rc.4` | `npm install -g @deepseek-ai/dsh@0.3.0-rc.4` | `dsh` |
| `opencode` | OpenCode | `1.19.6` | `npm install -g opencode-ai@1.19.6` | `opencode auth login` |
| `claude` | Claude Code | `@agentclientprotocol/claude-agent-acp@0.118.1` + `@anthropic-ai/claude-code@2.1.353` | `npm install -g @agentclientprotocol/claude-agent-acp@0.118.1 @anthropic-ai/claude-code@2.1.353` | `claude auth login` |
| `codex` | Codex | `2.16.1` | `npm install -g @agentclientprotocol/codex-acp@2.16.1`（官方登录建议同时安装 @openai/codex；仅走第三方渠道时只需 @agentclientprotocol/codex-acp） | `codex login` |
| `pi` | Pi | `1.10.0` | `npm install -g @earendil-works/pi-coding-agent@1.10.0` | `pi auth login <provider>` |
| `kimi` | Kimi Code | `2.10.1` | `npm install -g @moonshot-ai/kimi-code@2.10.1` | `kimi login` |
| `agy` | Antigravity | `agy 1.5.9` | 通过 Google Antigravity 官方客户端/安装包安装（可用 AGY_BIN 指定路径） | `agy` |
| `qoder` | Qoder | `1.2.1` | `npm install -g @qoder-ai/qodercli@1.2.1` | `qodercli login` |
| `grok` | Grok Build | `grok 1.0.50` | 按 xAI Grok Build 官方安装指引获取独立二进制（可用 GROK_BIN 指定路径） | `grok login` |
| `stepcode` | Step Code | `step 0.1.9` | 按阶跃星辰 Step Code 官方安装指引获取独立二进制 step（可用 STEP_BIN 指定路径，注意避开同名 smallstep） | `step login` |
| `doubao` | Doubao CLI | `2.41.1` | `npm install -g @bytedance/doubao-cli@2.41.1`（安装时需允许 npm postinstall 脚本下载原生运行时（首次安装或有旧实例运行时可加 --foreground-scripts）） | `doubao login` |
| `codebuddy` | CodeBuddy Code | `2.191.3` | `npm install -g @tencent-ai/codebuddy-code@2.191.3` | `codebuddy` |
| `zcode` | ZCode | `0.118.4` | `npm install -g zcode-acp-server@0.118.4`（需提前安装 ZCode 桌面端或 ZCode CLI（非默认路径可用 ZCODE_BIN 指定），再安装外部桥接包 zcode-acp-server） | `zcode-acp setup` |
| `omicos` | OmicOS | - | 只读连接已运行的本地服务；同时设置 HBUS_OMICOS_URL（http://127.0.0.1:端口）和 HBUS_OMICOS_PROCESS_ID | - |
<!-- END:CLI_VERSIONS_TABLE -->
