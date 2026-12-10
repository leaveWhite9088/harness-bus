# Harness + 模型官方默认选型手册

> 本文件位于 `harness-bus` 技能目录的 `references/routing.md`，由官方随版本维护，每次 `hbus init` 与 `hbus upgrade` 都会**自动覆盖刷新**。  
> **个人定制提示**：如需记录你的订阅、主力模型、第三方渠道或覆盖默认路由规则，请编辑同目录的 **`references/custom.md`**（优先级更高，升级永不覆盖）。派活前请结合 `hbus models <cli>` 核对本机实际可用模型标识。

---

## 一、原厂底座优先原则（挑 Harness 首要规则）

当目标模型已经指定（无论是官方订阅还是走第三方兼容渠道），**只要该模型家族拥有自家原生 Harness，一律优先匹配其原厂底座**，以保留最契合的系统提示、思考格式、上下文压缩与工具调用习惯：

<!-- BEGIN:ROUTING_ORIGINS_TABLE -->
| 模型家族 | 首选原厂 Harness | 说明 |
| --- | --- | --- |
| Claude 系列 | `claude` | 支持官方登录与 Anthropic 兼容渠道 |
| GPT / Codex 系列 | `codex` | 支持官方登录与 OpenAI 兼容渠道（需兼容 Responses API `/responses`） |
| Gemini 系列 | `agy` | 走 Antigravity 官方登录 |
| DeepSeek 系列 | `dsh` | 支持官方登录与 OpenAI 兼容渠道 |
| Kimi 系列（含 `kimi-k*`） | `kimi` | 支持官方登录与 OpenAI 兼容渠道 |
| MiniMax 系列（含 `MiniMax-M*`） | `mcode` | 支持官方登录与 Anthropic/OpenAI 兼容渠道 |
| Grok 系列 | `grok` | 支持官方登录与 OpenAI/Anthropic 兼容渠道 |
| Step 系列（阶跃星辰） | `stepcode` | 支持官方登录（`step login`）与 OpenAI/Anthropic 兼容渠道 |
| Qoder 系列 | `qoder` | 走 Qoder 官方登录 |
| 无原厂底座的开放模型（如 GLM / Qwen 等）或原厂不可用时的兜底 | `pi` / `opencode` | 若因原厂未安装、未登录或渠道未登记该模型而改用通用底座，须在汇报中向用户说明原因 |
<!-- END:ROUTING_ORIGINS_TABLE -->

---

## 二、按任务场景的默认推荐

| 任务场景 | 推荐 Harness | 推荐角色 (`--role`) | 选型理由与派活建议 |
| --- | --- | --- | --- |
| 架构设计、复杂方案权衡、模块边界拆分 | `claude` / `agy` | `architect` | 全局抽象与系统权衡强，先产出方案与接口草案再落地 |
| 复杂功能实现、跨文件重构、疑难根因排障 | `codex` / `claude` / `grok` | `coder` / `debugger` | 工程执行与命令行验证稳，长任务建议配 `--topic <模块名>` 连续跟进 |
| 关键代码安全审查、边界缺陷挑刺 | `claude` + `codex`（或叠加 `dsh` / `mcode` / `grok`） | `reviewer` | 用 `hbus fanout` 异构双端/三端并行审查，互补效果远胜单一模型 |
| 独立测试编写、回归验证与挑毛病 | `codex` / `agy` / `qoder` | `tester` | 务必不复用开发会话（开干净新会话），避免带着开发偏见漏测 |
| 大代码库只读摸底、调用链梳理、资料整理 | `kimi` / `dsh` / `mcode` / `stepcode` / `qoder` | `researcher` | 长上下文与高性价比只读探索，不修改代码，先给精炼结论再给证据 |
| 无原厂底座的开放模型、自定义中转兜底试跑 | `pi` / `opencode`（有原厂底座的仍优先原厂 + `--provider`） | 按需指定 | 配合 `hbus provider list` 查看本地已配第三方渠道并透传 `--provider` 与 `--model` |

---

## 三、实战组合套路

1. **高稳交付流**：`architect` 定边界 → 单一 `coder`（绑定 `--topic`）落地并自测 → `hbus fanout` 异构双端 `reviewer` 交叉挑刺 → 回到原 `coder` 会话定点修复。
2. **卡壳急诊流**：主程卡在疑难 Bug 超过两轮时，立刻切另一家完全不同的原生 Harness 戴上 `debugger` 帽子独立定位根因（自带“新鲜视角”常一击命中）。
3. **赛马对照流**：遇到拿不准的核心算法或交互方案，用 `hbus fanout` 同时给两款旗舰模型各自出方案，总控对比后拍板。
