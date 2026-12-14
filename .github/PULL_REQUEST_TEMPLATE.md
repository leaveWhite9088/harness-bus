## 改动概要 / Summary

<!-- 一两句话说明解决了什么问题或新增了什么能力 / Briefly explain what this PR fixes or adds -->

## 关联议题 / Related Issue

<!-- 如：Closes #123。大型新功能或新入口请先通过 Issue 对齐 CONTRIBUTING.md 中的产品边界 -->
<!-- e.g. Closes #123. For large features or new entry points, please align in an Issue first -->

-

## 变更类型 / Change Type

- [ ] 缺陷修复 / Bug fix
- [ ] 功能新增 / New feature
- [ ] 原生工具驱动适配 / CLI driver
- [ ] 文档、模板或社区治理 / Docs or community
- [ ] 重构或测试补强 / Refactor or tests

## 提交前自查 / Checklist

- [ ] 已从最新 `main` 切出独立分支开发，且未包含无关改动 / Branched from latest `main` with focused changes only
- [ ] 改动符合 [CONTRIBUTING.md](https://github.com/leaveWhite9088/harness-bus/blob/main/.github/CONTRIBUTING.md) 与 [AGENTS.md](https://github.com/leaveWhite9088/harness-bus/blob/main/AGENTS.md) 中的架构与产品边界 / Follows project scope and layer boundaries
- [ ] 已通过本地核心门禁（`npm run check`）及一致性校验（`npm run release:check`） / Passed `npm run check` and `npm run release:check`
- [ ] 如涉及前端或网关改动，已额外通过前端测试、构建与后端接口测试 / Ran web tests, web build, and backend tests if applicable
- [ ] 未引入明文密钥，所有测试均在隔离数据目录下执行，未污染 `~/.harness-bus` / No plaintext secrets; tests run in isolated data dirs
- [ ] 如使用 AI 辅助编写，我已亲自通读 diff 并在真实环境核验关键行为 / If AI-assisted, I reviewed the full diff and verified key behavior
