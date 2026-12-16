const VIDEO_URLS = {
  zh: 'https://github.com/user-attachments/assets/56358947-6ee8-497b-8b85-9288b423ff89',
  en: 'https://github.com/user-attachments/assets/841b945c-b99e-43e2-9966-5bd4484d0b5c',
};

const COPY = {
  zh: {
    pageTitle: 'Harness Bus — 留在顺手的客户端里，一句话调度本机多款原生 CLI',
    skipToMain: '跳至主要内容',
    navAdvantages: '核心优势',
    navScenarios: '适用场景',
    navEcosystem: '原生工具',
    navQuickstart: '60 秒上手',
    mobileMenuOpen: '展开导航菜单',
    mobileMenuClose: '收起导航菜单',
    heroKicker: (n) => `在你已有的客户端里直接使用 · 原生直连 ${n} 款工具`,
    heroLine1: '留在顺手的客户端里，',
    heroLine2Prefix: '一句话调度本机',
    heroLine2Mark: '多款原生 CLI',
    heroLine2Suffix: '。',
    heroLead:
      '不用切窗口、不用复制粘贴，直接按需派出本机任意原装 Harness 与模型干活——串行接力写功能、多路并发审代码、跨端生图，或者离桌跑完数小时闭环。',
    heroCtaStart: '60 秒开始使用',
    heroCtaVideo: '观看 27 秒实机演示',
    clientSwitchHint: '不想折腾编排工具？留在你顺手的任意客户端里就能用',
    clientMoreTitle: '更多支持终端与技能的客户端同样适用',
    cwBusReady: 'Harness Bus 已就绪',
    advHeading: '为什么选 Harness Bus',
    advSub: '模型自己的原生 Harness 总是最适合自己的。我们不造新壳子，只把你本机装好的多款原装工具变成随时听指挥的协同团队。',
    proof1Title: '一句话自由派活，主对话永远清爽',
    proof1Body:
      '不用背复杂参数，直接用日常大白话把活交给任意原装 Harness 与模型——既能串行顺接推进，也能多路并发一起干。后台自动剥离冗长思考与终端刷屏，只把 3000 字内精炼结论汇回当前对话，完整过程独立存档随时复盘。',
    proof1Alt: '在原生客户端里一句话自由调度不同原生 Harness 与模型干活并回传精炼结论',
    proof2Title: '平时隐身零打扰，跑偏时一键弹开接管',
    proof2Body:
      '日常完全藏在后台不抢注意力；遇到跑很久的大任务、想看清每一步思考与工具调用，或发现方向跑偏时，随时拉起轻量仪表盘全局盯盘，也能直接在底部插话纠偏。',
    proof2Alt: '轻量仪表盘实时盯盘与插话接管实机演示',
    cmpTitle: '和常见多模型玩法有什么不同',
    cmpSub: '不用折腾改包分身，不局限于某两款工具绑定，也不止于一次性的“顺口问一句”。',
    scHeading: '这些场景，单靠一个模型真的不够用',
    scSub: '从“懂人话指挥 + 狠干活执行”的日常双排，到离开电脑跑数小时长程闭环与科研实验，看看多模型各司其职有多顺手。',
    scClisLabel: '协作阵容',
    scPromptLabel: '留在原客户端里，直接这样说',
    ecoHeading: (n) => `原生直连 ${n} 款主流工具，持续扩展`,
    ecoSub: '已实测覆盖主流 npm 与独立二进制原生 CLI，绝大多数支持进程级无痕第三方中转渠道，也完整兼容各家官方自带登录。',
    ecoMatrixLink: '在 GitHub 查看各工具推荐版本与安装登录速查',
    qsHeading: '60 秒开始使用',
    qsSub: '仅需 Node.js 22.12+ 与本机任意一款已登录的原生 CLI。装完直接回原客户端对话，不用改私有配置，也不用重启。',
    qsTabAi: '发给正在用的 AI 自动装（推荐）',
    qsTabCli: '手动终端两行安装',
    aiPromptPlain: '请帮我全局安装 npm 包 "@leavewhite9088/harness-bus"，并按包内 SETUP_FOR_AI.md 完成初始化。',
    aiPromptRich: '请帮我全局安装 npm 包 `"@leavewhite9088/harness-bus"`，并按包内 `SETUP_FOR_AI.md` 完成初始化。',
    cliCommands: 'npm install -g @leavewhite9088/harness-bus\nhbus init',
    qsHintAi: '把这句话发给 Claude Code、Codex、Antigravity 等任意代理，它会自动装包、体检本机工具并带你跑通第一条调度。',
    qsHintCli: '公开零依赖单包，命令简写为 hbus；执行完初始化后直接回到原客户端对话即可。',
    copyPrompt: '复制提示词',
    copyCmd: '复制命令',
    copyQuote: '复制这句话',
    copied: '已复制',
    linkSetup: '阅读 AI 自动安装指南',
    linkCmdRef: '查看终端命令速查',
    qsUninstall: '随时可运行 hbus uninstall 一秒无痕卸载',
    commHeading: '加入 Harness Bus 社区',
    commSub: '在 GitHub Discussions 公开交流多模型搭配与排障经验，或加入 QQ 交流群实时探讨与提新工具驱动建议。',
    commDiscussionsBtn: 'GitHub Discussions ↗',
    commIdLabel: 'QQ 群号',
    copyQqId: '复制群号',
    commHint: '公开问答与英文讨论推荐使用 GitHub Discussions；中文即时交流可复制群号或扫码进 QQ 群',
    commQrAlt: 'Harness Bus QQ 交流群二维码（群号 680994752）',
    footerCommunity: '社区',
    footerDiscussions: '讨论区',
    footerSetup: '安装指南',
    footerContributing: '贡献指南',
    footerSecurity: '安全政策',
    videoTitle: '27 秒实机演示 · 一句话自由派活与仪表盘接管',
    videoFallbackText: '若当前网络无法直连 GitHub 视频资源，也可前往仓库主页查看：',
    videoFallbackLink: '在 GitHub 上查看演示',
    moreBadgeAlt: '持续扩展更多原生 CLI',
  },
  en: {
    pageTitle: 'Harness Bus — Stay in your favorite client. Summon local native CLIs.',
    skipToMain: 'Skip to main content',
    navAdvantages: 'Why Harness Bus',
    navScenarios: 'Use Cases',
    navEcosystem: 'Supported CLIs',
    navQuickstart: 'Get Started',
    mobileMenuOpen: 'Open navigation menu',
    mobileMenuClose: 'Close navigation menu',
    heroKicker: (n) => `Works inside your existing client · ${n} local native CLIs`,
    heroLine1: 'Stay in your favorite client.',
    heroLine2Prefix: 'Summon ',
    heroLine2Mark: 'local native CLIs',
    heroLine2Suffix: '.',
    heroLead:
      'No tab-switching or copy-pasting — freely dispatch any local native harness and model to build in relay, work or review in parallel, generate images, or run multi-hour loops while you step away.',
    heroCtaStart: 'Get Started in 60s',
    heroCtaVideo: 'Watch 27s Walkthrough',
    clientSwitchHint: 'Don’t want to wrestle with orchestration tools? Just stay in whichever client you already love.',
    clientMoreTitle: 'Works inside any other client that supports skills & CLI',
    cwBusReady: 'Harness Bus ready',
    advHeading: 'Why developers choose Harness Bus',
    advSub: "A model's own native harness always knows it best. Instead of building another wrapper, turn the native CLIs already on your machine into a coordinated team.",
    proof1Title: 'Dispatch any harness & model, keep your main chat clean',
    proof1Body:
      'No complex flags to remember. Send work to any local native harness and model in plain language — chained step-by-step in relay or fanned out in parallel. Harness Bus strips verbose reasoning and terminal noise, returning crisp summaries under 3,000 characters while archiving full logs locally.',
    proof1Alt: 'Dispatching work to different local native harnesses and models in plain language with distilled summaries',
    proof2Title: 'Invisible until needed, live dashboard takeover anytime',
    proof2Body:
      'Zero clutter during everyday coding. When a long run is underway or an agent drifts, open the lightweight dashboard on demand to inspect live traces and tool calls — and step directly into the chat to steer it back.',
    proof2Alt: 'Lightweight graph-paper dashboard live inspection and takeover demo',
    cmpTitle: 'How it compares to other multi-model setups',
    cmpSub: 'No fragile client patching, no fixed two-tool lock-in, and built to handle real multi-hour execution — not just one-off questions.',
    scHeading: 'Where one model alone hits a ceiling',
    scSub: 'From plain-language director + rigorous coder pairs to unattended benchmark loops and research workflows — let every native harness do what it does best.',
    scClisLabel: 'Lineup',
    scPromptLabel: 'Say this right inside your client',
    ecoHeading: (n) => `Native support for ${n} leading CLIs, and growing`,
    ecoSub: 'Verified across both npm packages and standalone binaries. Most support process-isolated third-party providers alongside official built-in logins.',
    ecoMatrixLink: 'See recommended versions, install commands & login reference on GitHub',
    qsHeading: 'Get started in 60 seconds',
    qsSub: 'All you need is Node.js 22.12+ and at least one logged-in local coding CLI. No config edits, no client restarts.',
    qsTabAi: 'Let your AI install it (Recommended)',
    qsTabCli: 'Two-line terminal install',
    aiPromptPlain: 'Please globally install the npm package "@leavewhite9088/harness-bus" and initialize it following its SETUP_FOR_AI.md.',
    aiPromptRich: 'Please globally install the npm package `"@leavewhite9088/harness-bus"` and initialize it following its `SETUP_FOR_AI.md`.',
    cliCommands: 'npm install -g @leavewhite9088/harness-bus\nhbus init',
    qsHintAi: 'Paste this into Claude Code, Codex, Antigravity, or whichever agent you already use — it installs, checks local CLIs, and walks you through a first run.',
    qsHintCli: 'Zero-dependency package exposing the short hbus CLI. Once initialized, jump right back into your favorite client.',
    copyPrompt: 'Copy prompt',
    copyCmd: 'Copy commands',
    copyQuote: 'Copy prompt',
    copied: 'Copied',
    linkSetup: 'Read AI Setup Guide',
    linkCmdRef: 'CLI command reference',
    qsUninstall: 'Run hbus uninstall anytime for a spotless exit',
    commHeading: 'Join the Harness Bus Community',
    commSub: 'Ask questions, share multi-model workflows, or suggest new CLI drivers in GitHub Discussions — or join our Chinese QQ group for real-time chat.',
    commDiscussionsBtn: 'GitHub Discussions ↗',
    commIdLabel: 'QQ Group',
    copyQqId: 'Copy ID',
    commHint: 'Use GitHub Discussions for public Q&A (English & Chinese), or scan / copy ID for the QQ group',
    commQrAlt: 'Harness Bus QQ Community Group QR Code (ID: 680994752)',
    footerCommunity: 'Community',
    footerDiscussions: 'Discussions',
    footerSetup: 'Setup Guide',
    footerContributing: 'Contributing',
    footerSecurity: 'Security',
    videoTitle: '27s Live Walkthrough · Plain-language dispatch & dashboard takeover',
    videoFallbackText: 'If GitHub video assets are unreachable on your network, watch directly on GitHub:',
    videoFallbackLink: 'Open repository on GitHub',
    moreBadgeAlt: 'More native CLIs coming soon',
  },
};

const COMPARE_DATA = {
  zh: {
    headers: ['对比维度', '客户端改包 / 分身类', '1 对 1 固定双端插件', '轻量脚本呼叫类', 'Harness Bus'],
    rows: [
      [
        '客户端与阵容',
        '强绑单一客户端及特定版本，原客户端升级易断',
        '只打通固定双排，换主控或换工具就不适用',
        '多工具可呼出，但偏单次问答式调用',
        (n) => `任意客户端平等当主控，自由点将 ${n} 款原装工具，不改包`,
      ],
      [
        '原装实力保留',
        '把外部模型塞进别人外壳，损失原厂工具链调教',
        '只保住单一执行端的原生能力',
        '单次冷启短问，缺少原生持续会话状态',
        '全部直连各家原装 CLI，完整保留各自工具链与思考格式',
      ],
      [
        '并发写码与隔离',
        '共用同一工作区，多路改动易互相覆盖',
        '仅支持单一工种写码，难跨模型同题对比',
        '适合顺口问意见，并发改码容易打架',
        '写码自动进独立 Git 隔离工作树，可同题赛马、看净改动一键收编或丢弃',
      ],
      [
        '长程无人值守',
        '单长对话易膨胀失焦，离桌难控',
        '换模型或额度见底即中断流程',
        '后台偏黑盒，断连卡死缺少兜底自愈',
        '持久工作线稳命中缓存 + 异步零轮询等待 + 断连自愈，适合跑数小时闭环',
      ],
      [
        '订阅中转与接管',
        '受单客户端登录或风控牵制',
        '官方 Pro 额度吃紧时难无痕切平替渠道',
        '没有统一渠道管理，也没有可视化插话界面',
        '官号订阅 + 进程级无痕中转通吃（不碰原配置），随时弹开仪表盘插话',
      ],
    ],
  },
  en: {
    headers: ['Dimension', 'Patched Client Forks', '1-to-1 Pair Bridges', 'One-Shot Script Callers', 'Harness Bus'],
    rows: [
      [
        'Host & Lineup',
        'Locked to one desktop app & specific versions',
        'Hardwired to a single pair; cannot swap hosts or roster',
        'Can call multiple CLIs, but mainly one-shot Q&A',
        (n) => `Any client can lead; summon ${n} local native CLIs freely with zero client patching`,
      ],
      [
        'Native Fidelity',
        'Forces outside models into another app’s shell',
        'Only preserves one downstream worker’s native harness',
        'Stateless cold invocations without persistent threads',
        'Direct native CLI execution preserving each tool’s prompts, tools & thinking format',
      ],
      [
        'Parallel Coding',
        'Shared working tree; concurrent edits collide',
        'Single worker family; no cross-model bake-offs',
        'Great for quick advice, risky for parallel code edits',
        'Auto Git worktree isolation — race models side by side, inspect diffs, absorb or discard cleanly',
      ],
      [
        'Long-Horizon Runs',
        'Single long chat saturates context and drifts',
        'Breaks when one provider hits quota or needs handoff',
        'Opaque background runs with no recovery on stalls',
        'Persistent cached threads + zero-polling async wait + bounded self-healing for multi-hour loops',
      ],
      [
        'Auth & Takeover',
        'Tied to client-side patches and account constraints',
        'Painful when official Pro quota runs dry mid-task',
        'No unified provider injection or live visual UI',
        'Mix official logins & process-isolated relays (zero global config edits) + live dashboard takeover',
      ],
    ],
  },
};

const SCENARIOS = [
  {
    key: 'duo',
    clis: ['agy', 'codex', 'claude'],
    zh: {
      tab: '懂人话 × 狠干活',
      summary:
        '有的模型沟通丝滑、审美在线、懂你真正想做什么，有的模型写代码扎实严谨、但直接聊满嘴黑话又爱乱加套话。让最懂人话的主控听你提需求，把脏活累活交给后台原装工具，而且阵容随时一句切换，绝不绑死某两家。',
      prompt:
        '我想重构这个页面的交互和状态流，你先用人话和我对齐方案并把好文案关；敲定后让 Codex 进隔离工作树把代码和边界单测写扎实，完事你亲自验收再汇报给我。',
      steps: [
        { title: '你只和最顺手的“指挥官”聊大白话', desc: '彻底隔绝晦涩黑话和防御性套话，需求、审美与边界一次对齐。' },
        { title: '后台原装工具闷头写码、自带隔离', desc: '执行者在独立工作树内发挥原装全部实力，绝不弄脏主目录。' },
        { title: '额度吃紧？一句话换将接力', desc: '支持官号订阅与无痕第三方中转，谁有额度、谁更顺手随时上。' },
      ],
      outcome: '✓ 既有最舒服的沟通体验，又有最扎实的代码产出，还不被单一客户端或固定双排锁死。',
    },
    en: {
      tab: 'Director × Builder',
      summary:
        'Some models excel at clear human dialogue and product taste, while others write rock-solid code but drown you in jargon. Talk naturally to your favorite director and delegate implementation to native builders — and swap the lineup anytime.',
      prompt:
        'Align the UX flow and clean copy with me in plain language first; once we agree, have Codex implement it with edge-case tests in an isolated worktree, verify the diff yourself, and report back.',
      steps: [
        { title: 'Speak naturally to your favorite lead', desc: 'Keep product taste, clear prose, and requirements aligned without jargon bloat.' },
        { title: 'Native builder ships in an isolated worktree', desc: 'Full native harness strength without risking uncommitted work in your main folder.' },
        { title: 'Swap models or providers anytime', desc: 'Freely mix official subscriptions and process-isolated relays whenever quotas run tight.' },
      ],
      outcome: '✓ Best-in-class communication paired with rigorous code — without locking into one fixed pair.',
    },
  },
  {
    key: 'imagegen',
    clis: ['agy', 'codex'],
    zh: {
      tab: '跨端借力生图创作',
      summary:
        '主客户端生图额度用尽，或需要调用别家工具的独家原生能力？因为 Harness Bus 直连原装 Harness，主控可直接调本机 Codex 的原生生图能力分批出图，同时写文案、逐张视觉质检并合成成品，全程不用手动切网页下载搬运。',
      prompt:
        '按这组参考风格做一套 6 张图文内容；如果当前生图额度不够，直接调用本机 Codex 的原生生图能力分批生成统一画风插画与实景配图，每批完成后先视觉复核人物一致性和有无乱码，全部通过再合成最终成品图。',
      steps: [
        { title: '无缝借用别家原装独家工具与订阅额度', desc: '当前端额度告急不中断，直接调度本机 Codex 原生生图工具顶上，完整保留原厂能力。' },
        { title: '出图、写文案与视觉质检同步推进', desc: '后台分批生图的同时主控写好文案，并自动复核画风统一、纯白无杂底与零乱码。' },
        { title: '验收通过直接合成，告别手工倒腾素材', desc: '不用在多个网页间手动生成、另存再拖回目录，一条指令跑完图文生产流水线。' },
      ],
      outcome: '✓ 不止于写代码——把本机各家工具的独家原生能力与订阅额度真正打通复用。',
    },
    en: {
      tab: 'Native Image Gen',
      summary:
        'Hit your image-gen quota mid-project, or need an exclusive built-in tool from another harness? Because Harness Bus runs each CLI natively, your coordinator can invoke local Codex’s native image generation in batches, visually QA every asset, and assemble the final creatives automatically.',
      prompt:
        'Create a 6-slide visual post matching this reference style. If our current image-gen quota runs out, summon local Codex’s native image generation to produce consistent illustrations and scene shots in batches — visually inspect each batch for consistency and clean text before assembling the final assets.',
      steps: [
        { title: 'Pool native tools & quotas across clients', desc: 'Never stall when one client hits its cap — tap Codex’s built-in image generation directly.' },
        { title: 'Parallel copywriting, rendering & visual QA', desc: 'Draft copy while batches generate in the background, then verify style consistency automatically.' },
        { title: 'Zero manual downloads or tab-switching', desc: 'Skip generating, saving, and re-uploading images one by one across browser windows.' },
      ],
      outcome: '✓ Goes beyond coding — unify every native harness’s exclusive tools and quotas in one pipeline.',
    },
  },
  {
    key: 'autoloop',
    clis: ['claude', 'codex', 'dsh'],
    zh: {
      tab: '离桌跑长程闭环',
      summary:
        '需要迭代自己的 Benchmark、死磕性能指标或清完一长串回归用例？人去吃饭睡觉，把「监督者 + 执行者 + 独立验收」交给不同 AI 接力跑闭环——天然抗单模型上下文疲劳，不怕卡死，也不怕自吹自擂。',
      prompt:
        '接下来我要离开电脑两小时。请你当总控持续迭代这份 benchmark：每轮先让 Claude Code 提出最小优化假设，交给 Codex 在隔离工作树实现并跑完压测拿到真实耗时，再让 DeepSeek 独立核查有没有作弊或回归；确有提升就收编进入下一轮，退化就直接丢弃，连续跑 6 轮或达标后给我汇总每轮成绩单。',
      steps: [
        { title: '不同 AI 分工交接，天然适合长程闭环', desc: '主控紧盯目标和真实指标，执行者专心改码跑分，独立评审防“幻觉报喜”。' },
        { title: '每轮自动隔离试错，赢了收编、输了丢弃', desc: '哪怕第 4 轮优化翻车，一键丢弃回到干净主分支，前面成果稳稳保留。' },
        { title: '异步零轮询 + 断连自愈，人走也能安心跑', desc: '长任务自动转异步等待不空烧 Token，遇上游闪断自动恢复，崩溃绝不静默重跑改乱代码。' },
      ],
      outcome: '✓ 离开电脑吃顿饭或睡一觉，回来直接收带真实指标对比和完整记录的优化成果。',
    },
    en: {
      tab: 'Long-Horizon Loops',
      summary:
        'Iterating on a benchmark, chasing latency targets, or grinding through a huge regression suite? Step away from your keyboard and let a supervising agent coordinate native CLIs in an autonomous build → measure → audit → keep/discard loop.',
      prompt:
        'I am stepping away for two hours. Run an iterative benchmark loop: each round have Claude Code propose one hypothesis, Codex implement and benchmark it in an isolated worktree, and DeepSeek verify there are no regressions or benchmark gaming. Absorb real wins, discard regressions, and summarize all rounds when done.',
      steps: [
        { title: 'True multi-agent handoff prevents tunnel vision', desc: 'One model guards the objective, another executes, and a third independently verifies gains.' },
        { title: 'Safe isolated experiments every round', desc: 'Regressed attempts are cleanly discarded without touching prior wins on your main branch.' },
        { title: 'Zero-polling async wait & bounded self-healing', desc: 'Handles long runs without polling burn, recovers from upstream hiccups, and never silently replays crashed edits.' },
      ],
      outcome: '✓ Go to dinner or sleep — come back to verified benchmark gains and full local audit trails.',
    },
  },
  {
    key: 'research',
    clis: ['claude', 'codex', 'kimi', 'dsh'],
    zh: {
      tab: '科研与数据探索',
      summary:
        '做学术科研、算法实验或量化策略研究时，没有哪个单一模型能从头通吃：长文献摸底、数学推导、严谨实验与消融脚本、再到投稿前的“毒舌审稿人”挑刺，让不同模型各自戴上专业角色接力，效率直接翻倍。',
      prompt:
        '先让 Kimi 通读这批相关论文和 baseline 源码整理出差异表；再由 Codex 写出可复现的消融实验脚本与统计检验代码；实验跑完后让 Claude Code 和 DeepSeek 分别扮演严苛审稿人，从方法漏洞和统计显著性挑刺并给出补实验清单。',
      steps: [
        { title: '按研究阶段编排不同模型特长', desc: '长上下文文献梳理、严谨实验写码、理论推演与论文润色各自交给最稳的原装工具。' },
        { title: '分主题建长期工作线，实验记录不断片', desc: '文献线、实验线、审稿线各自独立记忆并命中缓存，跨周复盘照样接着聊。' },
        { title: '异构模型模拟多路“审稿人”交叉挑刺', desc: '在真正投稿或汇报前，先让不同模型家族独立找出推导硬伤与对比缺失。' },
      ],
      outcome: '✓ 把本机多款顶尖模型变成一支 24 小时在线的微型科研课题组。',
    },
    en: {
      tab: 'Research & Data',
      summary:
        'Serious research and quantitative exploration demand distinct strengths: long-context literature synthesis, airtight experiment & statistical code, ablation design, and ruthless pre-submission critique. Give each stage the native model built for it.',
      prompt:
        'Have Kimi synthesize the related papers and baseline repo into a comparison table; ask Codex to write reproducible ablation and significance-test scripts; then have Claude Code and DeepSeek act as independent Reviewer #2s to challenge our methodology.',
      steps: [
        { title: 'Match every research phase to its strongest model', desc: 'Long-context reading, rigorous experiment scripts, and crisp prose each stay on their native harness.' },
        { title: 'Dedicated persistent threads per track', desc: 'Keep literature, experiments, and rebuttal topics separate and cache-warm across days.' },
        { title: 'Multi-model adversarial peer review', desc: 'Surface statistical blind spots and weak baselines before real reviewers do.' },
      ],
      outcome: '✓ Turn your local models into a 24/7 specialist research lab with zero window-switching.',
    },
  },
  {
    key: 'race',
    clis: ['claude', 'codex', 'dsh'],
    zh: {
      tab: '并发会审与赛马',
      summary:
        '遇到核心鉴权、并发重构或卡了两轮的棘手难题，别只听一家之言：既可以三家只读并发交叉会审，也可以直接开“赛马模式”，让两款工具在各自隔离工作树里各自写出完整方案，拿真实代码和测试结果说话。',
      prompt:
        '这个并发死锁问题卡住了：请开赛马模式，让 Claude Code 和 Codex 各自在独立隔离工作树里给出完整修复方案并跑通单测；跑完对比两份纯净 Diff 和测试结果，择优收编最好的那一份，另一份直接丢弃。',
      steps: [
        { title: '只读会审：三家独立挑刺互不误导', desc: '剥离噪声后汇总共识风险与盲区，3000 字内清晰回到主对话。' },
        { title: '隔离赛马：真写代码真跑测，互不踩踏', desc: '每路自动分配独立工作树，绝不会出现两家改同一个文件互相覆盖。' },
        { title: '三态干净收口：返工 / 收编 / 丢弃', desc: '看完纯净净改动再拍板，赢家一键无痕并回主分支，输家一秒拆干净。' },
      ],
      outcome: '✓ 告别纸上谈兵，用隔离实跑后的真代码和真测试选出最优解。',
    },
    en: {
      tab: 'Audit & Bake-Offs',
      summary:
        'For high-risk security diffs or stubborn bugs, never rely on one opinion. Fan out read-only audits across 3 model families — or run an isolated bake-off where two native CLIs code competing fixes side by side.',
      prompt:
        'This deadlock is tricky: run a bake-off with Claude Code and Codex in separate isolated worktrees to implement and test competing fixes. Compare the clean diffs and test runs, absorb the strongest solution, and discard the other.',
      steps: [
        { title: 'Zero-bias parallel code audits', desc: 'Independent model families review simultaneously and return one distilled risk list.' },
        { title: 'Collision-free isolated worktree racing', desc: 'Each contender codes and runs tests in its own worktree without touching your main files.' },
        { title: 'Clean diff → absorb or discard', desc: 'Pick the winner based on working code and passing tests; wipe the runner-up cleanly.' },
      ],
      outcome: '✓ Decide with real diffs and real test results instead of guesswork.',
    },
  },
  {
    key: 'takeover',
    clis: ['codex', 'kimi', 'mcode'],
    zh: {
      tab: '长线排障与接管',
      summary:
        '大型模块排障往往跨好几天，而且重活跑起来怕后台黑盒跑偏。用命名工作线把上下文稳稳留住，平时隐身零打扰，需要时随时弹开轻量仪表盘看清实时思考与工具调用，随时亲自插话纠偏。',
      prompt:
        '接着之前那个支付重试主题继续，让 Codex 把超时补偿单测补齐；如果中途跑得久，我随时开 hbus ui 看一眼轨迹并在下面插话补充要求。',
      steps: [
        { title: '跨天同主题续聊，稳稳命中缓存', desc: '不用每次重新交代项目背景，沿着上一轮上下文精准往下推进。' },
        { title: '随时透视实时思考、工具调用与重连状态', desc: '再也不是盲等黑盒，卡在哪个测试、有没有上游重连一眼看穿。' },
        { title: '底部输入框随时亲自接管救场', desc: '发现理解偏差不用强杀重来，直接插一句补充指令马上拉回正轨。' },
      ],
      outcome: '✓ 享受全自动协同的省心，同时永远把方向盘握在自己手里。',
    },
    en: {
      tab: 'Debug & Takeover',
      summary:
        'Deep module debugging spans days, and heavy background runs should never feel like a black box. Keep topic threads cache-warm across sessions, and pop open the lightweight dashboard anytime to inspect live traces and steer directly.',
      prompt:
        'Continue the payment-retry topic thread and have Codex add timeout recovery tests — if it runs long, I will open hbus ui to watch the live trace and chime in if needed.',
      steps: [
        { title: 'Multi-day continuity with prompt caching', desc: 'Resume right where you left off without paying to re-read the entire codebase.' },
        { title: 'Full visibility on demand', desc: 'Watch live reasoning traces, tool calls, and upstream reconnect status in one clean view.' },
        { title: 'Inline human steering', desc: 'Course-correct any active worker directly in the dashboard composer without restarting.' },
      ],
      outcome: '✓ Hands-free delegation by default, instant human steering whenever you want it.',
    },
  },
];

const HERO_ICON_TYPES = ['agy', 'claude', 'codex', 'workbuddy', 'dsh', 'kimi'];

const HERO_CLIENTS = [
  {
    key: 'agy',
    label: 'Antigravity',
    windowTitle: 'Antigravity — my-project',
    zh: {
      newLabel: '+ 新建对话',
      wsLabel: 'my-project',
      threads: ['并行鉴权审查与单测', '离桌跑 benchmark 闭环', '跨端借力 Codex 生图'],
      skillBadge: 'Skills · harness-bus',
      prompt: '让 Claude Code 审一下鉴权边界，让 Codex 进隔离工作树补齐并发单测，再叫 DeepSeek 独立复核一遍，把结论汇总给我。',
      traceHead: '已通过 Harness Bus 并行调度 3 款本机原生 CLI',
      workers: [
        { cli: 'claude', task: '架构与工作区边界只读审查', status: '已完成 · 0 文件改动' },
        { cli: 'codex', task: '隔离工作树写码与并发单测', status: '已完成 · 14/14 通过' },
        { cli: 'dsh', task: '独立差量回归复核', status: '已完成 · 无阻断项' },
      ],
      reply:
        '三路原生协同已完成：定位并修复了 1 处路径越界隐患，Codex 已在独立隔离工作树补齐 14 项并发单测且全部通过，DeepSeek 复核无回归。确认后即可一键无痕收编回当前分支。',
      composerHint: '继续输入需求，或按需调用其他本机 CLI…',
      composerModel: 'Gemini 4 Neon',
      footLeft: '留在 Antigravity 对话里直接指挥 · 零切窗',
      footRight: '完整轨迹 ~/.harness-bus',
    },
    en: {
      newLabel: '+ New conversation',
      wsLabel: 'my-project',
      threads: ['Parallel auth audit & tests', 'Unattended benchmark loop', 'Codex native image batch'],
      skillBadge: 'Skills · harness-bus',
      prompt: 'Have Claude Code audit auth boundaries, let Codex add concurrency tests in an isolated worktree, then ask DeepSeek to verify the diff and summarize back to me.',
      traceHead: 'Dispatched 3 local native CLIs via Harness Bus',
      workers: [
        { cli: 'claude', task: 'Read-only architecture & boundary audit', status: 'Done · 0 edits' },
        { cli: 'codex', task: 'Isolated worktree code & race tests', status: 'Done · 14/14 green' },
        { cli: 'dsh', task: 'Independent diff regression check', status: 'Done · 0 blockers' },
      ],
      reply:
        'All 3 native CLIs finished: tightened 1 path boundary check, Codex added 14 passing concurrency tests inside an isolated worktree, and DeepSeek confirmed zero regressions. Ready to absorb cleanly.',
      composerHint: 'Ask anything or summon another local CLI…',
      composerModel: 'Gemini 4 Neon',
      footLeft: 'Stay inside Antigravity · Zero window switching',
      footRight: 'Full archive ~/.harness-bus',
    },
  },
  {
    key: 'claude',
    label: 'Claude Code',
    windowTitle: 'Claude — Code',
    zh: {
      crumbRepo: 'my-project',
      crumbTopic: '并发压测与隔离优化',
      recentsLabel: 'Recents',
      recents: ['并发压测与隔离优化', '排查支付重试竞态', '并行审查鉴权改动'],
      prompt: '让 Codex 进隔离工作树实现这轮 benchmark 优化并跑压测，再叫 DeepSeek 独立核查有没有作弊或回归。',
      traceHead: '通过 Harness Bus 调度 Codex 与 DeepSeek，已验证 14 项单测 ›',
      diffLabel: '隔离工作树净改动',
      diffFile: 'core/records/cache.mjs',
      workers: [
        { cli: 'codex', task: '隔离工作树实现 + 压测验证', status: '吞吐 +4.8x · 全绿' },
        { cli: 'dsh', task: '独立 diff 回归审查（只读）', status: '0 阻断项' },
      ],
      reply:
        '本轮实测吞吐提升 4.8 倍、P99 延迟下降 74%，DeepSeek 独立审计未发现回归或取巧逻辑。隔离改动已确认干净，随时可一键收编。',
      composerHint: 'Describe a task or ask a question',
      footLeft: '留在 Claude Code 桌面端直接派活 · 零复制粘贴',
      footRight: 'hbus ui 随时开盘接管',
    },
    en: {
      crumbRepo: 'my-project',
      crumbTopic: 'Benchmark loop optimization',
      recentsLabel: 'Recents',
      recents: ['Benchmark loop optimization', 'Fix payment retry race', 'Audit auth middleware'],
      prompt: 'Have Codex implement this benchmark optimization and run the load test in an isolated worktree, then let DeepSeek audit for regressions or benchmark gaming.',
      traceHead: 'Dispatched Codex & DeepSeek via Harness Bus, verified 14 tests ›',
      diffLabel: 'Worktree diff',
      diffFile: 'core/records/cache.mjs',
      workers: [
        { cli: 'codex', task: 'Isolated worktree build + load test', status: '4.8x throughput · green' },
        { cli: 'dsh', task: 'Independent read-only diff audit', status: '0 blockers' },
      ],
      reply:
        'Verified 4.8x higher throughput and 74% lower P99 latency; DeepSeek independently confirmed zero regressions or gaming. Ready to absorb cleanly.',
      composerHint: 'Describe a task or ask a question',
      footLeft: 'Stay inside Claude Code · Zero copy-paste',
      footRight: 'Run hbus ui anytime to inspect',
    },
  },
  {
    key: 'codex',
    label: 'Codex',
    windowTitle: 'Codex',
    zh: {
      recents: [
        { title: '润色对外文案与交互', repo: 'web', active: true, dot: true },
        { title: '补齐并发边界单测', repo: 'agentd', active: false, dot: true },
        { title: '排查隔离工作树收编', repo: 'core', active: false, dot: false },
      ],
      prompt: '先让 Antigravity 用清爽人话重写对外文案和交互说明，再让 Claude Code 审一遍安全边界，给我精炼改动清单。',
      traceHead: '已通过 Harness Bus 调度 2 款本机原生 CLI',
      workers: [
        { cli: 'agy', task: '交互文案润色与去黑话改写', status: '已完成 · 3 处优化' },
        { cli: 'claude', task: '安全边界与异常路径复核', status: '已完成 · 全部通过' },
      ],
      reply:
        '已完成跨端复核：Antigravity 整理了更自然直白的 3 处界面说明，Claude Code 确认核心权限边界与异常分支均已闭合。已按文件行号汇总，可直接应用。',
      composerHint: 'Do anything',
      footLeft: '留在 Codex 客户端平等当主控 · 不绑死双排',
      footRight: '官号订阅 + 无痕中转通吃',
    },
    en: {
      recents: [
        { title: 'Polish landing copy', repo: 'web', active: true, dot: true },
        { title: 'Add race-condition tests', repo: 'agentd', active: false, dot: true },
        { title: 'Check worktree absorb', repo: 'core', active: false, dot: false },
      ],
      prompt: 'Have Antigravity rewrite the user-facing copy in plain language, and ask Claude Code to audit the security boundaries — return a concise checklist.',
      traceHead: 'Dispatched 2 local native CLIs via Harness Bus',
      workers: [
        { cli: 'agy', task: 'Plain-language UX copy polish', status: 'Done · 3 improvements' },
        { cli: 'claude', task: 'Security & edge-path audit', status: 'Done · all clear' },
      ],
      reply:
        'Cross-tool review finished: Antigravity tightened 3 user-facing labels into clear prose, and Claude Code verified every permission guard and edge path. Ready to apply.',
      composerHint: 'Do anything',
      footLeft: 'Lead right from Codex · Zero 1-to-1 lock-in',
      footRight: 'Official auth + process-isolated relays',
    },
  },
  {
    key: 'workbuddy',
    label: 'WorkBuddy',
    windowTitle: 'WorkBuddy',
    zh: {
      navItems: ['新建任务', '助理', '项目', '专家·技能·连接器', '资料库'],
      counts: ['任务 (18) ⌄', '空间 (20) ⌄'],
      modes: ['日常办公', '代码开发', '创意设计'],
      prompt: '把这份季度数据报告和可视化页面一起做出来：让 Codex 写数据处理和图表脚本，再叫 Claude Code 审一下逻辑边界，最后由你直接整合成汇报文档。',
      traceHead: '已通过 Harness Bus 调用本机原生 CLI 协同完成',
      workers: [
        { cli: 'codex', task: '数据清洗与交互图表代码实现', status: '已完成 · 零报错' },
        { cli: 'claude', task: '统计口径与边界条件独立复核', status: '已完成 · 已通过' },
      ],
      reply:
        '数据分析脚本、交互图表和汇报文档已全部整理完毕：Codex 完成了统计与出图，Claude Code 复核了口径一致性，成品文件已归档在当前工作空间。',
      composerHint: '今天帮你做些什么？@ 引用对话，/ 调用技能',
      composerMeta: ['选择工作空间 ⌄', '默认权限 ⌄'],
      footLeft: '在 WorkBuddy 办公工作台里一样直调多款原装 CLI',
      footRight: '技能自动发现 · 零额外配置',
    },
    en: {
      navItems: ['New task', 'Assistant', 'Projects', 'Skills & Connectors', 'Library'],
      counts: ['Tasks (18) ⌄', 'Spaces (20) ⌄'],
      modes: ['Office', 'Coding', 'Design'],
      prompt: 'Build this quarterly data report and interactive chart page: have Codex write the analysis and chart scripts, Claude Code audit edge cases, then assemble the final brief.',
      traceHead: 'Coordinated local native CLIs via Harness Bus',
      workers: [
        { cli: 'codex', task: 'Data pipeline & interactive chart code', status: 'Done · 0 errors' },
        { cli: 'claude', task: 'Metric & edge-case verification', status: 'Done · verified' },
      ],
      reply:
        'Data scripts, interactive charts, and the summary brief are all ready in your workspace: Codex shipped the charts and Claude Code verified every metric boundary.',
      composerHint: 'What can I help with today? @ mention, / skill',
      composerMeta: ['Workspace ⌄', 'Default perms ⌄'],
      footLeft: 'Works seamlessly right inside WorkBuddy too',
      footRight: 'Auto-discovered skill · Zero setup',
    },
  },
];

const state = {
  lang: 'zh',
  theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
  heroClient: 'agy',
  scenario: 'duo',
  qsMode: 'ai',
  catalog: null,
  lastFocused: null,
};

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(props)) {
    if (val === undefined || val === null) continue;
    if (key === 'className') node.className = val;
    else if (key === 'text') node.textContent = val;
    else if (key === 'style') {
      for (const [sk, sv] of Object.entries(val)) node.style.setProperty(sk, sv);
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else {
      node.setAttribute(key, String(val));
    }
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function appendRichInlineCode(parent, text) {
  const parts = String(text ?? '').split(/(`[^`]+`)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      parent.append(el('code', { text: part.slice(1, -1) }));
    } else {
      parent.append(document.createTextNode(part));
    }
  }
}

function t(key) {
  return COPY[state.lang][key];
}

function detectInitialLang() {
  const params = new URLSearchParams(window.location.search);
  const urlLang = params.get('lang');
  if (urlLang === 'en' || urlLang === 'zh') return urlLang;
  try {
    const saved = localStorage.getItem('hbus-site-lang');
    if (saved === 'en' || saved === 'zh') return saved;
  } catch {}
  return navigator.language && !navigator.language.toLowerCase().startsWith('zh') ? 'en' : 'zh';
}

async function copyText(text, button, restoreLabel) {
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}

  if (!ok) {
    const ta = el('textarea', {
      'aria-hidden': 'true',
      style: { position: 'fixed', top: '-9999px', left: '-9999px' },
    });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try {
      document.execCommand('copy');
      ok = true;
    } catch {}
    ta.remove();
  }

  if (ok && button) {
    button.textContent = t('copied');
    button.classList.add('is-copied');
    window.setTimeout(() => {
      button.textContent = restoreLabel();
      button.classList.remove('is-copied');
    }, 1600);
  }
}

function cliLabel(type) {
  const spec = state.catalog?.clis?.find((c) => c.type === type);
  return spec?.badgeLabel || spec?.label || type;
}

function makeDualIcon(type, className = '') {
  if (type === 'workbuddy') {
    return el('img', { className, src: './media/workbuddy.svg', alt: '' });
  }
  const wrap = document.createDocumentFragment();
  wrap.append(
    el('img', { className: `${className} show-light`.trim(), src: `./icons/${type}-light.svg`, alt: '' }),
    el('img', { className: `${className} show-dark`.trim(), src: `./icons/${type}-dark.svg`, alt: '' }),
  );
  return wrap;
}

function buildTraceRows(workers) {
  return workers.map((w) =>
    el(
      'div',
      { className: 'cw-trace-row' },
      el('span', { className: 'cw-worker-id' }, makeDualIcon(w.cli), el('span', { text: cliLabel(w.cli) })),
      el('span', { className: 'cw-worker-task', text: w.task }),
      el('span', { className: 'cw-worker-done', text: w.status }),
    ),
  );
}

function renderHeroBrandIcons() {
  const wrap = document.getElementById('hero-brand-icons');
  wrap.replaceChildren(
    ...HERO_ICON_TYPES.map((type) => el('span', { className: 'hero-brand-badge' }, makeDualIcon(type))),
  );
}

function renderHeroClientShowcase() {
  const switcher = document.getElementById('hero-client-switcher');
  switcher.replaceChildren(
    ...HERO_CLIENTS.map((client) => {
      const active = client.key === state.heroClient;
      return el(
        'button',
        {
          type: 'button',
          className: `client-tab${active ? ' is-active' : ''}`,
          role: 'tab',
          'aria-selected': String(active),
          onClick: () => {
            state.heroClient = client.key;
            renderHeroClientShowcase();
            const activeTab = document.querySelector('#hero-client-switcher .client-tab.is-active');
            if (activeTab instanceof HTMLElement && typeof activeTab.scrollIntoView === 'function') {
              activeTab.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
            }
          },
        },
        makeDualIcon(client.key, 'client-tab-icon'),
        el('span', { text: client.label }),
      );
    }),
    el('a', {
      className: 'client-tab-more',
      href: '#ecosystem',
      title: t('clientMoreTitle'),
      'aria-label': t('clientMoreTitle'),
      text: '···',
    }),
  );

  const client = HERO_CLIENTS.find((c) => c.key === state.heroClient) || HERO_CLIENTS[0];
  const copy = client[state.lang];

  const win = document.getElementById('hero-client-window');
  win.dataset.client = client.key;

  const titleWrap = document.getElementById('cw-title-wrap');
  titleWrap.replaceChildren(makeDualIcon(client.key), el('span', { text: client.windowTitle }));

  const body = document.getElementById('cw-body');
  if (client.key === 'claude') {
    const sidebar = el(
      'aside',
      { className: 'cw-claude-side', 'aria-hidden': 'true' },
      el('div', { className: 'cw-claude-seg' }, el('span', { text: 'Chat' }), el('span', { className: 'is-on', text: 'Code' })),
      el(
        'div',
        { className: 'cw-side-group' },
        el('div', { className: 'cw-side-item', text: '+ New' }),
        el('div', { className: 'cw-side-item', text: 'Projects' }),
      ),
      el(
        'div',
        { className: 'cw-side-group' },
        el('div', { className: 'cw-side-label', text: copy.recentsLabel }),
        ...copy.recents.map((item, idx) =>
          el(
            'div',
            { className: `cw-side-item${idx === 0 ? ' is-active' : ''}` },
            el('span', { className: `cw-dot-mini${idx === 0 ? ' is-blue' : ''}` }),
            el('span', { text: item }),
          ),
        ),
      ),
    );

    const main = el(
      'div',
      { className: 'cw-claude-main' },
      el(
        'div',
        { className: 'cw-claude-crumb' },
        el('strong', { text: copy.crumbRepo }),
        el('span', { text: '/' }),
        el('span', { text: `${copy.crumbTopic} ⌄` }),
      ),
      el('p', { className: 'cw-claude-prompt', text: copy.prompt }),
      el(
        'div',
        { className: 'cw-trace-group' },
        el('div', { className: 'cw-trace-head', text: copy.traceHead }),
        ...buildTraceRows(copy.workers),
      ),
      el(
        'div',
        { className: 'cw-claude-diff' },
        el('span', { text: copy.diffLabel }),
        el('strong', { text: copy.diffFile }),
        el('span', { className: 'diff-add', text: '+42' }),
        el('span', { className: 'diff-del', text: '-8' }),
      ),
      el('p', { className: 'cw-reply', text: copy.reply }),
      el(
        'div',
        { className: 'cw-claude-composer', 'aria-hidden': 'true' },
        el('div', { className: 'cw-claude-input' }, el('span', { text: copy.composerHint }), el('span', { text: '↵' })),
        el(
          'div',
          { className: 'cw-claude-meta' },
          el('span', { text: '+   Auto' }),
          el('span', { className: 'cw-claude-model' }, el('span', { text: 'Opus' }), el('span', { text: 'Extra high' })),
        ),
      ),
    );

    body.replaceChildren(el('div', { className: 'cw-split' }, sidebar, main));
  } else if (client.key === 'codex') {
    const sidebar = el(
      'aside',
      { className: 'cw-codex-side', 'aria-hidden': 'true' },
      el('div', { className: 'cw-codex-head' }, el('span', { text: 'Codex ⌄' }), el('span', { text: '⌕' })),
      el('div', { className: 'cw-side-group' }, el('div', { className: 'cw-side-item', text: '✎ New chat' })),
      el(
        'div',
        { className: 'cw-side-group' },
        el('div', { className: 'cw-side-label', text: 'Recents' }),
        ...copy.recents.map((item) =>
          el(
            'div',
            { className: `cw-codex-thread${item.active ? ' is-active' : ''}` },
            el('span', {}, item.title, el('span', { className: 'cw-codex-repo', text: item.repo })),
            item.dot ? el('span', { className: 'cw-dot-mini is-blue' }) : null,
          ),
        ),
      ),
    );

    const main = el(
      'div',
      { className: 'cw-codex-main' },
      el('p', { className: 'cw-codex-prompt', text: copy.prompt }),
      el(
        'div',
        { className: 'cw-trace-group' },
        el('div', { className: 'cw-trace-head', text: copy.traceHead }),
        ...buildTraceRows(copy.workers),
      ),
      el('p', { className: 'cw-reply', text: copy.reply }),
      el(
        'div',
        { className: 'cw-codex-composer', 'aria-hidden': 'true' },
        el('div', { className: 'cw-codex-ctx' }, el('span', { text: 'my-project ⌄' }), el('span', { text: 'main ⌄' })),
        el(
          'div',
          { className: 'cw-codex-box' },
          el('span', { text: copy.composerHint }),
          el(
            'span',
            { className: 'cw-codex-controls' },
            el('span', { text: 'GPT-6.2 High ⌄' }),
            el('span', { className: 'cw-codex-send', text: '↑' }),
          ),
        ),
      ),
    );

    body.replaceChildren(el('div', { className: 'cw-split' }, sidebar, main));
  } else if (client.key === 'workbuddy') {
    const sidebar = el(
      'aside',
      { className: 'cw-wb-side', 'aria-hidden': 'true' },
      el('div', { className: 'cw-wb-brand', text: 'WorkBuddy' }),
      el(
        'div',
        { className: 'cw-wb-nav' },
        ...copy.navItems.map((label, idx) =>
          el('div', { className: `cw-wb-nav-item${idx === 0 ? ' is-active' : ''}`, text: label }),
        ),
      ),
      el(
        'div',
        { className: 'cw-wb-counts' },
        ...copy.counts.map((c) => el('span', { text: c })),
      ),
    );

    const main = el(
      'div',
      { className: 'cw-wb-main' },
      el(
        'div',
        { className: 'cw-wb-modes', 'aria-hidden': 'true' },
        ...copy.modes.map((m, idx) => el('span', { className: `cw-wb-mode${idx === 1 ? ' is-on' : ''}`, text: m })),
      ),
      el('p', { className: 'cw-wb-prompt', text: copy.prompt }),
      el(
        'div',
        { className: 'cw-trace-group' },
        el('div', { className: 'cw-trace-head', text: copy.traceHead }),
        ...buildTraceRows(copy.workers),
      ),
      el('p', { className: 'cw-reply', text: copy.reply }),
      el(
        'div',
        { className: 'cw-wb-composer', 'aria-hidden': 'true' },
        el(
          'div',
          { className: 'cw-wb-input' },
          el('span', { text: copy.composerHint }),
          el('span', { className: 'cw-wb-send', text: '↑' }),
        ),
        el(
          'div',
          { className: 'cw-wb-meta' },
          ...copy.composerMeta.map((m) => el('span', { text: m })),
        ),
      ),
    );

    body.replaceChildren(el('div', { className: 'cw-split' }, sidebar, main));
  } else {
    const sidebar = el(
      'aside',
      { className: 'cw-agy-side', 'aria-hidden': 'true' },
      el('div', { className: 'cw-agy-new', text: copy.newLabel }),
      el(
        'div',
        { className: 'cw-side-group' },
        el('div', { className: 'cw-side-label', text: copy.wsLabel }),
        ...copy.threads.map((title, idx) =>
          el(
            'div',
            { className: `cw-agy-item${idx === 0 ? ' is-active' : ''}` },
            el('span', { className: `cw-dot-mini${idx === 0 ? ' is-blue' : ''}` }),
            el('span', { text: title }),
          ),
        ),
      ),
      el('div', { className: 'cw-agy-skill', text: copy.skillBadge }),
    );

    const main = el(
      'div',
      { className: 'cw-agy-main' },
      el('div', { className: 'cw-user-row' }, el('p', { className: 'cw-user-bubble', text: copy.prompt })),
      el(
        'div',
        { className: 'cw-trace-group' },
        el('div', { className: 'cw-trace-head', text: copy.traceHead }),
        ...buildTraceRows(copy.workers),
      ),
      el('p', { className: 'cw-reply', text: copy.reply }),
      el(
        'div',
        { className: 'cw-agy-composer', 'aria-hidden': 'true' },
        el('span', { text: copy.composerHint }),
        el('span', { className: 'cw-agy-model', text: copy.composerModel }),
      ),
    );

    body.replaceChildren(el('div', { className: 'cw-split' }, sidebar, main));
  }

  document.getElementById('cw-foot-left').textContent = copy.footLeft;
  document.getElementById('cw-foot-right').textContent = copy.footRight;
}

function renderComparisonTable() {
  const table = document.getElementById('compare-table');
  const data = COMPARE_DATA[state.lang];
  const totalClis = state.catalog?.stats?.total ?? 12;
  const lastCol = data.headers.length - 1;

  const thead = el(
    'thead',
    {},
    el(
      'tr',
      {},
      ...data.headers.map((text, idx) =>
        el('th', { scope: 'col', className: idx === lastCol ? 'col-ours' : '', text }),
      ),
    ),
  );

  const tbody = el(
    'tbody',
    {},
    ...data.rows.map((row) =>
      el(
        'tr',
        {},
          el('th', { scope: 'row', text: row[0] }),
          ...row.slice(1).map((cell, offset) => {
            const colIdx = offset + 1;
            const isOurs = colIdx === lastCol;
            const label = data.headers[colIdx] || '';
            const text = typeof cell === 'function' ? cell(totalClis) : cell;
            if (!isOurs) return el('td', { 'data-label': label, text });
            return el(
              'td',
              { className: 'col-ours', 'data-label': label },
              el('span', { className: 'compare-check', text: '✓', 'aria-hidden': 'true' }),
              text,
            );
          }),
      ),
    ),
  );

  table.replaceChildren(thead, tbody);
}

function renderScenarios() {
  const tabsWrap = document.getElementById('scenario-tabs');
  tabsWrap.replaceChildren(
    ...SCENARIOS.map((sc, idx) => {
      const active = sc.key === state.scenario;
      return el(
        'button',
        {
          type: 'button',
          className: `sc-tab${active ? ' is-active' : ''}`,
          role: 'tab',
          'aria-selected': String(active),
          onClick: () => {
            state.scenario = sc.key;
            renderScenarios();
            const btn = document.querySelector('#scenario-tabs .sc-tab.is-active');
            if (btn instanceof HTMLElement && typeof btn.scrollIntoView === 'function') {
              btn.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
            }
          },
        },
        el('span', { className: 'sc-tab-num', text: String(idx + 1).padStart(2, '0'), 'aria-hidden': 'true' }),
        el('span', { className: 'sc-tab-label', text: sc[state.lang].tab }),
      );
    }),
  );

  const activeSc = SCENARIOS.find((s) => s.key === state.scenario) || SCENARIOS[0];
  const copy = activeSc[state.lang];

  const titleEl = document.getElementById('sc-active-title');
  if (titleEl) titleEl.textContent = copy.tab;

  document.getElementById('sc-summary').textContent = copy.summary;
  document.getElementById('sc-prompt').textContent = `“${copy.prompt}”`;

  const copyBtn = document.getElementById('sc-copy-btn');
  copyBtn.textContent = t('copyQuote');
  copyBtn.classList.remove('is-copied');

  const clisWrap = document.getElementById('sc-clis');
  clisWrap.replaceChildren(
    el('span', { className: 'scenario-cli-label', text: t('scClisLabel') }),
    ...activeSc.clis.map((type) =>
      el(
        'span',
        { className: 'cli-chip' },
        makeDualIcon(type, 'cli-chip-icon'),
        el('span', { text: cliLabel(type) }),
      ),
    ),
  );

  const flowWrap = document.getElementById('sc-flow');
  flowWrap.replaceChildren(
    ...copy.steps.map((step, idx) =>
      el(
        'li',
        { className: 'scenario-step' },
        el('span', { className: 'scenario-step-num', text: String(idx + 1), 'aria-hidden': 'true' }),
        el(
          'div',
          { className: 'scenario-step-body' },
          el('h4', { className: 'scenario-step-title', text: step.title }),
          el('p', { className: 'scenario-step-desc', text: step.desc }),
        ),
      ),
    ),
  );

  const outcomeEl = document.getElementById('sc-outcome');
  const cleanOutcome = copy.outcome.replace(/^✓\s*/, '');
  outcomeEl.replaceChildren(
    el('span', { className: 'sc-outcome-check', text: '✓', 'aria-hidden': 'true' }),
    el('span', { text: cleanOutcome }),
  );
}

function renderBadgeWall() {
  if (!state.catalog) return;
  const { clis, stats, repoUrl } = state.catalog;

  document.getElementById('eco-heading').textContent = t('ecoHeading')(stats.total);

  const matrixHref =
    state.lang === 'en' ? `${repoUrl}/blob/main/README.en.md#cli-matrix` : `${repoUrl}#cli-matrix`;
  document.getElementById('eco-matrix-link').href = matrixHref;

  const wall = document.getElementById('badge-wall');
  const items = clis.map((cli) =>
    el(
      'a',
      {
        className: 'badge-item',
        href: matrixHref,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: `${cli.label} v${cli.version}`,
      },
      el('img', {
        className: 'show-light',
        src: `./assets/badges/${cli.type}-light.svg`,
        alt: `${cli.label} v${cli.version}`,
      }),
      el('img', {
        className: 'show-dark',
        src: `./assets/badges/${cli.type}-dark.svg`,
        alt: `${cli.label} v${cli.version}`,
      }),
    ),
  );

  const moreLight = state.lang === 'en' ? './assets/badges/more-en-light.svg' : './assets/badges/more-light.svg';
  const moreDark = state.lang === 'en' ? './assets/badges/more-en-dark.svg' : './assets/badges/more-dark.svg';

  items.push(
    el(
      'a',
      {
        className: 'badge-item',
        href: matrixHref,
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      el('img', { className: 'show-light', src: moreLight, alt: t('moreBadgeAlt') }),
      el('img', { className: 'show-dark', src: moreDark, alt: t('moreBadgeAlt') }),
    ),
  );

  wall.replaceChildren(...items);
}

function renderQuickstart() {
  const isAi = state.qsMode === 'ai';
  const display = document.getElementById('qs-command-display');
  const copyBtn = document.getElementById('qs-copy-btn');
  const hint = document.getElementById('qs-hint');

  display.classList.toggle('is-cli', !isAi);
  display.replaceChildren();
  if (isAi) {
    appendRichInlineCode(display, t('aiPromptRich'));
  } else {
    display.textContent = t('cliCommands');
  }

  copyBtn.textContent = isAi ? t('copyPrompt') : t('copyCmd');
  copyBtn.classList.remove('is-copied');
  hint.textContent = isAi ? t('qsHintAi') : t('qsHintCli');

  for (const tab of document.querySelectorAll('[data-qs-mode]')) {
    const active = tab.dataset.qsMode === state.qsMode;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  }

  const refLink = document.getElementById('qs-cli-ref-link');
  refLink.href =
    state.lang === 'en'
      ? 'https://github.com/leaveWhite9088/harness-bus/blob/main/README.en.md#get-started-in-60-seconds'
      : 'https://github.com/leaveWhite9088/harness-bus#60-%E7%A7%92%E4%B8%8A%E6%89%8B';
}

function setMobileNavOpen(open) {
  const nav = document.getElementById('mobile-nav');
  const toggle = document.getElementById('mobile-nav-toggle');
  if (!nav || !toggle) return;
  nav.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  toggle.classList.toggle('is-open', open);
  toggle.setAttribute('aria-label', open ? t('mobileMenuClose') : t('mobileMenuOpen'));
}

function applyLanguage(lang) {
  state.lang = lang;
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.title = t('pageTitle');

  try {
    localStorage.setItem('hbus-site-lang', lang);
  } catch {}

  document.getElementById('lang-label').textContent = lang === 'zh' ? 'EN' : '中文';

  for (const node of document.querySelectorAll('[data-i18n]')) {
    const val = COPY[lang][node.dataset.i18n];
    if (typeof val === 'string') node.textContent = val;
  }

  const kickerEl = document.getElementById('hero-kicker-text');
  if (kickerEl) kickerEl.textContent = t('heroKicker')(state.catalog?.stats?.total ?? 12);

  const fanoutVideo = document.getElementById('fanout-video');
  if (fanoutVideo) fanoutVideo.setAttribute('aria-label', t('proof1Alt'));
  const webuiVideo = document.getElementById('webui-video');
  if (webuiVideo) webuiVideo.setAttribute('aria-label', t('proof2Alt'));
  const qqQrImg = document.getElementById('qq-qr-img');
  if (qqQrImg) qqQrImg.alt = t('commQrAlt');

  const mobileNavToggle = document.getElementById('mobile-nav-toggle');
  if (mobileNavToggle) {
    const isOpen = mobileNavToggle.getAttribute('aria-expanded') === 'true';
    mobileNavToggle.setAttribute('aria-label', isOpen ? t('mobileMenuClose') : t('mobileMenuOpen'));
  }

  renderHeroBrandIcons();
  renderHeroClientShowcase();
  renderComparisonTable();
  renderScenarios();
  renderBadgeWall();
  renderQuickstart();
}

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  try {
    localStorage.setItem('hbus-site-theme', theme);
  } catch {}
}

function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  state.lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
  const closeBtn = modal.querySelector('.modal-close');
  if (closeBtn instanceof HTMLElement) closeBtn.focus();
}

function closeModal(id) {
  const modal = document.getElementById(id);
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  document.body.style.overflow = '';
  if (id === 'lightbox') {
    const lbVideo = document.getElementById('lightbox-video');
    if (lbVideo instanceof HTMLVideoElement) {
      lbVideo.pause();
      lbVideo.removeAttribute('src');
      lbVideo.load();
    }
  }
  if (id === 'video-modal') {
    const video = document.getElementById('demo-video');
    if (video instanceof HTMLVideoElement) video.pause();
  }
  if (state.lastFocused) {
    state.lastFocused.focus();
    state.lastFocused = null;
  }
}

function openLightbox({ imageSrc, videoSrc, poster, caption }) {
  const img = document.getElementById('lightbox-img');
  const video = document.getElementById('lightbox-video');
  const cap = document.getElementById('lightbox-caption');

  if (videoSrc && video instanceof HTMLVideoElement) {
    img.hidden = true;
    img.removeAttribute('src');
    video.hidden = false;
    video.poster = poster || '';
    video.src = videoSrc;
    video.currentTime = 0;
    video.play().catch(() => {});
  } else if (imageSrc) {
    if (video instanceof HTMLVideoElement) {
      video.pause();
      video.hidden = true;
      video.removeAttribute('src');
    }
    img.hidden = false;
    img.src = imageSrc;
    img.alt = caption;
  }

  cap.textContent = caption;
  openModal('lightbox');
}

function setupProofVideos() {
  const videos = Array.from(document.querySelectorAll('.proof-video')).filter(
    (node) => node instanceof HTMLVideoElement,
  );
  if (videos.length === 0) return;

  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reducedMotion) {
    for (const video of videos) {
      video.removeAttribute('autoplay');
      video.pause();
    }
    return;
  }

  if (typeof IntersectionObserver !== 'function') {
    for (const video of videos) video.play().catch(() => {});
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const video = entry.target;
        if (!(video instanceof HTMLVideoElement)) continue;
        if (entry.isIntersecting) {
          video.play().catch(() => {});
        } else {
          video.pause();
        }
      }
    },
    { threshold: 0.15 },
  );

  for (const video of videos) observer.observe(video);
}

function openVideoModal() {
  const video = document.getElementById('demo-video');
  const url = VIDEO_URLS[state.lang] || VIDEO_URLS.zh;
  if (video.getAttribute('src') !== url) {
    video.setAttribute('src', url);
    video.load();
  }
  const fallbackLink = document.getElementById('video-fallback-link');
  fallbackLink.href =
    state.lang === 'en'
      ? 'https://github.com/leaveWhite9088/harness-bus/blob/main/README.en.md'
      : 'https://github.com/leaveWhite9088/harness-bus#readme';
  openModal('video-modal');
}

function bindEvents() {
  document.getElementById('lang-toggle').addEventListener('click', () => {
    applyLanguage(state.lang === 'zh' ? 'en' : 'zh');
  });

  document.getElementById('theme-toggle').addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  const mobileNavToggle = document.getElementById('mobile-nav-toggle');
  if (mobileNavToggle) {
    mobileNavToggle.addEventListener('click', () => {
      const open = mobileNavToggle.getAttribute('aria-expanded') === 'true';
      setMobileNavOpen(!open);
    });
  }

  const mobileNav = document.getElementById('mobile-nav');
  if (mobileNav) {
    mobileNav.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest('a')) setMobileNavOpen(false);
    });
  }

  window.addEventListener('resize', () => {
    if (window.innerWidth > 920) setMobileNavOpen(false);
  });

  for (const tab of document.querySelectorAll('[data-qs-mode]')) {
    tab.addEventListener('click', () => {
      state.qsMode = tab.dataset.qsMode;
      renderQuickstart();
    });
  }

  document.getElementById('sc-copy-btn').addEventListener('click', (event) => {
    const activeSc = SCENARIOS.find((s) => s.key === state.scenario) || SCENARIOS[0];
    copyText(activeSc[state.lang].prompt, event.currentTarget, () => t('copyQuote'));
  });

  document.getElementById('qs-copy-btn').addEventListener('click', (event) => {
    const isAi = state.qsMode === 'ai';
    const text = isAi ? t('aiPromptPlain') : t('cliCommands');
    copyText(text, event.currentTarget, () => (state.qsMode === 'ai' ? t('copyPrompt') : t('copyCmd')));
  });

  const qqCopyBtn = document.getElementById('qq-copy-btn');
  if (qqCopyBtn) {
    qqCopyBtn.addEventListener('click', (event) => {
      copyText('680994752', event.currentTarget, () => t('copyQqId'));
    });
  }

  document.getElementById('open-video-btn').addEventListener('click', openVideoModal);

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const zoomEl = target.closest('[data-lightbox-src], [data-lightbox-video]');
    if (zoomEl) {
      const imageSrc = zoomEl.dataset.lightboxSrc || '';
      const videoSrc = zoomEl.dataset.lightboxVideo || '';
      const poster = zoomEl.dataset.lightboxPoster || '';
      const caption =
        state.lang === 'zh'
          ? zoomEl.dataset.lightboxCaptionZh || ''
          : zoomEl.dataset.lightboxCaptionEn || zoomEl.dataset.lightboxCaptionZh || '';
      if (imageSrc || videoSrc) openLightbox({ imageSrc, videoSrc, poster, caption });
      return;
    }

    const closeBtn = target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.dataset.closeModal);
      return;
    }

    if (target.classList.contains('modal-backdrop') && target.id) {
      closeModal(target.id);
      return;
    }

    const mobileNavEl = document.getElementById('mobile-nav');
    if (mobileNavEl && !mobileNavEl.hidden && !target.closest('.topbar')) {
      setMobileNavOpen(false);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeModal('lightbox');
      closeModal('video-modal');
      setMobileNavOpen(false);
    }
  });
}

async function init() {
  bindEvents();
  try {
    const res = await fetch('./catalog.json');
    if (res.ok) {
      state.catalog = await res.json();
      document.getElementById('nav-version').textContent = `v${state.catalog.version}`;
    }
  } catch {}

  applyLanguage(detectInitialLang());
  setupProofVideos();
}

init();
