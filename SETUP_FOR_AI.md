# Harness Bus — AI 全自动安装与接入指南

> **适用对象**：受用户委托、负责在本机安装、初始化并验证 Harness Bus（`hbus`）的编码代理。  
> **设计原则（Agent-First）**：全流程非阻塞、幂等，尽可能由你替用户一次性办妥，无需让用户手动敲命令。  
> **如果你要修改本仓库源码**，请改为阅读 [AGENTS.md](AGENTS.md) 与 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 执行前必守的三条准则

1. **优先零折腾路径**：Harness Bus 已正式发布公开 npm 包 [`@leavewhite9088/harness-bus`](https://www.npmjs.com/package/@leavewhite9088/harness-bus)（零运行时依赖单包，装完即提供 `hbus` 命令），默认直接全局安装公开包，无需克隆仓库；仅当当前本身处于本地源码开发目录时，才使用仓库内 `npm install` + `npm run hbus --`。
2. **第三方渠道安全提醒**：若用户需要配置第三方兼容 API 渠道，既可引导通过 `hbus ui` 在本地浏览器录入，也可在用户直接给出地址和密钥后由你使用 `hbus provider`（`discover` / `add` / `update` / `test`）一步代配与验收；无论哪种方式都**严禁在回复中回显任何明文 API Key**，且严禁改写宿主全局配置。
3. **不擅自替用户安装全局 CLI 或消耗模型额度**：体检只做离线只读探测；发现某款原生 CLI 尚未登录时，给出清晰官方登录提示交由用户完成浏览器授权。

---

## 黄金 60 秒全自动安装流程

### 第 1 步：核查 Node.js 与 npm 环境

```bash
node -v && npm -v
```
- 要求 **Node.js 22+ 且 `npm` 命令可用**。若未安装、版本过低，或本机有 `node` 但缺少 `npm`（未加入 PATH），先暂停并提醒用户修复 Node.js / npm 环境后再继续。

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
  npm run build -w @harness-bus/web
  ```
  > 源码模式下，下文 `hbus <子命令>` 均可用 `npm run hbus -- <子命令>` 替代，或执行 `npm link` 全局挂出 `hbus`。

### 第 3 步：一键初始化（完全幂等，一次串联四件事）

```bash
hbus init --json
```
该命令会自动完成：
1. 只读离线体检本机已安装的原生编码工具（涵盖 `claude`、`codex`、`dsh`、`kimi`、`mcode`、`opencode`、`pi`、`agy`、`qoder`、`grok` 等）并落盘清单；
2. 自动识别本机已存在的客户端及共享技能目录（`~/.agents/skills/harness-bus/` 等），幂等分发**分层技能**：精简主入口 `SKILL.md`、官方默认选型手册 `references/routing.md`、官方实战排障手册 `references/playbooks.md`（三份官方文件每次 `hbus init` 或 `hbus upgrade` 均自动覆盖刷新），以及供用户自由定制的 `references/custom.md`（最高优先级，升级永不覆盖）；
3. 自动按需拉起本地单例守护进程 `agentd` 并做握手自检；
4. 按本机实际检测到的工具名生成破冰体验指令。

向用户简明汇报体检结果（哪些工具已就绪、技能装到了哪些目录、守护进程是否健康）。

### 第 4 步：可选 —— 配置第三方渠道或弹开仪表盘

- 若用户提到需要配第三方中转 API：
  - **模型直接代配（用户已给出 baseUrl 和 Key 时推荐）**：先 `hbus provider discover --openai <url>|--anthropic <url> --api-key <key>` 查看可用模型与上下文长度（或直接在 `add` 中加 `--discover` 自动拉取），再用 `hbus provider add <id> --openai <url> [--anthropic <url>] --api-key <key> (--models m1,m2 | --discover) [--contexts m1=200k] [--types codex,dsh] [--test]` 完成配置与验收；后续改密钥、补协议或增删模型使用 `hbus provider update <id>`（局部更新，自动保留原字段；也支持 `--api-key-env <VAR>` / `--api-key-stdin`；输出仅显示脱敏尾号，绝不复述明文密钥）。
  - **本地浏览器表单**：`hbus ui`（默认 `http://127.0.0.1:8787`）是**前台常驻进程**（按 Ctrl+C 停止），**切勿同步阻塞运行导致你的终端工具超时**——请以异步/后台方式拉起它（或提醒用户在独立终端执行 `hbus ui`），并引导用户在「设置 → 第三方渠道」填写与测试。

### 第 5 步：最小验证与交付收尾

1. 运行 `hbus list --json` 确认守护进程正常返回可用工具列表与 6 个官方内置角色；
2. 直接把 `hbus init` 输出的**破冰体验话术**转交给用户，并顺带提示两件事：
   - 随时可运行 `hbus models <cli>` 探测某款工具实际可用模型、推理强度与已适配渠道；
   - 可随时在技能目录的 `references/custom.md` 中写下自己的派活偏好与覆盖规则（优先级高于官方默认 `routing.md`，升级永不覆盖）。

---

## 日常运维与故障自愈速查（均可由你替用户执行）

| 需求 / 现象 | 执行命令 |
| --- | --- |
| 探测某款原生工具实际可用模型与推理强度 | `hbus models` / `hbus models <cli> [--refresh]` |
| 一眼看清当前运行着几个子代理、有没有卡顿 | `hbus ps`（或人工实时盯盘 `hbus ps --watch`） |
| 排查本机环境、平台二进制包与技能状态（加 `--probe` 实测适配器启动握手，不消耗额度） | `hbus doctor` / `hbus doctor --probe` |
| 检查或一键平滑升级到最新公开版（刷新官方技能，保留个人 `custom.md`） | `hbus upgrade --check` / `hbus upgrade` |
| 查看守护进程最近日志或热重启 | `hbus logs` / `hbus restart` |
| 某款原生工具派活报未登录 / 401 | 提示用户在独立终端运行该工具官方登录命令，或通过 `hbus ui` / `hbus provider add` 配置渠道 |
| 一秒无痕卸载（清理全部分发技能并停机） | `hbus uninstall`（若全局装包可再执行 `npm uninstall -g @leavewhite9088/harness-bus`） |
