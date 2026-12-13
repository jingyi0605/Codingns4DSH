<div align="center">

# CodingNS for DeepSeek Harness

**Use 17 coding Agents, manage projects and multiple Hosts, and access your DSH workbench remotely.**

[![npm version](https://img.shields.io/npm/v/%40jingyi0605%2Fcodingns4dsh?logo=npm)](https://www.npmjs.com/package/@jingyi0605/codingns4dsh)
[![DSH compatibility](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--alpha.2-4D6BFE)](https://github.com/deepseek-ai/deepseek-harness)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.9-3C873A?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](https://www.gnu.org/licenses/gpl-3.0.html)

[简体中文](README.md) · **English**

**Prerelease `@jingyi0605/codingns4dsh@0.3.0-beta.3`** · DSH minimum **`0.2.2-alpha.2`** (temporary Stage0 tested on `0.2.2-rc.5` and `0.3.0-rc.1`; newer versions only warn) · Node **`>= 24.9`** · macOS / Linux / Windows

Verification ran in two isolated Stage0 profiles on macOS. The `0.3.0-rc.1` npm CLI needed Cordis components built from the matching upstream tag. The existing Stage0 was not switched. See the [Stage0 verification notes](docs/开发记录/20261122-DSH-0.2.3临时Stage0验收.md) for scope and limitations.

**[GitHub](https://github.com/jingyi0605/Codingns4DSH)** · **[npm](https://www.npmjs.com/package/@jingyi0605/codingns4dsh)** · **QQ group 1092985965** · **[WeChat / QQ QR codes](#community)**

<p>
  <a href="#interface-preview">Preview</a> ·
  <a href="#what-is-codingns4dsh">What it is</a> ·
  <a href="#supported-agents">Agents</a> ·
  <a href="#features">Features</a> ·
  <a href="#installation">Install</a> ·
  <a href="#first-run">First run</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="#community">Community</a> ·
  <a href="#development">Development</a> ·
  <a href="#acknowledgements">Acknowledgements</a> ·
  <a href="#license">License</a>
</p>

</div>

## Interface Preview

<div align="center">
  <img width="100%" src="assets/screenshots/workspace-overview.jpg" alt="The CodingNS workbench and the Git sidebar">
</div>

The CodingNS workbench brings the conversation, Agent picker and Git sidebar together in one view.

---

## What is Codingns4DSH

**Codingns4DSH** is a plugin for [DSH (DeepSeek Harness)](https://github.com/deepseek-ai/deepseek-harness) that brings coding Agents, project tools, multiple Hosts and cloud computers into one workbench. Manage all modules in **Settings → Codingns4DSH**.

| Module | What you can do | Default |
| --- | --- | :---: |
| **External Agent integration** | Use 17 coding Agents in DSH, switch models, follow their work and delegate tasks between Agents | On |
| **Custom Agent roles** | Give an Agent a name, avatar and standing instructions, and use it by role in chats, delegation and teams | On |
| **Credential management** | Store usernames, passwords and API keys on the Host and hand them to external Agents without exposing them to the conversation | On |
| **Workspace session enhancement** | Identify Agents, manage archived sessions, optimize automatic titles, view subscription usage and permanently delete sessions (opt-in) | Off |
| **Session translation** | Translate requests, thinking and replies for selected external Agents | Off |
| **Mobile access enhancements** | Use a mobile layout, sidebar gestures, home-screen access and notifications | On |
| **Terminal enhancement** | Use persistent terminals and customize their appearance | Off |
| **LAN access to DSH** | Open your workbench from other devices on the same network | Always available |
| **Login protection** | Require a login for LAN and relay access | Off |
| **Relay access service** | Access DSH over the internet with end-to-end encryption | Off |
| **Workspace debug** | Save launch profiles, manage processes, check ports and access services | On |
| **Git repository management** | Review changes, stage, commit, switch branches and browse history | On |
| **File management enhancement** | Create, edit, rename, move, copy and delete files | Off |
| **Workspace MCP and Webhooks** | Let local Agents queue session messages, inspect workspace files and Git, and receive session notifications. See the [integration guide](SKILL.md). | Off |
| **PeerHost workbench** | Use other DSH Hosts' workspaces and sessions, and let any Host's Agent work on another Host's workspace | Off |
| **Cloud computer** | Give Agents an isolated computer with a desktop, browser and terminal that you can watch or take over | Off |
| **Magpie management** | View Magpie gateway usage, requests, providers and routing from the sidebar | Off |

Agents, terminals and project files run on the computer hosting DSH (the Host). The browser provides a shared interface, with remote access available when needed.

> **The global assistant is now a separate plugin** (`@jingyi0605/dsh-global-assistant`) and is no longer part of this plugin. After upgrading, its module no longer appears in settings.

---

## Supported Agents

Install and sign in to an Agent with its own tools, and Codingns4DSH will detect it. The built-in **DeepSeek Harness** Agent remains available. Choose models and view streaming replies in one interface, with session resume, tool calls and thinking controls where supported.

Open **Settings → Codingns4DSH → External Agent integration → Agent list** to switch between this Host and registered PeerHosts, check install status, version, command path and models, and re-detect one or all Agents. Remote queries need the PeerHost module and a connected LAN Host; a remote Agent's enabled state is read-only and managed on its own Host. Agents that are not installed can be installed or updated right from the list.

<div align="center">
  <img width="70%" src="assets/screenshots/agent-list.jpg" alt="External Agent list: install status, version, update check and enable switches">
</div>

The table highlights selected capabilities; availability depends on the Agent and its version. Skills are reusable workflows, and steering lets you add a message while an Agent is working.

| Agent | Key capabilities | Notes |
| --- | --- | --- |
| **Command Code** | Skills, approvals, questions, usage | Uses DSH permission settings and the native question panel |
| **Claude Code** | Skills, approvals, questions, usage | Supports native skill discovery and invocation |
| **Kimi CLI** | Approvals, questions, steering, usage | — |
| **Gemini CLI** | Approvals, questions, usage | Supports native approvals and form questions |
| **Pi Agent** | Steering, thinking controls, usage | DSH approval and question responses remain unverified in the current protocol |
| **Codex** | Approvals, questions, steering, usage | Questions appear in DSH's native question panel On macOS, the plugin prefers the CLI on PATH and can fall back to the desktop app’s bundled CLI. |
| **OpenCode** | Skills, approvals, questions, usage | Supports a local CLI or existing server, plus native skills |
| **Grok Build** | Skills, approvals, questions, usage | Supports native skill discovery and structured questions |
| **MiniMax Code** | Approvals, questions, usage | Default integration supports interaction; explicit-effort execution does not return interactive responses.<br>Upstream contributor: [chenjunyi000](https://github.com/chenjunyi000)<br>PRs [#6](https://github.com/jingyi0605/Codingns4DSH/pull/6), [#7](https://github.com/jingyi0605/Codingns4DSH/pull/7) |
| **ZCode** | Model selection, session resume, native workflows, subagent progress, usage | Uses the CLI or the desktop app's bundled runtime.<br>Upstream contributor: [chenjunyi000](https://github.com/chenjunyi000)<br>PRs [#6](https://github.com/jingyi0605/Codingns4DSH/pull/6), [#7](https://github.com/jingyi0605/Codingns4DSH/pull/7) |
| **CodeBuddy** | Approvals, questions, usage | Automatically detects CN/international editions.<br>CodexHost contributor: [mouzhi](https://github.com/mouzhi)<br>Initial integration: [f30b000](https://github.com/BytePioneer-AI/codex-host/commit/f30b000f88950c40844b071eec2f6f385c6bcb49) |
| **WorkBuddy** | Approvals, questions, thinking controls | Starts the bundled CLI directly after WorkBuddy installation and login; no open desktop window or prior chat message is needed.<br>CodexHost contributor: [BytePioneer-AI (ChongWen)](https://github.com/BytePioneer-AI)<br>Initial integration: [6e9f365](https://github.com/BytePioneer-AI/codex-host/commit/6e9f365e2bf8ac61716f8250475530ae790f2d2f) |
| **Cursor CLI** | Approvals, questions, thinking controls | CodexHost contributor: [mouzhi](https://github.com/mouzhi)<br>Initial integration: [ad6ba8e](https://github.com/BytePioneer-AI/codex-host/commit/ad6ba8e04d294c473d2dcad99880496ff39c1f7e) |
| **Kiro CLI** | Approvals, questions, thinking controls | CodexHost contributor: [gy212](https://github.com/gy212)<br>Initial integration: [79675cd](https://github.com/BytePioneer-AI/codex-host/commit/79675cdbfdc042eb37a849c3eb1539e9efc40a0d) |
| **Qoder** | Approvals, questions, thinking controls | CodexHost contributors: [gy212](https://github.com/gy212), [BytePioneer-AI (ChongWen)](https://github.com/BytePioneer-AI)<br>PR #289 merge: [8926130](https://github.com/BytePioneer-AI/codex-host/commit/8926130af1426a467747b66d8d2dbf68f7764a7b) |
| **Qoder CN** | Approvals, questions, thinking controls | CodexHost contributors: [gy212](https://github.com/gy212), [BytePioneer-AI (ChongWen)](https://github.com/BytePioneer-AI)<br>PR #289 merge: [8926130](https://github.com/BytePioneer-AI/codex-host/commit/8926130af1426a467747b66d8d2dbf68f7764a7b) |
| **Antigravity** | Session resume, tool calls, thinking controls, native tool approvals | Select Default, Accept edits, Plan or Full access. New agy conversations reuse the last selected mode. Full access runs commands and file operations without prompting.<br>CodexHost contributor: [gy212](https://github.com/gy212)<br>Initial integration: [ed4e785](https://github.com/BytePioneer-AI/codex-host/commit/ed4e785116642eafc08e4186e92e83f3816c7765) |

There is also the **Doubao app** (experimental): it connects directly to the installed, signed-in Doubao desktop app and supports quick chat, expert thinking, cloud work tasks and resuming conversations. It has only been tested on macOS so far; Windows is pending acceptance, and attachment upload and usage queries are not supported.

Each Agent handles its own installation and login. See the [Agent adapter documentation](specs/spec007.1-外部Agent适配器扩展/README.md) (Chinese) for integration details.

On Windows, the plugin automatically runs the official `agy update` command in the background when querying Antigravity models or running a conversation, checking the same installation at most once every 15 minutes during a Host run to avoid the native background updater's flashing terminal window. agy still handles downloading, verification and installation. Setting `AGY_CLI_DISABLE_AUTO_UPDATE=true` explicitly disables automatic updates. macOS/Linux retain agy's native automatic updates.

Antigravity subscription quotas are queried only through `agy --log-file <tmp>/usage.log -p /usage --output-format json` in an isolated directory. The reader does not open OAuth stores or call Google's internal APIs; the signed-in account name is read best-effort from the temporary query log (removed with the temp directory), and the plan tier is passively captured from the official ACP `_meta.antigravity.tier` metadata when a native Antigravity ACP session opens. The Host shares results across sessions and models for 15 minutes. Failures use exponential backoff starting at 10 minutes, or 1 minute for timeouts, capped at 6 hours; a 403, terms, account verification or authentication refusal pauses queries for 6 hours. Settings changes and catalog refreshes retain this state; restarting the Host resets it. After switching the CLI's signed-in account, the previous quota may remain until the cache expires.

ZCode keeps personal/team Coding Plan and Start Plan models grouped by source, including duplicate model names. Session creation, resume and per-turn model switching use the selected plan; login or configuration changes refresh the catalog, and usage follows the current source. New encrypted credentials support environment-backed keys. OS-backed keys currently require Windows x64 and the keyring module shipped with an installed ZCode app. Unreadable credentials remain unavailable; ciphertext is never used as an API key.

---

## Features

### External Agent Integration

Choose an Agent and model to start coding. Replies, tool calls, approvals and questions appear directly in the DSH conversation. Model and thinking preferences are remembered per Agent.

- **Delegation**: type `#` or `/delegate` in the composer, choose a target and describe the task in plain language. The current Agent breaks it down and hands work to other connected Agents. Delegations appear as task cards with status; one session can delegate to the same Agent repeatedly, even after a restart.
- **Team collaboration**: external Agents can join a DSH team as members or Lead, while DSH manages members, tasks and permissions.
- **Background and terminal tasks**: when a Claude Code background task finishes, the session receives its follow-up reply automatically. Running background and terminal tasks appear in the environment card, with live output and a stop button.
- **Session forking**: Pi, Codex, Claude Code and Command Code can fork a new session from an earlier turn.

On DSH `>=0.2.1-rc.5`, run `/compact` without arguments while a Codex or Claude Code session is idle to compact its existing native Agent conversation. Codex waits for its native completion notification. Claude Code resumes the original conversation, runs its native command, and distinguishes actual compaction from outcomes such as insufficient messages. The command does not create a conversation, submit a regular summarization prompt, or replace the history displayed by DSH. The built-in DSH Agent retains DSH's own compaction; other external Agents do not yet have native compaction through this entry point.

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/agent-picker.jpg" alt="Workspace session enhancement with Agent logos and archived sessions"></td>
      <td><img width="100%" src="assets/screenshots/model-picker.jpg" alt="The Codex model list"></td>
    </tr>
  </table>
</div>

### ZCode Native Workflows and Subagents

Ask ZCode to create a native workflow, then open progress beside the session title to inspect participants, results and read-only timelines. Automatic replies after the parent turn finishes continue into DSH chat and durable history. The panel keeps lifecycle-aware folding and adapts to three, two or one column. See the [guide and synthetic previews](docs/zcode-workflows.md).

### Session Enhancement and Usage

Identify sessions by Agent icons, access archived conversations, and hide or restore workspaces. Supported Agents can show subscription allowances, reset times, usage and costs.

The environment card shows a remaining-allowance ring for each subscription. Hover over one for an instant card with that subscription's allowance, plan, account and balance, or open it for full details. Claude Code shows the subscription tier and weekly allowances grouped by model.

After turning on "Permanently delete sessions" in settings, the session context menu offers "Delete session" for local sessions. Sessions with subagents or still running are refused, and an interrupted deletion is completed automatically after a restart.

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/subscription-usage.jpg" alt="Codex upstream usage and cost statistics"></td>
      <td><img width="100%" src="assets/screenshots/subscription-plan.jpg" alt="Codex subscription allowance and reset time"></td>
    </tr>
  </table>
</div>

### Custom Agent Roles

Create a role for an Agent: a name, an avatar and standing instructions, such as "Code reviewer" or "Test engineer". Roles are created and edited in settings; avatars can be built-in, uploaded or AI-generated.

- **In conversations**: pick a role when starting a session and its instructions go to the Agent with the session.
- **Delegation and teams**: type `@role` in the composer to hand a task to that role, or create DSH team members by role.
- **Agents need your approval to change roles**: an Agent can look up roles, but any edit opens a confirmation dialog with a before/after comparison.

### Credential Management

Store usernames, passwords, API keys and other secrets on the Host for external Agents to use when running commands. Secret values are encrypted on the Host and never shown again in the page, sent to the model, or written to conversation history or logs.

Pick saved credentials in the composer with `/` or `+`. Before the turn starts, the Host passes the selected fields to the Agent process as environment variables. Settings has a separate "Credential management" entry for adding, editing and deleting.

<div align="center">
  <img width="60%" src="assets/screenshots/credentials-add.jpg" alt="Add credential: name plus username and token fields with masked values">
</div>

### Cloud Computer

Give an Agent a computer of its own: an isolated Docker container with a desktop, browser, terminal and file manager. The Agent can open web pages, run commands and edit files there without touching your own machine.

- **Watch and take over**: open "Cloud computer management" from the lower-left account menu to see the live desktop. The view is read-only while an Agent works; click "Take control" to act yourself and the Agent's writes stop immediately. Only one operator can write at a time, so nobody fights over the mouse.
- **Multiple cloud computers**: add one with an address, port and pairing code; set a default, edit or remove it. Multiple desktop sessions with live thumbnails are supported, plus picture-in-picture on phones.
- **Snapshots**: create, jump to and delete snapshots to return to earlier software and file state.
- **Which Agents**: native DSH Agents and external Agents with bridge support; subagent support does not need to be on.
- **Deploy and upgrade**: install, upgrade or roll back with local Docker in one click from the management page, or copy a command to deploy on a remote server. The image is `ghcr.io/jingyi0605/codingns4dsh-cloud-computer`; to build it yourself see [docker/cloud-computer](docker/cloud-computer/).

<div align="center">
  <img width="90%" src="assets/screenshots/cloud-computer.jpg" alt="Cloud computer management: an Agent working in the cloud computer's browser, with watch and take-over controls">
</div>

Implementation and verification: [cloud computer implementation record](docs/开发记录/20261211-云电脑容器与Agent操控实现记录.md) (Chinese).

### Magpie Management

If you use Magpie as your model gateway, enable this module to get a "Magpie Management" page below "Plugins" in the DSH sidebar:

- **Overview and usage**: see tokens, requests, cost, output speed and time to first token for today, 7 days, 30 days or all time, grouped by Agent, model and session.
- **Providers and routing**: view and toggle providers, adjust which accounts take part in routing, and edit routing groups' model order and stickiness. Changes that affect existing Agents ask for confirmation first.
- **Session context**: for Magpie-backed sessions, the context panel beside the composer shows Magpie's category breakdown and cache information. Other sessions are unchanged.

The Host starts a loopback-only Magpie Web service automatically; no access key needs to be configured.

<div align="center">
  <img width="90%" src="assets/screenshots/magpie-dashboard.jpg" alt="Magpie Management: token, cache and request overview with Agent and model breakdowns">
</div>

### Terminals and Log Sharing

The sidebar terminal is available after installation. Enable **Terminal enhancement** and restart DSH for persistent terminals. Terminals are shared within a workspace and retain their state when switching sessions.

Attach terminal output or selected logs to a new or existing conversation to ask an Agent for help.

### Workspace Debug

Save launch profiles for each project, start or stop processes, check port status and access project HTTP services through DSH. The debug panel currently has a Chinese-only interface.

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/workspace-debug.jpg" alt="Workspace debug panel: launch profiles, port state and proxy"></td>
      <td><img width="100%" src="assets/screenshots/workspace-debug-edit.jpg" alt="Workspace debug panel: edit a launch profile"></td>
    </tr>
  </table>
</div>

### Git Repository Management

Initialize repositories, review changes, stage or unstage files, commit, switch branches and browse history from the right sidebar.

### File Management Enhancement

Create, edit, rename, move, copy or delete files and directories directly in the file sidebar.

### PeerHost Workbench

Add other DSH Hosts on your LAN to access their workspaces, sessions, files, Git and terminals from the current workbench. Hosts remain independent, so a disconnected peer does not interrupt local work. PeerHost aggregation through the relay service is not currently supported.

**Cross-Host Agents**: when starting a session, choose which Host's Agent handles it from the Host bar at the top of the Agent menu. A workspace on Host A can use an Agent on Host B: the conversation, model and sign-in come from B, while files, Git, terminals, the debug panel and the Agent's own file, search and command operations still act on A, where the workspace lives. Any local or PeerHost workspace can be paired with any local or PeerHost Agent. After the first message the execution Host is locked and shown as a read-only badge. Both sides must load the new plugin version. See the [implementation record](docs/开发记录/20261212-PeerHost跨Host调用Agent实现记录.md) (Chinese).

### Mobile Access

Read conversations, send messages and use workspace tools on your phone. Swipe to open or close sidebars, add the app to your home screen, and use notifications in supported browsers.

### Modules and Settings

“Workspace session enhancements” includes “Optimize DSH session title generation”, disabled by default. It generates concise topic titles while retaining key technical names and versions. Native API title routes stay unchanged; requests targeting an external Agent's virtual CLI provider use the configured native DSH default model. If no native model is configured or generation fails, a text fallback is used. For messages starting with a Windows path, the fallback prefers the following task description and does not treat the drive-letter colon as a sentence boundary. Existing sessions are not renamed in bulk.

Enable the features you need and configure them in their module cards. Settings that require a restart are clearly marked.

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/settings-overview.jpg" alt="Settings → Codingns4DSH module cards"></td>
      <td><img width="100%" src="assets/screenshots/settings-modules.jpg" alt="All module switches"></td>
    </tr>
  </table>
</div>

### Login Protection

Set a shared local account for LAN and relay access to protect your remote workbench. Local access remains available.

<div align="center">
  <img width="70%" src="assets/screenshots/login-protection.jpg" alt="Local account login page">
</div>

### Remote Access

| Method | Best for | How to connect |
| --- | --- | --- |
| **LAN access** | Computers, phones or tablets on the same network | Enable the mapping and copy the access URL |
| **Relay access** | Reaching your workbench while away | Sign in to the relay service and bind your Host |

The relay needs no public IP, port forwarding or VPN. Register at the [Codingns4DSH relay platform](https://channel.codingns.com:1443), then connect to a bound Host from the [remote workbench](https://dsh.codingns.com). Connections are end-to-end encrypted, so the relay cannot read conversation content.

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/relay-service.jpg" alt="Relay access card"></td>
      <td><img width="100%" src="assets/screenshots/relay-h5-login.jpg" alt="H5 login page: choose a DSH Host"></td>
    </tr>
  </table>
</div>

<div align="center">
  <img width="70%" src="assets/screenshots/relay-status.jpg" alt="Account status popover: access path, latency, CPU and memory">
</div>

The account menu shows login status, access method, connection latency and Host load. The settings card also shows the "Local connection" state (online / interrupted and recovering / not connected). After a drop the Host reconnects automatically with backoff, and "Reconnect" retries immediately.

---

## Installation

**Requirements**: DSH `>=0.2.2-alpha.2` (tested with `0.3.0-rc.1`; newer versions show an unverified-compatibility warning but do not block installation or operation), Node.js `>=24.9`, and pnpm. Persistent terminals on macOS/Linux also require tmux.

### Use the Built-in Web Profile

```bash
dsh plugin --profile web add @jingyi0605/codingns4dsh@0.3.0-beta.3
dsh web
```

### Optional: Use a Separate Profile

Create a separate environment from the built-in Web profile:

```bash
dsh codingns --from-default-profile web --dump-config
dsh plugin --profile codingns add @jingyi0605/codingns4dsh@0.3.0-beta.3
dsh codingns
```

Restart an existing DSH instance after installation or upgrade. To upgrade, replace the version in the install command with your target version. To uninstall, run `dsh plugin --profile web remove @jingyi0605/codingns4dsh`; replace `web` with your profile name when using a separate profile.

---

## First Run

1. Open **Settings → Codingns4DSH** and enable the modules you need.
2. Install and sign in to an Agent on the DSH Host, then choose the Agent and model in the composer.
3. Use the right sidebar for terminals, Git, files and workspace debugging.
4. To let an Agent use an account or API key, save it in "Credential management" and pick it with `/`; for an isolated environment, enable Cloud computer and add one.
5. For access from other devices, configure LAN or relay access and enable login protection as needed; with several computers, add them as PeerHosts to use one workbench.

---

## Troubleshooting

- **Installation fails**: check the required DSH, Node.js and plugin versions; create separate profiles from the Web template.
- **Agent not detected**: make sure it is installed, signed in, and its command is available to the process running DSH.
- **Terminal is not persistent**: enable Terminal enhancement and restart DSH; macOS/Linux require tmux.
- **Cloud computer unreachable**: check that the container is running, port `8790` is reachable and the pairing code is correct; for local Docker installs, make sure Docker is running.
- **Magpie page will not open**: make sure Magpie is installed and the module is enabled.
- **Remote connection fails**: check the network and firewall for LAN access, or login status and Host binding for relay access.

When reporting an issue, include DSH and plugin versions, your OS and the full error: [GitHub Issues](https://github.com/jingyi0605/Codingns4DSH/issues) or the [community groups](#community).

---

## Community

The WeChat and QQ groups are for questions, feedback and release announcements — scan either code to join.

<div align="center">
  <table>
    <tr>
      <td align="center" width="50%">
        <img width="300" src="assets/screenshots/wechat-group.png" alt="WeChat group QR code: DSH-插件交流群"><br>
        <b>WeChat group</b>: DSH-插件交流群
      </td>
      <td align="center" width="50%">
        <img width="300" src="assets/screenshots/qq-group.png" alt="QQ group QR code: 1092985965"><br>
        <b>QQ group</b>: 1092985965
      </td>
    </tr>
  </table>
</div>

The WeChat QR code is generated dynamically by WeChat and is **valid for 7 days** (this image was captured on 2026-11-06 and states it expires on November 13); re-open the group's share page for a fresh code once it lapses, or ask in [GitHub Issues](https://github.com/jingyi0605/Codingns4DSH/issues). The QQ group QR code and group number do not expire.

---

## Development

Use a separate Stage0 environment for source development and follow the [project rules](AGENTS.md) (Chinese). Build, test and type-check commands:

```bash
pnpm install
pnpm build
pnpm test
pnpm typecheck
```

Source links and development runs are for Stage0 only. Desktop uses published versions, not source links or local development packages. See the [Stage0 development notes](docs/开发记录/20261007-Stage0自动编译与热重载接入记录.md) (Chinese) for setup.

Design and implementation details live in the [specifications](specs/), [development records](docs/开发记录/) and [development guidelines](docs/开发规范/) (Chinese). The [screenshot list](assets/screenshots/README.md) is also available separately.

Specs for recent features (Chinese):

- [Spec022 Cloud computer and Agent control](specs/spec022-云电脑容器与Agent操控/README.md)
- [Spec023 Custom Agent roles and delegation](specs/spec023-自定义Agent角色与委派集成/README.md)
- [Spec024 Cross-Host Agent invocation for PeerHost](specs/spec024-PeerHost跨Host调用Agent/README.md)
- [Spec020 Credential management and Agent environment variables](specs/spec020-凭据管理与Agent环境变量/README.md)
- [Spec018.1 Magpie management and usage panel](specs/spec018.1-Magpie模型管理与用量面板/README.md)
- [Spec007.4 External Agent team collaboration](specs/spec007.4-外部Agent团队协作与管理/README.md): external Agents join DSH teams as members or Lead; requires DSH `0.2.1-alpha.2` or later.
- [Spec019 Global assistant extraction](specs/spec019-全局智能助理独立化与性能治理/README.md): the assistant has moved out of this plugin; final acceptance is still in progress.

---

## Acknowledgements

Thanks to **[CodexHost](https://github.com/BytePioneer-AI/codex-host)** and its community for the inspiration and implementation references for multi-Agent integration. Codingns4DSH is an independent project and is not affiliated with CodexHost.

Thanks to the adapter contributors and upstream contributors:

- [chenjunyi000](https://github.com/chenjunyi000): MiniMax Code, ZCode ([#6](https://github.com/jingyi0605/Codingns4DSH/pull/6), [#7](https://github.com/jingyi0605/Codingns4DSH/pull/7)).
- [mouzhi](https://github.com/mouzhi): CodeBuddy, Cursor CLI.
- [BytePioneer-AI (ChongWen)](https://github.com/BytePioneer-AI): WorkBuddy, Qoder.
- [gy212](https://github.com/gy212): Kiro CLI, Qoder, Antigravity.

---

## License

Released under the **GNU General Public License version 3 or later** (`GPL-3.0-or-later`). See [LICENSE](LICENSE) for the full terms.

Copyright (C) 2026 jingyi0605
