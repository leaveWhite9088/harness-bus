<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png" />
    <img src="assets/logo.png" width="128" alt="Harness Bus" />
  </picture>
</p>

<h1 align="center">Harness Bus</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@leavewhite9088/harness-bus"><img src="https://img.shields.io/npm/v/%40leavewhite9088%2Fharness-bus?color=2b6cb0&label=npm" alt="npm version" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D22-187c6c" alt="Node.js 22+" /></a>
  <a href="https://github.com/leaveWhite9088/harness-bus/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-4c5566" alt="MIT License" /></a>
</p>

<p align="center">
  <strong>模型自己的 Harness，总是最适合自己的。</strong>
</p>

<p align="center">
  留在你最顺手的 AI 编程客户端里，一句话调度本机多款原生 CLI 接力排障、并行会审或长线开发——<br />
  完整保留各家原装实力，告别切窗口复制粘贴与套壳妥协。
</p>

---

## 日常怎么用

![Harness Bus 日常使用一览](assets/usage.png)

## 为什么不直接裸调另一个 CLI？

| 裸调另一个 CLI 的痛点 | Harness Bus 的解法 |
| --- | --- |
| **一次性失忆**：跑完就销毁，各家会话参数五花八门 | **按需命名工作线（`--topic`）**：同主题无缝续聊并稳稳命中上游提示词缓存，无主题自动开干净线并发 |
| **动辄卡死翻车**：无头审批挂死、上游重连黑盒、闪断停摆、孤儿僵尸进程 | **上游重连透视 + 有界异常自愈 + 整树回收**：原生协议直连、无头权限对齐、重连告警与熔断自愈、超时体面转异步 |
| **日志淹死主会话**：海量思考过程与堆栈灌回总控上下文 | **结论提纯与落盘留档**：精准剥离噪声，返回 3000 字内清晰结论，完整记录归档至 `~/.harness-bus` |
| **黑盒失控易套娃**：不知跑了几个子代理，甚至互相循环派活 | **透明观测 + 防套娃熔断**：`hbus ps` / `hbus ui` 随时可看可停可接管，默认限深与环路检测加工作区隔离 |
| **中转渠道反复折腾**：每装一款 CLI 都要单独改配置填密钥 | **一次配置跨 8 端进程隔离注入**：私有权限落盘、绝不改宿主全局配置、接口不回显明文，删改渠道自动安全解绑并提示重选 |
| **每次重拼角色提示词**：审查、排障、架构标准难以复用 | **6 套内置角色按需注入**：点名 `--role` 由后台直接喂给执行者，支持项目级与全局覆写，不占总控上下文 |

## 60 秒上手

> **最省心的方式（推荐）**：直接把 npm 包名 **`@leavewhite9088/harness-bus`** 或本仓库链接发给你正在用的任意原生编码代理，对它说：**“请帮我安装并按 `SETUP_FOR_AI.md` 初始化 npm 包 `@leavewhite9088/harness-bus`。”**

**已正式发布至 npm 官方仓库**：[`@leavewhite9088/harness-bus`](https://www.npmjs.com/package/@leavewhite9088/harness-bus)（零运行时依赖单包，无需克隆源码；装完后命令仍是简短的 `hbus`）。

前置条件：[Node.js 22+](https://nodejs.org)（需确保 `node` 与 `npm` 均可用）以及本机已安装并登录的任意一款或多款原生编码 CLI。

```bash
npm install -g @leavewhite9088/harness-bus   # 1. 全局安装公开 npm 包（若镜像源暂未同步，可加 --registry=https://registry.npmjs.org）
hbus init                                    # 2. 体检本机 CLI、分发分层技能、自检守护进程并生成破冰指令
```

> 源码开发模式：克隆仓库后在根目录执行 `npm install && npm run build -w @harness-bus/web`（启动 `hbus ui` 或本地网关前需先构建前端静态产物），后续使用 `npm run hbus -- <子命令>`；维护发版前可用 `npm run release:drivers` 巡检推荐 CLI 版本。

完成后直接回到你最顺手的客户端，无需改私有配置、无需重启，直接说话就能派活或拉起多模型会审。

## 常用命令速览

日常可以让你的 AI 直接代劳，也可以自己在终端随时调用：

```bash
hbus list                                                         # 查看本机 10 款原生工具就绪状态、内置角色与当前目录工作线
hbus models codex                                                 # 探测某款工具可用模型、推理强度与已适配渠道
hbus run --cli codex --role reviewer --topic auth "审查鉴权逻辑"    # 在命名工作线上派活（长输入首选 --stdin <<'EOF'，亦支持 --file）
hbus fanout --targets claude,codex,dsh --role reviewer "并行会审"  # 多款原生工具并行会审并汇总对比
hbus thread show auth                                             # 统一工作线管理（show / update / reset / probe / recover / transcript / queue）
hbus role add --file ./auditor.md                                 # 从用户编写的 Markdown 文件一键导入自定义角色（自动解析 frontmatter 与标题）
hbus ps                                                           # 一眼看清全部活跃任务、实时阶段与上游重连状态（加 --watch 实时刷新）
hbus ui                                                           # 按需弹开轻量仪表盘（左树全展开 · 渠道密钥配置 · 人工接管）
hbus doctor --probe                                               # 体检本机 CLI 与技能分发状态（加 --probe 做零消耗适配器握手实测）
hbus logs                                                         # 查看守护进程末尾日志（守护进程未启动时也可离线直读本地日志，不拉起后台进程）
hbus upgrade                                                      # 一键平滑升级到最新 npm 版本（刷新官方技能，保留个人 custom.md）
hbus uninstall                                                    # 无痕卸载分发的官方技能并停止后台守护进程（默认保留已修改的 custom.md，加 --force 彻底清除）
```

> 技能分发自动覆盖本机 **11 类目标**（共享目录 `~/.agents` 以及 Antigravity、Claude Code、Codex、DeepSeek Harness、Kimi Code、MiniMax Code、OpenCode、Pi、Qoder、Grok Build，并兼容各 CLI 自定义主目录环境变量）。个人偏好与覆盖规则可直接写在技能目录下的 `references/custom.md`（优先级高于官方默认选型 `references/routing.md`）；后续运行 `hbus upgrade` 或 `hbus init` 时会自动覆盖刷新官方文件，同时永远保留你的 `custom.md`。

## 架构一览

![Harness Bus 架构一览](assets/architecture.png)

- **协作入口（零侵入）**：留在任意原生客户端里直接对话；一主三辅分层技能自动分发至 **11 类客户端与共享技能目录**（随升级自动刷新的 `SKILL.md` + 官方默认选型 `references/routing.md` + 实战剧本 `references/playbooks.md`，以及最高优先级、永不覆盖的个人定制 `references/custom.md`），按需触发、平时零上下文负担。
- **本地总线（常驻守护进程）**：单例 `agentd` 按需后台自启，统一托管命名工作线、常驻协议进程池、内置角色与进程级第三方渠道注入、权限防套娃门禁、上游重连透视与熔断自愈，以及 3000 字裁剪、5 MB 日志轮转与预写日志账本。
- **10 款原生 Harness（原装实力 · 持续扩展）**：通过零内部依赖、按厂商独立子目录组织的可插拔驱动层，以原生协议（ACP / RPC）直连本机 **Claude Code、Codex、DeepSeek Harness、Antigravity、Kimi Code、MiniMax Code、Qoder、Grok Build、OpenCode、Pi**（8 款 npm 分发 + `agy`/`grok` 2 款独立二进制；其中 8 款支持进程级无痕第三方渠道，`agy`/`qoder` 走自带登录），自动对齐无头权限与思考格式。

## 容器运行提示

`docker compose` 起的整栈已为各服务开启 `init: true`（由 tini 作为 PID 1 回收孤儿进程）。如果你自己用 `docker run` 或在 Kubernetes pod 里跑守护进程，请加 `--init`（或搭配 tini）：PID 1 不回收孤儿时，被整树回收杀掉的子进程会长期残留为僵尸进程，`npm run restart-daemon` 也会把已经停掉的守护进程误判为仍在运行。

---

[AI 自动安装指南](SETUP_FOR_AI.md) · [架构手册](ARCHITECTURE.md) · [工程红线](AGENTS.md) · [质量与安全报告](reports/report.md)
