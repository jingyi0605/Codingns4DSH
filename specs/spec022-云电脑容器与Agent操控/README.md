# spec022 - 云电脑容器与 Agent 操控

本目录定义「云电脑容器与 Agent 操控（Cloud Computer）」可选模块的完整规格，包括独立 Docker 云电脑镜像与双账号隔离守护进程、容器内内容寻址增量快照与本地 `.deb` 缓存 apt 回放、多云电脑 IP/端口/配对码对接、排他会话锁定机制、跨 Agent 统一操控能力，以及左下角 PeerHost 管理页面中的桌面查看与接管界面。

## 文档导航

- [requirements.md](./requirements.md)：业务背景、范围边界、6 项核心功能需求、非功能需求与可量化成功定义
- [design.md](./design.md)：整体架构、双账号容器模型、帧流 + RPC 交互链路、增量快照与 apt 回放模型、排他会话锁状态机、独立 Agent 桥接与 PeerHost 面板扩展设计
- [tasks.md](./tasks.md)：按 5 个阶段拆解的可执行任务清单（含真实文件路径、依赖关系、`*.spec.ts` 测试与验证方式）
- [docs/20261211-需求覆盖矩阵.md](./docs/20261211-需求覆盖矩阵.md)：原始需求与确认决策的完整覆盖追踪表
- [docs/README.md](./docs/README.md)：补充文档目录说明

## 核心设计决策（已与用户确认并完成复核修订）

1. **容器形态与双账号隔离**：借鉴 `/Volumes/MacData/Users/jackson/Code/openteam/` 的桌面与浏览器栈（`Xvfb` + `XFCE4` + `Thunar` + `xfce4-terminal` + `Chromium/CDP/Playwright` + `xdotool/xclip`），抽离为独立无外部平台依赖的 Docker 部署套件（`docker/cloud-computer/`，首期以仓库自构建 Dockerfile + Compose 交付）。容器内实行**双账号分离**：控制守护进程以 `root` 运行，专门负责快照管理、`/computer-store`（`0700 root:root`）保护与 `apt` 回放；全部桌面、浏览器、终端与文件操作降权以 `box`（uid 1000）执行。
2. **快照机制（含 apt 包回放）**：采用**容器内内容寻址增量快照**（SHA-256 去重 Blob + 命名 Manifest + 引用计数 GC），覆盖 `/workspace`、`/home/box`（含浏览器 Profile 与桌面配置）、`/usr/local` 及 `apt` 已安装包差量；通过 `apt`/`dpkg` 钩子将 `.deb` 包缓存至 `/computer-store/apt/archives/`，跳转时由 `root` 守护进程自动创建 `pre-jump` 安全快照，保留被排除目录，并优先使用本地 `.deb` 缓存完成 apt 差量回放。
3. **桌面查看与交互方案（方案 A）**：不依赖 `x11vnc`、`websockify`、noVNC 或额外 WebSocket 端口。查看统一走 DSH Host 精确 Fetch 路由（`/api/codingns/cloud-computer/frame`）转发容器 MJPEG / PNG 帧流，交互输入统一走 Host RPC 调用容器 `desktop/actions`，天然兼容本机、Desktop、LAN 代理、WebRTC 反代与 PWA，且无需 RFB 协议解析器。
4. **多机绑定、会话列表与排他锁**：支持绑定多台云电脑；管理界面同屏展示实时桌面、**容器内桌面会话列表**（每行标出占用它的 Agent 或用户）及快照管理；同一桌面会话同一时间仅允许 1 个 Agent 或 1 个用户写入，其余均强制只读。Agent 锁由 Host 监听轮次结束/中断主动释放（容器侧 5 分钟 TTL 兜底）。
5. **独立云电脑桥接与适配器范围**：外部 Agent 云电脑桥接**完全独立于 `subagentBridge`（子代理托管）开关**。已覆盖原生 DSH Agent + 12 个已接桥接外部适配器（`claude-code`、`codex`、`gemini`、`opencode`、`pi`、`command-code`、`antigravity`、`grok`、`codebuddy`、`qoder`、`mcode`、`kiro-cli`）；本期顺带调研并尝试补齐 `kimi` 与 `zcode` 的桥接；`doubao` 因底层消费级 App 协议不支持本地工具/MCP 注入，明确列为不支持。
6. **入口与可选性**：作为默认关闭的可选模块（`cloudComputer`）注册进 `FeatureRegistry`；同步扩展左下角账户菜单（`account-bar.ts`）与 PeerHost 管理面板，确保无论是否开启 `peerHost` 多机聚合模块，只要开启 `cloudComputer` 即可从左下角入口打开管理页。
