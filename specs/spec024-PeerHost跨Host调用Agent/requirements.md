# 需求文档 - PeerHost 跨 Host 调用 Agent

状态：Draft

## 简介

在当前的 `spec006` PeerHost 多机聚合模型中，工作区与 Agent 强制绑定在同一台 Host 上：一旦用户打开 PeerHost 上的远端工作区，就只能使用该 PeerHost 上已安装的 Agent 与模型；同样，本机工作区也无法直接借用另一台 PeerHost 上已配置好订阅或高算力环境的 Agent。

实际开发场景中，计算/文件环境与 Agent/订阅环境经常分离：

- **典型场景 1（远端工作区 + 本机 Agent）**：用户在主力笔记本（本机）上安装并登录了 Claude Code、Codex、Antigravity 或本机 DSH 模型订阅，需要开发位于公司 Linux 开发机或 Windows 测试机（PeerHost）上的项目；用户希望直接用本机 Agent 阅读、修改远端代码并运行测试，同时右侧文件树、Git、终端和调试面板依然操作远端开发机。
- **典型场景 2（本机工作区 + 远端 Agent）**：用户希望在本机项目中使用另一台已登录特定 CLI Agent 或特定网络出口的 PeerHost 来处理对话，文件、终端和调试仍留在本机。
- **典型场景 3（PeerHost A 工作区 + PeerHost B Agent）**：在同一套本机 DSH 聚合界面里，将 PeerHost B 的 Agent 调度到 PeerHost A 的工作区上执行任务。

本 Spec 为 `peerHost` 能力增加 **N-to-M 跨 Host 调用 Agent**，使「工作区与工具面（文件/Git/终端/调试）」与「Agent 执行面（模型/CLI 适配器/会话推理）」可以自由组合，同时保持对既有同 Host 会话的完全兼容与严格的安全边界。

## 术语表

- **System**：`dsh-codingns` 插件（包含本机 Hub Host、PeerHost、Client 界面、原生工具注册层及 `cli-bridge` 外部 CLI 桥接层）。
- **Hub Host（本机聚合 Host）**：当前浏览器/Desktop 连接的本地 DSH Host，唯一持有各 PeerHost 的配置与加密凭据，负责多 Host 聚合、跨 Host 绑定表维护与工具调用中转。
- **Workspace Host（工作区宿主机，$W$）**：目标代码仓库所在、负责文件、Git、终端与调试执行的 Host（可以是 `'local'` 或任意已就绪 `peerHostId`）。
- **Agent Host（Agent 执行宿主机，$A$）**：实际运行原生 DSH Agent 或外部 CLI 适配器并保存该会话对话记录与 Provider 绑定状态的 Host（可以是 `'local'` 或任意已就绪 `peerHostId`）。
- **Cross-Host Session（跨 Host 会话）**：满足 $A \neq W$ 的会话；会话实体托管在 Agent Host $A$ 上，但逻辑上归属于 Workspace Host $W$ 的某个工作区，并绑定到对应的 `CrossHostSessionBinding`。
- **CrossHostSessionBinding（跨 Host 绑定记录）**：由 Hub Host 持久化维护的映射关系，记录 `(agentHostId, agentSessionId)` 与 `(workspaceHostId, workspaceId, workspacePath, workspaceAnchorSessionId)` 的对应关系。
- **Workspace Anchor Session（工作区锚点会话）**：Workspace Host $W$ 上为每个参与跨 Host 的工作区按需维护的单个已归档/隐藏 DSH 会话，用于承载 DSH 原生文件（`workspaceFiles/*`）与终端（`codingnsTerminal/*`、`terminal/*`）所需的 Session 级网关 lookup，不在侧栏中暴露给用户。
- **PeerHost Remote Tool Bridge（远端工作区工具桥接）**：注入到 Agent Host $A$ 上原生 DSH Agent 与外部 CLI Agent 的受控工具集（`peer_workspace_*`），使运行在 $A$ 上的 Agent 能够安全地操作 $W$ 上的工作区文件、搜索代码、查看 Git 状态并执行工作区命令。
- **Reverse Tool Relay（反向工具中转通道）**：当 $A$ 为远端 PeerHost 时，由 Hub Host 主动向 $A$ 发起出向长流拉取待执行的 `peer_workspace_*` 调用，经 Hub Host 校验并路由到 $W$ 执行后回传结果的零反向端口中转机制。

## 范围说明

### In Scope

- Hub Host 上的跨 Host 会话绑定存储与生命周期管理（创建、查询、改名/归档同步、删除清理、启动恢复）。
- 完整的 **N-to-M** 跨 Host 组合支持：`PeerHost -> Local`、`Local -> PeerHost`、`PeerHost A -> PeerHost B`。
- Client 与 Host 侧的**双平面路由分离**：
  - **Agent Plane**：对话流、提示词、模型目录、CLI 适配器目录与配置、审批/提问、反馈、子代理、会话导出与附件上传路由至 Agent Host $A$；
  - **Workspace Plane**：文件树/文件内容/二进制预览/文件管理增强、Git 面板、内置终端/增强终端、调试面板（Spec003）、文件引用与路径打开路由至 Workspace Host $W$。
- Workspace Host 侧的受控工作区执行引擎（`peerHost/workspaceTool`）与工作区锚点会话管理（`peerHost/ensureWorkspaceAnchor`）。
- Agent Host 侧的隔离 `cwd` 机制、原生 DSH Agent 工具注册与本地文件/Shell 工具过滤（通过 `session-prompt-adapter`），以及外部 CLI Agent（复用 `cli-bridge` 的全部支持适配器：`claude-code`、`codex`、`gemini`、`opencode`、`pi`、`command-code`、`antigravity`、`grok`、`codebuddy`、`qoder`、`mcode`、`kiro-cli`、`kimi`、`zcode`）的 `peer_workspace_*` 桥接注入与系统提示词引导（独立于 `subagentBridge` 开关）。
- Hub 居中转发的 Reverse Tool Relay（支持 $A$ 为远端 PeerHost 时调用 $W$ 的工具，无需 $A$ 与 $W$ 直连或共享凭据）。
- 侧栏投影与输入框 UI：在目标工作区下展示跨 Host 会话及其 Agent Host 标识；空白会话发送首条消息前可切换 Agent 执行 Host 并即时切换为该 Host 的 Agent/模型目录，首条消息发送后锁定 Agent Host。
- PeerHost 握手能力协商（`peer-host.cross-host-agent`）与旧版 PeerHost / 断线场景下的清晰降级诊断。

### Out of Scope

- 不把远端工作区代码全量同步/镜像到 Agent Host 本地磁盘，也不依赖 SSHFS / FUSE 内核文件系统挂载。
- 不支持在已发送过消息的存量会话中途切换 Agent Host（会话一旦产生首轮对话即锁定 Agent Host，如需更换需新建或 Fork 新跨 Host 会话）。
- 不支持 `doubao` 外部适配器的远端工作区工具注入（豆包消费级 App 底层协议不支持 MCP/工具扩展注入，沿用 `spec022` 边界）。
- 不允许 PeerHost 之间直接交换登录凭据、Refresh Token 或由 PeerHost 主动向 Hub Host 发起入站连接。
- 不要求修改 DSH 上游内核源码，不破坏现有单 Host 与同 Host PeerHost 会话的既有行为，不在未获用户逐项授权的情况下操作 Desktop Profile 或重启 Desktop 进程。

## 需求

### 需求 1：N-to-M 跨 Host 会话创建、绑定持久化与侧栏投影

**用户故事：** 作为多机开发者，我希望在任意工作区（本机或 PeerHost）中创建由另一台 Host（本机或另一台 PeerHost）的 Agent 执行的会话，并在侧栏中把它归类到工作区所在位置且清晰标识执行 Host，以便自然地按项目组织会话而不迷失在多台机器之间。

#### 验收标准

1. WHEN 用户在工作区 $W$（本机或已就绪 PeerHost）新建空白会话，并在发送首条消息前将 Agent 执行 Host 切换为另一台已就绪 Host $A$（$A \neq W$）THEN System SHALL 在 Agent Host $A$ 上创建托管于独立空白隔离目录的会话，在 Hub Host 持久化 `CrossHostSessionBinding` 记录（包含 `agentHostId`、`agentSessionId`、`workspaceHostId`、`workspaceId`、`workspacePath` 与 `workspaceAnchorSessionId`），并使当前界面无缝切换到该跨 Host 会话。
2. WHEN Hub Host 执行聚合刷新或页面重载恢复 THEN System SHALL 将该跨 Host 会话投影到 Workspace Host $W$ 对应工作区的侧栏会话列表中，同时隐藏 Agent Host $A$ 上用于承载跨 Host 会话的内部隔离工作区及 Workspace Host $W$ 上的内部锚点会话。
3. WHEN 跨 Host 会话呈现在侧栏与会话头部/输入框区域 THEN System SHALL 展示清晰的 Agent Host 标识标签（例如「本机」或对应 PeerHost 名称及配色），以便用户一眼区分当前会话由哪台 Host 的 Agent 驱动。
4. WHEN 跨 Host 会话尚未发送首条消息 THEN System SHALL 允许用户在各就绪 Host 之间重新切换 Agent Host（并释放/清理未使用的临时空白会话）；WHEN 首条消息提交后 THEN System SHALL 锁定该会话的 Agent Host，禁止中途切换。
5. WHEN 用户对跨 Host 会话执行重命名、归档、取消归档或永久删除 THEN System SHALL 同步更新 Agent Host $A$ 的会话状态及 Hub Host 的绑定记录，且永久删除时同步清理隔离 `cwd` 与中转通道状态。

### 需求 2：双平面路由（Agent 走 Agent Host，文件/Git/终端/调试走 Workspace Host）

**用户故事：** 作为多机开发者，我希望在使用跨 Host Agent 处理远程工作区时，右侧的文件树、文件编辑器、Git 面板、内置终端和调试面板仍然直接操作工作区所在 Host，以便我能一边让本地（或指定）Agent 编码，一边在目标机器上查看文件、运行终端与调试服务。

#### 验收标准

1. WHEN 用户打开一个跨 Host 会话（$A \neq W$）THEN System SHALL 将全部 Agent 面请求（`session/follow`、`session/page`、`session/prompt`、`session/cancel`、`session/selectModel`、`session/modelCatalog`、`models/catalog`、`cli/*`、`userQuestions/*`、`$events`、`$events/result`、`subagents/*`、`commands/*`、`skills/list`、会话导出与附件上传）路由至 Agent Host $A$。
2. WHEN 用户在跨 Host 会话中打开右侧文件面板、点击对话中的文件链接、使用文件管理增强（读/写/新建/重命名/删除/下载）或触发 `@` 文件引用 THEN System SHALL 将 `workspaceFiles/*`、`fileManagement/*`、`fileReferences/list`、`officeToPdf/*`、`desktopFiles/*` 与 `session/*WorkspacePath` 路由至 Workspace Host $W$，并将路径与作用域 ID 正确映射为 $W$ 上的真实工作区路径与 `workspaceAnchorSessionId`。
3. WHEN 用户在跨 Host 会话中打开右侧 Git 面板或触发 Git 操作 THEN System SHALL 将全部 `git/*` 请求路由至 Workspace Host $W$ 对应的真实 `workspaceId`，并将返回结果中的工作区标识投影回界面可识别的虚拟/真实 ID。
4. WHEN 用户在跨 Host 会话中打开右侧终端（内置终端或 CodingNS 增强终端）THEN System SHALL 将 `terminal/*`、`codingnsTerminal/*` 与 `terminal/status` 路由至 Workspace Host $W$，通过 `workspaceAnchorSessionId` 在 $W$ 的目标工作区根目录启动并复用 PTY。
5. WHEN 用户在跨 Host 会话中打开调试面板（Spec003）并执行配置读写、启动/停止、端口检测或调试代理 THEN System SHALL 将全部 `debug/*` 请求路由至 Workspace Host $W$，并在 $W$ 上管理运行实例。
6. WHEN 用户切换到任意普通同 Host 会话（本机工作区 + 本机 Agent，或 PeerHost 工作区 + 同 PeerHost Agent）THEN System SHALL 保持既有路由路径与行为完全不变。

### 需求 3：PeerHost 远端工作区工具执行引擎（Workspace Host 侧）

**用户故事：** 作为系统维护者，我希望 Workspace Host 提供一套边界清晰、路径严格受限的工作区工具执行端点，以便任意被授权的 Agent Host 能够安全地对指定工作区执行文件读写编辑、内容搜索、Git 查询和命令运行，而无法越界访问宿主机其他目录。

#### 验收标准

1. WHEN Hub Host 通过受控白名单路由调用 Workspace Host $W$ 的 `peerHost/workspaceTool`（若 $W$ 为本机则直接进程内调用）THEN System SHALL 先依据 $W$ 上权威的 `workspaceRegistry` / `resolveManagedWorkspaceRoot` 解析 `workspaceId` 对应的真实根目录，拒绝未登记或已删除的工作区。
2. WHEN 工具请求包含文件路径或子目录参数 THEN System SHALL 执行规范化路径解析与符号链接逃逸校验（`realpath` 边界检查），拒绝任何试图逃逸出工作区根目录的绝对路径、`..` 路径或指向工作区外部的符号链接，并返回结构化错误码 `PEER_HOST_PATH_OUT_OF_BOUNDS`。
3. WHEN 调用 `peer_workspace_info`、`peer_workspace_list`、`peer_workspace_read`、`peer_workspace_write`、`peer_workspace_edit`、`peer_workspace_search`、`peer_workspace_git` 或 `peer_workspace_exec` THEN System SHALL 在 $W$ 的工作区根目录内完成操作并返回结构化 JSON 结果，其中文件读取、搜索结果和命令输出均施加明确字节/行数上限与可取消超时控制（支持 `AbortSignal`）。
4. WHEN `peer_workspace_exec` 在 $W$ 上执行命令且请求被中止（用户点击停止或超时）THEN System SHALL 终止对应子进程树并返回明确的中止/超时状态，不得留下孤立后台进程。
5. WHEN 调用 `peerHost/ensureWorkspaceAnchor` THEN System SHALL 幂等地返回目标工作区在 $W$ 上的有效锚点会话 ID；若锚点会话缺失或失效则自动创建并归档一个新锚点会话，且该锚点会话不得出现在用户可见的侧栏工作区会话列表中。

### 需求 4：跨 Agent 统一远端工作区工具桥接（原生 DSH Agent + 外部 CLI Agent）

**用户故事：** 作为开发者，我希望无论选择 Agent Host 上的原生 DSH Agent，还是 Claude Code、Codex、Gemini、Opencode、Pi、Command Code、Antigravity 等外部 CLI Agent，它们都能自动获得目标工作区的 `peer_workspace_*` 工具并准确操作远端代码，而不误改 Agent Host 本地文件。

#### 验收标准

1. WHEN Agent Host $A$ 上运行原生 DSH Agent 处理跨 Host 会话 THEN System SHALL 仅对该跨 Host 会话注册并暴露 `peer_workspace_*` 原生工具，同时通过 `session-prompt-adapter` 注入目标工作区上下文（Host 名称、操作系统平台、工作区根路径、强制使用 `peer_workspace_*` 的指令）并从该会话的 `assembly.tools` 中过滤掉 DSH 本地文件系统与本地 Shell 工具，确保普通同 Host 会话不受任何影响。
2. WHEN Agent Host $A$ 上运行支持桥接的外部 CLI Agent（`claude-code`、`codex`、`gemini`、`opencode`、`pi`、`command-code`、`antigravity`、`grok`、`codebuddy`、`qoder`、`mcode`、`kiro-cli`、`kimi`、`zcode`）处理跨 Host 会话 THEN System SHALL 独立于 `subagentBridge` 开关通过 `cli-bridge`（MCP stdio / Pi Extension / Command Code Mod）注入 `peer_workspace_*` 工具集与远端工作区系统提示词。
3. WHEN 外部 CLI Agent 运行跨 Host 会话 THEN System SHALL 将其本地 `cwd` 固定为该绑定专属的隔离空目录（`<stateDir>/cross-host-cwd/<bindingId>`）；对支持禁用内建工具的适配器（如 `claude-code`）同时通过启动参数屏蔽内建本地文件/Bash 工具（`--disallowedTools`），防止误操作 Agent Host 本地文件系统。
4. WHEN 跨 Host 会话在 Agent Host $A$ 上使用不受支持桥接的适配器（如 `doubao`）THEN System SHALL 在 UI 适配器选择器中明确标注不支持跨 Host 工具桥接或阻止选择并给出可解释提示，不得静默落到本地目录执行。
5. WHEN 同一个 Agent Host $A$ 同时运行普通同 Host 会话与跨 Host 会话 THEN System SHALL 严格按 `sessionId` 隔离工具暴露与提示词注入，普通同 Host 会话不会看到 `peer_workspace_*` 工具，也不会被屏蔽本地工具。

### 需求 5：Hub 居中转发的 Reverse Tool Relay（支持 $A$ 为远端 PeerHost）

**用户故事：** 作为拥有多台内网/NAT 机器的开发者，我希望当本机工作区调用 PeerHost 的 Agent，或 PeerHost A 的工作区调用 PeerHost B 的 Agent 时，两台 PeerHost 之间不需要配置直连网络或共享账号密码，所有远端工具调用都由本机 Hub Host 安全中转。

#### 验收标准

1. WHEN Agent Host $A$ 为本机（`'local'`）且 Workspace Host $W$ 为 PeerHost THEN System SHALL 由本机 Hub 直接通过现有 `PeerHostHttpProxyService` 调用 $W$ 的 `peerHost/workspaceTool`，无需建立反向中转通道。
2. WHEN Agent Host $A$ 为远端 PeerHost（无论 $W$ 是本机还是另一台 PeerHost $P_1$）THEN System SHALL 在注册跨 Host 会话并处于活跃回合或打开会话期间，由 Hub Host 主动向 $A$ 发起出向拉取通道（`peerHost/toolRelayPull`）监听该绑定产生的工具调用请求。
3. WHEN $A$ 上的 Agent 触发一次 `peer_workspace_*` 工具调用 THEN $A$ SHALL 将脱敏且带 `bindingId`、`callId`、`toolName`、`args` 的调用入队到受会话绑定的内存 Relay Broker；Hub Host 拉取后校验 `bindingId` 与已登记的 `CrossHostSessionBinding` 严格一致，再在本地执行（$W = \text{local}$）或经 `httpProxy` 转发至 $P_1$ 执行（$W = P_1$），并通过 `peerHost/toolRelayReply` 将结果回传给 $A$。
4. WHEN Hub Host 与 $A$ 之间断线、通道未就绪或工具调用超时 THEN $A$ 上的工具调用 SHALL 在有界时间内返回结构化错误（`PEER_HOST_TOOL_BRIDGE_UNAVAILABLE` / `PEER_HOST_TOOL_TIMEOUT`），明确告知模型与用户原因，不得永久阻塞 Agent 回合。
5. WHEN 执行任意 N-to-M 跨 Host 调用 THEN PeerHost $A$ SHALL 永远无法获取本机或其他 PeerHost 的访问凭据、完整 URL 或未绑定工作区的访问权限。

### 需求 6：兼容性协商、断线恢复与可诊断性

**用户故事：** 作为插件使用者，我希望当远端 PeerHost 尚未升级到支持跨 Host 的版本，或者某一台 Host 暂时断线时，系统能明确告诉我原因并在恢复连接后自动可用，而不是出现空白页面或把请求错误发到本地。

#### 验收标准

1. WHEN Hub Host 与 PeerHost 完成握手 THEN System SHALL 在握手 `capabilities` 列表中识别 `'peer-host.cross-host-agent'`；对不包含该能力的旧版 PeerHost，将其标注为不支持跨 Host 能力，在 UI 选择器中禁用跨 Host 选项并展示明确升级提示。
2. WHEN 跨 Host 会话的 Workspace Host $W$ 暂时离线但 Agent Host $A$ 在线 THEN System SHALL 仍允许查看会话历史，但右侧工作区工具面板及 Agent 发起的 `peer_workspace_*` 调用必须返回明确的远端不可达错误（`PEER_HOST_UNREACHABLE`），严禁静默回落到本地文件系统或本地终端。
3. WHEN 跨 Host 会话的 Agent Host $A$ 暂时离线但 Workspace Host $W$ 在线 THEN System SHALL 在打开该会话时显示 Agent Host 离线诊断，同时右侧属于 $W$ 的文件/Git/终端/调试面板仍可独立工作，且 $A$ 恢复在线后可继续对话。
4. WHEN 任何跨 Host 路由或工具桥接发生错误 THEN System SHALL 只在诊断信息中输出 `bindingId`、Host ID、稳定错误码与耗时，不得向日志或 Client 泄露 Token、账号密码、完整文件内容或敏感环境变量。

## 非功能需求

### 非功能需求 1：性能与延迟

1. WHEN 跨 Host 路由进行单次文本文件读取（$\le 256\text{KB}$）或目录列举（局域网场景）THEN System SHALL 在 500ms 内完成端到端工具往返（不含远端磁盘慢 IO）。
2. WHEN Agent Host $A$ 为远端 PeerHost 并通过 Reverse Tool Relay 并发触发多个只读工具调用（如同时读多个文件或搜索）THEN System SHALL 支持同一绑定下多 `callId` 并发在途与乱序回传，避免串行队头阻塞。
3. WHEN 无活跃跨 Host 会话绑定到某 PeerHost $A$ THEN System SHALL 不向 $A$ 维持空闲的 Reverse Tool Relay 长流连接，避免额外后台网络与资源开销。

### 非功能需求 2：可靠性与安全边界

1. WHEN 发生浏览器刷新或本机 Hub Host 重启 THEN System SHALL 从持久化文件恢复 `CrossHostSessionBinding` 与工作区锚点索引，跨 Host 会话仍归属于正确的工作区并恢复双平面路由。
2. WHEN 任意未授权请求或伪造的 `bindingId` / 越界路径尝试访问 `peerHost/workspaceTool` 或 `peerHost/toolRelay*` THEN System SHALL 严格校验 PeerHost Bearer 鉴权与作用域一致性并拒绝请求。
3. WHEN `peerHost` 模块关闭或某 PeerHost 被禁用/移除 THEN System SHALL 立即关闭相关 Reverse Tool Relay 通道，取消在途远端工具调用并释放全部定时器与子进程句柄。

### 非功能需求 3：可维护性与架构约束

1. WHEN 扩展新工具或新适配器的跨 Host 桥接 THEN System SHALL 复用统一的 `PeerWorkspaceToolSchema`、`PeerWorkspaceToolExecutor` 与 `cli-bridge` 注入边界，禁止在各 CLI Driver 中散落 PeerHost HTTP 代理逻辑或版本 `if` 分支。
2. WHEN 变更白名单路由或能力声明 THEN System SHALL 同步更新 `src/shared/peer-host-http-routes.ts`、`src/host/rpc.ts` 与 `src/dsh-capabilities/`（如涉及新 DSH 能力），并通过 `pnpm run typecheck`、`pnpm run version:check`、`pnpm run capability:check` 与 `pnpm test`。

## 成功定义

- 在局域网双机/多机场景下，三类跨 Host 组合（`PeerHost 工作区 + 本机 Agent`、`本机工作区 + PeerHost Agent`、`PeerHost A 工作区 + PeerHost B Agent`）均可完成端到端闭环：新建跨 Host 会话 -> Agent 读写编辑工作区代码并执行测试命令 -> 右侧文件树/Git/终端/调试均作用于工作区所在 Host。
- 原生 DSH Agent 与 `cli-bridge` 覆盖的外部 CLI 适配器均能正确调用 `peer_workspace_*` 工具且不污染 Agent Host 本地仓库；普通同 Host 会话回归零破坏。
- 核心契约、双平面路由、路径逃逸防护、工作区锚点会话、Reverse Tool Relay、原生与 CLI 桥接注入以及 UI 选择器均有自动化单元测试覆盖，全部检查命令通过。
