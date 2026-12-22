# Harness Bus — Pi Package

[中文](#中文说明) | [English](#english)

Official thin **Pi** package (`pi-package`) for [**Harness Bus (`@leavewhite9088/harness-bus`)**](https://github.com/leaveWhite9088/harness-bus).

> Full documentation, supported CLI matrix, dashboard guide, and issue tracker live in the main repository:
> **https://github.com/leaveWhite9088/harness-bus**

---

<a id="中文说明"></a>
## 中文说明

本包是 [Harness Bus](https://github.com/leaveWhite9088/harness-bus) 面向 **Pi**（`@earendil-works/pi-coding-agent`）的官方极薄适配包：

- **零重复业务**：通过正式 `dependencies` 直接携带同版本的 `@leavewhite9088/harness-bus`，复用同一套 `~/.harness-bus` 本地守护进程与数据目录。
- **装完即用**：自动向 Pi 暴露官方 `harness-bus` 技能（同步自主仓，若用户目录已有自定义技能则会优先保留用户配置），并提供 `/hbus` 快捷斜杠命令（`ps` / `list` / `doctor` / `auth` / `ui` / 自然语言快捷派活）。
- **无缝入口回退**：优先调用本机全局已安装的 `hbus`；若尚未全局安装，自动回退到随本包依赖一起安装的 `@leavewhite9088/harness-bus` 可执行入口。
- **透明安全**：无安装期脚本（无 `preinstall` / `postinstall` / `prepare`），零第三方运行时依赖，不改写宿主全局配置，无隐藏遥测。

### 安装方式

```bash
pi install npm:@leavewhite9088/pi-harness-bus
```

前置条件：Node.js 22.12+、Pi（1.x）以及本机至少已安装并登录一款目标原生 AI 编程 CLI。

安装后即可在 Pi 中：
- 直接用自然语言调度本机其他原生工具（例如“用 Codex 和 Claude 并行评审当前仓库的鉴权模块”）；
- 或使用 `/hbus ps`、`/hbus list`、`/hbus doctor`、`/hbus ui` 快速查看状态与拉起本地仪表盘。

### 卸载

```bash
pi remove npm:@leavewhite9088/pi-harness-bus
```

### 网络与隐私边界

- 本适配包本身不发起外部网络请求、不采集遥测、不包含任何密钥。
- `hbus` 的守护进程通信与可选本地仪表盘均严格限定在本机（命名管道 / Unix Socket 与 `127.0.0.1` 回环地址），状态与日志仅存储在 `~/.harness-bus`。
- 实际模型调用由用户本机各自已安装的原生 CLI 直连对应模型服务商。

### 完整文档与问题反馈

- 主仓库与使用指南：https://github.com/leaveWhite9088/harness-bus
- 问题反馈与功能建议：https://github.com/leaveWhite9088/harness-bus/issues

---

<a id="english"></a>
## English

Official ultra-thin **Pi** package (`pi-package`) for [Harness Bus](https://github.com/leaveWhite9088/harness-bus):

- **Zero duplicated logic**: declares `@leavewhite9088/harness-bus` as a direct dependency and shares the same `~/.harness-bus` local daemon and workspace state.
- **Ready out of the box**: bundles the synced `harness-bus` skill (user-level overrides continue to take precedence when present) and registers `/hbus` slash commands (`ps`, `list`, `doctor`, `auth`, `ui`, or natural-language dispatch).
- **Seamless CLI fallback**: uses a globally installed `hbus` when available on `PATH`, and falls back automatically to the bundled `@leavewhite9088/harness-bus` binary otherwise.
- **Clean & auditable**: no lifecycle install scripts (`preinstall`/`postinstall`/`prepare`), no third-party runtime dependencies, no host config mutations, and no hidden telemetry.

### Installation

```bash
pi install npm:@leavewhite9088/pi-harness-bus
```

Prerequisites: Node.js 22.12+, Pi, and at least one local native AI coding CLI installed and authenticated by you.

### Uninstall

```bash
pi remove npm:@leavewhite9088/pi-harness-bus
```

### Network & Privacy Boundary

- This adapter package makes zero outbound network calls, emits no telemetry, and stores no credentials.
- Harness Bus local IPC and the optional dashboard (`hbus ui`) stay strictly local (Named Pipe / Unix Socket and `127.0.0.1` loopback), with state stored under `~/.harness-bus`.
- Model inference requests go directly from each user-installed native CLI to the model provider configured by the user.

### Documentation & Issues

- Main repository & full documentation: https://github.com/leaveWhite9088/harness-bus
- Bug reports & feature requests: https://github.com/leaveWhite9088/harness-bus/issues

## License

MIT © [leaveWhite9088](https://github.com/leaveWhite9088)
