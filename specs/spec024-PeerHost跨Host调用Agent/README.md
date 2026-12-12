# spec024 - PeerHost 跨 Host 调用 Agent

状态：Implemented（已完成并验证）

本目录定义 **PeerHost 跨 Host 调用 Agent（Cross-Host Agent Invocation）** 的完整规格：在启用 `peerHost` 多机聚合后，支持 **N-to-M 跨 Host 协同**——任意 Host（本机或任意已就绪 PeerHost）的工作区，均可指定另一台 Host（本机或另一台已就绪 PeerHost）上的原生 DSH Agent 或外部 CLI Agent 来处理对话，同时该会话的**文件浏览/编辑、Git、终端、调试面板**以及 Agent 发起的工作区文件/搜索/命令操作，始终作用在工作区所在的 Host 上。

## 文档导航

- [requirements.md](./requirements.md)：业务背景、术语表、范围边界、6 项核心功能需求、非功能需求与可量化成功定义
- [design.md](./design.md)：双平面路由架构（Agent Plane / Workspace Plane）、Hub 居中代理的 N-to-M 工具桥接模型、工作区锚点会话（Workspace Anchor Session）、数据结构、RPC/桥接接口契约、错误处理与正确性不变量
- [tasks.md](./tasks.md)：按 5 个阶段拆解的可执行任务清单（含真实文件路径、依赖关系、单测与验证命令）
- [docs/README.md](./docs/README.md)：补充文档目录说明

## 核心设计决策（已与用户确认）

1. **N-to-M 跨 Host 方向**：统一支持三种跨 Host 组合——「PeerHost 工作区 + 本机 Agent」「本机工作区 + PeerHost Agent」「PeerHost A 工作区 + PeerHost B Agent」，并保持常规同 Host 会话（`agentHostId === workspaceHostId`）行为零变化。
2. **会话归属与双平面路由**：跨 Host 会话的对话数据、模型状态与 Provider 会话绑定原生托管在 **Agent Host** 上（以独立空白隔离目录作为本地 `cwd`）；在侧栏中投影归属于 **Workspace Host** 的目标工作区下，并带清晰的 Agent Host 标签。对话与 Agent 协议（`session/*`、`cli/*`、`models/*`、`userQuestions/*`、`$events`）走 Agent Host；右侧文件、Git、终端、调试（`workspaceFiles/*`、`fileManagement/*`、`git/*`、`terminal/*`、`codingnsTerminal/*`、`debug/*`）走 Workspace Host（通过工作区锚点会话兼容 DSH 原生 Session 级 lookup）。
3. **PeerHost Remote Tool Bridge（Hub 居中转发）**：通过 `peer_workspace_*` 工具集向 Agent Host 上的原生 DSH Agent（`tools.register` + `session-prompt-adapter` 屏蔽本地文件/Shell 工具）与外部 CLI Agent（复用独立于 `subagentBridge` 的 `cli-bridge` MCP / Extension / Mod 注入）提供受控的远端工作区文件读写编辑、搜索、Git 与命令执行能力。当 Agent Host 为本机时直接经现有 `httpProxy` 调用 Workspace Host；当 Agent Host 为远端 PeerHost 时，由本机 Hub 主动建立出向拉取通道（Reverse Tool Relay）代为转发到目标 Workspace Host，**PeerHost 之间无需互通、无需交换凭据、无需反向开端口**。
4. **向后兼容与渐进降级**：PeerHost 握手能力表新增 `'peer-host.cross-host-agent'`；对尚未升级插件的旧版 PeerHost 返回结构化 `PEER_HOST_CROSS_HOST_UNSUPPORTED` 诊断，不影响既有 `spec006` 聚合能力。
