# Harness + 模型选型推荐手册

> 本文件位于 `harness-bus` 技能目录的 `references/routing.md`。主控在挑工具、挑模型或组织并行会审时按需参考；派活前请结合 `hbus models <cli>` 核对本机实际可用模型标识。  
> **个人定制提示**：`hbus init` 与 `hbus upgrade` 升级技能时**不会覆盖**你已经修改过的本文件，放心在底部写上你自己的订阅与第三方渠道偏好。

---

## 一、按任务场景的默认推荐

| 任务场景 | 推荐 Harness | 推荐角色 (`--role`) | 选型理由与派活建议 |
| --- | --- | --- | --- |
| 架构设计、复杂方案权衡、模块边界拆分 | `claude` / `agy` | `architect` | 全局抽象与系统权衡强，先产出方案与接口草案再落地 |
| 复杂功能实现、跨文件重构、疑难根因排障 | `codex` / `claude` / `grok` | `coder` / `debugger` | 工程执行与命令行验证稳，长任务建议配 `--topic <模块名>` 连续跟进 |
| 关键代码安全审查、边界缺陷挑刺 | `claude` + `codex`（或叠加 `dsh` / `mcode` / `grok`） | `reviewer` | 用 `hbus fanout` 异构双端/三端并行审查，互补效果远胜单一模型 |
| 独立测试编写、回归验证与挑毛病 | `codex` / `agy` / `qoder` | `tester` | 务必不复用开发工作线（开干净新会话），避免带着开发偏见漏测 |
| 大代码库只读摸底、调用链梳理、资料整理 | `kimi` / `dsh` / `mcode` / `qoder` | `researcher` | 长上下文与高性价比只读探索，不修改代码，先给精炼结论再给证据 |
| 开放模型、自定义中转或快速试跑 | `opencode` / `pi` / `dsh` / `mcode` / `grok` | 按需指定 | 配合 `hbus provider list` 查看本地已配第三方渠道并透传 `--provider` 与 `--model` |

---

## 二、实战组合套路

1. **高稳交付流**：`architect` 定边界 → 单一 `coder`（绑定 `--topic`）落地并自测 → `hbus fanout` 异构双端 `reviewer` 交叉挑刺 → 回到原 `coder` 工作线定点修复。
2. **卡壳急诊流**：主程卡在疑难 Bug 超过两轮时，立刻切另一家完全不同的原生 Harness 戴上 `debugger` 帽子独立定位根因（自带“新鲜视角”常一击命中）。
3. **赛马对照流**：遇到拿不准的核心算法或交互方案，用 `hbus fanout` 同时给两款旗舰模型各自出方案，总控对比后拍板。

---

## 三、我的个人偏好（自由编辑，升级不覆盖）

<!-- 在此记录你本机的官方订阅、第三方渠道主力模型与分工习惯，例如：
- 主力写码：codex（官方订阅）或 dsh + opencode-go (deepseek-v4.1-flash)
- 压轴架构/审查：claude / agy
- 便宜高速批量任务：mcode + minimax (MiniMax-M3.1-Flash)
-->
