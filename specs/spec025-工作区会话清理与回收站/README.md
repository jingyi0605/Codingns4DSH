# spec025 - 工作区会话清理与回收站

状态：Implemented（已完成并验证）

本目录定义 **工作区会话增强 -> 会话清理与回收站（Session Cleanup & Trash）** 的完整规格：在「工作区会话增强」设置面板中新增会话清理入口，支持列出本机 DSH 中新建的全部原生与外部 Agent 会话，按工作区、归档状态、归档时间、Agent 类型及关键词进行多维过滤，并参考 `yetone/magpie` 的安全回收站模型实现 **移入回收站（可恢复） -> 手动彻底清空** 的全链路清理，覆盖 DSH 会话日志、会话派生缓存与检索库、用户发送的对话附件（零引用 GC），以及外部 Agent 对应原生会话的关联清理。

## 文档导航

- [requirements.md](./requirements.md)：业务背景、术语表、范围边界、6 项功能需求、非功能需求与成功定义
- [design.md](./design.md)：整体架构、复用 `spec021` 的安全底座、归档时间本地记录、回收站目录与 `manifest.json` 结构、两阶段孤立附件 GC、17 个外部 Agent 分级清理矩阵、RPC 契约、状态流转与测试策略
- [tasks.md](./tasks.md)：按 5 个阶段拆解的人话版可执行任务清单（含真实文件路径、依赖、明确边界与验证命令）
- [docs/README.md](./docs/README.md)：补充调研与联调文档目录说明

## 已确认的核心设计决策

1. **归档时间口径**：监听 DSH 原生 `workspace/session-archived` 与 `workspace/session-unarchiving` 事件，在插件状态目录持久化准确归档时间；历史已归档会话回退使用会话最后活跃时间（`updatedAt`），并在 UI 明确标注「估算」。
2. **先入回收站、可恢复、再手动清空**：借鉴 `yetone/magpie`（`internal/sessions/manage.go`），批量清理默认先将 DSH 会话目录与文件/目录型外部 Agent 原生会话移入受控回收站目录并保留完整 `manifest.json`，支持单条/批量恢复；仅在用户显式触发「彻底删除 / 清空回收站」时物理销毁文件、执行全局零引用用户附件 GC，并调用不可逆外部 CLI（如 `opencode session delete <id>`）。
3. **活跃会话与不支持原生删除的外部 Agent 降级策略**：运行中/活跃会话自动跳过并在结果中标明原因，支持一键加入 `spec021` 的「下次重启时删除」队列；无安全原生删除能力的外部 Agent（如独占 SQLite 的 ZCode、云端豆包等）仅清理 DSH 侧并在列表与报告中明确标注原因。
4. **严格保护工作区代码与共享附件**：附件清理严格限定为 `user/message`（`source.kind === 'user'`）中引用的 `DSH_HOME/attachments/v1` 内容寻址对象，且必须在清空回收站前核验全局零引用；绝不触碰工作区项目文件或 Agent 修改的文件。
