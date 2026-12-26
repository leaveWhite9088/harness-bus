# Harness Bus for VS Code / Open VSX

[中文](#中文说明) | [English](#english)

Ultra-thin, zero-dependency editor companion for [**Harness Bus (`hbus`)**](https://github.com/leaveWhite9088/harness-bus) — works in **VS Code, Cursor, Windsurf, Trae, VSCodium**, and other VS Code–compatible editors.

> Full documentation, supported CLI matrix (14 native AI coding CLIs), dashboard guide, and issue tracker live in the main repository:
> **https://github.com/leaveWhite9088/harness-bus**

---

<a id="中文说明"></a>
## 中文说明

**Harness Bus** 是一条运行在你本机的轻量 AI 协作总线：让你留在原本顺手的客户端或编辑器里，通过标准协议直接调度本机已安装的 **14 款原生 AI 编程 CLI**（Claude Code、Codex、DeepSeek Harness、Antigravity、Kimi Code、MiniMax Code、Grok Build、Step Code、Qoder、Doubao、CodeBuddy、ZCode、OpenCode、Pi），轻松完成：

- **多模型并行评审**：一键并发拉起不同模型族独立审查高危改动或核心逻辑，消除单一模型盲区。
- **接力实现与自动工作树隔离**：Git 仓库写码默认进入独立工作树，先看净改动再无痕收编，不污染主分支。
- **科研论证与实验复核**：独立视角复核假设、论文论证、实验方案与代码实现。
- **平时隐身、按需开仪表盘**：需要全局盯盘、查看思考轨迹或中途插话接管时，随时弹出轻量浏览器仪表盘。

本编辑器扩展保持**极薄与零第三方依赖**，不重写任何调度业务逻辑，全部直接联动你本机的 `hbus` 命令：

### 核心功能

- **底部状态栏快捷入口**：按需探测本机 `hbus` 就绪状态与本地仪表盘状态（无高频后台轮询），点击弹出快捷菜单。
- **命令面板高频指令**（`Ctrl/Cmd + Shift + P` 搜索 `Harness Bus`）：
  - **Open Dashboard (打开轻量仪表盘)**：复用或拉起本机 `hbus ui`，并在默认浏览器打开（自动适配 Remote SSH / WSL 端口转发）。
  - **Doctor (快速体检)**：在集成终端运行 `hbus doctor`，查看全部原生工具版本、安装命令与技能状态。
  - **Watch Active Tasks (查看活跃任务)**：在集成终端运行 `hbus ps --watch`，实时跟踪后台子代理会话。
  - **Init & Install Skills (初始化环境)**：运行 `hbus init`；若尚未安装 `hbus`，会打开可见终端并填入安装命令交由你回车确认（绝不静默后台安装）。
  - **Upgrade CLI (升级 Harness Bus)** 与 **Open Documentation (查看上手文档)**。

### 前置依赖

- **Node.js 22.12+**
- 全局安装 Harness Bus 主包并初始化（也可安装本扩展后通过状态栏一键引导）：

```bash
npm install -g @leavewhite9088/harness-bus
hbus init
```

### 隐私与安全边界

- **纯本地运行**：本扩展零第三方依赖、零遥测上报、零云端中转；仅在本地调用用户可见的 `hbus` 命令与回环地址 `127.0.0.1` 健康探测。
- **不上传代码与密钥**：不收集源代码、不读取或回显 API Key；第三方中转渠道均由 `hbus` 通过进程级隔离注入，**绝不改写宿主全局配置**。
- **绝不静默安装**：未检测到 `hbus` 时只提供可见终端命令引导，由用户自行确认执行。

---

<a id="english"></a>
## English

**Harness Bus** is a lightweight local multi-agent protocol bus that lets you orchestrate **14 locally installed native AI coding CLIs** (Claude Code, Codex, DeepSeek Harness, Antigravity, Kimi Code, MiniMax Code, Grok Build, Step Code, Qoder, Doubao, CodeBuddy, ZCode, OpenCode, and Pi) from your favorite editor or agent client:

- **Parallel cross-model review**: fan out independent reviews across distinct model families in one step.
- **Relay coding with Git worktree isolation**: write-capable roles work inside isolated worktrees by default, with clean diff inspection and conflict-safe absorb back into your branch.
- **Research & experiment verification**: run independent adversarial checks on hypotheses, experimental setups, and implementations.
- **On-demand lightweight dashboard**: stay invisible during normal work, and open the local web dashboard whenever you want live trajectories or manual takeover.

This extension is intentionally **ultra-thin with zero third-party dependencies**—all orchestration stays inside your local `hbus` daemon:

### Features

- **Minimal status bar launcher**: checks local `hbus` availability and loopback dashboard status on demand (no noisy background polling), opening a Quick Pick action menu on click.
- **Command Palette shortcuts** (`Ctrl/Cmd + Shift + P` → `Harness Bus`):
  - **Open Dashboard**: reuses or starts `hbus ui` in a visible terminal and opens it in your browser (supports Remote SSH / WSL port forwarding via `asExternalUri`).
  - **Doctor**: runs `hbus doctor` in the integrated terminal.
  - **Watch Active Tasks**: runs `hbus ps --watch` in the integrated terminal.
  - **Init & Install Skills**: runs `hbus init`, or guides first-time users in a visible terminal (never silently installs anything in the background).
  - **Upgrade CLI** and **Open Documentation**.

### Requirements

- **Node.js 22.12+**
- Local `hbus` CLI (or follow the guided install prompt inside the extension):

```bash
npm install -g @leavewhite9088/harness-bus
hbus init
```

### Privacy & Security

- **100% local**: zero third-party runtime dependencies, zero telemetry, zero remote relay; only invokes local `hbus` commands and probes loopback `127.0.0.1` health.
- **No code or secret exfiltration**: never uploads source code or credentials, and `hbus` keeps custom provider configuration strictly process-isolated without mutating global host CLI configs.
- **Transparent setup**: never runs hidden background installers—all install and upgrade commands are placed in a visible integrated terminal for user confirmation.

### Links & Support

- Main Repository & Full Guide: https://github.com/leaveWhite9088/harness-bus
- Issues & Feature Requests: https://github.com/leaveWhite9088/harness-bus/issues
- Discussions: https://github.com/leaveWhite9088/harness-bus/discussions

## License

MIT © [leaveWhite9088](https://github.com/leaveWhite9088)
