# 设计文档 - PeerHost 跨 Host 调用 Agent

状态：Draft

## 1. 概述

### 1.1 目标

- 将现有 `spec006` 中耦合在一起的「单 Host 会话作用域」解耦为正交的 **Agent Plane（执行面）** 与 **Workspace Plane（工作区工具面）**，使普通同 Host 会话成为 $A = W$ 的自然特例，消除散落在各处的特例分支。
- 支持完整的 **N-to-M 跨 Host Agent 调用**（`PeerHost 工作区 -> 本机 Agent`、`本机工作区 -> PeerHost Agent`、`PeerHost A 工作区 -> PeerHost B Agent`），会话实体始终托管在 Agent Host $A$，右侧文件/Git/终端/调试始终作用于 Workspace Host $W$。
- 构建一套与 `spec022`（云电脑桥接）对称但完全独立的 **PeerHost Remote Workspace Tool Bridge**（`peer_workspace_*`），同时覆盖原生 DSH Agent 与 `cli-bridge` 外部 CLI Agent，并在 $A$ 为远端 PeerHost 时通过 **Hub 居中出向拉取通道（Reverse Tool Relay）**实现零反向端口、零凭据扩散的安全转发。
- 通过 **Workspace Anchor Session（工作区锚点会话）**无缝兼容 DSH 原生 `workspaceFiles/*`、`codingnsTerminal/*`、`terminal/*` 等依赖 Session 级 Gateway lookup 的接口，不修改 DSH 上游内核代码。

### 1.2 覆盖需求

- `requirements.md` 需求 1：N-to-M 跨 Host 会话创建、绑定持久化与侧栏投影
- `requirements.md` 需求 2：双平面路由（Agent 走 Agent Host，文件/Git/终端/调试走 Workspace Host）
- `requirements.md` 需求 3：PeerHost 远端工作区工具执行引擎（Workspace Host 侧）
- `requirements.md` 需求 4：跨 Agent 统一远端工作区工具桥接（原生 DSH Agent + 外部 CLI Agent）
- `requirements.md` 需求 5：Hub 居中转发的 Reverse Tool Relay（支持 $A$ 为远端 PeerHost）
- `requirements.md` 需求 6：兼容性协商、断线恢复与可诊断性

### 1.3 技术约束

- **运行时与框架**：Node.js + TypeScript（ESM，strict mode），Host 侧遵循 Cordis / DSH Typert Gateway 契约，Client 侧遵循 React + DSH UI Slots + Preboot Transport Shim。
- **能力边界**：所有对 DSH 内部服务的访问必须通过 `src/dsh-capabilities/` 边界（例如复用 `src/dsh-capabilities/host/session-prompt-adapter.ts` 与 `tools.register`），业务模块禁止散落 DSH 版本 `if` 分支。
- **网络与鉴权约束**：保持 Hub-and-Spoke 拓扑——仅允许 Hub Host 主动连接已配置并完成握手/登录的 PeerHost；所有新增 HTTP 路由必须登记在 `src/shared/peer-host-http-routes.ts` 白名单及 `src/host/rpc.ts` 允许列表中，沿用现有 LAN Bearer 鉴权。
- **持久化存储**：所有绑定索引、锚点索引均以 JSON 原子写入（临时文件 + `rename`）保存在 `<stateDir>`，不含任何凭据或对话正文。
- **Desktop 隔离约束**：所有设计与测试仅作用于本仓库源码与受控单测/Stage0 配置，不触碰 Desktop Profile 或 Desktop 运行进程。

---

## 2. 架构

### 2.1 系统结构

核心思想是把每个跨 Host 会话拆分为两个正交平面，并由 **Hub Host（本机）** 作为唯一控制面与工具中转枢纽：

```mermaid
flowchart LR
  subgraph Client["Local DSH Client UI (Browser / Desktop Web)"]
    Sidebar["Sidebar Projection\nWorkspace W -> Cross-Host Session S_A"]
    Composer["Composer Slot\nAgent Host Picker + CLI/Model Picker"]
    RightBar["Right Sidebar\nFiles / Git / Terminal / Debug"]
    Router["Dual-Plane Transport Router\n(peer-host.ts)"]
  end

  subgraph Hub["Hub Host (Local Host)"]
    BindingStore["CrossHostBindingStore\n(S_A <-> W + Anchor)"]
    DirectExec["Local WorkspaceToolExecutor\n(when W = local)"]
    RelayMgr["HubToolRelayManager\n(outbound pull when A = peer)"]
    HttpProxy["PeerHostHttpProxyService"]
    LocalBridge["Local Agent Bridge\n(Native Tools + cli-bridge\nwhen A = local)"]
  end

  subgraph PeerA["Agent Host A (when A = PeerHost)"]
    SessionA["DSH Session S_A\n(isolated scratch cwd)"]
    AgentBridgeA["PeerA Agent Bridge\n(Native Tools + cli-bridge)"]
    BrokerA["PeerToolRelayBroker\n(in-memory queue)"]
  end

  subgraph PeerW["Workspace Host W (when W = PeerHost)"]
    AnchorW["Workspace Anchor Session\n(archived & hidden)"]
    NativeW["DSH Files / Terminal / Git / Debug"]
    ToolExecW["PeerWorkspaceToolExecutor\n(path-jailed to W root)"]
  end

  Composer --> Router
  Sidebar --> Router
  RightBar --> Router

  Router -- "Agent Plane\n(session/*, cli/*, models/*, $events)" --> LocalBridge
  Router -- "Agent Plane (A=peer)" --> HttpProxy
  Router -- "Workspace Plane\n(rewrite session -> Anchor)" --> DirectExec
  Router -- "Workspace Plane (W=peer)" --> HttpProxy

  LocalBridge -- "W=peer: peerHost/workspaceTool" --> HttpProxy
  HttpProxy --> ToolExecW
  HttpProxy --> NativeW
  HttpProxy --> SessionA

  AgentBridgeA --> BrokerA
  RelayMgr -- "Outbound Pull/Reply\n(toolRelayPull / toolRelayReply)" --> BrokerA
  RelayMgr -- "W=local" --> DirectExec
  RelayMgr -- "W=peer" --> HttpProxy
  NativeW -. "lookup: agent / fileScope" .-> AnchorW
```

**三种 N-to-M 组合的统一映射：**

| 场景 | Workspace Host $W$ | Agent Host $A$ | 会话 UI ID | Agent Plane 路由 | Workspace Plane 路由 | `peer_workspace_*` 工具执行链路 |
| --- | --- | --- | --- | --- | --- | --- |
| 常规本机 | `local` | `local` | `S_local` | 本机 Gateway | 本机 Gateway | 不注入（原生本地工具） |
| 常规远端 | `P` | `P` | `vSession(P, S_P)` | `httpProxy(P)` | `httpProxy(P)` | 不注入（P 本地工具） |
| **跨 Host 1（主力场景）** | `P` | `local` | `S_local` | **本机 Gateway（原生）** | **`httpProxy(P)` + Anchor(P)** | **Local Agent -> Local Bridge -> `httpProxy(P)` -> `ToolExec(P)`** |
| **跨 Host 2** | `local` | `P` | `vSession(P, S_P)` | **`httpProxy(P)`** | **本机 Gateway + Anchor(local)** | **P Agent -> P Broker <- Hub Relay Pull -> `ToolExec(local)` -> Hub Relay Reply** |
| **跨 Host 3** | `P1` | `P2` | `vSession(P2, S_P2)` | **`httpProxy(P2)`** | **`httpProxy(P1)` + Anchor(P1)** | **P2 Agent -> P2 Broker <- Hub Relay Pull -> `httpProxy(P1)` -> `ToolExec(P1)` -> Hub Relay Reply** |

注意这套模型的优雅之处：
- **会话 UI ID 永远标识 Agent Host $A$**：当 $A = \text{local}$ 时就是本机裸 `S_local`，当 $A = P$ 时就是 `createVirtualSessionId(P, S_P)`。因此 100% 既有 Agent Plane 逻辑（`session/*`、`cli/*`、`models/*`、`$events`、`userQuestions/*`、`subagents/*`、附件上传与导出）无需重造轮子！
- **工作区 UI ID 永远标识 Workspace Host $W$**：跨 Host 会话仅在侧栏投影层挂到 Workspace $W$ 的 `sessionIds` 中，同时把 Workspace Plane 请求通过 `CrossHostSessionBinding` 改写为 `(W, workspaceId, workspaceAnchorSessionId)` 后转发至 $W$。

### 2.2 模块职责

| 模块 | 文件位置 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- | --- |
| 跨 Host 共享契约 | `src/shared/contracts/cross-host-agent.ts` | 定义 `CrossHostSessionBinding`、工具名称与 Schema、错误码、Agent Host 选项 DTO | 无 | 类型与常量 |
| 跨 Host 绑定存储 | `src/host/modules/peer-host/cross-host-binding-store.ts` | Hub 侧持久化维护 `CrossHostSessionBinding`（按 `bindingId` 和 `(agentHostId, agentSessionId)` 索引） | 创建/查询/更新/删除请求 | 持久化绑定记录 |
| 工作区锚点管理 | `src/host/modules/peer-host/workspace-anchor-store.ts` | 任意 Host 上按 `workspaceId` 幂等维护单个已归档且隐藏的锚点会话 | `workspaceId` + DSH native dispatch | `anchorSessionId` |
| 工作区工具执行器 | `src/host/modules/peer-host/peer-workspace-tool-executor.ts` | 在 Workspace Host 上校验路径边界并执行 `peer_workspace_*` 8 项工具（含超时与进程树取消） | `workspaceId`, `toolName`, `args`, `signal` | 结构化工具结果 |
| Agent Host 侧会话注册与 Relay Broker | `src/host/modules/peer-host/cross-host-agent-runtime.ts` | 在 Agent Host 上记录哪些本机 `sessionId` 为跨 Host 会话、准备隔离空 `cwd`、管理 `PeerToolRelayBroker`（当由 Hub 中转时） | 注册/注销请求、本地 Agent 工具调用、Hub Pull/Reply | 工具调用结果、绑定上下文 |
| Hub 侧工具中转管理器 | `src/host/modules/peer-host/hub-tool-relay-manager.ts` | 在 Hub 上按需对有活跃跨 Host 会话的远端 Agent Host 维持出向拉取流，校验绑定并分发给本机或目标 PeerHost 执行器 | `CrossHostSessionBinding` 集合、`httpProxy`、本机执行器 | 自动回传 `toolRelayReply` |
| 原生 DSH Agent 工具与提示词适配 | `src/host/modules/peer-host/cross-host-native-tools.ts` | 向 DSH `tools.register` 注册 `peer_workspace_*`，并通过 `session-prompt-adapter` 仅对跨 Host 会话注入远端工作区指令并过滤本地文件/Shell 工具 | `dshContext`, `CrossHostAgentRuntime` | Disposable 资源 |
| CLI Bridge 远端工作区扩展 | `src/host/cli-bridge/peer-workspace-bridge-holder.ts`、`bridge-server.ts`、`injections.ts`、`mcp-stdio-entry.ts`、`pi-extension.ts`、`command-code-mod.ts` | 独立于 `subagentBridge` 开关，为跨 Host 会话的外部 CLI 注入 `/v1/peer-workspace` 工具、系统提示词与（支持的适配器）本地工具禁用参数 | `sessionId`, `adapterId`, 工具调用 JSON | MCP/Extension 工具结果 |
| 双平面协议与 Client 路由 | `src/host/modules/peer-host/peer-host-native-protocol.ts`、`src/client/features/peer-host.ts`、`src/client/peer-host-native-projection.ts`、`src/client/peer-host-native-store-projection.ts` | 区分 Agent Plane / Workspace Plane 方法集，将跨 Host 会话投影到 Workspace $W$ 侧栏，并将 Workspace Plane 请求改写为 $W$ 与 `workspaceAnchorSessionId` | 原生 RPC/流、插件 RPC、聚合快照 | 路由后的请求与投影视图 |
| Composer Agent Host 选择器 UI | `src/client/cross-host-agent-selector.ts`、`src/client/cli-slots.ts` | 在空白会话输入框展示 Agent Host 选择器，切换 Host 时即时拉取对应 Host 的 CLI/模型目录并触发跨 Host 会话创建/替换，首条消息后锁定并显示徽章 | 当前 `sessionId` / `workspaceId`、已就绪 PeerHost 列表、绑定快照 | 跨 Host 会话创建/切换调用 |

### 2.3 关键流程

#### 2.3.1 创建跨 Host 会话（以「PeerHost $W$ 工作区 + 本机 Agent $A = \text{local}$」为例）

1. 用户在侧栏点击 PeerHost $W$ 的工作区 `my-app` 下的「新建会话」，客户端先打开默认空白会话 `S_blank`（位于 $W$）。
2. 用户在输入框的 **Agent Host 选择器** 中选择「本机（Local）」（或任意其他已就绪且支持 `peer-host.cross-host-agent` 的 Host $A$）。
3. Client 调用 Hub Host RPC `peerHost/createCrossHostSession({ workspaceHostId, workspaceId, agentHostId, discardBlankSessionId })`：
   - Hub 校验 $W$ 与 $A$ 均就绪且具备 `peer-host.cross-host-agent` 能力（本机默认具备）。
   - Hub 调用 $W$ 的 `peerHost/ensureWorkspaceAnchor({ workspaceId })` 获取或创建已归档隐藏锚点会话 `workspaceAnchorSessionId` 以及 $W$ 的真实 `workspacePath` 与平台信息（`platform`、`hostname`）。
   - Hub 生成 `bindingId`（UUID），调用 $A$ 的 `peerHost/registerCrossHostSession({ bindingId, workspaceHostId, workspaceHostLabel, workspaceId, workspacePath, workspacePlatform, relayMode })`：
     - $A$ 在 `<stateDir>/cross-host-cwd/<bindingId>` 创建空白隔离目录，并放入只读提示文件 `.codingns-remote-workspace.txt`（说明此目录仅为空白占位，真实代码在远端工作区，需通过 `peer_workspace_*` 操作）。
     - $A$ 确保存在隐藏的内部隔离工作区（或直接使用该隔离目录）并通过 DSH 原生 `session/create` 创建真实会话 `agentSessionId`。
     - $A$ 将 `(agentSessionId -> bindingMeta)` 写入 `CrossHostAgentRuntime`（并持久化到本地 `cross-host-agent-sessions.json`，确保 $A$ 重启后仍能识别该跨 Host 会话！）。
   - Hub 持久化 `CrossHostSessionBinding`，若 $A \neq \text{local}$ 则通知 `HubToolRelayManager` 激活对 $A$ 的出向拉取通道。
   - 若传入了 `discardBlankSessionId`（且确认其仍为空白会话），异步清理/归档该未使用的空白会话。
   - Hub 返回新建的 `CrossHostSessionBinding`（包含客户端使用的 `uiSessionId`）。
4. Client 将新绑定写入本地双平面路由表并触发一次增量聚合刷新，随后导航至 `uiSessionId`；输入框立即切换展示 $A$ 的 CLI 适配器目录与模型目录。

#### 2.3.2 对话执行与远端工作区工具调用（Agent on $A$ -> Workspace on $W$）

1. 用户在跨 Host 会话输入提示词（例如「检查 `src/server.ts` 并运行 `pnpm test`」）。
2. `session/prompt` 属于 **Agent Plane**，由 Client 路由至 Agent Host $A$。
3. Agent Host $A$ 开始执行回合：
   - **若选用原生 DSH Agent**：`session-prompt-adapter` 识别 `CrossHostAgentRuntime.getBySessionId(sessionId)` 命中跨 Host 绑定，自动向系统提示词追加远端工作区元信息与强制工具使用规则，并从 `assembly.tools` 移除 DSH 本地文件/Shell 工具；同时 `peer_workspace_*` 原生工具对本会话可见。
   - **若选用外部 CLI Agent**：`cli-adapters` 启动/续接子进程时，`cwd` 指向隔离空目录 `<stateDir>/cross-host-cwd/<bindingId>`，`cli-bridge/injections.ts` 注入 `CODINGNS_PEER_WORKSPACE_ENABLED=1` 与远端工作区元数据；对 Claude Code 同时传入 `--disallowedTools Bash Read Write Edit MultiEdit Glob Grep NotebookEdit`。CLI 子进程通过 MCP / Extension / Mod 请求 `http://127.0.0.1:<port>/v1/peer-workspace`。
4. 当 Agent 调用 `peer_workspace_read({ path: "src/server.ts" })` 或 `peer_workspace_exec({ command: "pnpm test" })`：
   - **路径 A（$A = \text{local}$，$W = \text{PeerHost}$）**：Local Bridge 直接调用 Hub 侧 `PeerHostHttpProxyService` -> `POST /api/codingns/peerHost/workspaceTool` -> $W$ 上的 `PeerWorkspaceToolExecutor` 执行并返回结果。
   - **路径 B（$A = \text{PeerHost}$，$W = \text{local}$ 或 $P_1$）**：$A$ 上的 Bridge 将调用交给 `PeerToolRelayBroker.enqueue(bindingId, toolName, args, signal)` -> Hub 侧 `HubToolRelayManager` 正在长流拉取 `peerHost/toolRelayPull` 立即收到该请求 -> Hub 校验 `bindingId` 合法性及归属 -> 若 $W = \text{local}$ 则本机调用 `PeerWorkspaceToolExecutor`，若 $W = P_1$ 则经 `httpProxy(P_1)` 调用 `P_1` 的 `peerHost/workspaceTool` -> Hub 将结果 POST 回 $A$ 的 `peerHost/toolRelayReply` -> `PeerToolRelayBroker` 唤醒等待中的工具 Promise 并返回给 Agent！
5. Agent 基于工具返回结果完成修改与测试，对话流式事件沿 `session/follow` 返回 Client 展示。

#### 2.3.3 右侧文件 / Git / 终端 / 调试路由（Workspace Plane -> $W$）

1. 用户在同一个跨 Host 会话界面中操作右侧栏：
   - **文件树 / 打开文件 / 点击聊天里的文件链接**：Client 拦截 `workspaceFiles/*`、`fileManagement/*`、`fileReferences/list`、`session/openWorkspacePath` 等请求，发现 `sessionId`/`workspaceFileScopeId` 命中 `CrossHostSessionBinding`，将目标改为 `workspaceHostId`，并把 `workspaceFileScopeId`/`sessionId` 改写为 `binding.workspaceAnchorSessionId`、`workspaceId` 改写为 `binding.workspaceId`。
   - **Git 面板**：`git/*` 携带的 `workspaceId` 本身已指向 $W$，直接路由至 $W$。
   - **终端面板**：`codingnsTerminal/*`、`terminal/*`、`terminal/status` 命中 `CrossHostSessionBinding`，路由至 $W$ 并把 `agentId`/`sessionId` 改写为 `binding.workspaceAnchorSessionId`，终端 PTY 直接在 $W$ 的真实工作区目录下启动（配合工作区级终端绑定，同工作区多会话共享工作区终端）。
   - **调试面板**：`debug/*` 命中 `CrossHostSessionBinding`，路由至 $W$ 并在 $W$ 上读写 `.codingns` 调试配置、拉起 PTY、检测端口与提供调试代理。

---

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5、6

- `CrossHostBindingStore`（Hub Host）：维护全部跨 Host 会话绑定的增删改查、按 `uiSessionId` / `(agentHostId, agentSessionId)` / `(workspaceHostId, workspaceId)` 索引以及原子文件持久化（`<stateDir>/peer-host-cross-host-bindings.json`）。
- `WorkspaceAnchorStore`（任意 Host）：为本地被跨 Host 访问的工作区维护单个隐藏已归档锚点会话，防止重复创建并在摘要源中过滤隐藏（`<stateDir>/peer-host-workspace-anchors.json`）。
- `PeerWorkspaceToolExecutor`（任意 Host）：执行 8 个受控工作区工具（`info`、`list`、`read`、`write`、`edit`、`search`、`git`、`exec`），统一做工作区根解析、路径规范化、`realpath` 防逃逸、大小截断、超时与进程树中止。
- `CrossHostAgentRuntime`（任意 Host）：记录本 Host 作为 Agent Host 托管的跨 Host 会话元数据（`<stateDir>/cross-host-agent-sessions.json`），准备隔离空 `cwd`，并在需要时持有 `PeerToolRelayBroker` 处理远端工具调用排队与结果唤醒。
- `HubToolRelayManager`（Hub Host）：按需维护 Hub 到各活跃远端 Agent Host 的出向 `peerHost/toolRelayPull` 流（含有限指数退避重连、并发 `callId` 分发、绑定注销即时关闭）。
- `DualPlanePeerHostRouter`（Client + Host Protocol）：将 `DSH_NATIVE_REMOTE_METHODS` 与插件 RPC 明确划分为 **Agent Plane** 与 **Workspace Plane**，在跨 Host 会话上分别路由至 $A$ 与 $W$。
- `CrossHostNativeTools` & `CliBridgePeerWorkspace`（Agent Host）：向原生 DSH Agent（`tools.register` + `session-prompt-adapter`）与外部 CLI Agent（`/v1/peer-workspace` + MCP/Pi/CommandCode 注入）暴露统一工具面。

### 3.2 数据结构

覆盖需求：1、2、3、4、5

#### 3.2.1 `CrossHostHostRef` 与 `CrossHostSessionBinding`

```ts
/** Host 稳定标识：'local' 表示本机 Hub，非空字符串表示已配置的 PeerHost ID。 */
export type CrossHostEndpointId = 'local' | (string & {})

export interface CrossHostSessionBinding {
  readonly bindingId: string
  /** Agent 执行宿主机（会话实际存储与运行的 Host）。 */
  readonly agentHostId: CrossHostEndpointId
  /** Agent Host 上的真实 DSH SessionId。 */
  readonly agentSessionId: string
  /** Agent Host 上隔离空工作区 ID（用于侧栏隐藏）。 */
  readonly agentScratchWorkspaceId: string
  /** Agent Host 上隔离空目录路径。 */
  readonly agentScratchCwd: string
  /** Client 侧使用的统一会话 ID：agentHostId === 'local' 时为 agentSessionId，否则为 virtualSessionId(agentHostId, agentSessionId)。 */
  readonly uiSessionId: string
  /** Workspace 宿主机（文件/Git/终端/调试所在的 Host）。 */
  readonly workspaceHostId: CrossHostEndpointId
  /** Workspace Host 上的真实 WorkspaceId。 */
  readonly workspaceId: string
  /** Workspace Host 上的真实根目录路径。 */
  readonly workspacePath: string
  /** Workspace Host 平台信息，供 Agent 提示词生成正确命令（darwin / linux / win32）。 */
  readonly workspacePlatform: 'darwin' | 'linux' | 'win32' | 'unknown'
  /** Workspace Host 上用于承载原生文件/终端 lookup 的隐藏锚点会话 ID。 */
  readonly workspaceAnchorSessionId: string
  /** 创建时锁定的归档状态镜像，便于侧栏投影同步。 */
  readonly archived?: boolean
  readonly createdAt: number
  readonly updatedAt: number
}
```

#### 3.2.2 `CrossHostAgentSessionMeta`（保存在 Agent Host 本地）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `bindingId` | `string` | 是 | 全局唯一绑定 ID | UUID |
| `sessionId` | `string` | 是 | Agent Host 本地真实 DSH SessionId | 非空 |
| `scratchWorkspaceId` | `string` | 是 | Agent Host 上承载跨 Host 会话的内部隐藏工作区 ID | 非空 |
| `scratchCwd` | `string` | 是 | 隔离空白目录路径 | 必须位于 `<stateDir>/cross-host-cwd/` 下 |
| `workspaceHostId` | `string` | 是 | 逻辑标识（用于日志与提示词，不作路由凭据） | 非空 |
| `workspaceHostLabel` | `string` | 是 | 展示名称（写入提示词帮助模型区分环境） | 最长 128 字符 |
| `workspaceId` | `string` | 是 | 目标工作区 ID | 非空 |
| `workspacePath` | `string` | 是 | 目标工作区真实路径 | 非空 |
| `workspacePlatform` | `'darwin' \| 'linux' \| 'win32' \| 'unknown'` | 是 | 目标工作区 OS 平台 | 枚举值 |
| `relayMode` | `'hub-direct' \| 'hub-relay'` | 是 | 工具调用模式：本机 Hub 用 `hub-direct`，远端 Agent Host 用 `hub-relay` | 枚举值 |
| `createdAt` | `number` | 是 | 创建时间戳（ms） | 正整数 |

#### 3.2.3 `PeerWorkspaceToolName` 工具集定义

| 工具名 | 参数 | 返回核心字段 | 限制与安全约束 |
| --- | --- | --- | --- |
| `peer_workspace_info` | `{}` | `workspacePath`, `platform`, `hostname`, `hostLabel`, `readOnly: false` | 只读 |
| `peer_workspace_list` | `{ path?: string, maxDepth?: number, maxEntries?: number, includeHidden?: boolean }` | `entries: [{ path, type, size? }]`, `truncated` | 默认 `maxDepth=2`, `maxEntries=200`（上限 500），默认忽略 `.git`/`node_modules` |
| `peer_workspace_read` | `{ path: string, startLine?: number, endLine?: number }` | `path`, `content`, `totalLines`, `startLine`, `endLine`, `truncated` | 单次上限 256KB / 2000 行；二进制文件返回明确提示 |
| `peer_workspace_write` | `{ path: string, content: string, createParents?: boolean }` | `path`, `bytesWritten` | 单次上限 2MB，原子写，严禁路径逃逸 |
| `peer_workspace_edit` | `{ path: string, edits: [{ oldText: string, newText: string, replaceAll?: boolean }] }` | `path`, `appliedCount` | 原子预检：任一 `oldText` 未唯一命中（且未设 `replaceAll`）则整批拒绝不落盘 |
| `peer_workspace_search` | `{ query: string, path?: string, isRegex?: boolean, caseSensitive?: boolean, glob?: string, maxResults?: number }` | `matches: [{ path, line, text }]`, `truncated` | 优先调用 `rg`（回退 Node 流式扫描），默认上限 100 条（最大 300 条），超时 15s |
| `peer_workspace_git` | `{ action: 'status' \| 'diff' \| 'log' \| 'branch', path?: string, staged?: boolean, limit?: number }` | `stdout`, `truncated` | 只读子命令白名单，禁止任意参数注入（`--` 分隔路径） |
| `peer_workspace_exec` | `{ command: string, subPath?: string, timeoutMs?: number }` | `exitCode`, `stdout`, `stderr`, `timedOut`, `aborted`, `truncated` | `cwd` 锁定工作区根或其受检子目录；默认超时 60s（最大 300s）；输出合并截断 256KB；中止时杀整个进程组 |

#### 3.2.4 方法双平面分类表（Single Source of Truth）

在 `src/shared/contracts/cross-host-agent.ts` 中维护单一静态分类函数 `classifyPeerHostPlane(channel, method): 'agent' | 'workspace' | 'shared'`：

- **Workspace Plane（跨 Host 会话路由至 Workspace Host $W$，并改写为 `workspaceId` + `workspaceAnchorSessionId`）**：
  - 原生方法：`workspaceFiles/list`、`workspaceFiles/read`、`workspaceFiles/readBytes`、`workspaceFiles/stat`、`workspaceFiles/changes`、`fileReferences/list`、`desktopFiles/applications`、`desktopFiles/canOpen`、`desktopFiles/open`、`officeToPdf/generation`、`officeToPdf/render`、`session/canOpenWorkspacePath`、`session/openWorkspacePath`、`session/workspacePathApplications`、`terminal/*`、`codingnsTerminal/*`
  - 插件 RPC：`fileManagement/*`、`git/*`、`debug/*`、`terminal/status`
- **Agent Plane（跨 Host 会话路由至 Agent Host $A$，保持 `agentSessionId`）**：
  - 原生方法：`session/follow`、`session/page`、`session/prompt`、`session/cancel`、`session/control`、`session/rename`、`session/selectModel`、`session/initializeDefaultModel`、`session/updateQueue`、`session/projections`、`session/modelCatalog`、`session/attachment`、`session/search`、`session/fork`、`models/catalog`、`models/initializeDefaultModel`、`userQuestions/*`、`messageFeedback/*`、`sessionFeedback/*`、`subagents/*`、`commands/*`、`skills/list`、`sessionReferenceResolver/candidates`、`fileUploads/upload`、`$events`、`$events/result`
  - 插件 RPC：`cli/*`
  - HTTP Fetch：`/api/session.export`、`/api/session/uploadFileBinary`
- **特殊协同操作**：
  - `workspace/archiveSession` / `workspace/unarchiveSession` / `workspace/pinSession` / `workspace/unpinSession`：作用于跨 Host 会话时，发往 Agent Host $A$（因其持有该会话的真实归档状态）并同步刷新 Hub 绑定与侧栏投影。
  - `session/fork`：对跨 Host 会话执行 Fork 时，在 Agent Host $A$ 上 Fork 出新会话后，自动为新会话继承同一 `workspaceHostId + workspaceId` 创建新的 `CrossHostSessionBinding`！
  - `fileManagement/session-changes`：跨 Host 会话在 $W$ 上无本地会话事件流，当 `workspaceId` 存在时回退读取 $W$ 当前工作区的 Git 变更列表（以及本绑定记录的已写/改文件路径集合），确保右侧变更视图仍有用且不报错。

### 3.3 接口契约

覆盖需求：1、2、3、4、5、6

#### 3.3.1 Hub Host 新增 `peerHost/*` RPC（Client -> Hub）

| Action | 输入 | 输出 | 说明 |
| --- | --- | --- | --- |
| `peerHost/listCrossHostBindings` | `{}` | `{ bindings: CrossHostSessionBinding[] }` | 返回全部持久化跨 Host 绑定，供 Client 初始化双平面路由表 |
| `peerHost/createCrossHostSession` | `{ workspaceHostId, workspaceId, agentHostId, discardBlankSessionId?: string }` | `{ binding: CrossHostSessionBinding }` | 在 $A$ 创建隔离会话、在 $W$ 确保锚点会话、持久化绑定并返回 |
| `peerHost/deleteCrossHostBinding` | `{ bindingId?: string, uiSessionId?: string }` | `{ removed: boolean }` | 注销绑定，通知 $A$ 注销并清理隔离目录，关闭空闲 Relay |
| `peerHost/agentHosts` | `{}` | `{ hosts: [{ hostId: 'local' \| string, displayName, color?, status, supportsCrossHost: boolean, dshVersion? }] }` | 列出可用作 Agent Host 的全部节点及其跨 Host 能力支持状态 |

#### 3.3.2 Host-to-Host 白名单 RPC（Hub -> PeerHost，同步加入 `src/shared/peer-host-http-routes.ts` 与 `src/host/rpc.ts`）

1. **`POST /api/codingns/peerHost/ensureWorkspaceAnchor`**
   - 输入：`{ workspaceId: string }`
   - 输出：`{ workspaceId, workspacePath, workspaceAnchorSessionId, platform, hostname }`
   - 校验：要求 `workspaceId` 存在于当前 Host 工作区注册表；幂等复用或创建并归档隐藏锚点会话。
   - 错误：`PEER_HOST_WORKSPACE_NOT_FOUND`、`CODINGNS_RPC_UNSUPPORTED`。

2. **`POST /api/codingns/peerHost/workspaceTool`**
   - 输入：`{ workspaceId: string, toolName: PeerWorkspaceToolName, args: Record<string, unknown> }`
   - 输出：`{ ok: boolean, data?: Record<string, unknown>, errorCode?: string, message?: string }`
   - 校验：校验 Bearer 鉴权、`workspaceId` 合法性、`toolName` 白名单与路径边界（防路径逃逸与符号链接越界）。
   - 错误：`PEER_HOST_WORKSPACE_NOT_FOUND`、`PEER_HOST_PATH_OUT_OF_BOUNDS`、`PEER_HOST_TOOL_TIMEOUT`、`PEER_HOST_TOOL_ABORTED`。

3. **`POST /api/codingns/peerHost/registerCrossHostSession`**
   - 输入：`{ bindingId, workspaceHostId, workspaceHostLabel, workspaceId, workspacePath, workspacePlatform, relayMode: 'hub-relay', existingSessionId?: string }`
   - 输出：`{ agentSessionId, scratchWorkspaceId, scratchCwd }`
   - 说明：在远端 Agent Host $A$ 创建隔离空目录、隐藏隔离工作区与 DSH 会话（或绑定已有 `fork` 出来的 `existingSessionId`），并写入 `CrossHostAgentRuntime`。

4. **`POST /api/codingns/peerHost/unregisterCrossHostSession`**
   - 输入：`{ bindingId: string, sessionId?: string }`
   - 输出：`{ unregistered: true }`
   - 说明：从 `CrossHostAgentRuntime` 移除会话绑定、中止挂起工具调用并清理空隔离目录。

5. **`POST /api/codingns/peerHost/toolRelayPull`**（长轮询 / 流式拉取，仅用于 $A \neq \text{local}$）
   - 输入：`{ bindingIds: readonly string[], waitMs?: number }`（上限 `25_000` ms，适配所有 HTTP 代理超时）
   - 输出：`{ calls: readonly { callId: string, bindingId: string, toolName: PeerWorkspaceToolName, args: Record<string, unknown>, timeoutMs?: number }[] }`
   - 说明：Hub 主动发起出向长轮询；有待执行工具调用时立即返回（支持批量并发返回多个 `callId`），无调用时最多挂起 `waitMs` 后返回空数组，实现零反向端口、兼容 LAN 与未来 Relay HTTP 通道。

6. **`POST /api/codingns/peerHost/toolRelayReply`**
   - 输入：`{ callId: string, bindingId: string, result: PeerWorkspaceToolResult }`
   - 输出：`{ delivered: boolean }`
   - 说明：Hub 将 $W$ 的执行结果回传给 $A$，唤醒正在等待该 `callId` 的 Agent 工具调用。

#### 3.3.3 本机 `cli-bridge` 新增端点（外部 CLI 子进程 -> Agent Host `127.0.0.1` Bridge）

- 路由：`POST /v1/peer-workspace`
- 鉴权：沿用 `bridge-server.ts` 现有 `Authorization: Bearer <token>`（与 `/v1/cloud-computer` 一致）。
- 输入：`{ sessionId: string, adapterId?: string, toolName: PeerWorkspaceToolName, args: Record<string, unknown> }`
- 输出：`PeerWorkspaceToolResult`
- 激活条件：`peerWorkspaceBridgeActive(sessionId)` 仅当 `CrossHostAgentRuntime.getBySessionId(sessionId) !== undefined` 时为 `true`，**完全独立于 `subagentBridge` 开关**，且对普通会话返回 `false`（零注入）。

#### 3.3.4 握手能力声明更新

- `src/host/features/peer-host.ts` 握手响应 `capabilities` 数组追加 `'peer-host.cross-host-agent'`。
- `PeerHostRecord` / `PeerHostClientRecord` 新增可选字段 `readonly capabilities?: readonly string[]`，在 `PeerHostHandshakeService` 握手成功时持久化保存，便于 Client 与 Hub 直接判断远端 Host 是否支持跨 Host Agent。

---

## 4. 数据与状态模型

### 4.1 数据关系

- 一个 **Workspace $W$** 可拥有 $0..N$ 个普通同 Host 会话、$0..M$ 个来自不同 Agent Host 的 `CrossHostSessionBinding`，以及至多 $1$ 个隐藏的 `WorkspaceAnchorSession`。
- 一个 **CrossHostSessionBinding** 严格对应唯一一个 `(agentHostId, agentSessionId)` 与唯一一个 `(workspaceHostId, workspaceId)`。
- 在 **Agent Host $A$** 上，所有跨 Host 会话共用或各自使用 `<stateDir>/cross-host-cwd/<bindingId>` 隔离目录，并由内部隐藏工作区承载；`dsh-native-summary-source.ts` 与本地投影按 `agentScratchWorkspaceId` / `workspaceAnchorSessionId` 过滤隐藏这些内部辅助资源。
- 在 **Client 侧**，`createPeerHostPageTransport` 维护 `crossHostBindings: Map<string, CrossHostSessionBinding>`（键为 `uiSessionId`），由 `peerHost/listCrossHostBindings` 初始化并在创建/删除/聚合刷新时同步更新。

### 4.2 状态流转

#### 4.2.1 跨 Host 会话生命周期状态机

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `draft_switched` | 空白会话刚切换至跨 Host $A$，尚未发首条消息 | `createCrossHostSession` 成功 | 发送首条消息进入 `active_locked`；或再次切换 Agent Host 被替换清理 |
| `active_locked` | 已产生首轮对话，Agent Host 锁定不可变更 | 首条 `session/prompt` 提交 | 归档（`archived`）、删除（`deleted`）或单侧 Host 离线（`degraded_*`） |
| `degraded_workspace_offline` | $A$ 在线、$W$ 离线；历史可读，右侧栏与 `peer_workspace_*` 返回明确不可达 | 聚合探测到 $W$ 不可达 | $W$ 恢复在线回到 `active_locked` |
| `degraded_agent_offline` | $W$ 在线、$A$ 离线；对话不可发，右侧 $W$ 文件/Git/终端/调试仍可用 | 聚合探测到 $A$ 不可达 | $A$ 恢复在线回到 `active_locked` |
| `archived` | 已归档，侧栏默认隐藏，可取消归档恢复 | `workspace/archiveSession` | `workspace/unarchiveSession` 或永久删除 |
| `deleted` | 永久删除，解绑并清理隔离目录与 Relay 状态 | `session/delete` / `deleteCrossHostBinding` | 终态 |

#### 4.2.2 Reverse Tool Relay 通道状态机（针对单个远端 Agent Host $A$）

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `idle` | 无绑定到 $A$ 的活跃跨 Host 会话，不发起拉取 | 启动初始态，或最后一个绑定注销/删除 | 新增针对 $A$ 的绑定，进入 `polling` |
| `polling` | Hub 持续发起 `toolRelayPull` 长轮询并并发派发收到的 `calls` | 存在至少 1 个指向 $A$ 的绑定且 $A$ 可达 | 连续网络错误进入 `backoff`；无绑定进入 `idle` |
| `backoff` | 有限指数退避重连（1s -> 2s -> 4s -> 8s -> 15s） | `toolRelayPull` 失败 | 重试成功回到 `polling`；$A$ 被禁用/删除或无绑定进入 `idle` |

---

## 5. 错误处理

### 5.1 错误类型与稳定错误码

新增统一错误码常量（扩展 `src/shared/contracts/cross-host-agent.ts`）：

- `PEER_HOST_CROSS_HOST_UNSUPPORTED`：目标 PeerHost 握手 `capabilities` 缺少 `'peer-host.cross-host-agent'`（旧版插件）。
- `PEER_HOST_WORKSPACE_NOT_FOUND`：Workspace Host 上不存在指定的 `workspaceId` 或已被移除。
- `PEER_HOST_PATH_OUT_OF_BOUNDS`：工具参数中的路径或符号链接真实目标逃逸出目标工作区根目录。
- `PEER_HOST_TOOL_BRIDGE_UNAVAILABLE`：Reverse Tool Relay 未连接或目标 Workspace Host 当前不可达，工具无法执行。
- `PEER_HOST_TOOL_TIMEOUT`：单次工作区工具（尤其是 `peer_workspace_exec` / `peer_workspace_search`）超过设定时限并已中止。
- `PEER_HOST_TOOL_ABORTED`：因会话中止或通道关闭导致工具调用被取消。
- `PEER_HOST_AGENT_HOST_LOCKED`：尝试对已发送消息的非空白会话切换 Agent Host。
- `PEER_HOST_ADAPTER_CROSS_HOST_UNSUPPORTED`：尝试在跨 Host 会话中选择不支持工具桥接的外部适配器（如 `doubao`）。

### 5.2 错误响应格式

遵循 CodingNS RPC 与工具结果统一脱敏结构（不泄露 Token、完整远端 URL、密码或未脱敏敏感环境变量）：

```json
{
  "ok": false,
  "errorCode": "PEER_HOST_PATH_OUT_OF_BOUNDS",
  "message": "Requested path escapes the bound workspace root."
}
```

### 5.3 处理策略

1. **参数与路径校验错误**：在 `PeerWorkspaceToolExecutor` 入口立即拒绝，返回明确 `errorCode` 与面向模型可纠正的 `message`（例如提示使用工作区相对路径）。
2. **绝不静默回落本机**：若跨 Host 会话的 Workspace Host $W$ 离线或绑定缺失，Workspace Plane 请求与 `peer_workspace_*` 调用必须显式失败并返回 `PEER_HOST_UNREACHABLE` / `PEER_HOST_TOOL_BRIDGE_UNAVAILABLE`，严禁回落到本机文件系统、本机终端或本机调试服务。
3. **Relay 断线与超时保护**：`PeerToolRelayBroker` 对每个入队调用设置双超时——`pickupTimeoutMs`（默认 10s，若 Hub 离线未拉取则快速失败，不干等 60s）与 `executionTimeoutMs`（随工具类型设定，默认 70s / exec 最大 310s）；同时监听 Agent 回合的 `AbortSignal`，用户点停止时立即释放等待中的调用。
4. **旧版 PeerHost 降级**：握手不含 `'peer-host.cross-host-agent'` 时，该 Host 仍正常参与 `spec006` 既有聚合，但跨 Host 选择器中将其标灰并提示升级目标 Host 插件版本。
5. **模型目录刷新同步**：切换跨 Host 会话或切换空白会话的 Agent Host 时，按 `agentHostId` 失效并刷新 DSH 原生模型目录与 CLI 适配器目录缓存（`invalidateModelCatalogCache` + `refreshDshModelCatalog`），避免显示错误 Host 的模型列表。

---

## 6. 正确性属性

### 6.1 属性 1：工作区路径沙箱不变量

*对于任何* `peerHost/workspaceTool` 调用与任意输入路径（包含相对路径、绝对路径、`..`、混合斜杠或符号链接），`PeerWorkspaceToolExecutor` 解析并 `realpath` 校验后的最终路径必须位于 `realpath(workspaceRoot)` 之内；否则必须拒绝执行且不产生任何磁盘副作用。

**验证需求：** 需求 3（验收 3.1、3.2）

### 6.2 属性 2：双平面零串台不变量

*对于任何* 跨 Host 会话（$A \neq W$），所有 Agent Plane 请求必须且只能发往 $A$，所有 Workspace Plane 请求必须且只能发往 $W$（并携带 $W$ 的 `workspaceId` 与 `workspaceAnchorSessionId`）；任何一侧不可达时，均不得将另一平面的请求静默降级或错误路由到错误 Host。

**验证需求：** 需求 2（验收 2.1–2.6）、需求 6（验收 6.2、6.3）

### 6.3 属性 3：工具注入会话严格隔离不变量

*对于任何* 同 Host 会话（本机或远端），`peer_workspace_*` 工具在原生 DSH Agent 与外部 CLI Agent 中均不可见，DSH 本地文件/Shell 工具与外部 CLI 内建工具均保持原样；*仅当* `sessionId` 命中 `CrossHostAgentRuntime` 时才启用远端工作区工具注入与本地工具限制。

**验证需求：** 需求 4（验收 4.1–4.5）

### 6.4 属性 4：零凭据扩散与单向连接不变量

*对于任何* N-to-M 跨 Host 组合（包括 $W = \text{local}, A = P$ 与 $W = P_1, A = P_2$），PeerHost $A$ 不接收任何其他 Host 的 Token、密码或 URL，也不发起指向 Hub Host 或 $P_1$ 的出站连接；全部跨 Host 工具中转必须经由 Hub Host 主动发起的出向请求并受 Hub 侧 `CrossHostSessionBinding` 授权校验。

**验证需求：** 需求 5（验收 5.1–5.5）

### 6.5 属性 5：同 Host 回归零破坏不变量

*对于任何* 既有单 Host 会话或同 Host PeerHost 会话（`agentHostId === workspaceHostId`），关闭或未触发跨 Host 选择器时，所有 RPC 路径、侧栏投影、CLI 桥接和模型目录行为与改造前完全等价。

**验证需求：** 需求 2（验收 2.6）、需求 6（验收 6.1）
