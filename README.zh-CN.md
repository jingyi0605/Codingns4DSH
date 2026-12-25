<div align="center">

# DSH More Agents

**在 DSH 里直接用 Claude Code、Codex、Cursor、Gemini、Kimi 等 17+ 个编程 Agent，还能用手机远程操控。**

接进来的是你电脑上已经装好的真实编程 Agent，不是提示词包，也不是角色包。

[![npm version](https://img.shields.io/npm/v/%40jingyi0605%2Fcodingns4dsh?logo=npm&color=cb3837)](https://www.npmjs.com/package/@jingyi0605/dsh-more-agents)
[![GitHub stars](https://img.shields.io/github/stars/jingyi0605/dsh-more-agents?style=flat&color=08C)](https://github.com/jingyi0605/dsh-more-agents)
[![DSH compatibility](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--alpha.2-4D6BFE)](https://github.com/deepseek-ai/deepseek-harness)
[![Platforms](https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-4493F8)](#快速开始)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](LICENSE)

[English](README.md) · **简体中文**

<p>
  <a href="#快速开始">快速开始</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#支持的-17-种编程-agent">17+ Agent</a> ·
  <a href="#全部模块清单">全部模块</a> ·
  <a href="#交流与反馈">交流群</a> ·
  <a href="#开发与文档">开发</a>
</p>

</div>

---

### 两行命令装进 DSH

```bash
dsh plugin --profile web add @jingyi0605/dsh-more-agents
dsh web
```

已经登录过的 Agent 会继续使用各自的账号和订阅，不用重新配置。

<sub>DSH More Agents 原名 Codingns4DSH，npm 包名已从 <code>@jingyi0605/codingns4dsh</code> 改为 <code>@jingyi0605/dsh-more-agents</code>。从旧版升级请看下面的“从旧版升级”，设置和凭据不会丢。</sub>

<div align="center">
  <img width="100%" src="assets/screenshots/workspace-overview.jpg" alt="在 DSH 里切换 Claude Code、Codex、Gemini CLI、OpenCode 等 Agent，右侧为 Git 面板">
</div>

---

## 核心能力

[DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 是一个轻量灵活的 Agent 工作台。**DSH More Agents** 把你平时在用的编程 Agent 都接进来，并让你随时随地都能操控它们：

### 1. 所有编程 Agent，用一个窗口就够了
不用再在一堆终端和 CLI 之间来回切换。插件会自动找到本机已安装的 Agent，在你熟悉的 DSH 对话界面里切模型、看输出、批权限、答提问。

- **让 Agent 互相配合**：在输入框用 `#` 或 `/委派` 把子任务交给其他 Agent（例如 Claude Code 规划、Codex 写代码、Gemini CLI 审阅），也支持让外部 Agent 直接加入 DSH 团队担任成员或 Lead。
- **自定义 `@角色`**：给 Agent 设定名称、头像与长期指令（如“代码审查员”“测试工程师”），在对话、委派和团队里直接用 `@角色` 呼叫。
- **随时看订阅还剩多少**：环境卡片底部显示各订阅余量，悬停可看套餐档位、重置时间、账号与费用统计。
- **密钥不写进对话**：账号密码、API Key 加密保存在本机，对话时用 `/` 选中即可交给 Agent 使用。密钥以环境变量注入，不会写进提示词。
- **完整会话控制**：支持会话分叉（Pi / Codex / Claude Code / Command Code）、`/compact` 原生压缩（Codex / Claude Code）、后台任务追踪以及多语种会话翻译。

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/agent-picker.jpg" alt="多 Agent 选择器与工作区会话列表"></td>
      <td><img width="100%" src="assets/screenshots/subscription-usage.jpg" alt="订阅额度、费用与用量统计"></td>
    </tr>
  </table>
</div>

---

### 2. 用手机远程操控，多台电脑一起用
出门在外，用手机、平板或任意浏览器就能派活、看进度、批权限，还能把多台电脑合到一个工作台里。

- **不用公网 IP，也不用 VPN**：支持局域网直连或端到端加密中转访问（[中转平台](https://channel.codingns.com:1443) · [远程工作台](https://dsh.codingns.com)），配套登录保护、移动端手势与 PWA 主屏安装。
- **调用另一台电脑上的 Agent（PeerHost）**：项目在电脑 A，Agent 和订阅在电脑 B，也能直接搭配使用。模型和登录走 B，文件、Git、终端与命令仍在 A 的项目里执行。

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/relay-h5-login.jpg" alt="手机端 H5 远程登录与 Host 选择"></td>
      <td><img width="100%" src="assets/screenshots/relay-status.jpg" alt="账户状态弹层：访问路径、延迟与 Host 负载监控"></td>
    </tr>
  </table>
</div>

---

### 3. 给 Agent 一台自己的电脑
用 Docker 给 Agent 开一台隔离的电脑，自带桌面、浏览器、终端和文件管理器，让它查资料、测页面、跑命令，不动你本机的环境。

- **随时旁观和接管**：在工作台实时看 Agent 操作桌面，需要时点「接管控制」就能接手，Agent 的操作会同时暂停。
- **多机与快照**：支持管理多台云电脑、实时缩略图、手机画中画，以及随时创建和回滚快照。
- **一键部署**：在管理页本机 Docker 一键安装/升级/回滚，也支持使用 `ghcr.io/jingyi0605/codingns4dsh-cloud-computer` 部署到远端服务器。

<div align="center">
  <img width="90%" src="assets/screenshots/cloud-computer.jpg" alt="云电脑管理：Agent 正在浏览器中操作，用户可随时旁观或接管">
</div>

---

### 4. 终端、Git、文件、调试都在侧栏
写代码时最常切出去用的工具，直接收进侧栏：

- **Magpie 网关面板**：如果你使用 [Magpie](https://github.com/yetone/magpie) 池化多家订阅，启用模块即可在侧栏直接查看 Token、缓存命中、首字耗时、输出速度、提供商与路由策略，无需手动配密钥。
- **持久终端**：按工作区共享的持久终端（macOS/Linux 基于 `tmux`，Windows 基于 ConPTY），选中报错日志一键丢给 Agent 分析。
- **Git / 调试 / 文件编辑**：右侧栏直接看 Diff、暂存、提交、切分支、管理项目启动进程与端口代理，以及编辑工作区文件。

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/magpie-dashboard.jpg" alt="Magpie 管理面板：Token、缓存与模型统计"></td>
      <td><img width="100%" src="assets/screenshots/workspace-debug.jpg" alt="工作区调试面板：启动配置与端口状态"></td>
    </tr>
  </table>
</div>

---

## 支持的 17+ 种编程 Agent

在 Host 上按各自方式安装并登录后，插件会自动检测接入；内置 **DeepSeek Harness** Agent 照常可用。在 **设置 → DSH More Agents → 外部 Agent 集成 → 代理列表** 中可查看本机与 PeerHost 的安装状态、版本与模型，并直接安装或更新。

<div align="center">
  <img width="75%" src="assets/screenshots/agent-list.jpg" alt="外部 Agent 列表：安装状态、版本、检查更新与启用开关">
</div>

| Agent | 核心支持能力 |
| --- | --- |
| **Claude Code** | Skill、权限确认、提问、用量、周额度分组、后台任务、`/compact`、会话分叉 |
| **Codex** | 权限确认、提问、插话、用量、`/compact`、会话分叉（支持 PATH 与 macOS 桌面内置 CLI） |
| **Cursor CLI** | 权限确认、提问、思考强度 |
| **Gemini CLI** | 原生权限确认、表单提问、用量 |
| **Antigravity (`agy`)** | 会话续接、工具调用、思考强度、原生工具审批档位、订阅额度追踪 |
| **OpenCode** | 本地 CLI 或已有服务、原生 Skill、权限确认、提问、用量 |
| **Kimi CLI** | 权限确认、提问、插话、用量 |
| **Grok Build** | 原生 Skill、结构化提问、权限确认、用量 |
| **Command Code** | Skill、权限确认、原生问题面板、用量、会话分叉 |
| **ZCode** | 套餐模型隔离、原生工作流与子智能体进度时间线、会话续接、用量 |
| **MiniMax Code** | 权限确认、提问、用量 |
| **Pi Agent** | 插话、思考强度、用量、会话分叉 |
| **CodeBuddy / WorkBuddy** | 自动识别国内/国际版（CodeBuddy）、免开窗口直启内置 CLI（WorkBuddy）、权限确认与提问 |
| **Kiro CLI / Qoder / Qoder CN** | 权限确认、提问、思考强度 |
| **豆包 App** *(实验性，macOS)* | 直连已登录的豆包桌面端，支持快速对话、专家思考与云端工作任务 |

<details>
<summary><b>各 Agent 适配细节与上游贡献者记录</b></summary>

- **MiniMax Code 与 ZCode**：MiniMax Code 显式思考档位暂不支持交互回传；ZCode 区分个人/团队 Coding Plan 与 Start Plan 来源，系统密钥加密凭据目前支持 Windows x64 并依赖 ZCode 自带 keyring 模块。上游贡献者：[chenjunyi000](https://github.com/chenjunyi000)（PR [#6](https://github.com/jingyi0605/dsh-more-agents/pull/6)、[#7](https://github.com/jingyi0605/dsh-more-agents/pull/7)）。
- **CodeBuddy 与 Cursor CLI**：CodexHost 上游贡献者 [mouzhi](https://github.com/mouzhi)（[f30b000](https://github.com/BytePioneer-AI/codex-host/commit/f30b000f88950c40844b071eec2f6f385c6bcb49)、[ad6ba8e](https://github.com/BytePioneer-AI/codex-host/commit/ad6ba8e04d294c473d2dcad99880496ff39c1f7e)）。
- **WorkBuddy**：CodexHost 上游贡献者 [BytePioneer-AI（ChongWen）](https://github.com/BytePioneer-AI)（[6e9f365](https://github.com/BytePioneer-AI/codex-host/commit/6e9f365e2bf8ac61716f8250475530ae790f2d2f)）。
- **Kiro CLI 与 Antigravity**：CodexHost 上游贡献者 [gy212](https://github.com/gy212)（[79675cd](https://github.com/BytePioneer-AI/codex-host/commit/79675cdbfdc042eb37a849c3eb1539e9efc40a0d)、[ed4e785](https://github.com/BytePioneer-AI/codex-host/commit/ed4e785116642eafc08e4186e92e83f3816c7765)）。
- **Qoder 与 Qoder CN**：CodexHost 上游贡献者 [gy212](https://github.com/gy212)、[BytePioneer-AI（ChongWen）](https://github.com/BytePioneer-AI)（[8926130](https://github.com/BytePioneer-AI/codex-host/commit/8926130af1426a467747b66d8d2dbf68f7764a7b)）。
- **Antigravity 自动更新与额度说明**：Windows 上静默执行官方 `agy update`（每 15 分钟最多一次，可通过 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 关闭）。订阅额度仅通过隔离目录执行 `agy --log-file <tmp>/usage.log -p /usage --output-format json` 读取，不触碰 OAuth 凭据或内部接口，缓存 15 分钟并带失败退避。
- **ZCode 原生工作流**：详见 [docs/zcode-workflows.md](docs/zcode-workflows.md)。
- **外部 Agent 适配文档**：详见 [specs/spec007.1-外部Agent适配器扩展/README.md](specs/spec007.1-外部Agent适配器扩展/README.md)。

</details>

---

### DSH 原生自动化任务

在支持工具桥接的外部 Agent 主会话里，可以说“每周一上午九点在当前会话汇总本周待办”。也可以查询、改期、暂停、恢复或删除任务。DSH 的“自动化任务”页面会显示任务和投递记录。DSH 负责计时与排队，投递时宿主需要运行。

选择**当前会话**时，任务交给该会话当时使用的 Agent。选择首次运行时新建会话或每次新建会话时，DSH 按工作目录和预设创建会话，原会话绑定的外部 CLI 不会自动复制过去。

宿主和当前预设决定可用的 `schedule_*` 工具。关闭子代理托管不影响任务管理，委派的子代理不能管理任务。MiniMax 请使用默认 ACP 模式，显式指定思考强度时走的 exec 模式没有工具桥接。

## 快速开始

### 环境要求
- **DSH**：`>=0.3.0-rc.1`（已验证 `0.4.0-alpha.1`）
- **运行环境**：Node.js `>=24.9`、`pnpm`
- **可选依赖**：`tmux`（macOS/Linux 持久终端）、Docker（本机运行云电脑）

### 1. 安装到内置 Web 配置

```bash
dsh plugin --profile web add @jingyi0605/dsh-more-agents
dsh web
```

> 如需锁定指定版本，可写 `@jingyi0605/dsh-more-agents@0.4.0-beta.1`。已有 DSH 实例安装或升级后请重启。

### 2. 可选：使用独立 Profile

```bash
dsh codingns --from-default-profile web --dump-config
dsh plugin --profile codingns add @jingyi0605/dsh-more-agents
dsh codingns
```

卸载命令：`dsh plugin --profile web remove @jingyi0605/dsh-more-agents`。

### 从旧版升级（`@jingyi0605/codingns4dsh`）

npm 包名已改为 `@jingyi0605/dsh-more-agents`。**升级不会丢设置、凭据、自定义角色、云电脑、PeerHost、终端和浏览器里的面板状态。**

1. 退出 DSH，安装新包并卸载旧包（把 `web` 换成你自己的配置名）：

   ```bash
   dsh plugin --profile web add @jingyi0605/dsh-more-agents
   dsh plugin --profile web remove @jingyi0605/codingns4dsh
   dsh web
   ```

2. 如果忘了卸载旧包，新版安装时会自动停用旧包；万一两个包同时启用，新版会暂停加载并在页面顶部提示你执行上面的卸载命令。
3. 首次启动时，新版会把旧包的设置自动继承过来。旧包留在 `cordis.patch.yml` 里的设置行不会被删除，需要时可以装回旧包。如果旧设置里用了 `!!js` 表达式，新版不会自动搬，会在日志里提示你手动复制。
4. 本机状态目录继续使用 `~/.config/codingns4dsh`（已有就不搬迁，凭据和密钥文件始终在一起）；全新安装使用 `~/.config/dma`。也可以用环境变量 `DMA_STATE_DIR` 指定。

**多台机器互联（PeerHost）**：新版能连接旧版，旧版连新版会提示版本不匹配，因为连接方的版本必须不低于对方。请先升级发起连接的那一台，或者两台一起升级。

GitHub 仓库已改名为 `jingyi0605/dsh-more-agents`，旧链接会自动跳转。

### 3. 首次上手（1 分钟）
1. 打开 **设置 → DSH More Agents**，按需开启远程访问、云电脑、持久终端、会话翻译等模块。0.3.0-rc.5 及更早版本里，这个入口仍显示为 **Codingns4DSH**。
2. 在输入框选择已检测到的 Agent 与模型，直接开始对话。
3. 在右侧栏使用 Git、终端、文件与工作区调试面板。
4. 在「凭据管理」保存账号密钥后，对话时输入 `/` 即可安全注入给 Agent 使用。

---

## 全部模块清单

核心能力默认开启，其余模块可在 **设置 → DSH More Agents** 中按需开关。

<details>
<summary><b>展开查看全部 17 个可配置模块</b></summary>

| 模块 | 能做到什么 | 默认 |
| --- | --- | :---: |
| **外部 Agent 集成** | 使用 17+ 种编程 Agent、切换模型、委派任务与加入 DSH 团队 | 开 |
| **自定义 Agent 角色** | 设定名称、头像与长期指令，支持 `@角色` 呼叫与团队成员创建 | 开 |
| **凭据管理** | Host 加密存储密钥，按需注入 Agent 环境变量，不进入对话和日志 | 开 |
| **移动端访问增强** | 手机布局、侧栏横滑手势、添加到主屏幕与通知 | 开 |
| **工作区调试** | 保存项目启动配置、进程管理、端口状态检查与 HTTP 服务代理 | 开 |
| **Git 仓库管理** | 查看改动、暂存、提交、切分支与浏览历史 | 开 |
| **局域网访问 DSH** | 同网络其他设备一键访问工作台 | 入口常驻 |
| **工作区会话增强** | Agent 图标、归档管理、隐藏工作区、用量圆环、智能标题优化、永久删除（需手动开） | 关 |
| **会话翻译** | 为选定 Agent 翻译输入、思考与回复（支持中/英/法/德/日，保留代码与路径原样） | 关 |
| **终端强化** | 持久终端（`tmux`/ConPTY）与自定义外观 | 关 |
| **登录保护** | 为局域网与中转访问设置本地账号登录验证 | 关 |
| **中转访问服务** | 免公网 IP / VPN 的端到端加密远程访问 | 关 |
| **文件管理增强** | 文件侧栏新建、编辑、重命名、移动、复制与删除 | 关 |
| **工作区 MCP 与 Webhook** | 让本机 Agent 排队发消息、读写工作区信息并接收通知（[接入说明](SKILL.md)） | 关 |
| **PeerHost 聚合工作台** | 聚合局域网多台 DSH Host，支持跨机工作区与 Agent 混搭调用 | 关 |
| **云电脑** | 为 Agent 提供隔离 Docker 桌面、实时旁观接管与快照回滚 | 关 |
| **Magpie 管理** | 侧栏直看 Magpie 网关用量、费用、提供商与路由配置 | 关 |

> **说明**：全局智能助理已拆分为独立插件 `@jingyi0605/dsh-global-assistant`，不再随本插件打包。

</details>

<details>
<summary><b>版本兼容性、验收说明与常见故障排查</b></summary>

- **当前版本**：`@jingyi0605/dsh-more-agents@0.4.0-beta.1`（最低支持 DSH `>=0.3.0-rc.1`，临时 Stage0 已验证 `0.3.0-rc.5` 与 `0.4.0-alpha.1`，更高版本仅告警不阻止运行；详见 [临时 Stage0 验收记录](docs/开发记录/20261122-DSH-0.2.3临时Stage0验收.md)）。
- **安装失败**：确认 DSH、Node.js（`>=24.9`）和 pnpm 版本符合要求；独立 Profile 需从 `web` 模板创建。
- **检测不到 Agent**：确认 Agent 已安装登录，且启动 DSH 的环境能找到对应命令。
- **终端未持久化**：启用「终端强化」并重启 DSH；macOS/Linux 需安装 `tmux`。
- **云电脑连不上**：确认 Docker 已运行、`8790` 端口可达且配对码一致。
- **Magpie 管理页打不开**：确认已安装 Magpie 并在设置中启用该模块。
- **远程连接失败**：检查局域网防火墙，或核对中转账号登录态与 Host 绑定。

反馈问题请附带 DSH 版本、插件版本、操作系统和完整报错至 [GitHub Issues](https://github.com/jingyi0605/dsh-more-agents/issues)。

</details>

---

## 交流与反馈

- **GitHub Issues**：[jingyi0605/dsh-more-agents/issues](https://github.com/jingyi0605/dsh-more-agents/issues)
- **QQ 交流群（长期有效）**：`1092985965`（提问、反馈、更新通知，如需加微信群可在群内或 Issue 获取最新二维码）

<div align="center">
  <img width="240" src="assets/screenshots/qq-group.png" alt="QQ 群二维码：1092985965">
</div>

---

## 开发与文档

```bash
pnpm install
pnpm build
pnpm test
pnpm typecheck
```

<details>
<summary><b>展开查看 Spec 设计文档与 Stage0 开发说明</b></summary>

源码开发使用独立 Stage0 环境，遵循 [项目开发规则](AGENTS.md) 与 [Stage0 开发记录](docs/开发记录/20261007-Stage0自动编译与热重载接入记录.md)；Desktop 使用已发布版本。

- [Spec022 云电脑容器与 Agent 操控](specs/spec022-云电脑容器与Agent操控/README.md)
- [Spec023 自定义 Agent 角色与委派集成](specs/spec023-自定义Agent角色与委派集成/README.md)
- [Spec024 PeerHost 跨 Host 调用 Agent](specs/spec024-PeerHost跨Host调用Agent/README.md)
- [Spec020 凭据管理与 Agent 环境变量](specs/spec020-凭据管理与Agent环境变量/README.md)
- [Spec018.1 Magpie 模型管理与用量面板](specs/spec018.1-Magpie模型管理与用量面板/README.md)
- [Spec007.4 外部 Agent 团队协作与管理](specs/spec007.4-外部Agent团队协作与管理/README.md)
- [Spec019 全局智能助理独立化](specs/spec019-全局智能助理独立化与性能治理/README.md)
- [截图清单](assets/screenshots/README.md)

</details>

---

## 鸣谢

感谢 **[CodexHost](https://github.com/BytePioneer-AI/codex-host)** 作者与社区为多 Agent 集成提供的灵感与参考。DSH More Agents 是独立项目，与 CodexHost 无隶属关系。

感谢适配器及上游贡献者：[chenjunyi000](https://github.com/chenjunyi000)（MiniMax Code、ZCode）、[mouzhi](https://github.com/mouzhi)（CodeBuddy、Cursor CLI）、[BytePioneer-AI（ChongWen）](https://github.com/BytePioneer-AI)（WorkBuddy、Qoder）、[gy212](https://github.com/gy212)（Kiro CLI、Qoder、Antigravity）。

---

## 许可证

本项目基于 **GNU 通用公共许可证第 3 版或更高版本**（`GPL-3.0-or-later`）发布，详见 [LICENSE](LICENSE)。

Copyright (C) 2026 jingyi0605
