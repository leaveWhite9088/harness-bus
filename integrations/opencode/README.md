# Harness Bus — OpenCode Plugin

[中文](#中文说明) | [English](#english)

Official thin **OpenCode** plugin for [**Harness Bus (`@leavewhite9088/harness-bus`)**](https://github.com/leaveWhite9088/harness-bus).

> Full documentation, supported CLI matrix, dashboard guide, and issue tracker live in the main repository:
> **https://github.com/leaveWhite9088/harness-bus**

---

<a id="中文说明"></a>
## 中文说明

本包是 [Harness Bus](https://github.com/leaveWhite9088/harness-bus) 面向 **OpenCode** 的官方极薄插件包：

- **零重复业务**：通过正式 `dependencies` 直接携带同版本的 `@leavewhite9088/harness-bus`，复用同一套 `~/.harness-bus` 本地守护进程与数据目录。
- **装完即用**：自动向 OpenCode 注册同步自主仓的官方 `harness-bus` 技能目录，并注册 `/hbus`（查看本机原生工具与活跃会话，或直接派活）与 `/hbus-ui`（拉起本地仪表盘）两个快捷命令。
- **Bun 到 Node.js 无缝桥接**：兼容 OpenCode 的 Bun 单文件运行时与 Windows / macOS / Linux 跨平台环境——优先尊重用户已安装的全局 `hbus`，未全局安装时通过终端环境钩子与回退引导自动使用系统 Node.js 22+ 执行随包携带的主程序入口。
- **透明安全**：纯明文 ESM、零第三方运行时依赖、无安装期脚本（无 `preinstall` / `postinstall` / `prepare`）、不改写宿主全局配置、无隐藏遥测。

### 安装方式

```bash
opencode plugin @leavewhite9088/opencode-harness-bus
```

如需全局启用可附加 `-g`（`opencode plugin -g @leavewhite9088/opencode-harness-bus`），或在 `opencode.json` 的 `plugin` 列表中手动加入 `"@leavewhite9088/opencode-harness-bus"`。

前置条件：Node.js 22.12+、OpenCode（1.x）以及本机至少已安装并登录一款目标原生 AI 编程 CLI。

### 卸载

从项目或全局 `opencode.json` 的 `plugin` 列表中移除 `"@leavewhite9088/opencode-harness-bus"` 并重启 OpenCode 即可。

### 网络与隐私边界

- 本插件本身不发起外部网络请求、不采集遥测、不包含任何密钥。
- `hbus` 的守护进程通信与可选本地仪表盘均严格限定在本机（命名管道 / Unix Socket 与 `127.0.0.1` 回环地址），状态与日志仅存储在 `~/.harness-bus`。
- 实际模型调用由用户本机各自已安装的原生 CLI 直连对应模型服务商。

### 完整文档与问题反馈

- 主仓库与使用指南：https://github.com/leaveWhite9088/harness-bus
- 问题反馈与功能建议：https://github.com/leaveWhite9088/harness-bus/issues

---

<a id="english"></a>
## English

Official ultra-thin **OpenCode** plugin for [Harness Bus](https://github.com/leaveWhite9088/harness-bus):

- **Zero duplicated logic**: declares `@leavewhite9088/harness-bus` as a direct dependency and shares the same `~/.harness-bus` local daemon and workspace state.
- **Ready out of the box**: registers the synced `harness-bus` skill directory via OpenCode's `config` hook along with `/hbus` and `/hbus-ui` slash commands.
- **Cross-platform Bun-to-Node bridge**: works cleanly inside OpenCode's compiled Bun runtime on macOS, Windows, and Linux — prefers any global `hbus` on `PATH` and falls back seamlessly to Node.js 22+ running the bundled `@leavewhite9088/harness-bus` entry point.
- **Clean & auditable**: plain readable ESM, zero third-party runtime dependencies, no lifecycle install scripts (`preinstall`/`postinstall`/`prepare`), no host config mutations, and no hidden telemetry.

### Installation

```bash
opencode plugin @leavewhite9088/opencode-harness-bus
```

Pass `-g` to install globally (`opencode plugin -g @leavewhite9088/opencode-harness-bus`), or add `"@leavewhite9088/opencode-harness-bus"` to the `plugin` array in `opencode.json`.

Prerequisites: Node.js 22.12+, OpenCode, and at least one local native AI coding CLI installed and authenticated by you.

### Uninstall

Remove `"@leavewhite9088/opencode-harness-bus"` from the `plugin` array in your project or global `opencode.json` and restart OpenCode.

### Network & Privacy Boundary

- This adapter package makes zero outbound network calls, emits no telemetry, and stores no credentials.
- Harness Bus local IPC and the optional dashboard (`hbus ui`) stay strictly local (Named Pipe / Unix Socket and `127.0.0.1` loopback), with state stored under `~/.harness-bus`.
- Model inference requests go directly from each user-installed native CLI to the model provider configured by the user.

### Documentation & Issues

- Main repository & full documentation: https://github.com/leaveWhite9088/harness-bus
- Bug reports & feature requests: https://github.com/leaveWhite9088/harness-bus/issues

## License

MIT © [leaveWhite9088](https://github.com/leaveWhite9088)
