# 个人偏好与覆盖规则（最高优先级，升级永不覆盖）

> 本文件位于 `harness-bus` 技能目录的 `references/custom.md`，**专供用户自由编辑**。  
> `hbus init` 与 `hbus upgrade` 每次都会自动刷新官方的 `SKILL.md`、`references/routing.md` 与 `references/playbooks.md`，但**永远不会覆盖已存在的本文件**。  
> **优先级规则**：本文件中的任何路由偏好、主力订阅、渠道映射或特殊约定，**均优先于 `references/routing.md` 与默认建议**；主控派活前应先以本文件为准。

<!-- 在下方自由记录你的个人规则，例如：
- 主力写码：优先用 codex 官方订阅，或 dsh + opencode-go (deepseek-v4.1-flash)
- 压轴架构/审查：优先用 agy (gemini-4-carbon) + claude
- 批量高性价比任务：mcode + minimax (MiniMax-M3.1-Flash)
- 特定禁令或偏好：……

也可以按下面格式记录个人模型使用经验（与官方默认冲突时以本文件为准）：
- 模型与实际版本：codex / <实际版本>
  - 顺手任务：数学与逻辑核查、复杂实现、并发边界排查
  - 踩过的偏差：约束不明确时容易把低概率风险当成阻塞项
  - 有效约束：派活前写清已确定的取舍、不做清单和最低通过标准
  - 复核方式：按有实据且直接影响结果的问题与可选建议分开验收
-->
