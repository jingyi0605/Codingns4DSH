<div align="center">

# CodingNS for DeepSeek Harness

**在 DSH 中使用 17 种编程 Agent、管理项目与多台 Host，并随时远程访问工作台。**

[![npm version](https://img.shields.io/npm/v/%40jingyi0605%2Fcodingns4dsh?logo=npm)](https://www.npmjs.com/package/@jingyi0605/codingns4dsh)
[![DSH compatibility](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--alpha.2-4D6BFE)](https://github.com/deepseek-ai/deepseek-harness)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.9-3C873A?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](https://www.gnu.org/licenses/gpl-3.0.html)

**简体中文** · [English](README.en.md)

**预发布版 `@jingyi0605/codingns4dsh@0.3.0-beta.3`** · DSH 最低版本 **`0.2.2-alpha.2`**（临时 Stage0 已验证 `0.2.2-rc.5` 和 `0.3.0-rc.1`；更新版本仅告警）· Node **`>= 24.9`** · macOS / Linux / Windows

本次验证使用 macOS 上两个隔离的 Stage0 Profile。`0.3.0-rc.1` 的 npm CLI 需用同一上游 tag 的 Cordis 组件才能启动；正式 Stage0 未切换。范围与限制见 [临时 Stage0 验收记录](docs/开发记录/20261122-DSH-0.2.3临时Stage0验收.md)。

**[GitHub](https://github.com/jingyi0605/Codingns4DSH)** · **[npm](https://www.npmjs.com/package/@jingyi0605/codingns4dsh)** · **QQ 群 1092985965** · **[微信群 / QQ 群二维码](#交流群)**

<p>
  <a href="#界面预览">界面预览</a> ·
  <a href="#这是什么">这是什么</a> ·
  <a href="#支持的外部-agent">外部 Agent</a> ·
  <a href="#功能介绍">功能介绍</a> ·
  <a href="#安装">安装</a> ·
  <a href="#首次使用">首次使用</a> ·
  <a href="#故障排查">故障排查</a> ·
  <a href="#交流群">交流群</a> ·
  <a href="#开发">开发</a> ·
  <a href="#鸣谢">鸣谢</a> ·
  <a href="#许可证">许可证</a>
</p>

</div>

## 界面预览

<div align="center">
  <img width="100%" src="assets/screenshots/workspace-overview.jpg" alt="工作台与右侧 Git 面板">
</div>

CodingNS 工作台把会话、Agent 选择器与右侧 Git 面板放在同一界面中。

---

## 这是什么

**Codingns4DSH** 是 [DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 的扩展插件，把多种编程 Agent、项目工具、多台 Host 和云电脑整合到同一个工作台。所有模块都可以在 **设置 → Codingns4DSH** 中管理。

| 模块 | 能做到什么 | 默认 |
| --- | --- | :---: |
| **外部 Agent 集成** | 在 DSH 内使用 17 种编程 Agent，切换模型、查看执行过程，并把任务委派给其他 Agent | 开 |
| **自定义 Agent 角色** | 给 Agent 设定名称、头像和长期指令，在对话、委派与团队中按角色使用 | 开 |
| **凭据管理** | 在 Host 上保存用户名、密码和 API Key，按需交给外部 Agent 使用，不进入对话 | 开 |
| **工作区会话增强** | 识别会话所属 Agent，管理归档会话，优化自动标题，查看订阅与用量，永久删除会话（需单独开启） | 关 |
| **会话翻译** | 为选定的外部 Agent 翻译请求、思考与回复 | 关 |
| **移动端访问增强** | 手机布局、侧栏手势、添加到主屏幕与通知 | 开 |
| **终端强化** | 使用持久终端，自定义终端外观 | 关 |
| **局域网访问 DSH** | 让同一网络的其他设备访问工作台 | 入口常驻 |
| **登录保护** | 为局域网和中转访问设置登录验证 | 关 |
| **中转访问服务** | 从互联网访问自己的 DSH，连接端到端加密 | 关 |
| **工作区调试** | 保存项目启动配置，管理进程、检查端口和访问服务 | 开 |
| **Git 仓库管理** | 查看改动、暂存、提交、切换分支与浏览历史 | 开 |
| **文件管理增强** | 创建、编辑、重命名、移动、复制和删除文件 | 关 |
| **工作区 MCP 与 Webhook** | 让本机 Agent 提交会话消息、管理排队顺序、查看工作区文件与 Git，并接收会话通知。参见 [接入说明](SKILL.md)和[变更记录](docs/开发记录/20261119-工作区MCP与OutcomeGo接入变更.md) | 关 |
| **PeerHost 聚合工作台** | 在当前工作台使用其他 DSH Host 的工作区与会话，并让任意一台 Host 的 Agent 处理另一台 Host 的工作区 | 关 |
| **云电脑** | 给 Agent 一台带桌面、浏览器和终端的隔离电脑，你可以随时旁观或接管 | 关 |
| **Magpie 管理** | 在侧栏查看 Magpie 网关的用量、请求、提供商与路由 | 关 |

Agent、终端和项目文件在运行 DSH 的电脑（Host）上处理；浏览器提供统一操作界面，远程访问按需开启。

> **全局智能助理已独立成单独插件**（包名 `@jingyi0605/dsh-global-assistant`），不再随本插件提供。升级后设置中不再有对应模块。

---

## 支持的外部 Agent

安装并登录对应 Agent 后，Codingns4DSH 会自动检测并接入；内置 **DeepSeek Harness** Agent 仍可使用。你可以在同一界面选择模型、查看流式回复，并使用各 Agent 提供的会话续接、工具调用和思考强度设置。

在 **设置 → Codingns4DSH → 外部 Agent 集成 → 代理列表** 中，可以切换本机 Host 和已登记的 PeerHost，查看安装状态、版本、命令路径与模型详情，并重新检测单个或全部 Agent。远端查询需要开启 PeerHost 模块并连接局域网 Host；远端启用状态只读，启用设置在所属 Host 管理。未安装的 Agent 可以直接在列表里安装或更新。

<div align="center">
  <img width="70%" src="assets/screenshots/agent-list.jpg" alt="外部 Agent 列表：安装状态、版本、检查更新与启用开关">
</div>

下表列出部分主要能力，具体支持取决于 Agent 及其版本。Skill 指可复用的技能，插话指在执行过程中追加消息。

| Agent | 主要能力 | 备注 |
| --- | --- | --- |
| **Command Code** | Skill、权限确认、提问、用量 | 沿用 DSH 权限设置，支持原生问题面板 |
| **Claude Code** | Skill、权限确认、提问、用量 | 支持原生技能目录与技能调用 |
| **Kimi CLI** | 权限确认、提问、插话、用量 | — |
| **Gemini CLI** | 权限确认、提问、用量 | 支持原生权限确认与表单提问 |
| **Pi Agent** | 插话、思考强度、用量 | 当前协议的 DSH 权限与提问回传尚未验证 |
| **Codex** | 权限确认、提问、插话、用量 | 提问由 DSH 原生问题面板承载。macOS 上优先使用 PATH 中的 Codex CLI，也可回退到桌面应用内置 CLI。 |
| **OpenCode** | Skill、权限确认、提问、用量 | 支持本地 CLI 或已有服务，以及原生技能调用 |
| **Grok Build** | Skill、权限确认、提问、用量 | 支持原生技能目录与结构化提问 |
| **MiniMax Code** | 权限确认、提问、用量 | 默认接入支持交互；显式思考档位的执行模式不支持交互回传。<br>上游贡献者：[chenjunyi000](https://github.com/chenjunyi000)<br>提交 PR [#6](https://github.com/jingyi0605/Codingns4DSH/pull/6)、[#7](https://github.com/jingyi0605/Codingns4DSH/pull/7) |
| **ZCode** | 模型选择、会话续接、原生工作流、子智能体进度、用量 | 支持 CLI 或桌面应用内置运行时。<br>上游贡献者：[chenjunyi000](https://github.com/chenjunyi000)<br>提交 PR [#6](https://github.com/jingyi0605/Codingns4DSH/pull/6)、[#7](https://github.com/jingyi0605/Codingns4DSH/pull/7) |
| **CodeBuddy** | 权限确认、提问、用量 | 自动识别国内／国际版。<br>CodexHost 上游贡献者：[mouzhi](https://github.com/mouzhi)<br>首次适配 [f30b000](https://github.com/BytePioneer-AI/codex-host/commit/f30b000f88950c40844b071eec2f6f385c6bcb49) |
| **WorkBuddy** | 权限确认、提问、思考强度 | 安装并登录 WorkBuddy 后，直接启动内置 CLI；无需打开桌面窗口或先发送消息。<br>CodexHost 上游贡献者：[BytePioneer-AI（ChongWen）](https://github.com/BytePioneer-AI)<br>首次适配 [6e9f365](https://github.com/BytePioneer-AI/codex-host/commit/6e9f365e2bf8ac61716f8250475530ae790f2d2f) |
| **Cursor CLI** | 权限确认、提问、思考强度 | CodexHost 上游贡献者：[mouzhi](https://github.com/mouzhi)<br>首次适配 [ad6ba8e](https://github.com/BytePioneer-AI/codex-host/commit/ad6ba8e04d294c473d2dcad99880496ff39c1f7e) |
| **Kiro CLI** | 权限确认、提问、思考强度 | CodexHost 上游贡献者：[gy212](https://github.com/gy212)<br>首次适配 [79675cd](https://github.com/BytePioneer-AI/codex-host/commit/79675cdbfdc042eb37a849c3eb1539e9efc40a0d) |
| **Qoder** | 权限确认、提问、思考强度 | CodexHost 上游贡献者：[gy212](https://github.com/gy212)、[BytePioneer-AI（ChongWen）](https://github.com/BytePioneer-AI)<br>PR #289 合并 [8926130](https://github.com/BytePioneer-AI/codex-host/commit/8926130af1426a467747b66d8d2dbf68f7764a7b) |
| **Qoder CN** | 权限确认、提问、思考强度 | CodexHost 上游贡献者：[gy212](https://github.com/gy212)、[BytePioneer-AI（ChongWen）](https://github.com/BytePioneer-AI)<br>PR #289 合并 [8926130](https://github.com/BytePioneer-AI/codex-host/commit/8926130af1426a467747b66d8d2dbf68f7764a7b) |
| **Antigravity** | 会话续接、工具调用、思考强度、原生工具审批 | agy 支持「默认」「自动接受编辑」「规划」和「完全访问」。新建普通 agy 会话自动沿用上次选择。完全访问会免确认执行命令和文件操作。<br>CodexHost 上游贡献者：[gy212](https://github.com/gy212)<br>首次适配 [ed4e785](https://github.com/BytePioneer-AI/codex-host/commit/ed4e785116642eafc08e4186e92e83f3816c7765) |

另有 **豆包 App**（实验性）：直接连接已安装并登录的豆包桌面应用，支持快速对话、专家思考、云端工作任务和续聊。目前只在 macOS 上完成实测，Windows 尚待验收；暂不支持附件上传和用量查询。

Agent 的安装与登录由各自工具完成。适配细节见[外部 Agent 文档](specs/spec007.1-外部Agent适配器扩展/README.md)。

Windows 上，插件会在查询 Antigravity 模型或执行对话时自动在后台运行官方 `agy update`，Host 运行期间同一安装最多每 15 分钟检查一次，避开原生后台更新器的终端闪窗问题。下载、校验和安装仍由 agy 完成；显式设置 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 时不自动更新。macOS/Linux 保留 agy 原生自动更新。

Antigravity 订阅额度仅通过隔离目录中的 `agy --log-file <tmp>/usage.log -p /usage --output-format json` 查询，不读取 OAuth 凭据或直调 Google 内部接口；账号名从该次隔离查询的临时日志中尽力读取并随临时目录清理，套餐档位在原生 Antigravity ACP 会话建立时从官方 `_meta.antigravity.tier` 被动记录。Host 在各会话和模型间共用一次查询结果，缓存 15 分钟；普通失败从 10 分钟、超时从 1 分钟起指数退避，最长 6 小时；403、条款、账号验证或登录拒绝会暂停查询 6 小时。设置变更和目录刷新保留这些状态，Host 重启后重新计时；切换 CLI 登录账号后，旧额度可能保留至缓存到期。

ZCode 模型菜单区分个人／团队 Coding Plan 与 Start Plan，同名模型保留各自来源；创建、恢复和逐轮切换会话时使用所选套餐。登录态或配置变化后目录会刷新，用量按当前来源查询。新版加密凭据支持环境密钥格式；系统密钥格式目前支持 Windows x64，依赖已安装 ZCode 自带的 keyring 模块。无法读取凭据时返回不可用，不会把密文当作 API Key。

---

## 功能介绍

### 外部 Agent 集成

选择 Agent 和模型即可开始编程，回复、工具调用、权限确认与提问直接显示在 DSH 对话中。模型与思考强度按 Agent 记忆。

- **委派**：在输入框输入 `#` 或 `/委派` 选择目标，用自然语言描述任务，当前 Agent 会拆分后交给其他已接入的 Agent。委派以带状态的任务卡片显示，同一会话可反复委派给同一个 Agent，重启后仍可接着用。
- **团队协作**：外部 Agent 可以作为 DSH 团队成员或团队 Lead 参与协作，由 DSH 负责成员、任务和权限。
- **后台任务与终端任务**：Claude Code 启动的后台任务结束后，会话会自动收到后续回复；Agent 正在运行的后台与终端任务会显示在环境卡片里，可实时查看输出并随时停止。
- **会话分叉**：Pi、Codex、Claude Code 和 Command Code 支持从某一轮分叉出新会话。

在 DSH `>=0.2.1-rc.5` 中，Codex 和 Claude Code 会话可在空闲时执行 `/compact`（不带参数），压缩对应 Agent 已建立的原生会话。Codex 等待原生压缩完成通知；Claude Code 恢复原会话执行原生命令，并区分实际压缩与“消息不足”等未压缩结果。命令不会新建对话、提交普通总结提示或替换 DSH 展示的历史。内置 DSH Agent 继续使用 DSH 自身的压缩机制；其他外部 Agent 尚未通过此入口接入原生压缩。

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/agent-picker.jpg" alt="工作区会话增强：Agent Logo、归档会话与工作区列表"></td>
      <td><img width="100%" src="assets/screenshots/model-picker.jpg" alt="Codex 的模型列表"></td>
    </tr>
  </table>
</div>

### ZCode 原生工作流与子智能体

在会话中要求 ZCode 创建原生工作流，随后通过标题旁的进度入口查看参与者、任务结果与只读时间线。父回合结束后的自动回复继续进入 DSH 正文与持久历史。面板支持按生命周期折叠和三／二／单列响应式布局。详见[使用说明与示例](docs/zcode-workflows.md)。

### 会话增强与订阅用量

通过 Agent 图标快速识别会话，访问归档记录，隐藏或恢复工作区。支持的 Agent 可查看订阅额度、重置时间、用量和费用，便于掌握使用情况。

环境卡片底部为每个订阅显示一个余量圆环，鼠标悬停立即弹出该订阅的额度、套餐、账号与余额；点开可查看完整详情。Claude Code 会显示订阅等级与各模型的周额度分组。

在设置中开启「永久删除会话」后，会话右键菜单会出现「删除会话」，只对本机会话生效。有子代理或仍在运行的会话会被拒绝，删除过程中断电或重启也会自动补完清理。

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/subscription-usage.jpg" alt="Codex 上游用量与费用统计"></td>
      <td><img width="100%" src="assets/screenshots/subscription-plan.jpg" alt="Codex 订阅额度与重置时间"></td>
    </tr>
  </table>
</div>

### 会话翻译

可在设置中启用会话翻译，为选定的外部 Agent 翻译用户请求、思考文本和正式回复。输入目标语言支持简体中文、英语、法语、德语和日语；输出默认中文，也可显示双语。工具调用、命令、路径、代码、JSON 与附件保持原样。

DSH 原生会话的翻译默认关闭，可在会话模型选择菜单中开启「翻译对话」。开启后，请求在发送前翻译，思考与回复在界面中显示译文；AI 原文保留在历史中，翻译详情可查看原文、译文及实际发送文本。


### 自定义 Agent 角色

给 Agent 建一个“角色”：设置名称、头像和长期指令，比如“代码审查员”“测试工程师”。角色可以在设置里创建和编辑，头像可用内置图、上传图片，或让 AI 生成。

- **对话中使用**：新建会话时选择角色，角色指令会随会话一起交给 Agent。
- **委派与团队**：在输入框用 `@角色` 把任务交给对应角色；DSH 团队里也可以按角色创建成员。
- **Agent 自己改角色要你点头**：Agent 可以查询角色，想修改时会弹出确认窗，并列出修改前后的差异，由你批准。

### 凭据管理

在 Host 上保存用户名、密码、API Key 等机密，供外部 Agent 运行命令时使用。机密值加密保存在 Host，不会回显到页面，也不会进入模型、对话记录或日志。

在输入框用 `/` 或 `+` 选择已保存的凭据，Host 会在这一轮开始前，把选中的字段作为环境变量交给 Agent 进程。设置菜单中有独立的「凭据管理」入口，可以添加、编辑和删除。

<div align="center">
  <img width="60%" src="assets/screenshots/credentials-add.jpg" alt="添加凭据：名称与用户名、令牌字段，值以掩码显示">
</div>

### 云电脑

给 Agent 一台自己的电脑：独立的 Docker 容器，自带桌面、浏览器、终端和文件管理器。Agent 可以在里面打开网页、运行命令、读写文件，不会碰到你本机的环境。

- **旁观与接管**：从左下角账户菜单打开「云电脑管理」，实时查看桌面；Agent 工作时画面只读，点「接管控制」即可自己动手，Agent 的写入会立即停止。同一时间只有一个操作者能写入，避免互相抢鼠标。
- **多台云电脑**：用地址、端口和配对码添加，可设默认机、编辑与删除；支持多个桌面会话和实时缩略图，手机上可使用画中画。
- **快照**：可创建、跳转和删除快照，回到之前的软件与文件状态。
- **适用 Agent**：原生 DSH Agent 和已接入桥接的外部 Agent 都能使用，不需要开启子代理。
- **部署与升级**：可在管理页一键在本机用 Docker 安装、升级或回滚，也可复制命令到远端服务器部署。镜像为 `ghcr.io/jingyi0605/codingns4dsh-cloud-computer`，自行构建见 [docker/cloud-computer](docker/cloud-computer/)。

<div align="center">
  <img width="90%" src="assets/screenshots/cloud-computer.jpg" alt="云电脑管理：Agent 正在云电脑浏览器中操作，用户可旁观或接管">
</div>

实现与验证见 [云电脑实现记录](docs/开发记录/20261211-云电脑容器与Agent操控实现记录.md)。

### Magpie 管理

如果你使用 Magpie 作为模型网关，可启用该模块，在 DSH 侧栏「插件」下方看到「Magpie 管理」页面：

- **总览与用量**：按今天、近 7 天、近 30 天查看 Token、请求数、费用、输出速度和首字耗时，并按 Agent、模型、会话汇总。
- **提供商与路由**：查看并开关提供商、调整账号参与路由的方式、编辑路由组的模型顺序与粘性策略；影响已有 Agent 的改动会先让你确认。
- **会话上下文**：走 Magpie 的会话，输入框旁的上下文面板会显示 Magpie 记录的分类占用与缓存情况；其他会话不受影响。

页面由 Host 自动启动一个仅本机可访问的 Magpie Web 服务，无需手动配置访问密钥。

<div align="center">
  <img width="90%" src="assets/screenshots/magpie-dashboard.jpg" alt="Magpie 管理：Token、缓存、请求总览与按 Agent、按模型统计">
</div>

### 终端与日志分享

安装插件后即可使用侧栏终端；启用 **终端强化** 并重启 DSH 后，可使用持久终端。终端按工作区共享，切换会话时保留终端状态。

可以把终端输出或选中的日志加入新会话或已有会话，直接请 Agent 分析问题。

### 工作区调试

为每个项目保存启动配置，一键启动或停止进程、查看端口状态，并通过 DSH 访问项目的 HTTP 服务。调试面板目前仅提供中文界面。

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/workspace-debug.jpg" alt="工作区调试面板：启动配置、端口状态与代理"></td>
      <td><img width="100%" src="assets/screenshots/workspace-debug-edit.jpg" alt="工作区调试面板：编辑启动配置"></td>
    </tr>
  </table>
</div>

### Git 仓库管理

在右侧栏完成仓库初始化、查看改动、暂存与取消暂存、提交、切换分支和浏览历史，无需离开当前会话。

### 文件管理增强

在文件侧栏创建、编辑、重命名、移动、复制或删除文件与目录，直接处理项目文件。

### PeerHost 多 Host 工作区

将局域网中的其他 DSH Host 加入当前工作台，统一访问远端工作区、会话、文件、Git 和终端。各 Host 保持独立，单个远端断开不会影响本地工作。当前不支持通过中转服务聚合 PeerHost。

**跨 Host 调用 Agent**：新建会话时，可在 Agent 下拉顶部的主机栏选择由哪台 Host 的 Agent 来处理。工作区在 Host A、Agent 在 Host B 也可以：对话、模型和登录状态用 B 的，文件、Git、终端和调试面板，以及 Agent 读写文件、搜索、执行命令，仍然作用在工作区所在的 A。本机或任意 PeerHost 的工作区，都可以搭配本机或任意 PeerHost 的 Agent；会话首条消息发出后，执行主机锁定为只读标签。要使用这项功能，两端都需要加载新版插件。实现见 [跨 Host 调用 Agent 实现记录](docs/开发记录/20261212-PeerHost跨Host调用Agent实现记录.md)。

已添加的远端工作区与会话列表会缓存在本机。断线后工作区置灰，仍可展开缓存列表；点击灰色行末的 `×` 可临时移除记录，重连后按添加状态恢复。断线期间每 5 秒复检，成功重连后恢复正常配色和最新列表。缓存不包含会话正文。实现与验证见 [PeerHost 断线工作区缓存与恢复记录](docs/开发记录/20261009-PeerHost断线工作区缓存与恢复记录.md)。

远端 Windows 会话中的文件链接支持 `/C:/.../文件.md:行号` 写法，打开时会转换文件路径并跳转对应行。实现与验证见 [PeerHost 消息文件链接路径修复记录](docs/开发记录/20261009-PeerHost消息文件链接路径修复记录.md)。

远端会话的消息反馈读取、保存、删除以及会话级反馈均由所属 Host 处理；聚合端与目标端需要加载包含修复的插件代码。实现与验证见 [PeerHost 会话反馈状态路由修复记录](docs/开发记录/20261009-PeerHost会话反馈状态路由修复记录.md)。

### 移动端访问

在手机上查看会话、发送消息和使用工作区工具，通过横滑手势开合侧栏。支持添加到主屏幕，并在受支持的浏览器中使用通知。

### 模块与设置

按需启用功能，在对应模块卡片中完成配置；需要重启的设置会明确提示。

启用开关统一靠右，相关设置图标位于开关左侧；子设置开关更小、更轻，明暗主题和窄屏布局沿用 DSH 风格。实现与验证见 [插件设置开关统一记录](docs/开发记录/20261009-插件设置开关右对齐与样式统一记录.md)。

「工作区会话增强」新增「优化DSH会话标题生成逻辑」，默认关闭。开启后，新自动标题优先概括完整主题，中文通常为 12～24 字，保留必要的技术名称和版本号。原生 API 标题路由保持不变；标题请求落到外部 Agent 的 CLI 虚拟提供方时，使用已配置的 DSH 默认原生模型。未配置原生模型或生成失败时使用文本兜底，Windows 路径开头的消息优先保留后面的任务描述，不会把盘符冒号当作断句。不会批量重命名历史会话。规则与测试见 [DSH 会话标题优化实现记录](docs/开发记录/20261009-DSH会话标题优化设置与生成逻辑实现记录.md)。

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/settings-overview.jpg" alt="设置 → Codingns4DSH 模块卡片"></td>
      <td><img width="100%" src="assets/screenshots/settings-modules.jpg" alt="全部模块开关"></td>
    </tr>
  </table>
</div>

### 登录保护

可为局域网和中转访问设置统一的本地账号，保护远程工作台；本机访问不受影响。

<div align="center">
  <img width="70%" src="assets/screenshots/login-protection.jpg" alt="本地账号登录页">
</div>

### 远程访问

| 方式 | 适用场景 | 使用方式 |
| --- | --- | --- |
| **局域网访问** | 同一网络的电脑、手机或平板 | 开启映射，复制访问地址 |
| **中转访问** | 外出时访问自己的工作台 | 登录中转账号，绑定 Host 后访问 |

中转服务无需公网 IP、端口映射或 VPN。可在 [Codingns4DSH 中转平台](https://channel.codingns.com:1443) 注册，并通过 [远程工作台](https://dsh.codingns.com) 连接已绑定的 Host。连接端到端加密，中转服务无法读取对话内容。

<div align="center">
  <table>
    <tr>
      <td><img width="100%" src="assets/screenshots/relay-service.jpg" alt="中转访问服务卡片"></td>
      <td><img width="100%" src="assets/screenshots/relay-h5-login.jpg" alt="H5 登录页选择 DSH Host"></td>
    </tr>
  </table>
</div>

<div align="center">
  <img width="70%" src="assets/screenshots/relay-status.jpg" alt="账户状态弹层：访问路径、延迟、CPU 与内存">
</div>

账户入口可查看登录状态、当前访问方式、连接延迟和 Host 负载。设置卡片会显示「本机接入」状态（在线 / 连接中断，正在自动恢复 / 未连接），断线后会按退避间隔自动重连，也可点「重新连接」立即重试。

---

## 安装

**环境要求**：DSH `>=0.2.2-alpha.2`（已验证 `0.3.0-rc.1`；更高版本会显示未验证警告，但不阻止安装或运行）、Node.js `>=24.9`，并安装 pnpm。macOS/Linux 的持久终端还需要 tmux。

### 使用内置 Web 配置

```bash
dsh plugin --profile web add @jingyi0605/codingns4dsh@0.3.0-beta.3
dsh web
```

### 可选：使用独立配置

需要独立环境时，从内置 Web 配置创建 Profile（运行配置）：

```bash
dsh codingns --from-default-profile web --dump-config
dsh plugin --profile codingns add @jingyi0605/codingns4dsh@0.3.0-beta.3
dsh codingns
```

已有 DSH 实例安装或升级插件后需重启。升级时将安装命令中的版本号替换为目标版本；卸载使用 `dsh plugin --profile web remove @jingyi0605/codingns4dsh`，独立配置请将 `web` 替换为配置名。

---

## 首次使用

1. 打开 **设置 → Codingns4DSH**，启用需要的模块。
2. 在运行 DSH 的电脑上安装并登录 Agent，在输入框选择 Agent 与模型开始对话。
3. 通过右侧栏使用终端、Git、文件与调试工具。
4. 需要让 Agent 使用账号密码时，在「凭据管理」保存后用 `/` 选择；需要隔离环境时，启用云电脑并添加一台。
5. 需要跨设备使用时，配置局域网或中转访问，并按需启用登录保护；有多台电脑时，用 PeerHost 把它们放进同一个工作台。

---

## 故障排查

- **安装失败**：确认 DSH、Node.js 和插件版本符合要求；独立配置需从 Web 模板创建。
- **检测不到 Agent**：确认 Agent 已安装、已登录，且启动 DSH 的环境能够找到它的命令。
- **终端未持久化**：启用终端强化后重启 DSH；macOS/Linux 需安装 tmux。
- **云电脑连不上**：确认容器已启动、`8790` 端口可访问，并核对配对码；本机 Docker 安装失败时先确认 Docker 已运行。
- **Magpie 管理页打不开**：确认已安装 Magpie，并已在设置中启用该模块。
- **远程连接失败**：局域网访问检查网络和防火墙；中转访问检查登录状态及 Host 绑定。

反馈问题时，请附上 DSH 与插件版本、操作系统和完整错误：[GitHub Issues](https://github.com/jingyi0605/Codingns4DSH/issues) 或 [交流群](#交流群)。

---

## 交流群

微信群与 QQ 群用于提问、反馈和版本更新通知，扫码即可加入。

<div align="center">
  <table>
    <tr>
      <td align="center" width="50%">
        <img width="300" src="assets/screenshots/wechat-group.png" alt="微信群二维码：DSH-插件交流群"><br>
        <b>微信群</b>：DSH-插件交流群
      </td>
      <td align="center" width="50%">
        <img width="300" src="assets/screenshots/qq-group.png" alt="QQ 群二维码：1092985965"><br>
        <b>QQ 群</b>：1092985965
      </td>
    </tr>
  </table>
</div>

微信群二维码由微信动态生成，**7 天内有效**（本图截取自 2026-11-06，标注「11 月 13 日前」有效），过期后重新进入群分享页会得到新码，也可在 [GitHub Issues](https://github.com/jingyi0605/Codingns4DSH/issues) 留言索取；QQ 群二维码与群号长期有效。

---

## 开发

源码开发使用独立 Stage0 环境，遵循[项目开发规则](AGENTS.md)。构建、测试与类型检查命令：

```bash
pnpm install
pnpm build
pnpm test
pnpm typecheck
```

源码链接与调试仅用于 Stage0；Desktop 使用已发布版本，不安装源码链接或本地开发包。开发环境说明见 [Stage0 开发记录](docs/开发记录/20261007-Stage0自动编译与热重载接入记录.md)。

功能设计与实现细节见 [Spec 文档](specs/)、[开发记录](docs/开发记录/)和[开发规范](docs/开发规范/)；[截图清单](assets/screenshots/README.md)也可单独查阅。

近期功能对应的 Spec：

- [Spec022 云电脑容器与 Agent 操控](specs/spec022-云电脑容器与Agent操控/README.md)
- [Spec023 自定义 Agent 角色与委派集成](specs/spec023-自定义Agent角色与委派集成/README.md)
- [Spec024 PeerHost 跨 Host 调用 Agent](specs/spec024-PeerHost跨Host调用Agent/README.md)
- [Spec020 凭据管理与 Agent 环境变量](specs/spec020-凭据管理与Agent环境变量/README.md)
- [Spec018.1 Magpie 模型管理与用量面板](specs/spec018.1-Magpie模型管理与用量面板/README.md)
- [Spec007.4 外部 Agent 团队协作与管理](specs/spec007.4-外部Agent团队协作与管理/README.md)：外部 Agent 作为 DSH 团队成员或 Lead 参与协作，要求 DSH `0.2.1-alpha.2` 及以上。
- [Spec019 全局智能助理独立化](specs/spec019-全局智能助理独立化与性能治理/README.md)：助理已从本插件移出，最终验收仍在进行。

---

## 鸣谢

感谢 **[CodexHost](https://github.com/BytePioneer-AI/codex-host)** 的作者与社区，为多 Agent 集成提供灵感与实现参考。Codingns4DSH 是独立项目，与 CodexHost 无隶属关系。

感谢适配器贡献者及上游贡献者：

- [chenjunyi000](https://github.com/chenjunyi000)：MiniMax Code、ZCode（[#6](https://github.com/jingyi0605/Codingns4DSH/pull/6)、[#7](https://github.com/jingyi0605/Codingns4DSH/pull/7)）。
- [mouzhi](https://github.com/mouzhi)：CodeBuddy、Cursor CLI。
- [BytePioneer-AI（ChongWen）](https://github.com/BytePioneer-AI)：WorkBuddy、Qoder。
- [gy212](https://github.com/gy212)：Kiro CLI、Qoder、Antigravity。

---

## 许可证

本项目以 **GNU 通用公共许可证第 3 版或更高版本**（`GPL-3.0-or-later`）发布，完整条款见 [LICENSE](LICENSE)。

Copyright (C) 2026 jingyi0605
