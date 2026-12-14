# 贡献指南 · Contributing to Harness Bus

<p align="center">
  <strong><a href="#简体中文">简体中文</a></strong> · <a href="#english">English</a>
</p>

---

<a id="简体中文"></a>

感谢你关注并愿意参与 **Harness Bus** 的共建！无论是一条清晰的问题反馈、一处文档纠错、一款新原生 CLI 的驱动适配，还是底层稳定性修复，我们都非常欢迎。

这份指南面向人类贡献者，核心目的只有一个：**帮你用最少的时间对齐方向，避免投入大量精力却因为超出产品边界而返工**。涉及具体源码分层与编码红线时，请同步阅读 [AGENTS.md](../AGENTS.md) 与 [ARCHITECTURE.md](../ARCHITECTURE.md)。

## 一、动笔前先对齐方向（避免白费力气）

### 可以直接提交 PR 的场景

- 缺陷修复、边界异常处理与跨平台兼容（Windows / macOS / Linux）
- 已有原生 CLI 驱动的上游版本适配、路径漂移或登录探测修正
- 单元测试、安全回归用例补强
- 文档纠错、措辞打磨与使用体验小幅优化

### 必须先开 Issue 讨论再动手的场景

- 新增顶层命令入口、新的协议形态或外部集成（例如独立服务协议、外部消息推送等）
- 横跨多个包的大型新功能
- 在 Web 仪表盘中新增较重的配置面板或管理功能
- 引入任何第三方运行时依赖，或调整现有模块分层边界

### 请提前了解项目的四条产品边界

1. **保持架构极简、控住维护面**：优先打磨“命令行 + 技能 + 本地守护进程”主路径，四个核心运行时包保持零第三方依赖，不为低频或边缘场景额外背一层平行适配代码。
2. **网页端定位于轻量观察窗与应急接管**：仪表盘用来全局盯盘、查看轨迹、配置基础渠道与插话救场，不搬运重型运维编排能力。
3. **只做外围、进程级无痕隔离**：第三方渠道注入严格限定为进程级环境变量或独立数据目录（`scope: 'process'`），严禁改写用户宿主的全局 CLI 配置文件。
4. **单个工具的怪癖关在自家驱动里**：不要为了某一款 CLI 的特殊行为去修改通用状态机或在核心层硬编码工具名称判断。

## 二、常见参与方式

### 1. 反馈问题或建议

- 提交前请先在 [Issues](https://github.com/leaveWhite9088/harness-bus/issues) 与 [Discussions](https://github.com/leaveWhite9088/harness-bus/discussions) 搜索是否已有同类讨论。
- 反馈故障时，请尽量附上复现步骤、操作系统与版本信息，以及**脱敏后**的 `hbus doctor` 输出（切勿贴出任何 API Key、令牌或隐私路径）。
- 如果是**安全漏洞**（如越权绕过、密钥泄露、命令注入等），请勿公开发 Issue，按 [SECURITY.md](SECURITY.md) 私密上报。

### 2. 适配一款新的原生 CLI 驱动

接入新原生 CLI 是社区最高价值的贡献方向之一。建议先提交「新原生工具驱动适配」Issue 确认协议与范围，再按四步落地：

1. **登记 Layer 0 静态清单**：在 `packages/catalog/clis.json` 中补齐包名或独立二进制、已验证版本、目录与环境变量规则、凭据线索、技能目录、渠道协议及主题色，随后运行 `npm run catalog:sync` 同步全部派生文档、徽章与主题。
2. **实现独立驱动子目录**：在 `packages/drivers/<cli>/index.mjs` 实现驱动并经 `packages/drivers/index.mjs` 导出。驱动子目录只允许依赖 `node:*`、自身相对文件及 `../shared/index.mjs`，严禁直接写入文件系统（进程级隔离必须返回声明式规格）。
3. **补齐测试与守卫**：更新 `packages/drivers/test/drivers-test.mjs`、`packages/preflight/test/preflight-test.mjs` 及必要的 `packages/agentd/test/unit/` 单测（命名以 `-test.mjs` 结尾即可被自动执行）。
4. **附上实机验证记录**：在 PR 描述中说明本机实测版本、系统平台与脱敏后的探活/运行结果。

## 三、本地开发与提交前检查

### 环境准备

- 需要 **Node.js 22+** 与 `npm`。
- 始终从最新 `main` 切出短生命周期分支开发（例如 `fix/cli-doctor-hint`、`feat/driver-xxx`、`docs/...`），不要在 `main` 上直接堆改动。

```bash
git checkout -b fix/your-topic main
npm install
# 若涉及仪表盘（hbus ui）或前端改动，先构建前端静态产物
npm run build -w @harness-bus/web
```

源码模式下可通过 `npm run hbus -- <子命令>` 直接调用本地 CLI。

### 测试隔离与安全底线

- 所有自动化测试必须在隔离数据目录中执行，严禁污染本机 `~/.harness-bus` 或宿主 CLI 配置。
- 严禁提交任何真实密钥或令牌；单元测试中的模拟密钥请统一使用 `sk-test-` 前缀。

### 提交前必跑门禁

提交 PR 前请在本地确认以下检查全部通过：

```bash
npm run check           # 静态检查、安全扫描、驱动/预检、全量核心单测与前端类型检查
npm run release:check   # 全仓版本号与派生文档一致性校验
```

- 改动前端（`packages/web`）或网关（`packages/backend`）时，请额外运行：
  ```bash
  npm test -w @harness-bus/web
  npm run build -w @harness-bus/web
  npm test -w @harness-bus/backend
  ```
- 改动 `packages/catalog/clis.json` 后，请运行 `npm run catalog:sync`。
- 改动官网页面（`site/`）后，请运行 `npm run site:build`。

### 提交信息规范

采用 [Conventional Commits](https://www.conventionalcommits.org/) 风格，例如：

- `fix(cli): 修复未知参数的报错提示`
- `feat(drivers): add foo CLI driver`
- `docs: update bilingual issue templates`

## 四、AI 辅助贡献说明

Harness Bus 本身服务于多 AI 编程代理协作，我们**非常欢迎**使用编码代理辅助排查、编写测试与起草代码，但请守住三条底线：

1. **本人对改动负全责**：提交前请亲自通读 diff，确保理解每一处逻辑改动与边界影响。
2. **以实测与门禁为准**：不要提交未经本地跑通门禁或未经真机核验的“猜测性修复”。
3. **保持克制与聚焦**：一个 PR 只解决一类清晰问题，拒绝一次性塞入未经裁剪的大体量生成代码。

## 五、交流渠道与致谢机制

- **公开异步交流（中英文皆宜）**：[GitHub Discussions](https://github.com/leaveWhite9088/harness-bus/discussions)（玩法分享、排障沉淀、路线探讨）
- **中文即时交流**：Harness Bus QQ 交流群（群号 `680994752`）
- **贡献者致谢**：所有合入主干的贡献者都会自动展示在 README 的贡献者墙中，不另行手工维护协作者名单以保持公平与及时。持续参与模块演进与评审的活跃贡献者，维护者会主动邀请加入核心协作。

---

<a id="english"></a>

## English Guide

Thank you for your interest in contributing to **Harness Bus**! Bug reports, documentation fixes, new native CLI drivers, cross-platform fixes, and reliability improvements are all warmly welcomed.

This guide is written for human contributors so you can align quickly and **avoid spending hours on changes that fall outside the project's scope**. For architecture boundaries and engineering guardrails, please also read [AGENTS.md](../AGENTS.md) and [ARCHITECTURE.md](../ARCHITECTURE.md).

### 1. Align Before Coding

**Feel free to open a PR directly for:**
- Bug fixes, edge-case hardening, and cross-platform fixes (Windows / macOS / Linux)
- Upstream version drift, binary path, or auth-probe fixes for existing CLI drivers
- Unit tests and security regression coverage
- Documentation improvements and small UX polish

**Please open an Issue first before writing code for:**
- New top-level entry points, parallel protocols, or external integrations (e.g., MCP servers, outbound webhooks)
- Large multi-package features
- Heavy configuration or management panels in the Web UI
- Any new third-party runtime dependency or layer boundary change

**Four core product boundaries to keep in mind:**
1. **Lean surface area & zero runtime dependencies**: Core runtime packages stay zero-dependency native Node.js ESM; we focus on the CLI + layered skills + local daemon path and avoid maintaining parallel adapter surfaces without clear demand.
2. **Lightweight Web UI**: The dashboard is an observation and live-takeover companion, not a heavy ops console.
3. **Process-level isolation only**: Third-party providers must use process-scoped environment variables or isolated directories (`scope: 'process'`), and must never modify global host CLI config files.
4. **Keep CLI quirks inside their own driver**: Never hardcode CLI-specific workarounds in shared core or daemon state machines.

### 2. Adding a New Native CLI Driver

1. Add the static declaration to `packages/catalog/clis.json` (package/binary info, verified version, env/config paths, auth clues, skill target, provider protocol, and theme color), then run `npm run catalog:sync`.
2. Implement the driver under `packages/drivers/<cli>/index.mjs` and register it in `packages/drivers/index.mjs`. Driver subdirectories may only import `node:*`, local relative files, and `../shared/index.mjs`, and must not write to the filesystem directly.
3. Add coverage in `packages/drivers/test/drivers-test.mjs`, `packages/preflight/test/preflight-test.mjs`, and relevant unit tests under `packages/agentd/test/unit/*-test.mjs`.
4. Include your verified OS, CLI version, and redacted probe/run output in the PR description.

### 3. Local Setup & Pre-PR Verification

Requires **Node.js 22+**. Always branch from the latest `main`:

```bash
git checkout -b fix/your-topic main
npm install
npm run build -w @harness-bus/web   # needed when working on hbus ui / web
```

Run the local CLI via `npm run hbus -- <subcommand>`. All tests must use isolated data directories (never touch `~/.harness-bus`) and synthetic keys prefixed with `sk-test-`.

Run before opening a PR:

```bash
npm run check
npm run release:check
```

If you touched `packages/web` or `packages/backend`, also run:

```bash
npm test -w @harness-bus/web
npm run build -w @harness-bus/web
npm test -w @harness-bus/backend
```

If you touched `packages/catalog/clis.json`, run `npm run catalog:sync`. If you touched `site/`, run `npm run site:build`. Please use [Conventional Commits](https://www.conventionalcommits.org/) for commit and PR titles.

### 4. AI-Assisted Contributions

Using AI coding agents to help debug, test, or draft changes is welcome — just make sure that:
1. You review and take full responsibility for every line in your diff.
2. All local gates pass and key behaviors are verified on a real environment.
3. PRs remain focused, minimal, and free of unverified generated bloat.

### 5. Community & Recognition

- **Public Q&A, workflows & roadmap**: [GitHub Discussions](https://github.com/leaveWhite9088/harness-bus/discussions)
- **Security issues**: Please report privately via [SECURITY.md](SECURITY.md) instead of opening a public issue.
- **Contributors**: Every merged contributor is automatically credited on the README contributors wall.
