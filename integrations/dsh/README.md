# Harness Bus — DeepSeek Harness Plugin

[中文](#中文说明) | [English](#english)

Official thin **DeepSeek Harness (DSH)** plugin bundle for [**Harness Bus (`@leavewhite9088/harness-bus`)**](https://github.com/leaveWhite9088/harness-bus).

> Full documentation, supported CLI matrix, dashboard guide, and issue tracker live in the main repository:
> **https://github.com/leaveWhite9088/harness-bus**

---

<a id="中文说明"></a>
## 中文说明

本包是 [Harness Bus](https://github.com/leaveWhite9088/harness-bus) 面向 **DeepSeek Harness (DSH)** 的官方极薄插件适配包（源码维护于主仓 `integrations/dsh/`）：

- **零重复业务**：通过正式 `dependencies` 直接拉取同版本主包 `@leavewhite9088/harness-bus`，复用同一套 `~/.harness-bus` 本地守护进程与数据目录。
- **装完即用**：自动向 DSH 注册官方 `harness-bus` 技能（不覆盖用户自定义技能），并向 DSH 终端工具注入主程序路径环境变量 `DSH_HARNESS_BUS_CLI`，即使未全局安装 `hbus` 也能直接使用。
- **透明安全**：纯明文 ESM，无安装期脚本（无 `preinstall` / `postinstall` / `prepare`），无构建步骤，无混淆代码，无子进程或网络后门。

### 安装方式

支持 **npm 安装**（推荐）或 **GitHub 子目录直装**（将 `web` 替换为你使用的 profile，如 `tui`、`desktop`）：

**方式 1：通过 npm 安装（推荐）**

```bash
dsh plugin --profile web add @leavewhite9088/dsh-plugin-harness-bus
```

**方式 2：通过 GitHub 子目录安装**

```bash
dsh plugin --profile web add github:leaveWhite9088/harness-bus#path:/integrations/dsh
```

安装完成后重启或进入对应 DSH profile，即可在对话中直接让 DSH 调用本机其他原生 AI 编程工具（例如“让 Codex 和 Claude 并行评审刚改的鉴权逻辑”）。

### 卸载

```bash
dsh plugin --profile web remove @leavewhite9088/dsh-plugin-harness-bus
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

Official ultra-thin **DeepSeek Harness (DSH)** plugin bundle for [Harness Bus](https://github.com/leaveWhite9088/harness-bus) (maintained under `integrations/dsh/` in the main repository):

- **Zero duplicated logic**: depends directly on the matching version of `@leavewhite9088/harness-bus` and shares the same `~/.harness-bus` local daemon and workspace state.
- **Ready out of the box**: mounts the official `harness-bus` skill into DSH at bundled priority (never overriding project/user customizations) and exposes `DSH_HARNESS_BUS_CLI` to DSH shell tools so it works even without a global `hbus` install.
- **Clean & auditable**: plain readable ESM, zero install scripts (`preinstall`/`postinstall`/`prepare`), zero build step, zero obfuscation, zero subprocess calls inside the plugin shell.

### Installation

Install into any DSH profile (replace `web` with `tui`, `desktop`, etc.):

**Option 1: Install from npm (recommended)**

```bash
dsh plugin --profile web add @leavewhite9088/dsh-plugin-harness-bus
```

**Option 2: Install from GitHub monorepo subpath**

```bash
dsh plugin --profile web add github:leaveWhite9088/harness-bus#path:/integrations/dsh
```

### Uninstall

```bash
dsh plugin --profile web remove @leavewhite9088/dsh-plugin-harness-bus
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
