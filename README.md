<div align="center">

# DSH More Agents

**Use Claude Code, Codex, Cursor, Gemini, Kimi and more in DSH: 17+ coding agents, with remote control from your phone.**

These are the real coding agents already installed on your computer, not a pack of prompts or personas.

[![npm version](https://img.shields.io/npm/v/%40jingyi0605%2Fcodingns4dsh?logo=npm&color=cb3837)](https://www.npmjs.com/package/@jingyi0605/dsh-more-agents)
[![GitHub stars](https://img.shields.io/github/stars/jingyi0605/dsh-more-agents?style=flat&color=08C)](https://github.com/jingyi0605/dsh-more-agents)
[![DSH compatibility](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--alpha.2-4D6BFE)](https://github.com/deepseek-ai/deepseek-harness)
[![Platforms](https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-4493F8)](#quick-start)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

<p>
  <a href="#quick-start">Quick Start</a> ·
  <a href="#why-dsh-more-agents">Why DSH More Agents</a> ·
  <a href="#supported-agents">17+ Agents</a> ·
  <a href="#all-modules">All Modules</a> ·
  <a href="#community">Community</a> ·
  <a href="#development">Development</a>
</p>

</div>

---

### Install with two commands

```bash
dsh plugin --profile web add @jingyi0605/dsh-more-agents
dsh web
```

Agents you have already signed in to keep using their own accounts and plans. There is nothing to set up again.

<sub>DSH More Agents was previously called Codingns4DSH. The npm package moved from <code>@jingyi0605/codingns4dsh</code> to <code>@jingyi0605/dsh-more-agents</code>. If you are upgrading, see “Upgrading from the old package” below. Your settings and credentials are kept.</sub>

<div align="center">
  <img width="100%" src="assets/screenshots/workspace-overview.jpg" alt="Choosing between Claude Code, Codex, Gemini CLI, OpenCode and other agents in DSH, with the Git sidebar open">
</div>

---

## Why DSH More Agents?

[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) is a clean, extensible agent workbench. **DSH More Agents** adds the coding agents you already use, plus the tools to run them from anywhere:

### 1. Every coding agent in one window
Stop switching between terminals and half a dozen CLIs. DSH More Agents finds the agents you have installed and runs them in the DSH chat you already know, with live output, approvals, model choice, and thinking controls.

- **Let agents work together**: Type `#` or `/delegate` to hand sub-tasks from one agent to another (e.g., plan with Claude Code, implement with Codex, review with Gemini CLI), or add external agents to DSH Teams as members or Lead.
- **Custom `@role` instructions**: Define reusable roles ("Code Reviewer", "Test Engineer") with standing instructions and avatars; invoke them via `@role` in chat, delegation, or teams.
- **See what is left on each plan**: Hover over the environment card to check allowances, reset times, accounts, and cost across your subscriptions.
- **Keep secrets out of the chat**: Store passwords and API keys encrypted on your computer and pass them to an agent with `/`. The values are injected as environment variables instead of being written into the prompt.
- **Full session controls**: Session forking (Pi, Codex, Claude Code, Command Code), `/compact` native compaction (Codex & Claude Code), background task monitoring, and optional session translation.

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/agent-picker.jpg" alt="Unified agent picker and workspace sessions"></td>
      <td><img width="100%" src="assets/screenshots/subscription-usage.jpg" alt="Subscription usage, quota and cost overview"></td>
    </tr>
  </table>
</div>

---

### 2. Control it from your phone, across all your computers
Start, follow, and approve work from your phone, tablet, or any browser, without a VPN or port forwarding. You can also bring several computers into one workbench.

- **Remote and LAN access**: Connect from anywhere over an end-to-end encrypted relay ([relay platform](https://channel.codingns.com:1443) · [remote workbench](https://dsh.codingns.com)) or LAN with optional login protection, mobile swipe gestures, and home-screen PWA support.
- **Use an agent on another computer (PeerHost)**: Open a project on computer A with an agent signed in on computer B. Files, Git, terminals, and commands stay with the project; the model and sign-in stay with the agent.

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/relay-h5-login.jpg" alt="Mobile H5 remote workbench login and Host picker"></td>
      <td><img width="100%" src="assets/screenshots/relay-status.jpg" alt="Live remote connection path, latency, CPU and memory monitor"></td>
    </tr>
  </table>
</div>

---

### 3. Give an agent its own computer
Give any agent its own isolated Docker desktop (browser, terminal, file manager) so it can browse, test, and run commands without touching your host machine.

- **Watch and take over**: Monitor the live desktop from the workbench; click **Take control** to step in at any moment (the agent's input pauses while you do).
- **Snapshots and multiple desktops**: Create/restore snapshots, run multiple cloud desktops with live thumbnails, and watch via picture-in-picture on mobile.
- **Simple setup**: Install, upgrade, or roll back locally with Docker directly from the UI, or deploy remotely using `ghcr.io/jingyi0605/codingns4dsh-cloud-computer`.

<div align="center">
  <img width="90%" src="assets/screenshots/cloud-computer.jpg" alt="Cloud computer management: watch an agent operate a browser and take over anytime">
</div>

---

### 4. Terminal, Git, files and debugging in the sidebar
The tools you normally leave the chat for are built in:

- **Magpie gateway dashboard**: If you route models through [Magpie](https://github.com/yetone/magpie), inspect tokens, cache hits, TTFT, output speed, providers, and routing groups directly inside DSH, with no manual key setup.
- **Persistent terminals & log sharing**: Workspace-scoped persistent terminals (`tmux` on macOS/Linux, ConPTY on Windows) with one-click log attachment to any conversation.
- **Git, Debug & File editor**: Stage/commit/branch in the right sidebar, save project launch configs with port checks and HTTP proxying, and edit project files directly.

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/magpie-dashboard.jpg" alt="Magpie model gateway usage and routing dashboard"></td>
      <td><img width="100%" src="assets/screenshots/workspace-debug.jpg" alt="Workspace debug panel with launch profiles and port status"></td>
    </tr>
  </table>
</div>

---

## Supported Agents

Install and sign in to any supported agent with its own CLI or app, and DSH More Agents detects it automatically alongside the built-in **DeepSeek Harness** agent. You can also check versions and models, and install or update agents, from **Settings → DSH More Agents → External Agent integration → Agent list**.

<div align="center">
  <img width="75%" src="assets/screenshots/agent-list.jpg" alt="External agent list showing install status, versions, and toggles">
</div>

| Agent | Highlights |
| --- | --- |
| **Claude Code** | Skills, approvals, questions, usage, weekly model quotas, background tasks, `/compact`, session fork |
| **Codex** | Approvals, questions, steering, usage, `/compact`, session fork (PATH CLI or macOS bundled CLI) |
| **Cursor CLI** | Approvals, questions, thinking controls |
| **Gemini CLI** | Native approvals, form questions, usage |
| **Antigravity (`agy`)** | Session resume, tool calls, thinking controls, native approval modes, quota tracking |
| **OpenCode** | Local CLI or server, native skills, approvals, questions, usage |
| **Kimi CLI** | Approvals, questions, steering, usage |
| **Grok Build** | Native skills, structured questions, approvals, usage |
| **Command Code** | Skills, approvals, native questions, usage, session fork |
| **ZCode** | Model/plan separation, native workflows & subagent timelines, session resume, usage |
| **MiniMax Code** | Approvals, questions, usage |
| **Pi Agent** | Steering, thinking controls, usage, session fork |
| **CodeBuddy / WorkBuddy** | CN/global auto-detection (CodeBuddy), bundled CLI direct launch (WorkBuddy), approvals & questions |
| **Kiro CLI / Qoder / Qoder CN** | Approvals, questions, thinking controls |
| **Doubao App** *(experimental, macOS)* | Direct desktop integration for quick chat, expert thinking & cloud tasks |

<details>
<summary><b>Detailed Agent Adapter Notes & Upstream Contributors</b></summary>

- **MiniMax Code & ZCode**: Default integration supports interactive prompts (explicit-effort execution in MiniMax Code does not return interactive responses). ZCode keeps personal/team Coding Plan and Start Plan models grouped by source; OS-backed encrypted credentials currently require Windows x64 with ZCode's bundled keyring module. Upstream contributor: [chenjunyi000](https://github.com/chenjunyi000) ([#6](https://github.com/jingyi0605/dsh-more-agents/pull/6), [#7](https://github.com/jingyi0605/dsh-more-agents/pull/7)).
- **CodeBuddy & Cursor CLI**: CodexHost contributor [mouzhi](https://github.com/mouzhi) ([f30b000](https://github.com/BytePioneer-AI/codex-host/commit/f30b000f88950c40844b071eec2f6f385c6bcb49), [ad6ba8e](https://github.com/BytePioneer-AI/codex-host/commit/ad6ba8e04d294c473d2dcad99880496ff39c1f7e)).
- **WorkBuddy**: CodexHost contributor [BytePioneer-AI (ChongWen)](https://github.com/BytePioneer-AI) ([6e9f365](https://github.com/BytePioneer-AI/codex-host/commit/6e9f365e2bf8ac61716f8250475530ae790f2d2f)).
- **Kiro CLI & Antigravity**: CodexHost contributor [gy212](https://github.com/gy212) ([79675cd](https://github.com/BytePioneer-AI/codex-host/commit/79675cdbfdc042eb37a849c3eb1539e9efc40a0d), [ed4e785](https://github.com/BytePioneer-AI/codex-host/commit/ed4e785116642eafc08e4186e92e83f3816c7765)).
- **Qoder & Qoder CN**: CodexHost contributors [gy212](https://github.com/gy212), [BytePioneer-AI (ChongWen)](https://github.com/BytePioneer-AI) ([8926130](https://github.com/BytePioneer-AI/codex-host/commit/8926130af1426a467747b66d8d2dbf68f7764a7b)).
- **Antigravity auto-update & quota notes**: On Windows, the plugin runs `agy update` silently in the background (at most once every 15 minutes; set `AGY_CLI_DISABLE_AUTO_UPDATE=true` to disable). Quotas are read via isolated `agy --log-file <tmp>/usage.log -p /usage --output-format json` without reading OAuth stores or calling internal Google APIs, cached for 15 minutes with exponential backoff on errors.
- **ZCode native workflows**: See [docs/zcode-workflows.md](docs/zcode-workflows.md) for timelines and responsive panel details.
- **Adapter architecture**: See [specs/spec007.1-外部Agent适配器扩展/README.md](specs/spec007.1-外部Agent适配器扩展/README.md) (Chinese).

</details>

---

### Native DSH schedules

In a main conversation with the DSH tool bridge, try “Every Monday at 9 am, summarize my open tasks in this conversation.” You can also list, inspect, reschedule, pause, resume or delete tasks. The DSH automation page shows the schedule and delivery history. DSH handles timing and queuing and must be running to deliver a task.

Choose **this conversation** to use its current agent. For a new conversation on the first run or on every run, DSH uses the workspace and preset for the new conversation. The external CLI binding stays with the original conversation.

The host and the active preset decide which `schedule_*` tools are available. Delegated subagents cannot manage schedules. Schedule tools work independently of subagent management. For MiniMax, use the default ACP mode. Its explicit-effort exec mode has no tool bridge.

## Quick Start

### Requirements
- **DSH**: `>=0.3.0-rc.1` (verified on `0.4.0-alpha.1`)
- **Runtime**: Node.js `>=24.9`, `pnpm`
- **Optional**: `tmux` (persistent terminals on macOS/Linux), Docker (local Cloud Computer)

### 1. Install into the Built-in Web Profile

```bash
dsh plugin --profile web add @jingyi0605/dsh-more-agents
dsh web
```

To pin a specific release, use `@jingyi0605/dsh-more-agents@0.4.0-beta.1`. Restart any DSH instance that is already running after you install or upgrade.

### 2. Optional: Install into a Dedicated Profile

```bash
dsh codingns --from-default-profile web --dump-config
dsh plugin --profile codingns add @jingyi0605/dsh-more-agents
dsh codingns
```

To uninstall: `dsh plugin --profile web remove @jingyi0605/dsh-more-agents`.

### Upgrading from the old package (`@jingyi0605/codingns4dsh`)

The npm package is now `@jingyi0605/dsh-more-agents`. **Upgrading keeps your settings, credentials, custom roles, cloud computers, PeerHosts, terminals, and the panel state saved in your browser.**

1. Quit DSH, install the new package, and remove the old one (replace `web` with your profile name):

   ```bash
   dsh plugin --profile web add @jingyi0605/dsh-more-agents
   dsh plugin --profile web remove @jingyi0605/codingns4dsh
   dsh web
   ```

2. If you forget to remove the old package, installing the new one disables it automatically. If both ever end up enabled, the new package pauses itself and shows a banner at the top of the page with the removal command.
3. On first start the new package imports your old settings. The old rows in `cordis.patch.yml` are not deleted, so you can go back to the old package if you need to. If your old settings use `!!js` expressions they are not copied automatically; the log tells you what to copy by hand.
4. Local state keeps living in `~/.config/codingns4dsh` when it already exists (nothing is moved, so credentials and their keys stay together). Fresh installs use `~/.config/dma`. Set `DMA_STATE_DIR` to choose another folder.

**Linked machines (PeerHost)**: the new version can connect to the old one, but the old one reports a version mismatch when it connects to the new one, because the connecting side must be at least as new as the other. Upgrade the machine that starts the connection first, or upgrade both.

The GitHub repository is now `jingyi0605/dsh-more-agents`; old links redirect automatically.

### 3. First 60 Seconds
1. Open **Settings → DSH More Agents** to turn on optional modules such as remote access, cloud computers, persistent terminals, and session translation. In version 0.3.0-rc.5 and earlier this entry is still labelled **Codingns4DSH**.
2. Pick any detected agent & model in the composer and start chatting.
3. Open the right sidebar for Git, terminals, files, and workspace debugging.
4. Save secrets in **Credential management** and reference them with `/` when an agent needs credentials.

---

## All Modules

Core features are on by default. Turn the rest on individually in **Settings → DSH More Agents**.

<details>
<summary><b>View all 17 configurable modules & advanced behavior notes</b></summary>

| Module | What it does | Default |
| --- | --- | :---: |
| **External Agent integration** | Use 17+ coding agents, switch models, delegate tasks, and join DSH Teams | On |
| **Custom Agent roles** | Create named personas with avatars and standing instructions (`@role`) | On |
| **Credential management** | Encrypt secrets on Host and inject as env vars without exposing to model/logs | On |
| **Mobile access enhancements** | Mobile layout, swipe sidebars, home-screen PWA, and notifications | On |
| **Workspace debug** | Launch profiles, process control, port status, and HTTP service proxy | On |
| **Git repository management** | Diff, stage, commit, branches, and history in the right sidebar | On |
| **LAN access to DSH** | Access your workbench from other devices on the same LAN | Always available |
| **Workspace session enhancement** | Agent icons, archive view, workspace hiding, usage rings, smart title optimization, permanent delete (opt-in) | Off |
| **Session translation** | Translate requests, thinking, and replies (zh/en/fr/de/ja) while preserving code/JSON/paths | Off |
| **Terminal enhancement** | Workspace-persistent terminals (`tmux`/ConPTY) and custom themes | Off |
| **Login protection** | Local account login gate for LAN and relay access | Off |
| **Relay access service** | End-to-end encrypted remote access without public IP or VPN | Off |
| **File management enhancement** | Create, edit, rename, move, copy, and delete files in the sidebar | Off |
| **Workspace MCP & Webhooks** | Let local agents queue messages, inspect Git/files, and receive notifications ([guide](SKILL.md)) | Off |
| **PeerHost workbench** | Aggregate LAN DSH Hosts and run cross-Host agents on any workspace | Off |
| **Cloud computer** | Sandboxed Docker desktops for agents with live watch, take-over, and snapshots | Off |
| **Magpie management** | Sidebar dashboard for Magpie gateway tokens, costs, providers, and routing | Off |

> **Note**: The Global Assistant has been extracted into a standalone plugin (`@jingyi0605/dsh-global-assistant`).

</details>

<details>
<summary><b>Compatibility, Release Verification & Troubleshooting</b></summary>

- **Current release**: `@jingyi0605/dsh-more-agents@0.4.0-beta.1` (DSH `>=0.3.0-rc.1`; verified on `0.3.0-rc.5` and `0.4.0-alpha.1` in isolated macOS Stage0 profiles; newer DSH versions warn without blocking. See [Stage0 verification notes](docs/开发记录/20261122-DSH-0.2.3临时Stage0验收.md)).
- **Installation fails**: Check DSH, Node.js (`>=24.9`), and pnpm versions; create separate profiles from the `web` template.
- **Agent not detected**: Ensure the agent CLI is installed, signed in, and on `PATH` for the DSH Host process.
- **Terminal not persistent**: Enable *Terminal enhancement*, install `tmux` (macOS/Linux), and restart DSH.
- **Cloud computer unreachable**: Verify Docker is running, container port `8790` is reachable, and the pairing code matches.
- **Magpie page won't open**: Ensure Magpie is installed and the module is enabled in settings.
- **Remote connection fails**: Check LAN firewall rules, or verify relay login and Host binding.

Report bugs with your DSH version, plugin version, OS, and full error in [GitHub Issues](https://github.com/jingyi0605/dsh-more-agents/issues).

</details>

---

## Community

- **GitHub Issues & Discussions**: [jingyi0605/dsh-more-agents/issues](https://github.com/jingyi0605/dsh-more-agents/issues)
- **QQ Group (permanent)**: `1092985965` (for questions, feedback, release updates, or requesting a current WeChat group invite)

<div align="center">
  <img width="240" src="assets/screenshots/qq-group.png" alt="QQ group QR code: 1092985965">
</div>

---

## Development

```bash
pnpm install
pnpm build
pnpm test
pnpm typecheck
```

<details>
<summary><b>Architecture Specs & Contributor Guidelines (Chinese)</b></summary>

Source development uses an isolated Stage0 environment following [AGENTS.md](AGENTS.md) and [Stage0 setup notes](docs/开发记录/20261007-Stage0自动编译与热重载接入记录.md). Desktop uses published builds rather than local source links.

- [Spec022 Cloud computer & Agent control](specs/spec022-云电脑容器与Agent操控/README.md)
- [Spec023 Custom Agent roles & delegation](specs/spec023-自定义Agent角色与委派集成/README.md)
- [Spec024 Cross-Host Agent invocation (PeerHost)](specs/spec024-PeerHost跨Host调用Agent/README.md)
- [Spec020 Credential management & env injection](specs/spec020-凭据管理与Agent环境变量/README.md)
- [Spec018.1 Magpie management & usage panel](specs/spec018.1-Magpie模型管理与用量面板/README.md)
- [Spec007.4 External Agent team collaboration](specs/spec007.4-外部Agent团队协作与管理/README.md)
- [Spec019 Global assistant extraction](specs/spec019-全局智能助理独立化与性能治理/README.md)
- [Full screenshot catalog](assets/screenshots/README.md)

</details>

---

## Acknowledgements

Thanks to **[CodexHost](https://github.com/BytePioneer-AI/codex-host)** and its community for multi-agent integration inspiration and reference implementations. DSH More Agents is an independent project and is not affiliated with CodexHost.

Thanks to adapter and upstream contributors: [chenjunyi000](https://github.com/chenjunyi000) (MiniMax Code, ZCode), [mouzhi](https://github.com/mouzhi) (CodeBuddy, Cursor CLI), [BytePioneer-AI (ChongWen)](https://github.com/BytePioneer-AI) (WorkBuddy, Qoder), and [gy212](https://github.com/gy212) (Kiro CLI, Qoder, Antigravity).

---

## License

Released under **GNU General Public License v3.0 or later** (`GPL-3.0-or-later`). See [LICENSE](LICENSE).

Copyright (C) 2026 jingyi0605
