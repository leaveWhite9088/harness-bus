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
  <sub><a href="README.md">简体中文</a> · <strong>English</strong></sub>
</p>

<h2 align="center">Stay in your favorite client. Let your agent summon local native CLIs.</h2>

<p align="center">
  No more juggling terminal tabs. Just state your goal — your main agent autonomously calls local Claude Code, Codex, DSH, Antigravity, and more to build in relay or review in parallel.<br />
  A model's own native harness always knows it best — zero copy-pasting, zero wrapper compromises.
</p>

<h3 align="center"><a href="#get-started-in-60-seconds"><ins>Get Started</ins></a> &nbsp;·&nbsp; <a href="#supported-native-tools"><ins>Supported Tools</ins></a> &nbsp;·&nbsp; <a href="#key-features"><ins>Key Features →</ins></a></h3>

https://github.com/user-attachments/assets/841b945c-b99e-43e2-9966-5bd4484d0b5c

<p align="center"><sub>▲ 27s Live Walkthrough · Dispatch any harness &amp; model in plain language · Lightweight dashboard &amp; live takeover</sub></p>

---

## Key Features

<table>
<tr>
<td width="46%" valign="middle">

### Dispatch Any Harness &amp; Model in Plain Language

No flags or scripts to memorize. Stay in your favorite AI coding client, ask in plain language, and send work to any local native harness and model — whether **chained in relay** (design → build → verify) or **run in parallel** across multiple tools.

Harness Bus strips verbose reasoning and terminal noise, returning **distilled summaries under 3,000 characters** to your main thread while archiving full transcripts locally in `~/.harness-bus`.

[View workflow overview →](assets/usage.png)

</td>
<td width="54%">
  <picture>
    <source srcset="assets/features/fanout.webp" type="image/webp" />
    <img src="assets/features/fanout.jpg" alt="Dispatching work to different local native harnesses and models in plain language with distilled summaries" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Lightweight Dashboard &amp; Live Takeover

Invisible in the background until you need it. Run `hbus ui` anytime to open the graph-paper engineering notebook dashboard for long-running tasks.

Watch every active thread at a glance, expand full reasoning traces and tool calls, configure third-party API providers visually, or jump straight into the composer to steer an agent live.

[View full dashboard screenshot →](assets/web-ui-showcase.png)

</td>
<td width="54%">
  <picture>
    <source srcset="assets/features/webui.webp" type="image/webp" />
    <img src="assets/features/webui.jpg" alt="Graph-paper lightweight dashboard showing live threads, traces, and inline follow-up" width="100%" />
  </picture>
</td>
</tr>
</table>

**Also in the box:**

- **Named Topic Threads with Prompt Caching**: Reuse a topic (`--topic`) to keep long-lived context and hit upstream prompt caches; omit it to spin up clean parallel threads without cross-talk.
- **Process-Isolated Third-Party Providers**: Configure a custom endpoint once and inject it across supported CLIs via process-level env/dirs — **never modifies your global host configs**, and never echoes plaintext API keys.
- **7 Built-in Specialist Roles**: Advisor, reviewer, debugger, architect, coder, tester, and researcher are injected directly into worker CLIs without bloating your main chat; import custom Markdown roles with one command.
- **Native Protocols &amp; Bounded Self-Healing**: Direct ACP / RPC connections with headless permissions and thinking-format alignment, upstream reconnect visibility, graceful async handoff, and full process-tree cleanup.
- **Guardrails &amp; Loop Prevention**: Managed sub-agents run with one-time tokens, strict workspace symlink boundaries, and recursion-loop breakers; after a daemon crash, interrupted jobs are recorded and never silently re-run.
- **Personal Routing &amp; Clean Uninstall**: Override default routing in `references/custom.md` (always preserved across `hbus upgrade`), or run `hbus uninstall` anytime for a spotless exit.
- **Useful for Coding and Research Auditing Alike**: Beyond coding and parallel review, Harness Bus also fits research claim checking, experiment design review, cross-perspective investigation, and combining native multimodal tools, shipping with per-tool self-check reminders, practical model notes, and evaluation integrity rules. It stays a lightweight general-purpose coordination bus rather than an automated paper-writing framework.

---

## Supported Native Tools

<a id="supported-native-clis"></a>
<a id="supported-clis"></a>

Pluggable drivers connect to native CLIs and local services. CLI badges show recommended versions. See `verified` in `packages/catalog/clis.json` for real-machine checks.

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
  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/more-en-dark.svg" /><img src="assets/badges/more-en-light.svg" height="31" alt="More native CLIs coming soon" /></picture></a>
</p>

<p align="center"><sub>Supports both npm-distributed and standalone binary CLIs · Most support process-isolated third-party providers (<code>agy</code> &amp; <code>qoder</code> &amp; <code>doubao</code> &amp; <code>zcode</code> use built-in login)</sub></p>
<!-- END:CLI_BADGES -->

<a id="cli-matrix"></a>

**[OmicOS](https://omicos.cn/) (local, read-only)** is a closed-source AI research application for omics and translational research teams. It helps researchers review literature, analyze data, and check conclusions against evidence. Harness Bus provides the connector only and does not include or redistribute OmicOS.

Set both `HBUS_OMICOS_URL=http://127.0.0.1:<port>` and `HBUS_OMICOS_PROCESS_ID=<process_id>` in the environment that starts the Harness Bus daemon. Use the `process_id` from the intended instance’s `/api/process/info`. Then try `hbus run --cli omicos --role reviewer "Compare the report with the analysis scripts and flag unsupported claims"`.

Harness Bus connects only to that running instance. It does not scan ports, install or start OmicOS, or copy skills to it. Tasks are text-only. The `read_only` permission restricts workspace writes; a task still creates or resumes an OmicOS conversation and calls the service’s configured model. Third-party providers, `--model`, `--effort` and `/compact` are not supported.

<details>
<summary><strong>Tool setup, recommended versions &amp; login reference</strong></summary>

<br />

> Once installed, run `hbus doctor` anytime to compare your local CLI versions against the recommended versions; the latest real-machine check for each CLI is recorded under `verified` in `packages/catalog/clis.json`.

<!-- BEGIN:CLI_MATRIX -->
| CLI | Tool | Recommended Version | Recommended Install | Login |
| --- | --- | --- | --- | --- |
| `claude` | Claude Code | `2.1.353` (adapter `0.118.1`) | `npm install -g @agentclientprotocol/claude-agent-acp@0.118.1 @anthropic-ai/claude-code@2.1.353` | `claude auth login` |
| `codex` | Codex | `2.16.1` | `npm install -g @agentclientprotocol/codex-acp@2.16.1` (add `@openai/codex` for official login) | `codex login` |
| `dsh` | DeepSeek Harness | `0.3.0-rc.4` | `npm install -g @deepseek-ai/dsh@0.3.0-rc.4` | `dsh` |
| `agy` | Antigravity | `1.5.9` | Install via official Google Antigravity client (override path via `AGY_BIN`) | `agy` |
| `kimi` | Kimi Code | `2.10.1` | `npm install -g @moonshot-ai/kimi-code@2.10.1` | `kimi login` |
| `mcode` | MiniMax Code | `0.8.9` | `npm install -g @minimax-ai/code@0.8.9` | `mcode login` |
| `grok` | Grok Build | `1.0.50` | Install standalone binary from xAI Grok Build (override path via `GROK_BIN`) | `grok login` |
| `stepcode` | Step Code | `0.1.9` | Install standalone `step` binary from StepFun (override path via `STEP_BIN`) | `step login` |
| `qoder` | Qoder | `1.2.1` | `npm install -g @qoder-ai/qodercli@1.2.1` | `qodercli login` |
| `doubao` | Doubao CLI | `2.41.1` | `npm install -g @bytedance/doubao-cli@2.41.1` (Requires npm `postinstall` scripts to download the native runtime) | `doubao login` |
| `codebuddy` | CodeBuddy Code | `2.191.3` | `npm install -g @tencent-ai/codebuddy-code@2.191.3` | `codebuddy` |
| `zcode` | ZCode | `0.118.4` | `npm install -g zcode-acp-server@0.118.4` (requires local ZCode app/CLI (or `ZCODE_BIN`) + `zcode-acp-server`) | `zcode-acp setup` |
| `opencode` | OpenCode | `1.19.6` | `npm install -g opencode-ai@1.19.6` | `opencode auth login` |
| `pi` | Pi | `1.10.0` | `npm install -g @earendil-works/pi-coding-agent@1.10.0` | `pi auth login <provider>` |
| `omicos` | OmicOS | - | Read-only connection to a running local service; set both `HBUS_OMICOS_URL` and `HBUS_OMICOS_PROCESS_ID` | - |
<!-- END:CLI_MATRIX -->

</details>

---

## Get Started in 60 Seconds

**Easiest way (Recommended)**: Copy and send this single sentence to whichever AI coding agent you already use — it will install, verify, and set everything up for you (keeping the quotes around the scoped package name prevents `@`-mention input boxes from turning it into a broken file reference):

```text
Please globally install the npm package "@leavewhite9088/harness-bus" and initialize it following its SETUP_FOR_AI.md.
```

Or run two commands yourself (requires [Node.js 22.12+](https://nodejs.org) and one or more logged-in local coding CLIs):

```bash
npm install -g @leavewhite9088/harness-bus   # 1. Install zero-dependency package (exposes `hbus`)
hbus init                                    # 2. Detect local CLIs, install progressive skills & check daemon
```

Then go right back to your favorite client with no config edits (some clients require starting a fresh chat once to pick up a newly installed skill). Three everyday prompts are enough to get started; mentioning "with Harness Bus" in a new chat helps the skill trigger reliably:

- *When a bug stays stuck*: *"Use Harness Bus to have another model debug the root cause independently without sharing our earlier guesses."*
- *When your AI claims it is done*: *"Use Harness Bus to have another model independently verify this change against the original requirements without editing code."*
- *When two options look close*: *"Use Harness Bus to have two models argue the trade-offs and look for counterexamples independently, then summarize the disagreements and how to test them."*

Once you find a pairing you like, just ask your main agent to save your default tools and review habits into `references/custom.md` (preserved across upgrades). You can also direct specific models for multi-step relays or research audits anytime:

- *"Have Claude Code (Opus 5.5) write the architecture and module design, hand it to Codex (ChatGPT Sol 6.2, high reasoning) to implement, then let DeepSeek (DeepSeek 4.1 Flash) review the diff — keep iterating on any review feedback, and once everything is solid, report the implementation and review summary back to me."*
- *"Pick up where we left off on the race-condition work: have Codex (ChatGPT Sol 6.2, high reasoning) add concurrency edge-case tests, then ask Claude Code (Opus 5.5) to double-check."*
- *"I have an experimental claim: after tuning hyperparameters 20 times on the same test set, accuracy is 3 percentage points above baseline, so the new method generalizes better. Open two clean sessions on two different models to review this independently without sharing my view or passing drafts between them — have one check premise and evaluation flaws, and the other look for alternative explanations and low-cost follow-up experiments, then summarize both sides for me."*

<details>
<summary><strong>CLI command reference</strong> (your AI agent handles these automatically, or run them manually anytime)</summary>

<br />

```bash
hbus list                                                           # Show ready local CLIs, built-in roles & active threads
hbus run --cli codex --role reviewer --topic auth "Review auth"     # Delegate on a persistent topic thread (--stdin / --file supported)
hbus fanout --targets claude,codex,dsh --role reviewer "Review PR"  # Fan out to multiple native CLIs in parallel
hbus ps --watch                                                     # Live monitor for active jobs, stages & reconnect status
hbus ui                                                             # Launch the lightweight browser dashboard on demand
hbus models codex                                                   # Inspect available models, reasoning efforts & providers
hbus thread show auth                                               # Thread management (show / update / reset / probe / recover / transcript / queue)
hbus role add --file ./audit.md                                     # Import a custom role from Markdown
hbus doctor --probe                                                 # Check local CLIs & skills (--probe runs zero-token adapter handshake)
hbus auth                                                           # Check login status and print official login instructions
hbus logs                                                           # Tail daemon logs (works offline without spawning daemon)
hbus upgrade                                                        # Upgrade smoothly (refreshes official skills, keeps custom.md)
hbus uninstall                                                      # Cleanly remove skills and stop daemon (--force removes custom.md too)
```

</details>

---

## Architecture

- **Zero-Intrusion Entry**: Stay in any native coding client. Layered progressive skills (`SKILL.md`, `routing.md`, `playbooks.md`, plus your never-overwritten `custom.md`) are automatically synced to client and shared skill directories with zero idle context overhead.
- **Local Singleton Bus (`agentd`)**: Auto-starts on demand to manage named topic threads, persistent protocol worker pools, specialist roles, process-level provider injection, fail-closed security guards, reconnect telemetry, and WAL recovery.
- **Pluggable Native Drivers**: Zero-internal-dependency per-vendor drivers speaking native ACP / RPC protocols with unified headless permissions and thinking-format preservation.

<details>
<summary><strong>Source development &amp; container / Kubernetes notes</strong></summary>

<br />

- **Source development**: Clone the repo and run `npm install && npm run build -w @harness-bus/web` (required before opening `hbus ui`), then invoke via `npm run hbus -- <subcommand>`. Run `npm run check` before commits and `npm run release:drivers` to audit pinned CLI versions. If your npm mirror hasn't synced yet, append `--registry=https://registry.npmjs.org`.
- **Container / Kubernetes**: The bundled `docker compose` stack enables `init: true` (tini as PID 1). If running the daemon via plain `docker run` or Kubernetes Pods, pass `--init` (or use tini) so killed worker process trees are properly reaped and don't linger as zombies.

</details>

---

## Community

- **GitHub Discussions**: Share multi-model workflows, ask questions, or discuss ideas publicly in [Discussions](https://github.com/leaveWhite9088/harness-bus/discussions) (English & Chinese welcome).
- **GitHub Issues & Contributions**: Report bugs or request new native CLI drivers via [Issues](https://github.com/leaveWhite9088/harness-bus/issues/new/choose). Before opening a PR for a large feature, please review [CONTRIBUTING.md](.github/CONTRIBUTING.md).
- **QQ Group (Chinese real-time chat)**: Join the **Harness Bus QQ Group** (ID: `680994752`) to swap tips and real-world feedback:

<p align="center">
  <img src="assets/qq-group-qr.png" alt="Harness Bus QQ Group QR Code (ID: 680994752)" width="240" />
</p>

---

## Contributors

Thanks to everyone who contributed code, issues, and feedback:

<a href="https://github.com/leaveWhite9088/harness-bus/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=leavewhite9088/harness-bus" height="36" alt="Harness Bus contributors" />
</a>

---

<p align="center">
  <a href="SETUP_FOR_AI.md">AI Setup Guide</a> ·
  <a href="AGENTS.md">Architecture &amp; Rules</a> ·
  <a href=".github/CONTRIBUTING.md">Contributing</a> ·
  <a href=".github/SECURITY.md">Security</a> ·
  <a href=".github/CODE_OF_CONDUCT.md">Code of Conduct</a> ·
  <a href="reports/report.md">Quality &amp; Security Report</a>
</p>
