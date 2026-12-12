# 任务清单 - PeerHost 跨 Host 调用 Agent（人话版）

状态：Done

## 这份文档是干什么的

这份任务清单把「PeerHost 跨 Host 调用 Agent（N-to-M）」拆成 5 个可独立验证的阶段，确保每一步都知道：

- 这一步到底做什么
- 做完后你能看到什么
- 先依赖什么
- 开始前先看哪些文档
- 主要改哪些文件
- 这一步先不做什么
- 怎么算完成、怎么验证

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

规则：

- 只有 `状态：DONE` 的任务才能勾选成 `[x]`
- `BLOCKED` 必须写清楚卡在哪里
- `CANCELLED` 必须写清楚为什么不做
- 每做完一个任务，必须立刻回写状态与验证证据

---

## 阶段 1：共享契约、白名单路由、握手能力与工作区工具执行引擎（Workspace Host 侧）

- [x] 1.1 定义跨 Host 共享契约、双平面分类表、错误码与白名单路由
  - 状态：DONE
  - 这一步到底做什么：新建跨 Host 共享契约文件，统一定义 `CrossHostSessionBinding`、8 个 `peer_workspace_*` 工具名与 Schema、错误码、Agent/Workspace 双平面分类函数，并把新增 PeerHost RPC 登记进白名单与握手能力列表。
  - 做完你能看到什么：所有 Host、Client、Bridge 模块可以共用同一套类型和静态方法分类表，PeerHost 握手响应包含 `'peer-host.cross-host-agent'` 且握手结果把 `capabilities` 持久化进 `PeerHostRecord`。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 2、需求 3、需求 6
    - `design.md` §3.2「数据结构」、§3.3.4「握手能力声明更新」、§5.1「错误类型与稳定错误码」
  - 主要改哪里：
    - `src/shared/contracts/cross-host-agent.ts`（新建）
    - `src/shared/contracts/peer-host.ts`（扩展 `capabilities?: readonly string[]`）
    - `src/shared/index.ts`（导出新契约）
    - `src/shared/peer-host-http-routes.ts`（登记新增白名单路由）
    - `src/host/rpc.ts`（登记新增 `peerHost/*` RPC 名）
    - `src/host/modules/peer-host/peer-host-handshake.ts`（保存握手 `capabilities`）
    - `tests/peer-host-cross-host-contract.spec.ts`（新建）
  - 这一步先不做什么：不写具体工具执行逻辑，不改 Client 路由，不改 UI。
  - 怎么算完成：
    1. 全部 `DSH_NATIVE_REMOTE_METHODS` 与 PeerHost 插件 RPC 均在 `classifyPeerHostPlane` 中有明确归属且有单测覆盖（新增方法漏分类直接测试失败）。
    2. 新增白名单路径均能通过 `isPeerHostHttpRoute` 校验，非白名单路径被拒绝。
    3. 握手测试验证新版 PeerHost 记录 `'peer-host.cross-host-agent'`，旧版缺省时保持兼容。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-host-cross-host-contract.spec.ts tests/peer-host-handshake.spec.ts`
  - 对应需求：`requirements.md` 需求 2、需求 3、需求 6
  - 对应设计：`design.md` §3.2、§3.3.2、§3.3.4、§5.1

- [x] 1.2 实现 Workspace Host 侧受控工作区工具执行引擎（`PeerWorkspaceToolExecutor`）
  - 状态：DONE
  - 这一步到底做什么：实现 8 个工作区工具（`info`、`list`、`read`、`write`、`edit`、`search`、`git`、`exec`）的真实执行器，统一做工作区根解析、路径规范化、`realpath` 防符号链接逃逸、输出大小截断、超时与 `AbortSignal` 进程树中止。
  - 做完你能看到什么：任意 Host 只要拿到合法 `workspaceId`，就能安全地对目标工作区执行代码读写编辑、搜索、Git 查看与命令执行，越界路径和超长输出都会被精准拦住。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 3
    - `design.md` §3.2.3「`PeerWorkspaceToolName` 工具集定义」、§5.3「处理策略」、§6.1「属性 1：工作区路径沙箱不变量」
  - 主要改哪里：
    - `src/host/modules/peer-host/peer-workspace-tool-executor.ts`（新建）
    - `tests/peer-workspace-tool-executor.spec.ts`（新建）
  - 这一步先不做什么：不接入网络转发，不注册到 DSH 原生工具，不改 `cli-bridge`。
  - 怎么算完成：
    1. 8 个工具在临时真实目录上全部可用，`edit` 不匹配时原子拒绝不落盘，`exec` 支持超时和 `AbortSignal` 立即杀子进程。
    2. 路径逃逸用例（`../`、绝对路径越界、指向工作区外目录的 symlink、不存在子目录的新建写路径越界）全部返回 `PEER_HOST_PATH_OUT_OF_BOUNDS`。
    3. 二进制文件读取、大文件截断、搜索上限和 Git 只读白名单均有测试覆盖。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-workspace-tool-executor.spec.ts`
  - 对应需求：`requirements.md` 需求 3 / 验收 3.1–3.4
  - 对应设计：`design.md` §3.2.3、§5.3、§6.1

- [x] 1.3 实现 Workspace Anchor Session 管理与摘要隐藏过滤（`WorkspaceAnchorStore`）
  - 状态：DONE
  - 这一步到底做什么：在任意 Host 上实现按 `workspaceId` 幂等获取/创建并归档隐藏锚点会话的 `WorkspaceAnchorStore`，并在本地/远端摘要源中过滤掉内部锚点会话，防止污染用户侧栏。
  - 做完你能看到什么：调用 `ensureWorkspaceAnchor(workspaceId)` 可稳定返回属于该工作区的有效真实会话 ID；再次调用直接复用；若锚点被删可自动重建；侧栏完全看不到锚点会话。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 1（验收 1.2）、需求 3（验收 3.5）
    - `design.md` §2.3.1、§3.1、§3.3.2（`ensureWorkspaceAnchor`）、§4.1
  - 主要改哪里：
    - `src/host/modules/peer-host/workspace-anchor-store.ts`（新建）
    - `src/host/modules/peer-host/dsh-native-summary-source.ts`（支持过滤隐藏锚点会话与内部隔离工作区）
    - `tests/peer-host-workspace-anchor.spec.ts`（新建）
  - 这一步先不做什么：不改 Client 路由改写，不做 UI 展示。
  - 怎么算完成：
    1. `ensureWorkspaceAnchor` 并发调用不会为同一工作区创建重复锚点会话。
    2. 锚点持久化重启后有效；旧锚点失效时自动自愈重建。
    3. 摘要源明确跳过已登记的锚点会话 ID。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-host-workspace-anchor.spec.ts`
  - 对应需求：`requirements.md` 需求 1 / 验收 1.2、需求 3 / 验收 3.5
  - 对应设计：`design.md` §3.1、§3.3.2、§4.1

### 阶段检查

- [x] 1.4 阶段 1 检查点（Workspace Host 基础面稳固）
  - 状态：DONE
  - 这一步到底做什么：确认契约、路径沙箱执行器与锚点会话全部稳定，不带缺陷进入阶段 2。
  - 做完你能看到什么：Workspace Host 侧核心基础全部就绪并通过类型与单元测试。
  - 先依赖什么：1.1、1.2、1.3
  - 开始前先看：`requirements.md`、`design.md`、`tasks.md`
  - 主要改哪里：无新功能改动，仅修复阶段 1 遗留问题
  - 这一步先不做什么：不扩新工具，不提前改 Client。
  - 怎么算完成：
    1. 阶段 1 全部单测与 `pnpm run typecheck` 通过。
  - 怎么验证：
    - `pnpm run typecheck && pnpm test -- tests/peer-host-cross-host-contract.spec.ts tests/peer-workspace-tool-executor.spec.ts tests/peer-host-workspace-anchor.spec.ts`
  - 对应需求：`requirements.md` 需求 3
  - 对应设计：`design.md` §3.2、§6.1

---

## 阶段 2：Hub 绑定存储、Agent Host 运行时与 N-to-M Reverse Tool Relay

- [x] 2.1 实现 Hub 侧 `CrossHostBindingStore` 与跨 Host 会话生命周期编排
  - 状态：DONE
  - 这一步到底做什么：实现 Hub 侧持久化绑定存储（`peer-host-cross-host-bindings.json`），并在 `src/host/features/peer-host.ts` 注册 `listCrossHostBindings`、`createCrossHostSession`、`deleteCrossHostBinding`、`agentHosts`、`ensureWorkspaceAnchor`、`workspaceTool`、`registerCrossHostSession`、`unregisterCrossHostSession`、`toolRelayPull`、`toolRelayReply` 等 RPC。
  - 做完你能看到什么：Hub 能够完成三类跨 Host 组合（`Peer -> Local`、`Local -> Peer`、`Peer A -> Peer B`）的会话创建、绑定持久化、查询、删除与启动恢复，且对旧版不支持 `peer-host.cross-host-agent` 的 PeerHost 返回 `PEER_HOST_CROSS_HOST_UNSUPPORTED`。
  - 先依赖什么：1.4
  - 开始前先看：
    - `requirements.md` 需求 1、需求 5、需求 6
    - `design.md` §2.3.1、§3.2.1、§3.3.1、§3.3.2、§4.2.1
  - 主要改哪里：
    - `src/host/modules/peer-host/cross-host-binding-store.ts`（新建）
    - `src/host/modules/peer-host/cross-host-agent-runtime.ts`（新建：本 Host 作为 Agent Host 时的会话注册、隔离空 `cwd` 准备与 `PeerToolRelayBroker`）
    - `src/host/features/peer-host.ts`（接入上述组件与新 RPC）
    - `tests/peer-host-cross-host-lifecycle.spec.ts`（新建）
  - 这一步先不做什么：暂不实现 Hub 后台长轮询 `HubToolRelayManager`（放在 2.2），暂不接原生/CLI 工具注入（放在阶段 3）。
  - 怎么算完成：
    1. 三种 N-to-M 组合创建跨 Host 会话均生成合法 `CrossHostSessionBinding` 并落盘恢复。
    2. Agent Host 创建隔离空目录 `<stateDir>/cross-host-cwd/<bindingId>` 并写入 `.codingns-remote-workspace.txt` 说明文件；注销时自动清理。
    3. 缺少 `'peer-host.cross-host-agent'` 能力的旧版 PeerHost 被明确拒绝并返回稳定错误码。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-host-cross-host-lifecycle.spec.ts`
  - 对应需求：`requirements.md` 需求 1、需求 6 / 验收 6.1
  - 对应设计：`design.md` §2.3.1、§3.2.1、§3.2.2、§3.3.1、§3.3.2

- [x] 2.2 实现 Hub 居中转发的 Reverse Tool Relay（`HubToolRelayManager` + `PeerToolRelayBroker`）
  - 状态：DONE
  - 这一步到底做什么：完成当 Agent Host $A \neq \text{local}$ 时的出向长轮询中转通道——$A$ 侧 `PeerToolRelayBroker` 将工具调用排队并带双超时与中止监听，Hub 侧 `HubToolRelayManager` 仅在存在指向 $A$ 的绑定时拉取 `toolRelayPull`，校验 `bindingId` 归属后并发转发到本机或目标 PeerHost $W$ 的 `workspaceTool`，再经 `toolRelayReply` 回传结果。
  - 做完你能看到什么：`Local 工作区 + PeerHost Agent` 与 `PeerHost A 工作区 + PeerHost B Agent` 都能在零反向端口、零凭据共享下并发完成工具调用；断线、超时或用户中止时快速失败不卡死。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 5、非功能需求 1 & 2
    - `design.md` §2.3.2（路径 B）、§3.3.2（`toolRelayPull`/`toolRelayReply`）、§4.2.2、§5.3、§6.4
  - 主要改哪里：
    - `src/host/modules/peer-host/hub-tool-relay-manager.ts`（新建）
    - `src/host/modules/peer-host/cross-host-agent-runtime.ts`（补全并发 `PeerToolRelayBroker` 与超时/中止语义）
    - `src/host/features/peer-host.ts`（挂载 `HubToolRelayManager` 生命周期与禁用/移除清理）
    - `tests/peer-host-tool-relay.spec.ts`（新建）
  - 这一步先不做什么：不改前端 UI。
  - 怎么算完成：
    1. 模拟 `Local W + Peer A` 与 `Peer W + Peer A` 均可端到端完成并发多 `callId` 乱序工具调用。
    2. 伪造/未授权 `bindingId` 被 Hub 拒绝；无活跃绑定时 Hub 回到 `idle` 不发轮询。
    3. Hub 断线超过 `pickupTimeoutMs` 或信号中止时，等待中的工具调用迅速返回 `PEER_HOST_TOOL_BRIDGE_UNAVAILABLE` / `PEER_HOST_TOOL_ABORTED`。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-host-tool-relay.spec.ts`
  - 对应需求：`requirements.md` 需求 5 / 验收 5.1–5.5、非功能需求 1 & 2
  - 对应设计：`design.md` §2.3.2、§4.2.2、§5.3、§6.4

### 阶段检查

- [x] 2.3 阶段 2 检查点（N-to-M 后端通道闭环）
  - 状态：DONE
  - 这一步到底做什么：验证阶段 1 与阶段 2 的 Host 后端组合起来已完整打通 N-to-M 绑定与工具调用链路。
  - 做完你能看到什么：后端所有 N-to-M 数据面均可通过自动化测试稳定运行。
  - 先依赖什么：2.1、2.2
  - 开始前先看：`requirements.md`、`design.md`、`tasks.md`
  - 主要改哪里：仅修复阶段 2 遗留问题
  - 这一步先不做什么：不提前改 Client。
  - 怎么算完成：阶段 1 + 阶段 2 单测与 `pnpm run typecheck` 全通过。
  - 怎么验证：
    - `pnpm run typecheck && pnpm test -- tests/peer-host-cross-host-lifecycle.spec.ts tests/peer-host-tool-relay.spec.ts`
  - 对应需求：`requirements.md` 需求 1、需求 5
  - 对应设计：`design.md` §2.1、§4.2

---

## 阶段 3：跨 Agent 工具桥接（原生 DSH Agent + `cli-bridge` 外部 CLI Agent）

- [x] 3.1 实现原生 DSH Agent 跨 Host 工具注册与本地工具屏蔽（`CrossHostNativeTools`）
  - 状态：DONE
  - 这一步到底做什么：在 Agent Host 上通过 `dshContext.inject(['tools'], ...)` 注册 `peer_workspace_*` 原生工具，并通过 `createSessionPromptAdapter` 仅针对命中 `CrossHostAgentRuntime` 的会话注入远端工作区上下文提示词并从 `assembly.tools` 移除 DSH 本地文件/Shell 工具；同时从普通同 Host 会话的 `assembly.tools` 中过滤掉 `peer_workspace_*`。
  - 做完你能看到什么：原生 DSH Agent 运行跨 Host 会话时只能看到并调用 `peer_workspace_*` 操作远端工作区，而普通同 Host 会话完全看不到 `peer_workspace_*` 且保留全部本地工具。
  - 先依赖什么：2.3
  - 开始前先看：
    - `requirements.md` 需求 4（验收 4.1、4.5）
    - `design.md` §2.3.2、§3.1、§6.3
    - 参考现有实现：`src/host/features/cloud-computer.ts`、`src/dsh-capabilities/host/session-prompt-adapter.ts`
  - 主要改哪里：
    - `src/host/modules/peer-host/cross-host-native-tools.ts`（新建）
    - `src/host/features/peer-host.ts`（在 `start()` 装配并纳入 `context.resources` 释放）
    - `tests/peer-host-cross-host-native-tools.spec.ts`（新建）
  - 这一步先不做什么：不改外部 CLI 桥接，不改 Client。
  - 怎么算完成：
    1. 跨 Host 会话的 `assembly.tools` 包含 8 个 `peer_workspace_*` 且不包含本地 fs/bash 工具，`assembly.sections` 包含目标工作区路径、Host 名称与平台提示。
    2. 普通同 Host 会话的 `assembly.tools` 不包含任何 `peer_workspace_*`，原有本地工具完整保留。
    3. 模块停用时所有工具注册与 prompt 适配器干净释放。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-host-cross-host-native-tools.spec.ts`
  - 对应需求：`requirements.md` 需求 4 / 验收 4.1、4.5
  - 对应设计：`design.md` §2.3.2、§6.3

- [x] 3.2 扩展 `cli-bridge` 注入外部 CLI Agent 的 `peer_workspace_*` 工具与本地工具隔离
  - 状态：DONE
  - 这一步到底做什么：仿照 `cloud-computer-bridge-holder.ts` 建立独立于 `subagentBridge` 开关的 `peer-workspace-bridge-holder.ts`，在 `bridge-server.ts` 新增 `/v1/peer-workspace` 端点，并在 `injections.ts`、`mcp-stdio-entry.ts`、`pi-extension.ts`、`command-code-mod.ts` 中为命中跨 Host 绑定的外部 CLI 会话注入 `peer_workspace_*` 工具、远端工作区系统提示词以及（对 Claude Code）`--disallowedTools` 本地文件/Bash 屏蔽；确保 CLI 会话的 `cwd` 使用隔离空目录。
  - 做完你能看到什么：所有支持 `cli-bridge` 的外部 CLI Agent（`claude-code`、`codex`、`gemini`、`opencode`、`pi`、`command-code`、`antigravity`、`grok`、`codebuddy`、`qoder`、`mcode`、`kiro-cli`、`kimi`、`zcode`）在跨 Host 会话中自动获得 `peer_workspace_*` 工具且 `cwd` 锁定为空白隔离目录，普通同 Host 会话零变化。
  - 先依赖什么：2.3
  - 开始前先看：
    - `requirements.md` 需求 4（验收 4.2、4.3、4.4、4.5）
    - `design.md` §2.3.2、§3.3.3、§6.3
    - 参考现有实现：`src/host/cli-bridge/cloud-computer-bridge-holder.ts`、`src/host/cli-bridge/bridge-server.ts`、`src/host/cli-bridge/injections.ts`、`src/host/cli-bridge/mcp-stdio-entry.ts`
  - 主要改哪里：
    - `src/host/cli-bridge/peer-workspace-bridge-holder.ts`（新建）
    - `src/host/cli-bridge/bridge-server.ts`（新增 `/v1/peer-workspace` 路由）
    - `src/host/cli-bridge/injections.ts`（新增 `peerWorkspaceBridgeActive(sessionId)`、env 标记、提示词与 Claude `--disallowedTools` 合并）
    - `src/host/cli-bridge/mcp-stdio-entry.ts`（按 `CODINGNS_PEER_WORKSPACE_ENABLED=1` 暴露 8 个 `peer_workspace_*` 工具并转发 `/v1/peer-workspace`）
    - `src/host/cli-bridge/pi-extension.ts`（注册 8 个 `peer_workspace_*` 工具）
    - `src/host/cli-bridge/command-code-mod.ts`（注册 8 个 `peer_workspace_*` 工具）
    - `src/host/cli-adapters/feature.ts`（在跨 Host 会话上拒绝 `doubao` 并确保 `cwd` 解析优先取 `CrossHostAgentRuntime.getBySessionId(sessionId)?.scratchCwd`）
    - `tests/peer-host-cross-host-cli-bridge.spec.ts`（新建）
  - 这一步先不做什么：不改各外部 CLI Driver 的网络/流解析协议，不改前端 UI。
  - 怎么算完成：
    1. 即使 `subagentBridge` 关闭，跨 Host 会话的外部 CLI 仍能通过 `/v1/peer-workspace` 调用 8 个工具。
    2. 普通同 Host 会话中 `peerWorkspaceBridgeActive` 为 `false`，MCP/Pi/CommandCode 均不暴露 `peer_workspace_*`。
    3. `claude-code` 跨 Host 参数同时屏蔽内建文件/Bash 工具且保留既有 `Task`/`Agent` 屏蔽行为。
    4. `doubao` 在跨 Host 会话返回 `PEER_HOST_ADAPTER_CROSS_HOST_UNSUPPORTED`。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-host-cross-host-cli-bridge.spec.ts tests/cloud-computer-bridge.spec.ts`
  - 对应需求：`requirements.md` 需求 4 / 验收 4.2–4.5
  - 对应设计：`design.md` §2.3.2、§3.3.3、§6.3

### 阶段检查

- [x] 3.3 阶段 3 检查点（原生与外部 CLI Agent 工具面齐备）
  - 状态：DONE
  - 这一步到底做什么：确认原生 DSH Agent 与全部支持桥接的外部 CLI Agent 均具备严格按会话隔离的跨 Host 工具面，且无回归。
  - 做完你能看到什么：所有 Agent 侧桥接测试与既有 `cli-bridge` / `cloud-computer` 测试全绿。
  - 先依赖什么：3.1、3.2
  - 开始前先看：`requirements.md` 需求 4、`design.md` §6.3
  - 主要改哪里：仅修复阶段 3 遗留问题
  - 这一步先不做什么：不改 UI。
  - 怎么算完成：阶段 3 全部测试通过且现有桥接测试无回归。
  - 怎么验证：
    - `pnpm run typecheck && pnpm test -- tests/peer-host-cross-host-native-tools.spec.ts tests/peer-host-cross-host-cli-bridge.spec.ts`
  - 对应需求：`requirements.md` 需求 4
  - 对应设计：`design.md` §6.3

---

## 阶段 4：双平面路由、侧栏投影与右侧文件/Git/终端/调试联动

- [x] 4.1 升级 Host/Client 双平面路由与工作区锚点 ID 改写
  - 状态：DONE
  - 这一步到底做什么：在 `src/client/features/peer-host.ts` 和 `src/host/modules/peer-host/peer-host-native-protocol.ts` 中引入 `crossHostBindings` 查找：当请求的 `sessionId` 命中跨 Host 绑定时，按 `classifyPeerHostPlane` 将 Agent Plane 请求路由至 `agentHostId`（本机直走或远端代理），将 Workspace Plane 请求（`workspaceFiles/*`、`fileManagement/*`、`git/*`、`terminal/*`、`codingnsTerminal/*`、`terminal/status`、`debug/*`、`fileReferences/list`、`session/*WorkspacePath`、`officeToPdf/*`）路由至 `workspaceHostId` 并把会话 ID 改写为 `workspaceAnchorSessionId`、工作区 ID 改写为 `workspaceId`；同步处理 `session/fork` 继承跨 Host 绑定与 `fileManagement/session-changes` 回退工作区变更读取。
  - 做完你能看到什么：无论 `Peer -> Local`、`Local -> Peer` 还是 `Peer A -> Peer B`，打开跨 Host 会话后，聊天/模型/CLI 配置走 $A$，右侧文件、Git、终端、调试全部稳定命中 $W$ 且绝不静默回落本机。
  - 先依赖什么：2.3
  - 开始前先看：
    - `requirements.md` 需求 2、需求 6（验收 6.2、6.3）
    - `design.md` §2.1、§2.3.3、§3.2.4、§5.3、§6.2
  - 主要改哪里：
    - `src/host/modules/peer-host/peer-host-native-protocol.ts`（支持 Workspace Plane 锚点会话 ID 改写与反向还原）
    - `src/client/features/peer-host.ts`（双平面 `scopeForNativeRequest` / `scopeForPluginRequest` / `matchesScope` / `hooks.rpc` / `hooks.openStream` / `navigationScope` 按 Agent Host 刷新模型目录）
    - `src/host/features/file-management.ts`（`session-changes` 在跨 Host 锚点场景回退工作区 Git/已记录改动）
    - `tests/peer-host-dual-plane-routing.spec.ts`（新建）
  - 这一步先不做什么：不做 Composer 选择器交互 UI（放在阶段 5）。
  - 怎么算完成：
    1. 覆盖全部 3 种跨 Host 组合（Web Preboot Shim 与 Desktop Connection Routing 两条链路）的双平面路由单测通过。
    2. $W$ 离线时 Workspace Plane 请求明确返回不可达错误，绝不回落本机；$A$ 离线时右侧 $W$ 面板仍可正常请求。
    3. 既有 `tests/peer-host-*.spec.ts` 全部零回归。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-host-dual-plane-routing.spec.ts tests/peer-host-file-links.spec.ts tests/peer-host-model-navigation.spec.ts tests/peer-host-native-protocol.spec.ts`
  - 对应需求：`requirements.md` 需求 2 / 验收 2.1–2.6、需求 6 / 验收 6.2–6.3
  - 对应设计：`design.md` §2.1、§2.3.3、§3.2.4、§6.2

- [x] 4.2 实现跨 Host 会话侧栏投影、内部辅助资源隐藏与删除/归档同步
  - 状态：DONE
  - 这一步到底做什么：升级 `peer-host-native-projection.ts` 与 `peer-host-native-store-projection.ts`，将跨 Host 会话从其 Agent Host 内部隔离工作区摘出并归组投影到目标 Workspace $W$（含本机工作区与远端工作区两种目标），同时在侧栏隐藏内部隔离工作区和锚点会话；并接入归档/取消归档/永久删除的绑定联动。
  - 做完你能看到什么：用户新建跨 Host 会话或刷新页面后，该会话始终出现在目标工作区 $W$ 下方，侧栏干净无任何内部占位工作区或锚点会话。
  - 先依赖什么：4.1
  - 开始前先看：
    - `requirements.md` 需求 1（验收 1.2、1.5）
    - `design.md` §2.1、§4.1、§4.2.1
  - 主要改哪里：
    - `src/client/peer-host-native-projection.ts`
    - `src/client/peer-host-native-store-projection.ts`
    - `src/host/features/session-deletion.ts`（永久删除跨 Host 会话时同步清理绑定）
    - `tests/peer-host-cross-host-projection.spec.ts`（新建）
  - 这一步先不做什么：不做输入框按钮样式和交互逻辑（放在 5.1）。
  - 怎么算完成：
    1. 本机工作区下的远端 Agent 会话、远端工作区下的本机 Agent 会话、远端工作区 A 下的远端 Agent B 会话都能正确投影到目标工作区。
    2. 内部隔离工作区与锚点会话不会出现在原生侧栏快照中。
    3. 归档/取消归档/永久删除同步更新绑定表与侧栏投影。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-host-cross-host-projection.spec.ts`
  - 对应需求：`requirements.md` 需求 1 / 验收 1.2、1.5
  - 对应设计：`design.md` §2.1、§4.1、§4.2.1

### 阶段检查

- [x] 4.3 阶段 4 检查点（双平面与侧栏投影闭环）
  - 状态：DONE
  - 这一步到底做什么：确认所有 PeerHost 路由与侧栏投影测试全部通过，没有破坏任何既有 `spec006` 行为。
  - 做完你能看到什么：双平面路由与侧栏投影完全稳定，可进入最终 UI 交互接入。
  - 先依赖什么：4.1、4.2
  - 开始前先看：`requirements.md` 需求 1 & 2、`design.md` §6.2 & §6.5
  - 主要改哪里：仅修复阶段 4 遗留问题
  - 这一步先不做什么：不新增超出 Spec 范围的 UI。
  - 怎么算完成：全部 PeerHost 既有单测 + 阶段 4 新单测全绿。
  - 怎么验证：
    - `pnpm run typecheck && pnpm test -- tests/peer-host-*.spec.ts`
  - 对应需求：`requirements.md` 需求 1、需求 2
  - 对应设计：`design.md` §6.2、§6.5

---

## 阶段 5：Composer Agent Host 选择器 UI、侧栏徽章与全量验收

- [x] 5.1 实现输入框 Agent Host 选择器、侧栏 Agent Host 徽章与中英双语文案
  - 状态：DONE
  - 这一步到底做什么：在 `cli-slots.ts`（或独立组件 `cross-host-agent-selector.ts`）中为启用 `peerHost` 且存在就绪节点时的会话输入框增加 **Agent Host 选择器**（空白会话可切换任意支持跨 Host 的 Host 并触发 `peerHost/createCrossHostSession`，首条消息后锁定并显示只读徽章）；对跨 Host 会话中的不支持适配器（如 `doubao`）给出明确禁用/提示；并在侧栏为跨 Host 会话渲染 Agent Host 彩色小徽章；补齐中英双语 locale 文案。
  - 做完你能看到什么：用户在任意工作区点开新会话，即可直接在输入框选择用哪台 Host 的 Agent 执行（立即切换为该 Host 的 Agent 与模型目录），侧栏和输入框都能清晰看到执行 Host 标识，旧版不支持跨 Host 的 PeerHost 显示升级提示。
  - 先依赖什么：3.3、4.3
  - 开始前先看：
    - `requirements.md` 需求 1（验收 1.1、1.3、1.4）、需求 4（验收 4.4）、需求 6（验收 6.1）
    - `design.md` §2.3.1、§5.3
  - 主要改哪里：
    - `src/client/cross-host-agent-selector.ts`（新建）
    - `src/client/cli-slots.ts`（挂载 Agent Host 选择器、按 `agentHostId` 拉取目录、屏蔽跨 Host 不支持的适配器）
    - `src/client/peer-host-workspace-tag.ts`（补充跨 Host 会话行 Agent Host 徽章）
    - `src/client/locales/peerHost.ts`（补充中英双语文案）
    - `src/client/peer-host-management-api.ts`（封装新增 `peerHost/*` 跨 Host RPC 调用）
    - `tests/peer-host-cross-host-ui.spec.ts`（新建）
  - 这一步先不做什么：不修改 PeerHost 管理面板的原有凭据/连接流程，不修改非 `peerHost` 启用时的输入框布局。
  - 怎么算完成：
    1. 未启用 `peerHost` 或无已就绪 PeerHost 时，输入框不显示多余控件（对单 Host 用户零干扰）。
    2. 空白会话切换 Agent Host 能正确调用 `createCrossHostSession`、切换目录并导航；发完首条消息后选择器自动锁定为只读徽章。
    3. 不支持跨 Host 能力的旧版 PeerHost 呈禁用态并附可解释提示。
  - 怎么验证：
    - `pnpm run typecheck`
    - `pnpm test -- tests/peer-host-cross-host-ui.spec.ts`
  - 对应需求：`requirements.md` 需求 1 / 验收 1.1、1.3、1.4、需求 4 / 验收 4.4、需求 6 / 验收 6.1
  - 对应设计：`design.md` §2.3.1、§5.3

- [x] 5.2 全量仓库验证与开发记录沉淀
  - 状态：DONE
  - 这一步到底做什么：执行全仓库必须验证命令（类型检查、版本检查、能力矩阵检查、全量单测），补充 `docs/开发记录/YYYYMMDD-PeerHost跨Host调用Agent实现记录.md` 汇总实现决策与验证结果，并回写本 `tasks.md` 状态。
  - 做完你能看到什么：所有检查命令全绿，Spec 状态更新为完成，变更具备完整证据链。
  - 先依赖什么：5.1
  - 开始前先看：
    - `AGENTS.md`（Verification Commands 与 Document Rules）
    - `requirements.md` 成功定义
  - 主要改哪里：
    - `specs/spec024-PeerHost跨Host调用Agent/tasks.md`
    - `docs/开发记录/YYYYMMDD-PeerHost跨Host调用Agent实现记录.md`（按实施当日日期命名）
  - 这一步先不做什么：不擅自执行版本发布、提交、推送、打 tag 或触碰 Desktop Profile。
  - 怎么算完成：
    1. `pnpm run typecheck` 通过。
    2. `pnpm run version:check` 通过。
    3. `pnpm run capability:check` 通过。
    4. `pnpm test` 通过（若共享工作区存在其他并发会话的无关失败，如实记录范围，不篡改他人改动）。
  - 怎么验证：
    - `pnpm run typecheck && pnpm run version:check && pnpm run capability:check && pnpm test`
  - 对应需求：`requirements.md` 全部需求与成功定义
  - 对应设计：`design.md` 全部章节
