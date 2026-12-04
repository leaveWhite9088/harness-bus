---
name: harness-bus
description: 通过统一命令行 hbus 调度本机多款原生 AI 编程 Harness（Claude Code、Codex、DeepSeek、Kimi、MiniMax、Antigravity、Qoder、Grok Build、OpenCode、Pi）协同作业、并行评审与持续跟进工作线。用户要求跨工具派活、交叉评审、查子代理状态或管理本地协作总线时加载本技能。
---

# Harness Bus（`hbus`）协作指南

通过本机常驻协议总线调用其他原生 Harness，保留各家原装实力、自动避坑自愈、省主对话上下文。

## 一、何时派活与按需参考手册

- **不要杀鸡用牛刀**：简单单文件问答、微调改字由主控直接完成；遇到**异构交叉评审、卡壳排障、重要架构权衡、多方向并行探索**或用户指定调用其他工具时，再启动 `hbus`。
- **按需查阅同目录参考文档**（平时无需全读，按场景取用）：
  - `references/routing.md`：挑工具、挑模型或查看用户自定义的订阅与主力偏好（**用户可自由修改，升级不覆盖**）。
  - `references/playbooks.md`：编写高质量派活任务书、四套实战编排剧本（含 `--spec-file` 示例）、异步长任务跟进与常见异常排障。

## 二、高频协作命令

1. **查看可用工具、模型与工作线**
   ```bash
   hbus list                                      # 可用 CLI、角色与当前目录工作线
   hbus models <cli> [--refresh] [--model <id>]   # 探测某工具实际可用模型、默认项、推理强度与适配渠道
   ```
2. **单路派活（支持命名工作线续聊）**
   ```bash
   hbus run --cli codex --role coder --topic auth "实现鉴权校验并跑通单测"
   ```
   - 长提示词、多行文本或代码片段**一律走 `--stdin` 或 `--file <路径>`**，避免终端引号转义损坏。
   - 默认同步等待 90 秒；超时**不会取消后台任务**，而是返回 `jobId` 供后续跟进。可加 `--async` 立即返回，加 `--reset` 强制开新会话。
3. **多路并行扇出（交叉评审 / 赛马对照）**
   ```bash
   hbus fanout --targets claude,codex,dsh --role reviewer "并行评审刚修改的鉴权逻辑，各列高危问题"
   ```
   - 给不同工具派不同任务时用 `--spec-file tasks.json`（写法见 `references/playbooks.md`）。
4. **查看轨迹、零延迟等待与取消**
   ```bash
   hbus tail <jobId|topic> --mode tools   # 只拉工具轨迹与报错，极省上下文
   hbus wait <jobId1> [jobId2...]         # 任一任务完成、报错或静默预警立即返回
   hbus cancel <jobId|topic> [--remove]   # 取消运行中的任务，或加 --remove 清理废弃工作线
   ```

## 三、官方内置角色（`--role <id>`，不传亦可）

后台按需自动注入细则，不占主对话上下文（支持项目 `.harness-bus/roles/<id>.md` 覆盖）：

`architect`（架构方案） · `coder`（开发重构） · `debugger`（根因排障） · `reviewer`（只读审计） · `tester`（独立验收） · `researcher`（只读调研）

## 四、五条协作底线

1. **任务书说清楚，别硬贴整份源码**：派活交代清目标、关键路径、只读/改码边界与验收标准；子代理自己能读文件。
2. **同模块续聊复同名，独立审查开新线**：连续改同一模块复用同一个 `--topic` 命中缓存；审查与验收不复用开发工作线，避免写作偏见。
3. **同一大目录只留一位写码者**：并发多路时仅一位负责写码，其余仅做只读审查、调研或分属不同子目录。
4. **禁止死循环轮询**：拿到后台 `jobId` 后用 `hbus wait` 收结果、用 `hbus tail --mode tools` 查进展；遇鉴权/配额报错直接提示修复或换渠道，不原地死磕重试。
5. **交卷必复核**：子代理回复“已完成”后，主控必须复核关键改动或亲自跑一遍验收再向用户汇报。

## 五、观测、运维与无痛更新

- `hbus ps`（加 `--watch` 实时刷新）：查看全部活跃子代理数量、运行阶段与静默时长；
- `hbus ui`：拉起本地仪表盘（左树全展开、人工接管会话、可视化配置第三方渠道）；
- `hbus init` / `hbus provider list|add|test|remove` / `hbus doctor` / `hbus logs` / `hbus restart` / `hbus stop` / `hbus uninstall`（安全提示：配置第三方密钥优先引导用户用 `hbus ui` 表单，对话中代配绝不回显明文密钥）；
- **无痛更新规则**：`hbus` 最多每天在后台静默检查一次新版（离线跳过、绝不阻塞）。若你在命令输出末尾看到“发现新版本”提示，且当前无紧急任务，顺口询问用户是否升级；**经用户同意后**运行 `hbus upgrade`（自动确认无忙碌任务、升级包体、刷新本技能与实战手册并**保留用户的 `references/routing.md`**、平滑重启守护进程）。
