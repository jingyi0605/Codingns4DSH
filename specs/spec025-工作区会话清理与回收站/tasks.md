# 任务清单 - 工作区会话清理与回收站（人话版）

状态：Implemented

## 这份文档是干什么的

这份任务清单把「工作区会话清理与回收站」拆成 5 个清晰阶段，每一步都写清楚：

- 这一步到底做什么
- 做完你能看到什么
- 先依赖什么
- 开始前先看哪些文档
- 主要改哪里
- 这一步先不做什么
- 怎么验证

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
- 每做完一个任务，必须立刻更新这里

---

## 阶段 1：能力边界、共享契约与归档时间追踪

- [x] 1.1 扩展 DSH 能力边界层（附件存储探测 + 工作区恢复方法）
  - 状态：DONE
  - 这一步到底做什么：在 `src/dsh-capabilities/` 新增附件清理能力探测（拿到 `attachments.root` 和缓存目录），并给现有 `session-deletion-adapter.ts` 补上恢复会话需要用到的 `attachSession`、`archiveSession`、`pinSession` 结构探测，再同步能力矩阵与报告。
  - 做完你能看到什么：业务代码无需直接碰 DSH 内部类型，就能安全拿到附件根目录和工作区恢复能力，且 `pnpm run capability:check` 通过。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 4、需求 5、非功能需求 3
    - `design.md` §2.2「模块职责」、§3.1「核心组件」
    - `AGENTS.md`「Adding a capability or interface」
  - 主要改哪里：
    - `src/dsh-capabilities/types.ts`
    - `src/dsh-capabilities/matrix.ts`
    - `src/dsh-capabilities/routes.ts`
    - `src/dsh-capabilities/host/session-deletion-adapter.ts`
    - `src/dsh-capabilities/host/attachment-cleanup-adapter.ts`（新建）
    - `tests/dsh-capabilities.spec.ts`
  - 这一步先不做什么：不写具体的回收站、删除或 UI 逻辑。
  - 怎么算完成：
    1. 新能力在矩阵和路由中注册完整，覆盖 `0.1.5-rc.3`、`0.1.6-alpha.2`、`0.1.7-rc.2` 及当前版本 fixture；
    2. 不支持的旧版本返回可解释诊断而非抛异常；
    3. 能力报告已重新生成且检查通过。
  - 怎么验证：
    - `pnpm run capability:report && pnpm run capability:check`
    - `pnpm test -- tests/dsh-capabilities.spec.ts`
  - 对应需求：`requirements.md` 需求 4、需求 5、非功能需求 3
  - 对应设计：`design.md` §2.2、§3.1

- [x] 1.2 定义 `sessionCleanup/*` 共享契约与本地归档时间记录器
  - 状态：DONE
  - 这一步到底做什么：定义列表筛选、列表项、回收站清单、批量结果和错误码的共享 TypeScript 类型；同时写一个轻量的 `ArchiveTimestampTracker`，监听 DSH 原生 `workspace/session-archived` 和 `workspace/session-unarchiving` 事件，把准确归档时间原子写入 `session-archive-timestamps.json`。
  - 做完你能看到什么：Host 和 Client 有了统一的契约；以后只要用户在 DSH 归档或取消归档会话，插件状态目录就会准确记录或清除对应的时间戳。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 1（验收 1.3）
    - `design.md` §3.2「数据结构」、§3.3「接口契约」、§4.1「数据关系」
  - 主要改哪里：
    - `src/shared/contracts/session-cleanup.ts`（新建）
    - `src/host/session-cleanup/archive-timestamps.ts`（新建）
    - `tests/session-cleanup-archive-timestamps.spec.ts`（新建）
  - 这一步先不做什么：暂不接入 RPC 注册，暂不写删除或回收站文件移动逻辑。
  - 怎么算完成：
    1. 归档事件触发后时间戳原子落盘，取消归档后正确移除；
    2. 重复归档同一会话不会覆盖已有记录；
    3. 单元测试覆盖事件监听、重启重载与损坏文件兜底。
  - 怎么验证：
    - `pnpm test -- tests/session-cleanup-archive-timestamps.spec.ts`
  - 对应需求：`requirements.md` 需求 1 / 验收 1.3
  - 对应设计：`design.md` §3.2、§3.3、§4.1

### 阶段检查

- [x] 1.3 阶段 1 检查点
  - 状态：DONE
  - 这一步到底做什么：确认能力层、共享类型和归档时间追踪都已稳定，通过类型检查和定向单测。
  - 做完你能看到什么：基础地基完全打牢，没有类型错误和能力门禁告警。
  - 先依赖什么：1.1、1.2
  - 开始前先看：`requirements.md`、`design.md` §1-§3
  - 主要改哪里：本阶段相关文件
  - 这一步先不做什么：不提前写 UI 或外部 Agent 清理。
  - 怎么算完成：
    1. `pnpm run typecheck` 通过；
    2. `pnpm run capability:check` 通过；
    3. 阶段 1 新增单测全部通过。
  - 怎么验证：
    - `pnpm run typecheck && pnpm run capability:check && pnpm test -- tests/dsh-capabilities.spec.ts tests/session-cleanup-archive-timestamps.spec.ts`
  - 对应需求：`requirements.md` 需求 1、需求 5、非功能需求 3
  - 对应设计：`design.md` §2.2、§3.1、§3.2

---

## 阶段 2：用户对话附件识别与全局零引用 GC

- [x] 2.1 实现用户对话附件提取器与零引用安全 GC 服务
  - 状态：DONE
  - 这一步到底做什么：写一个专门的附件模块：一方面从 DSH 会话日志（兼容 `.jsonl` 和多帧 `.jsonl.zstd`）中只提取 `user/message`（`source.kind === 'user'`）里的 `attachmentId`（`sha256:...`）；另一方面在清空回收站时，对剩余所有存活会话与未清空回收站条目做单次短路扫描，只物理删除全局零引用的图片对象、文件对象、文件别名目录与图片缩放缓存。
  - 做完你能看到什么：能准确列出一条会话里用户上传的图片/文件大小，并且彻底清空时只删真正不再被任何会话使用的附件，绝不误删工作区代码和共享附件。
  - 先依赖什么：1.3
  - 开始前先看：
    - `requirements.md` 需求 5（全部验收标准）、非功能需求 1
    - `design.md` §2.3.4「彻底删除与清空回收站」、§6.1、§6.2
  - 主要改哪里：
    - `src/host/session-cleanup/attachments.ts`（新建）
    - `tests/session-cleanup-attachments.spec.ts`（新建）
  - 这一步先不做什么：不在这里做会话目录移动或外部 Agent 清理。
  - 怎么算完成：
    1. 正确提取纯文本 JSONL 与 `.jsonl.zstd` 中用户发送的附件，忽略助手消息/工具调用中的路径；
    2. 两个会话共用同一 `sha256` 附件时，删掉其中一个后物理文件完好保留，两个都彻底清空后物理文件与别名目录和缓存被彻底移除；
    3. 扫描中任一存活会话读取报错时，保守中止物理删除并返回告警。
  - 怎么验证：
    - `pnpm test -- tests/session-cleanup-attachments.spec.ts`
  - 对应需求：`requirements.md` 需求 5 / 验收 5.1-5.4
  - 对应设计：`design.md` §2.3.4、§6.1、§6.2

---

## 阶段 3：17 个外部 Agent 分级关联清理与恢复引擎

- [x] 3.1 实现外部 Agent 清理注册表与 Tier 1 通用文件型处理器
  - 状态：DONE
  - 这一步到底做什么：搭建 `ExternalSessionCleanupRegistry` 接口（`inspect` / `moveToTrash` / `restoreFromTrash` / `purgePermanent`），先实现 60 秒活跃写窗口保护、跨盘安全移动辅助，以及文件/目录型处理器：`claude-code`、`pi`、`codebuddy`、`workbuddy`、`command-code`、`gemini`、`mcode`、`antigravity`、`cursor-cli`、`qoder`/`qoder-cn`。
  - 做完你能看到什么：这些外部 Agent 的原生会话文件、同名附属目录及 Antigravity 的 `brain`/`conversations/*.db`/`annotations` 都能校验后移入回收站并完整恢复，同时不会碰 `history.jsonl` 等共享文件。
  - 先依赖什么：1.3
  - 开始前先看：
    - `requirements.md` 需求 3（全部验收标准）、需求 4
    - `design.md` §3.2.3「17 个外部 Agent 清理处理器矩阵」、§5.2「处理策略」
  - 主要改哪里：
    - `src/host/session-cleanup/external/types.ts`（新建）
    - `src/host/session-cleanup/external/fs-utils.ts`（新建）
    - `src/host/session-cleanup/external/claude.ts`（新建）
    - `src/host/session-cleanup/external/antigravity.ts`（新建）
    - `src/host/session-cleanup/external/generic-file-handlers.ts`（新建）
    - `src/host/session-cleanup/external/registry.ts`（新建）
  - 这一步先不做什么：暂不在本步处理需要读写 SQLite 索引的 Codex/Grok 和调用 CLI 的 OpenCode（放在 3.2）。
  - 怎么算完成：
    1. 校验每个目标的会话 ID 匹配、路径在权威目录内且非 symlink；
    2. 近 60 秒有写入的文件返回活跃跳过；
    3. 移入回收站后原路径干净，恢复后原路径文件与子目录完好还原。
  - 怎么验证：
    - 编写并运行本批处理器的单元测试（汇总在 `tests/session-cleanup-external.spec.ts`）。
  - 对应需求：`requirements.md` 需求 3 / 验收 3.1、3.4
  - 对应设计：`design.md` §3.2.3、§5.2

- [x] 3.2 实现 Codex catalog / Grok 检索库、OpenCode CLI 与 Tier 3 降级处理器
  - 状态：DONE
  - 这一步到底做什么：补齐剩余外部 Agent：
    1. `codex`：移动 rollout 文件（`.jsonl`/`.jsonl.zst`），并用 Node 内置 `DatabaseSync` 从 `<CODEX_HOME>/sqlite/{codex,codex-dev}.db` 的 `local_thread_catalog` 摘除对应行备份进 manifest，恢复时回写；
    2. `grok`：移动会话及子代理目录，并用 `DatabaseSync` 从 `session_search.sqlite` 的 `session_docs` 摘除行备份到 `grok_search.json`，恢复时回写；
    3. `opencode`：移入回收站阶段保留外部会话并标记 `cli-pending`，清空回收站阶段执行 `opencode session delete <id>`；
    4. Tier 3（`kimi`、`zcode`、`kiro-cli`、`doubao`）：明确返回 `unsupported` 与可读原因，仅删 DSH 侧。
  - 做完你能看到什么：全部 17 个外部 Agent 都有明确、经过验证的关联清理策略，且 Codex/Grok 恢复后原客户端列表与搜索都能找回会话。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md` 需求 3（验收 3.1-3.4）
    - `design.md` §3.2.3、§5.2、§6.3
  - 主要改哪里：
    - `src/host/session-cleanup/external/codex.ts`（新建）
    - `src/host/session-cleanup/external/grok.ts`（新建）
    - `src/host/session-cleanup/external/opencode.ts`（新建）
    - `src/host/session-cleanup/external/registry.ts`
    - `tests/session-cleanup-external.spec.ts`（新建/完善）
  - 这一步先不做什么：不修改各外部 Agent 原有的运行时 driver 执行逻辑。
  - 怎么算完成：
    1. Codex/Grok 在临时 SQLite 夹具上通过「摘除 -> 确认行消失 -> 恢复 -> 行完整回来」单测；
    2. OpenCode 通过「移入回收站不调 CLI -> 恢复仍可用」和「清空回收站调 CLI（mock 进程）」单测；
    3. Tier 3 四个适配器均返回清晰降级说明。
  - 怎么验证：
    - `pnpm test -- tests/session-cleanup-external.spec.ts`
  - 对应需求：`requirements.md` 需求 3 / 验收 3.1-3.4
  - 对应设计：`design.md` §3.2.3、§5.2、§6.3

### 阶段检查

- [x] 3.3 阶段 3 检查点
  - 状态：DONE
  - 这一步到底做什么：确认附件 GC 与全部 17 个外部 Agent 清理处理器都通过测试且零类型错误。
  - 做完你能看到什么：除主编排服务和 UI 外，所有高风险底层操作模块都已单独验证通过。
  - 先依赖什么：2.1、3.2
  - 开始前先看：`design.md` §6「正确性属性」
  - 主要改哪里：阶段 2、3 相关文件
  - 这一步先不做什么：不加新适配器或额外设置项。
  - 怎么算完成：
    1. 附件 GC 与外部清理单元测试全部通过；
    2. `pnpm run typecheck` 通过。
  - 怎么验证：
    - `pnpm run typecheck && pnpm test -- tests/session-cleanup-attachments.spec.ts tests/session-cleanup-external.spec.ts`
  - 对应需求：`requirements.md` 需求 3、需求 5
  - 对应设计：`design.md` §3.2.3、§6.1-§6.4

---

## 阶段 4：Host 会话目录聚合、回收站编排服务与 RPC 接入

- [x] 4.1 抽出 `spec021` 共享锁定与清理原语并实现回收站存储与目录聚合
  - 状态：DONE
  - 这一步到底做什么：让 `SessionDeletionService` 共享其 `admissionGuard` 和按 `sessionId` 的串行队列给新服务（不改变现有 `spec021` 的任何行为）；同时实现 `TrashStore`（原子读写 `manifest.json`、损坏隔离、列表读取）和 `SessionCleanupCatalog`（聚合本地会话、子代理归组、工作区、归档时间、外部支持等级与多维过滤）。
  - 做完你能看到什么：Host 能稳定列出本机所有原生/外部会话并按工作区、归档状态、归档时间、Agent 类型和关键词过滤；回收站目录结构可独立读写验证。
  - 先依赖什么：3.3
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2、需求 4
    - `design.md` §2.3.1「列表加载与筛选」、§3.1、§3.2.1、§3.2.2
  - 主要改哪里：
    - `src/host/session-deletion/service.ts`（仅最小化暴露共享队列/准入守卫）
    - `src/host/session-cleanup/trash-store.ts`（新建）
    - `src/host/session-cleanup/catalog.ts`（新建）
  - 这一步先不做什么：不破坏 `spec021` 现有测试，不写前端页面。
  - 怎么算完成：
    1. 现有 `spec021` 全部测试保持绿灯；
    2. `SessionCleanupCatalog` 能正确归组子代理、区分精准与估算归档时间、识别并标示非 JSONL 后端。
  - 怎么验证：
    - `pnpm test -- tests/session-deletion*.spec.ts`
  - 对应需求：`requirements.md` 需求 1
  - 对应设计：`design.md` §2.3.1、§3.1、§3.2.1

- [x] 4.2 实现 `SessionTrashService` 主编排与 `sessionCleanup/*` Host Feature 注册
  - 状态：DONE
  - 这一步到底做什么：实现 `SessionTrashService`（串联 `list`、`previewTrash`、`trash`、`listTrash`、`restore`、`purge`/`emptyTrash`），完整接入准入锁、跨进程写锁、原子回滚、派生清理、`cli-sessions.json` 同步与回收站清空时的孤立附件 GC；创建 `src/host/features/session-cleanup.ts` 注册 `sessionCleanup/*` 本地所有者 RPC，并在 Host 启动装配中挂载。
  - 做完你能看到什么：整条 Host 侧端到端业务闭环彻底跑通，从过滤列表 -> 预览 -> 移入回收站 -> 恢复 -> 彻底清空与附件 GC 全部可通过 RPC 调用并有完备单测验证。
  - 先依赖什么：4.1
  - 开始前先看：
    - `requirements.md` 需求 1-6
    - `design.md` §2.3.2、§2.3.3、§2.3.4、§3.3、§4.2、§5
  - 主要改哪里：
    - `src/host/session-cleanup/service.ts`（新建）
    - `src/host/features/session-cleanup.ts`（新建）
    - `src/host/index.ts`（装配 Feature）
    - `src/host/rpc.ts`（若需白名单或路由确认）
    - `tests/session-cleanup-trash-service.spec.ts`（新建）
  - 这一步先不做什么：暂不写前端 React 组件。
  - 怎么算完成：
    1. 覆盖完整主链路与异常路径单测：过滤、批量移入回收站、活跃跳过、子代理级联、恢复与冲突回滚、彻底清空与零引用附件 GC、非本地所有者拦截；
    2. `api-session/removed` 事件正确触发，`cli-sessions.json` 在移入回收站时移除、恢复时完整写回。
  - 怎么验证：
    - `pnpm test -- tests/session-cleanup-trash-service.spec.ts`
  - 对应需求：`requirements.md` 需求 1-6
  - 对应设计：`design.md` §2.3、§3.3、§4.2、§5

### 阶段检查

- [x] 4.3 阶段 4 检查点
  - 状态：DONE
  - 这一步到底做什么：验证整个 Host 侧实现稳定，不影响现有单条删除与其他 Host 模块。
  - 做完你能看到什么：所有 Host 侧单测和类型检查全部绿灯。
  - 先依赖什么：4.2
  - 开始前先看：`requirements.md`、`design.md` §7
  - 主要改哪里：阶段 4 相关文件
  - 这一步先不做什么：不跳进端到端真机调试。
  - 怎么算完成：
    1. `pnpm run typecheck` 通过；
    2. 所有 `session-cleanup*` 和 `session-deletion*` 单测通过。
  - 怎么验证：
    - `pnpm run typecheck && pnpm test -- tests/session-cleanup-*.spec.ts tests/session-deletion*.spec.ts`
  - 对应需求：`requirements.md` 需求 1-5
  - 对应设计：`design.md` §2-§6

---

## 阶段 5：前端「会话清理」设置入口、双 Tab 弹窗与整体验收

- [x] 5.1 补充中英文国际化文案并实现 `SessionCleanupDialog` 双标签弹窗
  - 状态：DONE
  - 这一步到底做什么：按项目国际化规范新增 `sessionCleanup` 中英文文案文件，编写 `src/client/session-cleanup-dialog.ts` 弹窗组件（包含「会话清理」与「回收站」两个标签页），支持多维过滤、全选/反选、外部清理勾选、预览二次确认、结果明细、活跃项一键转入 `spec021` 重启删除队列、回收站恢复与彻底清空，以及刷新原生会话列表与按需清空主视图。
  - 做完你能看到什么：在弹窗内可顺畅完成所有筛选、移入回收站、恢复和彻底清空交互，中英文切换自然，窄窗不挤压溢出。
  - 先依赖什么：4.3
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2、需求 4、需求 6
    - `docs/开发规范/20260922-设置选项与表单开发规则.md`
    - `docs/开发规范/20260930-前端文案国际化规范.md`
  - 主要改哪里：
    - `src/client/locales/sessionCleanup.ts`（新建）
    - `src/client/locale.ts`（注册新文案模块）
    - `src/client/session-cleanup-dialog.ts`（新建）
  - 这一步先不做什么：不改动无关模块设置页或原生会话行右键删除交互。
  - 怎么算完成：
    1. 所有界面文案走 i18n，中英文 key 完全对称；
    2. 异步提交期间禁用按钮并展示明确状态，不阻塞外部设置页；
    3. 移入回收站或恢复完成后调用原生列表刷新适配器，且仅当主视图停留在被清理会话时清空主视图。
  - 怎么验证：
    - `pnpm run typecheck`
  - 对应需求：`requirements.md` 需求 1、需求 2、需求 4、需求 6
  - 对应设计：`design.md` §2.1、§3.1、§3.3

- [x] 5.2 在「工作区会话增强」面板挂载「会话清理」入口并补齐前端组件测试
  - 状态：DONE
  - 这一步到底做什么：在 `src/client/features/workspace-session-enhancement-panel.ts` 中参照「用量查询」设置入口样式，新增「会话清理」设置行与管理弹窗打开按钮（模块停用或不可写时自动灰显禁用），并编写前端组件测试覆盖关键交互与 i18n。
  - 做完你能看到什么：打开设置页 ->「工作区会话增强」即可看到「会话清理」入口，点击弹出完整管理弹窗。
  - 先依赖什么：5.1
  - 开始前先看：
    - `requirements.md` 需求 6
    - `docs/开发规范/20260922-设置选项与表单开发规则.md`
    - `src/client/features/workspace-session-enhancement-panel.ts`
  - 主要改哪里：
    - `src/client/features/workspace-session-enhancement-panel.ts`
    - `tests/session-cleanup-ui.spec.ts`（新建）
  - 这一步先不做什么：不新增多余的设置持久化开关字段破坏已有配置兼容。
  - 怎么算完成：
    1. 面板遵守单列布局、未启用灰显禁用、无 React #185 快照抖动；
    2. 组件测试覆盖打开弹窗、过滤、移入回收站、切换回收站恢复/清空及停用态禁用。
  - 怎么验证：
    - `pnpm test -- tests/session-cleanup-ui.spec.ts tests/client-entry.spec.ts`
  - 对应需求：`requirements.md` 需求 6
  - 对应设计：`design.md` §2.1、§7.2

### 最终检查

- [x] 5.3 最终验收与全量门禁检查
  - 状态：DONE
  - 这一步到底做什么：运行仓库全部验证命令，逐项核对 `requirements.md` 全部验收标准，补齐开发记录文档并回写本 Spec 状态。
  - 做完你能看到什么：代码、测试、能力报告、版本检查与 Spec 状态全部齐平，可交付评审。
  - 先依赖什么：5.2
  - 开始前先看：
    - `requirements.md` 全部需求与成功定义
    - `design.md` §7.4「验证映射」
    - `AGENTS.md`「Verification Commands」
  - 主要改哪里：
    - `specs/spec025-工作区会话清理与回收站/*.md`（状态回写）
    - `docs/开发记录/YYYYMMDD-工作区会话清理与回收站实现记录.md`（新建）
  - 这一步先不做什么：不擅自启动 Stage0、不触碰 Desktop Profile、不提交或发版。
  - 怎么算完成：
    1. `pnpm run typecheck`、`pnpm run version:check`、`pnpm run capability:check`、`pnpm test` 全部通过；
    2. 需求、设计、任务与测试证据逐项一一对应；
    3. 如有需要真机 Stage0 验收的项目，明确列出步骤等用户确认。
  - 怎么验证：
    - `pnpm run typecheck && pnpm run version:check && pnpm run capability:check && pnpm test`
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
