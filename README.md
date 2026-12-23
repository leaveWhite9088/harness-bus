<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png" />
    <img src="assets/logo.png" alt="Harness Bus" width="64" valign="middle" />
  </picture> Harness Bus
</h1>

<p align="center">
  <a href="https://github.com/leaveWhite9088/harness-bus"><img src="https://img.shields.io/github/stars/leaveWhite9088/harness-bus?style=flat&amp;label=%E2%98%85&amp;color=2c5896" alt="GitHub stars" /></a>
  <a href="https://www.npmjs.com/package/@leavewhite9088/harness-bus"><img src="https://img.shields.io/npm/v/%40leavewhite9088%2Fharness-bus?style=flat&amp;color=2c5896&amp;label=npm" alt="npm version" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D22.12-2d7a53?style=flat" alt="Node.js 22.12+" /></a>
  <a href="https://github.com/leaveWhite9088/harness-bus/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-2c5896?style=flat" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-4493F8?style=flat-square" alt="macOS, Windows, and Linux" />
</p>

<p align="center">
  <sub><strong>简体中文</strong> · <a href="README.en.md">English</a></sub>
</p>

<h2 align="center">留在顺手的客户端里，让主代理调度本机多款原生 CLI。</h2>

<p align="center">
  不用自己开终端切窗口，你只管提需求，主代理会自动调用 Claude Code、Codex、DSH、Antigravity 等原装工具接力实现、并行会审。<br />
  模型自己的原生 Harness 总是最适合自己的——不复制粘贴，不做套壳妥协。
</p>

<h3 align="center"><a href="#60-秒上手"><ins>60 秒上手</ins></a> &nbsp;·&nbsp; <a href="#支持的原生工具"><ins>探索原生工具</ins></a> &nbsp;·&nbsp; <a href="#核心体验"><ins>核心体验 →</ins></a></h3>

https://github.com/user-attachments/assets/56358947-6ee8-497b-8b85-9288b423ff89

<p align="center"><sub>▲ 27 秒实机演示 · 一句话自由派活 · 轻量仪表盘随时接管</sub></p>

---

## 核心体验

<table>
<tr>
<td width="46%" valign="middle">

### 一句话自由派活，只回精炼结论

不用记复杂参数，留在你最顺手的原生客户端里直接说人话，按需指定任意原生 Harness 与模型干活——既能**串行接力**顺接推进（如设计 → 实现 → 验收），也能**多路并发**一起干活或交叉评审。

后台精准剥离冗长思考与终端噪声，将 **3000 字内清晰结论** 汇回主对话，完整轨迹独立落盘于 `~/.harness-bus` 随时复盘。

[查看日常使用全景 →](assets/usage.png)

</td>
<td width="54%">
  <picture>
    <source srcset="assets/features/fanout.webp" type="image/webp" />
    <img src="assets/features/fanout.jpg" alt="在原生客户端里一句话自由调度不同原生 Harness 与模型干活并回传精炼结论" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### 轻量仪表盘，随时透视与插话接管

平时隐身后台零打扰；遇到耗时重活、想看清每个子代理会话的思考过程与工具调用，或发现子代理跑偏时，运行 `hbus ui` 一键弹开工程方格纸仪表盘。

左树全展开全局盯盘、可视化填写中转密钥，底部输入框随时亲自插话救场。

[查看完整仪表盘实景 →](assets/web-ui-showcase.png)

</td>
<td width="54%">
  <picture>
    <source srcset="assets/features/webui.webp" type="image/webp" />
    <img src="assets/features/webui.jpg" alt="工程方格纸风格的轻量浏览器仪表盘，展开思考轨迹并实时插话追问" width="100%" />
  </picture>
</td>
</tr>
</table>

**更多内置硬实力：**

- **按需命名会话，同主题不失忆**：同一主题跨轮无缝续聊并稳稳命中上游提示词缓存；临时任务自动开干净临时会话并发，互不串扰。
- **中转渠道一次配置，跨多端无痕注入**：进程级环境变量与隔离目录注入，**绝不改写你的宿主全局配置**，API Key 私有权限落盘且接口绝不回显明文。
- **内置专业角色按需加载**：独立论证、审查、排障、架构、写码、验收与调研共 7 套内置角色由后台直接提供给执行者，不占总控上下文；也支持用个人 Markdown 文件一键导入自定义角色。
- **原生协议直连与异常自愈**：ACP / RPC 直连并自动对齐无头权限与思考格式，内置上游重连透视、有界熔断自愈与子进程整树回收，告别卡死与孤儿进程。
- **权限门禁与防套娃熔断**：受管子代理自带一次性令牌、工作区符号链接边界锁与递归环路检测；守护进程崩溃重启后只记中断回执，**绝不静默重跑改乱代码**。
- **个人偏好永不覆盖，随时一秒无痕卸载**：在技能目录 `references/custom.md` 写下个人派活偏好，升级永远保留；不想用了执行 `hbus uninstall` 即可无痕退出。
- **兼顾代码协作与科研核查**：除了协作写代码和并行审查，Harness Bus 同样适合科研论证核查、实验方案复核、跨视角调研以及配合各工具自带的多模态能力，并内置了常见模型的协作特点、按工具定制的主控自检提醒与评测防改纪律。它定位为轻量通用的多模型协作总线，不是一键写论文的自动化科研框架。

---

## 支持的原生工具

<a id="supported-clis"></a>

通过可插拔驱动直连原生 CLI 与本地服务。CLI 徽章显示推荐版本，真机验证记录见 `packages/catalog/clis.json` 中的 `verified` 字段。

<!-- BEGIN:CLI_BADGES -->
<p align="center">
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/claude-dark.svg" /><img src="assets/badges/claude-light.svg" height="31" alt="Claude Code v2.1.353" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/codex-dark.svg" /><img src="assets/badges/codex-light.svg" height="31" alt="Codex v2.16.1" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/dsh-dark.svg" /><img src="assets/badges/dsh-light.svg" height="31" alt="DeepSeek v0.3.0-rc.4" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/agy-dark.svg" /><img src="assets/badges/agy-light.svg" height="31" alt="Antigravity v1.5.9" /></picture></a><br />
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/kimi-dark.svg" /><img src="assets/badges/kimi-light.svg" height="31" alt="Kimi Code v2.10.1" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/mcode-dark.svg" /><img src="assets/badges/mcode-light.svg" height="31" alt="MiniMax Code v0.8.9" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/grok-dark.svg" /><img src="assets/badges/grok-light.svg" height="31" alt="Grok Build v1.0.50" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/stepcode-dark.svg" /><img src="assets/badges/stepcode-light.svg" height="31" alt="Step Code v0.1.9" /></picture></a><br />
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/qoder-dark.svg" /><img src="assets/badges/qoder-light.svg" height="31" alt="Qoder v1.2.1" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/doubao-dark.svg" /><img src="assets/badges/doubao-light.svg" height="31" alt="Doubao v2.41.1" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/codebuddy-dark.svg" /><img src="assets/badges/codebuddy-light.svg" height="31" alt="CodeBuddy v2.191.3" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/zcode-dark.svg" /><img src="assets/badges/zcode-light.svg" height="31" alt="ZCode v0.118.4" /></picture></a><br />
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/opencode-dark.svg" /><img src="assets/badges/opencode-light.svg" height="31" alt="OpenCode v1.19.6" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/pi-dark.svg" /><img src="assets/badges/pi-light.svg" height="31" alt="Pi v1.10.0" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/omicos-dark.svg" /><img src="assets/badges/omicos-light.svg" height="31" alt="OmicOS read-only" /></picture></a>&nbsp;
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/more-dark.svg" /><img src="assets/badges/more-light.svg" height="31" alt="持续扩展更多原生 CLI" /></picture></a>
</p>

<p align="center"><sub>兼容 npm 分发与独立二进制 CLI · 绝大多数支持进程级无痕第三方中转渠道（<code>agy</code> / <code>qoder</code> / <code>doubao</code> / <code>zcode</code> 走官方自带登录）</sub></p>
<!-- END:CLI_BADGES -->

<a id="cli-matrix"></a>

**[OmicOS（官网）](https://omicos.cn/) · 本地只读**：OmicOS 是面向组学与转化研究团队的闭源 AI 科研软件，可辅助梳理文献证据、分析数据和复核研究结论。Harness Bus 只提供连接驱动，不包含或分发 OmicOS 本体。

在启动 Harness Bus 守护进程的环境中同时设置 `HBUS_OMICOS_URL=http://127.0.0.1:<端口>` 和 `HBUS_OMICOS_PROCESS_ID=<该实例的 process_id>`，后者取自目标实例的 `/api/process/info`。例如：`hbus run --cli omicos --role reviewer "对照分析脚本和报告，列出缺少证据支持的结论"`。

只连接指定的已运行实例，不扫描端口、不安装或启动 OmicOS，也不向它分发技能。仅支持文本任务，`read_only` 限制工作区写入；派活仍会在 OmicOS 创建或续用会话并调用其配置的模型。不支持第三方渠道、`--model`、`--effort` 或 `/compact`。

<details>
<summary><strong>展开工具接入、推荐版本与登录命令速查</strong></summary>

<br />

> 安装 `hbus` 后可随时运行 `hbus doctor` 对比本机版本与官方推荐版本；各 CLI 最近一次真机实测记录保存在 `packages/catalog/clis.json` 的 `verified` 字段。

<!-- BEGIN:CLI_MATRIX -->
| 命令 | 工具名 | 推荐版本 | 推荐安装命令 / 获取方式 | 登录命令 |
| --- | --- | --- | --- | --- |
| `claude` | Claude Code | `2.1.353`（适配器 `0.118.1`） | `npm install -g @agentclientprotocol/claude-agent-acp@0.118.1 @anthropic-ai/claude-code@2.1.353` | `claude auth login` |
| `codex` | Codex | `2.16.1` | `npm install -g @agentclientprotocol/codex-acp@2.16.1`（官方登录建议同装 `@openai/codex`） | `codex login` |
| `dsh` | DeepSeek Harness | `0.3.0-rc.4` | `npm install -g @deepseek-ai/dsh@0.3.0-rc.4` | `dsh` |
| `agy` | Antigravity | `1.5.9` | 通过 Google Antigravity 官方客户端安装（可用 `AGY_BIN` 指定路径） | `agy` |
| `kimi` | Kimi Code | `2.10.1` | `npm install -g @moonshot-ai/kimi-code@2.10.1` | `kimi login` |
| `mcode` | MiniMax Code | `0.8.9` | `npm install -g @minimax-ai/code@0.8.9` | `mcode login` |
| `grok` | Grok Build | `1.0.50` | 按 xAI Grok Build 官方指引获取独立二进制（可用 `GROK_BIN` 指定路径） | `grok login` |
| `stepcode` | Step Code | `0.1.9` | 按阶跃星辰 Step Code 官方指引获取 `step` 二进制（可用 `STEP_BIN` 指定路径） | `step login` |
| `qoder` | Qoder | `1.2.1` | `npm install -g @qoder-ai/qodercli@1.2.1` | `qodercli login` |
| `doubao` | Doubao CLI | `2.41.1` | `npm install -g @bytedance/doubao-cli@2.41.1`（安装时需允许 npm `postinstall` 脚本下载原生运行时） | `doubao login` |
| `codebuddy` | CodeBuddy Code | `2.191.3` | `npm install -g @tencent-ai/codebuddy-code@2.191.3` | `codebuddy` |
| `zcode` | ZCode | `0.118.4` | `npm install -g zcode-acp-server@0.118.4`（需提前安装 ZCode 本体 + `zcode-acp-server`） | `zcode-acp setup` |
| `opencode` | OpenCode | `1.19.6` | `npm install -g opencode-ai@1.19.6` | `opencode auth login` |
| `pi` | Pi | `1.10.0` | `npm install -g @earendil-works/pi-coding-agent@1.10.0` | `pi auth login <provider>` |
| `omicos` | OmicOS | - | 只读连接已运行的本地服务；同时设置 HBUS_OMICOS_URL（http://127.0.0.1:端口）和 HBUS_OMICOS_PROCESS_ID | - |
<!-- END:CLI_MATRIX -->

</details>

---

## 60 秒上手

**最省心的方式（推荐）**：复制下面这句话发给你正在用的任意编程代理，它会替你自动装好、体检并生成破冰体验指令（保留包名双引号可避免带 `@` 提及功能的桌面输入框误将其识别为文件附件）：

```text
请帮我全局安装 npm 包 "@leavewhite9088/harness-bus"，并按包内 SETUP_FOR_AI.md 完成初始化。
```

手动安装也只需两行命令（前置条件：[Node.js 22.12+](https://nodejs.org) 及本机已登录的任意一款或多款原生 CLI）：

```bash
npm install -g @leavewhite9088/harness-bus   # 1. 全局安装公开单包（命令简写为 hbus）
hbus init                                    # 2. 体检本机 CLI、分发渐进技能并自检本地总线
```

装完后直接回到你顺手的客户端对话即可，不用改私有配置（部分客户端首次装入技能需新开一个对话生效）。平时最常用的是下面三句，换新对话时带上“用 Harness Bus”更容易触发技能：

- *卡在报错修不好时*：“用 Harness Bus 换另一个模型独立查原因，先别告诉它前面的猜测。”
- *AI 说已经改完时*：“用 Harness Bus 找另一个模型按原始需求独立验收，只挑真实问题、不改代码。”
- *两个方案拿不准时*：“用 Harness Bus 让两款模型各自独立论证并找反例，最后把分歧和验证方法汇总给我。”

习惯用顺手后，可以直接让主代理把你的默认搭档和复核时机记进个人偏好（`references/custom.md`，升级永不覆盖），也可以随时按需指定具体模型做多步编排或科研复核，比如：

- *“先让 Claude Code 用 Opus 5.5 写架构和模块设计，再交给 Codex 用 ChatGPT Sol 6.2（High 思考）去实现，接着让 DeepSeek 用 DeepSeek 4.1 Flash 审查一遍；有需要改的地方就按审查意见接着迭代，全部搞定后再把实现和审核结果汇总汇报给我。”*
- *“接着之前聊的那个防竞态工作继续，让 Codex（ChatGPT Sol 6.2 High）把并发边界单测补齐，再叫 Claude Code（Opus 5.5）复核一遍。”*
- *“我手头有一个实验结论，在同一测试集上反复调参 20 次后准确率比基线高了 3 个百分点，因此认为新方法泛化更好。请开两个干净的新会话，让两款不同模型各自独立核查，不要透露我的判断也不要互传意见，其中一位专门查前提和评测口径漏洞，另一位专门找替代解释并给出低成本补充实验，最后把双方结论对照汇总给我。”*

<details>
<summary><strong>展开常用终端命令速查</strong>（日常可由 AI 代劳，也支持手动调度与运维）</summary>

<br />

```bash
hbus list                                                         # 查看本机工具就绪状态、内置角色与当前会话
hbus run --cli codex --role reviewer --topic auth "审查鉴权逻辑"    # 在命名会话中持续派活（长内容支持 --stdin / --file）
hbus fanout --targets claude,codex,dsh --role reviewer "并行会审"  # 一条指令召唤多家原生工具并行会审并汇总对比
hbus ps --watch                                                   # 实时盯盘全部活跃任务、阶段耗时与上游重连状态
hbus ui                                                           # 按需弹开轻量浏览器仪表盘（左树 · 渠道密钥 · 人工接管）
hbus models codex                                                 # 探测可用模型、推理强度与已适配渠道
hbus thread show auth                                             # 会话管理（show / update / reset / probe / recover / transcript / queue）
hbus role add --file ./audit.md                                   # 从 Markdown 文件一键导入自定义角色
hbus doctor --fix --cli codex                                      # 只读预览单个工具的修复方案
hbus doctor --fix --cli codex --yes                                # 按需安装到私有目录并验证握手，npm 可能执行安装脚本
hbus doctor --probe                                               # 体检本机 CLI 与技能状态（加 --probe 做零消耗握手实测）
hbus auth                                                         # 探测各原生 CLI 登录状态并给出官方登录指引
hbus logs                                                         # 查看守护进程日志（守护进程未启动时也可离线直读）
hbus upgrade                                                      # 一键平滑升级（刷新官方技能，永远保留你的 custom.md）
hbus uninstall                                                    # 无痕卸载分发的官方技能并停机（加 --force 彻底清除）
```

</details>

---

## 架构一览

- **协作入口（零侵入）**：留在任意原生客户端里直接对话，一主三辅分层技能自动覆盖各原生客户端与共享技能目录（`SKILL.md` + `routing.md` + `playbooks.md` + 永不覆盖的个人 `custom.md`）。
- **本地总线（常驻守护进程）**：单例 `agentd` 按需后台自启，统一托管命名会话、常驻协议进程池、内置角色、进程级渠道注入、权限防套娃门禁、上游重连透视与预写日志账本。
- **原生驱动层（可插拔）**：零内部依赖、按厂商独立子目录演进，以原生 ACP / RPC 协议直连多款主流工具，自动对齐无头权限与思考格式，持续扩展中。

<details>
<summary><strong>源码开发与容器 / Kubernetes 运行说明</strong></summary>

<br />

- **源码开发模式**：克隆仓库后在根目录执行 `npm install && npm run build -w @harness-bus/web`（启动仪表盘前需先构建前端产物），后续使用 `npm run hbus -- <子命令>`；提交前跑 `npm run check`，发版前用 `npm run release:drivers` 巡检推荐 CLI 版本。若镜像源暂未同步，全局安装可追加 `--registry=https://registry.npmjs.org`。
- **容器运行提示**：`docker compose` 整栈已开启 `init: true`（由 tini 作为 PID 1 回收孤儿进程）。如果自行用 `docker run` 或 Kubernetes Pod 跑守护进程，请加 `--init` 或搭配 tini，避免整树回收杀掉的子进程残留为僵尸进程，导致重启脚本误判守护进程仍在运行。

</details>

---

## 社区交流

- **GitHub Discussions（公开异步交流）**：欢迎在 [Discussions](https://github.com/leaveWhite9088/harness-bus/discussions) 分享多模型搭配玩法、排查经验或探讨后续路线（中英文皆可，便于沉淀检索）。
- **GitHub Issues（故障与驱动建议）**：遇到运行问题或希望接入新的原生 CLI 驱动，欢迎按模板提交 [Issue](https://github.com/leaveWhite9088/harness-bus/issues/new/choose)；提交代码前请先阅读 [贡献指南](.github/CONTRIBUTING.md)。
- **QQ 交流群（中文即时交流）**：欢迎加入 **Harness Bus 交流群**（群号：`680994752`）一起交流多模型协作与实战反馈：

<p align="center">
  <img src="assets/qq-group-qr.png" alt="Harness Bus QQ 交流群二维码（群号 680994752）" width="240" />
</p>

---

## 贡献者

感谢每一位参与贡献与实战反馈的开发者：

<a href="https://github.com/leaveWhite9088/harness-bus/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=leavewhite9088/harness-bus" height="36" alt="Harness Bus contributors" />
</a>

---

<p align="center">
  <a href="SETUP_FOR_AI.md">AI 自动安装指南</a> ·
  <a href="AGENTS.md">架构与工程红线</a> ·
  <a href=".github/CONTRIBUTING.md">贡献指南</a> ·
  <a href=".github/SECURITY.md">安全政策</a> ·
  <a href=".github/CODE_OF_CONDUCT.md">行为准则</a> ·
  <a href="reports/report.md">质量与安全报告</a>
</p>
