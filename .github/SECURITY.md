# 安全政策 · Security Policy

<p align="center">
  <strong><a href="#简体中文">简体中文</a></strong> · <a href="#english">English</a>
</p>

---

<a id="简体中文"></a>

Harness Bus 负责在本地调度多款原生编码 CLI 并隔离管理第三方渠道凭据，因此我们非常重视权限边界、目录防逃逸与凭据防泄露。

## 支持的安全修复版本

| 版本 | 是否提供安全修复 |
| --- | --- |
| `0.2.x`（最新公开版本） / `main` | ✅ 支持 |
| `< 0.2.0` | ❌ 不再维护，请升级至最新版本 |

## 如何私密上报安全漏洞

**请勿**在公开的 GitHub Issues、Pull Requests、Discussions 或 QQ 交流群中直接公开未修复的高危漏洞细节或明文凭据。

请通过以下方式私密上报：

- **首选途径**：点击仓库主页的 **Security → Advisories → Report a vulnerability**（[私密漏洞上报入口](https://github.com/leaveWhite9088/harness-bus/security/advisories/new)）。

上报时建议附上以下信息，以便快速复现与定位：

1. 受影响的 Harness Bus 版本与操作系统环境
2. 漏洞类型（如越权绕过、跨站请求伪造、符号链接路径逃逸、密钥回显、命令注入等）
3. 最小复现步骤或概念验证（请对真实密钥和个人路径做脱敏处理）
4. 潜在影响评估及修复思路（选填）

## 响应与披露时间表

- **48 小时内**：确认收到报告并进入初步复核。
- **7 天内**：给出漏洞定级、影响范围判断与修复排期。
- **修复发布后**：在发布包含补丁的新版本后协调公开细节；如报告者愿意，我们将在安全通告或致谢中署名致谢。

## 安全关注重点与信任边界

### 重点关注的安全问题

- 本地 HTTP 网关（`backend`）的非本机 `Host`、`Origin`、`Sec-Fetch-Site` 或自定义写请求头校验绕过
- 受管子代理（`HARNESS_BUS_MANAGED_AGENT` / `HARNESS_BUS_MANAGED_TOKEN`）越权调用禁用命令、跨工作区访问或绕过递归深度/环路熔断
- 工作区目录、隔离 Git 工作树或符号链接校验逃逸到工作区根之外
- 第三方渠道配置意外改写宿主全局 CLI 配置，或在接口返回、CLI 输出、日志中回显明文 API Key
- 参数拼接、环境变量或前缀注入导致的非预期命令执行

### 信任模型说明（非漏洞范围）

Harness Bus 是运行在**本机同一操作系统账号下**的本地外围协作总线：

- 其权限护栏定位于**协作防呆、提示词注入防越权与浏览器跨站伪造防护**，并非操作系统级硬沙盒或容器隔离边界。
- 拥有当前操作系统同账号本地 Shell 权限的用户本就可读取用户主目录与 `~/.harness-bus` 下的私有数据，此类同账号本地直读不视为权限绕过漏洞。
- 第三方上游原生 CLI 自身的安全漏洞请优先向对应上游厂商报告。

---

<a id="english"></a>

## English Policy

Harness Bus orchestrates local native coding CLIs and manages process-isolated third-party provider credentials. We take authorization boundaries, path isolation, and credential handling seriously.

### Supported Versions

| Version | Supported |
| --- | --- |
| `0.2.x` (latest release) / `main` | ✅ Yes |
| `< 0.2.0` | ❌ No (please upgrade) |

### Reporting a Vulnerability

**Please do not** report unpatched security vulnerabilities through public GitHub Issues, Pull Requests, Discussions, or chat groups.

Instead, report them privately via GitHub:

- **Preferred channel**: Go to the repository's **Security → Advisories → Report a vulnerability** ([New Private Vulnerability Report](https://github.com/leaveWhite9088/harness-bus/security/advisories/new)).

Helpful details to include:
1. Affected Harness Bus version and OS/Node.js environment
2. Vulnerability class (authz bypass, CSRF/DNS rebinding, symlink/path traversal, secret leakage, command injection, etc.)
3. Minimal reproduction steps (with any real keys or private paths redacted)
4. Estimated impact and suggested remediation (optional)

### Response Timeline

- **Within 48 hours**: Acknowledgement of receipt and initial triage.
- **Within 7 days**: Severity assessment and remediation plan.
- **Coordinated disclosure**: Public details are shared after a patched release is available, with optional credit to the reporter.

### Scope & Trust Model

**In scope:**
- Bypassing localhost `Host` / `Origin` / `Sec-Fetch-Site` / custom header checks on the local HTTP gateway
- Managed sub-agent privilege escalation, cross-workspace access, or recursion-loop bypasses
- Workspace root, Git worktree, or symlink traversal escapes
- Third-party provider injection modifying host global CLI config files, or plaintext API keys leaking into API responses, CLI output, or logs
- Unintended command execution via argument or credential injection

**Out of scope (trust boundary):**
- Harness Bus is a local orchestration bus running under the same OS user account. Its guardrails are designed for workflow safety, prompt-injection defense-in-depth, and cross-site browser protection — not as an OS-level hard sandbox. Local access by the same OS user account to `~/.harness-bus` is expected.
- Vulnerabilities belonging solely to upstream third-party CLIs should be reported to their respective maintainers.
