# 设计文档 - 工作区会话清理与回收站

状态：Implemented

## 1. 概述

### 1.1 目标

- 复用 `spec021` 已验证的本地所有者鉴权、准入保护、路径安全检查、跨进程写锁与派生清理能力，将其演进为可复用的底层原语，在不破坏现有右键单条永久删除体验的前提下支撑批量清理与回收站。
- 参考 `yetone/magpie`（`internal/sessions/manage.go`、`dsh.go`、`agy_manage.go`、`opencode_delete.go`、`codex_catalog.go`、`grok_search.go`），在 Host 侧实现原子可控的 **Trash -> Restore -> Purge/Empty** 生命周期，并覆盖 17 个外部 Agent 的分级关联清理。
- 针对 DSH `dsh-attachment-local` 的 SHA-256 内容寻址模型，设计「移入回收站仅记录清单、清空回收站时全局零引用扫描再物理删除」的两阶段附件 GC 机制，确保可恢复且零误删。
- 在「工作区会话增强」设置面板中以单列弹窗方式提供直观、低风险、双语一致的批量筛选与回收站管理界面。

### 1.2 覆盖需求

- `requirements.md` 需求 1、需求 2、需求 3、需求 4、需求 5、需求 6 及全部非功能需求

### 1.3 技术约束

- 后端：Node.js `>=24.22.3` Host（可直接使用内置 `node:sqlite` 的 `DatabaseSync` 安全读写 Codex/Grok 的小型 SQLite 索引，零新增原生依赖）
- 前端：React（严格遵守 `docs/开发规范/20260922-设置选项与表单开发规则.md` 与 `20260930-前端文案国际化规范.md`）
- 兼容 DSH 版本：`>=0.2.2-alpha.2`（重点验证 `0.3.0-rc.4`）；所有 DSH 服务探测收敛在 `src/dsh-capabilities/`
- 数据存储：
  - 回收站根目录：`<stateDirectory>/trash/sessions/<trashId>/`（若与 DSH `sessions` 根在同一文件系统则优先同盘原子 `rename`，跨盘自动降级为安全复制后移除）
  - 归档时间戳记录：`<stateDirectory>/session-archive-timestamps.json`（原子写入）
- 认证授权：沿用 `spec021` 的 `isCodingNsOwnerPeer(connection, peer) && localRequest === true`

## 2. 架构

### 2.1 系统结构

```text
[Client: 工作区会话增强设置面板]
  └─ WorkspaceSessionEnhancementPanel ("会话清理" 按钮 + 回收站计数摘要)
       └─ SessionCleanupDialog (双 Tab: 会话清理 / 回收站)
            ├─ 筛选与预览 / 批量移入回收站 / 活跃项一键转重启删除
            └─ 回收站列表 / 单条&批量恢复 / 单条彻底删除 / 清空回收站
                    │ (CodingNS Local-Owner RPC: sessionCleanup/*)
                    ▼
[Host: SessionCleanupFeature (src/host/features/session-cleanup.ts)]
  ├─ ArchiveTimestampTracker      ── 监听 workspace/session-archived & unarchiving 持久化 archivedAt
  ├─ SessionCleanupCatalog        ── 聚合 sessionPersistence + workspaceRegistry + cli-sessions.json + 子代理归组
  ├─ SessionTrashService          ── 编排 trashBatch / restoreBatch / purgeBatch / emptyTrash
  │    ├─ 复用 spec021 原语       ── admission-guard / target-locator / activity-inspector / cleanup
  │    ├─ ExternalSessionCleaner  ── 17 个外部 Agent 分级定位、移入回收站、恢复、CLI 永久删除
  │    └─ AttachmentGcService     ── 仅解析 user/message 附件 ID + 清空时单次全局零引用扫描删除
  └─ DSH 能力边界层 (src/dsh-capabilities/)
       ├─ session-deletion-adapter.ts (扩展: attachSession / archiveSession / pinSession 恢复能力)
       └─ attachment-cleanup-adapter.ts (新增: 探测 attachments.root 与 cacheRoot)
```

### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `src/dsh-capabilities/host/attachment-cleanup-adapter.ts` | 结构探测 DSH 本地附件存储根与缓存根，解析 `sha256` 对象/别名/缩放缓存路径 | `dshContext` | `DshAttachmentCleanupAdapter \| undefined` |
| `src/dsh-capabilities/host/session-deletion-adapter.ts` | 在现有删除能力上补充恢复所需的 `workspace.attachSession`、`archiveSession`、`pinSession` 探测 | `dshContext` | 扩展后的工作区与持久化适配器 |
| `src/shared/contracts/session-cleanup.ts` | 定义 `sessionCleanup/*` RPC 契约、筛选条件、列表项、外部清理分级、回收站条目、批量结果与错误码 | — | 共享类型与校验函数 |
| `src/host/session-cleanup/archive-timestamps.ts` | 监听 `workspace/session-archived` 与 `workspace/session-unarchiving`，维护 `session-archive-timestamps.json` | Host 事件 / 查询请求 | `Record<sessionId, number>` |
| `src/host/session-cleanup/catalog.ts` | 聚合本机全部持久化根会话、工作区、归档时间、子代理树、外部绑定与轻量体积估算 | 筛选条件、Host 服务 | `SessionCleanupListResult` |
| `src/host/session-cleanup/attachments.ts` | 提取 `user/message` 用户附件 `attachmentId`；清空时扫描存活会话与剩余回收站条目计算零引用孤立附件并安全删除 | 会话文件路径 / 待检 `sha256` 集合 | 附件清单 / GC 删除报告 |
| `src/host/session-cleanup/external/registry.ts` | 注册 17 个外部 Agent 的清理处理器，执行活跃检查、移入回收站、恢复与 Tier 2 CLI 删除 | 外部绑定记录、回收站目录 | `ExternalCleanupOutcome` |
| `src/host/session-cleanup/trash-store.ts` | 管理回收站目录结构、`manifest.json` 原子读写、跨盘安全 `move`、损坏条目隔离 | `TrashManifest` / 路径 | 持久化回收站条目 |
| `src/host/session-cleanup/service.ts` | 串联 `list`、`previewTrash`、`trash`、`listTrash`、`restore`、`purge`、`emptyTrash` 与 `spec021` 重启队列衔接 | RPC 请求 + callerKey | 结构化批量结果 |
| `src/client/session-cleanup-dialog.ts` | 「会话清理」与「回收站」双标签弹窗 UI、筛选器、二次确认预览、结果报告与原生视图刷新 | `FeaturePanelProps` 服务 | React 组件 |

### 2.3 关键流程

#### 2.3.1 列表加载与筛选（`sessionCleanup/list`）

1. 读取 `sessionPersistence.list()`，确认持久化后端类型（JSONL 正常支持；非 JSONL 标记 `backendUnsupported`）。
2. 通过 `header.parentSession` / `header.delegationDepth` 构建父子归组映射，只将根会话（及孤儿会话）作为顶层行，记录其 `descendantSubagentIds` 数量与合计字节数。
3. 叠加 `workspaceRegistry.list()`、`archivedSessionIds`、`pinnedSessionIds`，再叠加 `ArchiveTimestampTracker`：若已归档且存在本地记录，标记 `archivedAtSource: 'recorded'`；否则回退 `updatedAt` 并标记 `archivedAtSource: 'estimated'`。
4. 叠加 `cli-sessions.json`（及必要时的轻量化 `sessionStore` 内存索引），匹配外部 Agent 适配器 ID、分级（`tier1-trash` / `tier2-cli-on-purge` / `tier3-dsh-only`）与已知 `rawStoreRef`。
5. 执行内存筛选（工作区、归档状态、归档时间区间、Agent 类型、关键词）与排序（默认按归档时间/更新时间倒序），同时返回当前回收站摘要计数与总占用体积。

#### 2.3.2 移入回收站（`sessionCleanup/trash`）

1. 按 `sessionId` 逐条进入与 `spec021` 共享的串行队列，避免与单条删除或并发清理冲突。
2. 对每条目标会话（含其级联子代理）：
   - 校验本地路径安全（复用 `locateAndVerifyTarget`）与 DSH 活跃状态（复用 `inspectSessionActivityAndLineage`）；
   - 若勾选关联外部清理且存在绑定，先由对应 `ExternalSessionCleanupHandler` 检查外部活跃写窗口（60s）与路径/索引可读性；
   - 若任一侧活跃，记录为 `skipped-active`（若仅 DSH 运行时持有且支持重启回放，标注 `canQueueRestartDeletion: true`），继续处理下一条。
3. 在持有 DSH 进程内准入预留与跨进程 `acquireWriteLease` 的状态下：
   - 先解析该会话及子代理的 `user/message` 提取用户附件 `attachmentId` 清单（暂不删磁盘附件对象）；
   - 创建回收站条目目录 `<trashRoot>/<trashId>/`（含 `dsh/`、`external/`）；
   - 若为 Tier 1 外部 Agent，先执行索引摘除备份（如 Grok `session_search.sqlite` 行写入 `grok_search.json`、Codex `codex.db` 行记入 manifest），再将外部文件/目录移入 `external/`；
   - 将 DSH 会话目录及级联子代理目录原子移入 `dsh/`；
   - 原子写入完整 `manifest.json`（包含原路径、工作区/归档/置顶、`archivedAt`、`cliSessionRecord` 完整副本、附件清单、外部迁移映射、Tier 2 待清空标记）；
   - 复用 `executeDerivedCleanup` 清理 `workspaceRegistry`、`session_projcache`、`spill`、`sessionQuery` 与 `cli-sessions.json` 并移除本地 `archivedAt` 记录。
4. 任一步在 DSH 目录移动前失败则立即回滚外部移动与索引行，确保原子一致性；完成后广播 `api-session/removed` 并通知前端按需刷新列表/清空主视图。

#### 2.3.3 回收站恢复（`sessionCleanup/restore`）

1. 读取并校验 `<trashRoot>/<trashId>/manifest.json`（严格校验相对文件名无路径穿越，校验目标还原路径当前均不存在同名文件/目录，防止覆盖新会话）。
2. 先将 `dsh/` 内所有会话目录（先子代理后父会话或整体按原路径）移回原位；若中途失败则全部回滚回回收站。
3. 将 `external/` 内 Tier 1 文件/目录移回原位；若失败则回滚全部外部与 DSH 文件回回收站。
4. 恢复外部索引行（Codex `local_thread_catalog`、Grok `session_docs`）。
5. 恢复 DSH 元数据：
   - 重新挂回原工作区（若原工作区仍存在则调用 `workspace.attachSession(sessionId)`，否则挂回默认工作区并在结果中提示 `workspaceFallback: true`）；
   - 若原状态为已归档，调用 `archiveSession` 并恢复 `archivedAt`；若原状态为置顶，调用 `pinSession`；
   - 将 `manifest.cliSessionRecord` 写回 `cli-sessions.json`（通过 `CodingNsCliSessionStore.upsert` 或文件原子写入）。
6. 全部恢复完成后删除 `<trashRoot>/<trashId>/` 目录并刷新原生列表（DSH 投影缓存与全文索引按原生懒重建机制自动恢复）。

#### 2.3.4 彻底删除与清空回收站（`sessionCleanup/purge` / `emptyTrash`）

1. 锁定待彻底删除的回收站条目集合 `targets`，汇总所有条目的 `userAttachmentIds` 到待检查集合 `candidateIds`。
2. 对标记为 Tier 2（`opencode`）且 `includeExternal === true` 的条目，调用 `opencode session delete <providerSessionId>`（超时 30s）；若失败则记录外部错误但允许用户选择是否仍移除回收站条目（或保留条目重试）。
3. 物理递归删除 `targets` 对应的回收站条目目录。
4. 若 `candidateIds.size > 0` 且 `DshAttachmentCleanupAdapter` 可用：
   - 仅执行**一次**全局引用扫描：遍历所有当前存活的 DSH 会话日志（及回收站内未被本次清空的其他条目 `manifest.json`），一旦某 `sha256` 被引用则从 `candidateIds` 中剔除（集合提前清空时立即短路停止扫描）；
   - 仅当全局扫描完整无读取错误时，对剩余真正零引用的 `sha256` 集合，依次校验路径位于 `attachments/v1` 根内且无 symlink 越界后，删除：
     - `objects/<p2>/<sha256>`（图片本体）
     - `file-objects/<p2>/<sha256>`（文件本体）
     - `files/<p2>/<sha256>/`（文件别名目录）
     - `cacheRoot` 下对应 `sha256` 的请求缩放缓存变体（按缓存文件元数据/路径匹配）
5. 返回逐条结果、释放的 DSH/外部/附件字节数及任何部分失败提示。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5、6

- **共享底层原语重构（`src/host/session-deletion/`）**：将 `spec021` 的 `SessionAdmissionGuard`、`sessionQueues`、`locateAndVerifyTarget`、`inspectSessionActivityAndLineage`、`executeDerivedCleanup` 开放给 `SessionTrashService` 复用，确保右键永久删除与批量回收站共享同一套进程内锁与准入状态。
- **`ArchiveTimestampTracker`（`src/host/session-cleanup/archive-timestamps.ts`）**：订阅 Host `workspace/session-archived` / `workspace/session-unarchiving`，持久化精确归档时间。
- **`ExternalSessionCleanupRegistry`（`src/host/session-cleanup/external/`）**：按 17 个适配器分类实现独立模块（`claude.ts`、`codex.ts`、`antigravity.ts`、`grok.ts`、`opencode.ts`、`generic-jsonl.ts` 等），统一实现 `inspect`、`moveToTrash`、`restoreFromTrash`、`purgePermanent` 四个生命周期钩子。
- **`AttachmentGcService`（`src/host/session-cleanup/attachments.ts`）**：流式解压（兼容纯文本 `.jsonl` 与多帧 `.jsonl.zstd`）读取 `user/message` 提取用户附件引用，并在清空回收站时执行短路优化的全局零引用扫描。
- **`SessionCleanupDialog`（`src/client/session-cleanup-dialog.ts`）**：挂载于 [workspace-session-enhancement-panel.ts](file:///Volumes/MacData/Users/jackson/Code/CodingNS/data/dsh-codingns/src/client/features/workspace-session-enhancement-panel.ts)，复用 DSH 主题变量与设置控件规范。

### 3.2 数据结构

覆盖需求：1、2、3、4、5

#### 3.2.1 `SessionCleanupItem`（列表项）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `sessionId` | `string` | 是 | 本地 DSH 根会话 ID | 通过 `validateLocalSessionId` |
| `title` | `string` | 是 | 会话标题（回退 ID） | 最长 240 字符 |
| `workspaceId` | `string \| null` | 是 | 所属工作区 ID | 无工作区时为 `null` |
| `workspaceTitle` | `string \| null` | 是 | 所属工作区标题 | — |
| `adapterId` | `string` | 是 | `'dsh'` 或外部适配器 ID | — |
| `providerSessionId` | `string \| null` | 是 | 关联的外部 Agent 会话 ID | 原生会话为 `null` |
| `archived` | `boolean` | 是 | 是否已归档 | — |
| `archivedAt` | `number \| null` | 是 | 归档时间戳（毫秒） | 未归档时为 `null` |
| `archivedAtSource` | `'recorded' \| 'estimated' \| null` | 是 | 时间来源 | 区分本地精准记录与 `updatedAt` 估算 |
| `createdAt` | `number` | 是 | 会话创建时间（毫秒） | — |
| `updatedAt` | `number` | 是 | 会话最后活跃时间（毫秒） | — |
| `subagentCount` | `number` | 是 | 归属于该会话的子代理数量 | `>= 0` |
| `dshBytes` | `number` | 是 | DSH 日志目录（含子代理）体积 | 字节数 |
| `externalSupport` | `'none' \| 'trash' \| 'cli-on-purge' \| 'unsupported'` | 是 | 外部 Agent 关联清理支持级别 | — |
| `externalReason` | `string \| undefined` | 否 | 不支持或状态说明 | 面向用户的可读原因 |
| `externalBytes` | `number \| null` | 是 | 外部原生会话体积估算 | 未知时为 `null` |
| `active` | `boolean` | 是 | 当前是否活跃/被占用 | 活跃时不可直接移入回收站 |
| `activeReasons` | `readonly string[]` | 是 | 活跃原因码列表 | — |
| `canQueueRestartDeletion` | `boolean` | 是 | 活跃时是否可一键转入 `spec021` 重启删除 | — |

#### 3.2.2 `SessionTrashManifest`（回收站清单 `manifest.json`）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `version` | `1` | 是 | 清单格式版本 | 固定为 `1` |
| `trashId` | `string` | 是 | 回收站唯一键 | `<YYYYMMDDTHHMMSS>-<shortUuid>` |
| `trashedAt` | `number` | 是 | 移入回收站时间戳（毫秒） | — |
| `callerKey` | `string` | 是 | 执行清理的所有者标识 | 沿用 `deriveCallerKey` |
| `rootSessionId` | `string` | 是 | 主 DSH 会话 ID | — |
| `title` | `string` | 是 | 展示标题 | — |
| `adapterId` | `string` | 是 | `'dsh'` 或外部适配器 ID | — |
| `workspace` | `{ workspaceId: string \| null; workspaceTitle: string \| null; archived: boolean; archivedAt: number \| null; pinned: boolean }` | 是 | 恢复工作区与状态所需元数据 | — |
| `dshItems` | `readonly TrashMovedItem[]` | 是 | 移入 `dsh/` 的会话目录列表（含子代理） | `{ sessionId, fromPath, entryName, bytes, identity }` |
| `cliSessionRecord` | `CodingNsCliSessionRecord \| null` | 是 | `cli-sessions.json` 原记录快照 | 恢复时原样写回 |
| `userAttachments` | `readonly { attachmentId: string; kind: 'image' \| 'file'; name?: string; bytes?: number }[]` | 是 | `user/message` 中提取的用户附件清单 | 清空回收站时参与零引用 GC |
| `external` | `TrashExternalManifest \| null` | 是 | 外部 Agent 迁移记录 | 含 `mode`（`moved`/`cli-pending`/`skipped`/`missing`）、`movedItems`、`codexCatalogRows`、`grokSearchBackupFile`、`cliDeleteTarget`、`reason` |

#### 3.2.3 17 个外部 Agent 清理处理器矩阵

| 分级 | 适配器 ID | 清理与恢复细节 |
| --- | --- | --- |
| Tier 1 (`trash`) | `claude-code` | `~/.claude/projects/*/<id>.jsonl`、同名子目录、`file-history/<id>`、`session-env/<id>`、`todos/<id>-*.json`；不动 `history.jsonl` |
| Tier 1 (`trash`) | `codex` | `~/.codex/{sessions,archived_sessions}/**/*<id>.jsonl(.zst)` + 使用 Node `DatabaseSync` 从 `<CODEX_HOME>/sqlite/{codex,codex-dev}.db` 的 `local_thread_catalog` 摘除行并备份到 manifest，恢复时回写并递增 `catalog_revision`；不动 `session_index.jsonl` |
| Tier 1 (`trash`) | `antigravity` | `~/.gemini/antigravity-cli/` 下 `brain/<id>/`、`conversations/<id>.db(+wal/shm/journal)`、`annotations/<id>.pbtxt` 及归属子会话 |
| Tier 1 (`trash`) | `grok` | `~/.grok/sessions/*/<id>/`（含子代理目录）+ 使用 `DatabaseSync` 从 `session_search.sqlite` 的 `session_docs` 摘除行并备份至回收站 `grok_search.json`，恢复时回写 |
| Tier 1 (`trash`) | `pi` | `~/.pi/agent/sessions/**/*<id>.jsonl` |
| Tier 1 (`trash`) | `codebuddy`、`workbuddy` | `~/.codebuddy` / `~/.workbuddy` 下 `projects/` 与 `sessions/` 匹配且校验 ID 后的 `<id>.jsonl` 及同名附属目录 |
| Tier 1 (`trash`) | `command-code` | `~/.commandcode/**/*<id>.jsonl` |
| Tier 1 (`trash`) | `gemini` | `~/.gemini/tmp/**/*<shortId>*.jsonl`（严格校验文件首行 `sessionId === id`） |
| Tier 1 (`trash`) | `mcode` | `~/.minimax/{v2/sessions,sessions}/**` 匹配并校验后的会话文件/目录 |
| Tier 1 / 自动降级 | `cursor-cli`、`qoder`、`qoder-cn` | 当存在可验证的独立会话文件/目录时按 Tier 1 移入回收站；否则自动标记为 `unsupported`（仅删 DSH 侧）并说明原因 |
| Tier 2 (`cli-on-purge`) | `opencode` | 移入回收站阶段保留外部 DB 行；清空回收站时执行 `opencode session delete <providerSessionId>` |
| Tier 3 (`unsupported`) | `kimi`、`zcode`、`kiro-cli`、`doubao` | 仅清理 DSH 侧；外部保留并在列表/结果中标明具体原因（共享索引/独占 DB/无公开接口/云端会话） |

### 3.3 接口契约

覆盖需求：1、2、3、4、5、6

全部端点挂在 `sessionCleanup/*` 命名空间，复用 `spec021` 的本地所有者鉴权（`isCodingNsOwnerPeer && localRequest === true`）：

1. **`sessionCleanup/list`**（RPC）
   - 输入：`{ workspaceId?: string | '__none__'; archiveFilter?: 'all' | 'archived' | 'active'; archivedBefore?: number; archivedAfter?: number; adapterId?: string; query?: string }`
   - 输出：`{ backendSupported: boolean; backendReason?: string; workspaces: readonly { id: string; title: string; path: string }[]; adapters: readonly { id: string; name: string; count: number }[]; items: readonly SessionCleanupItem[]; trashSummary: { count: number; totalBytes: number } }`
2. **`sessionCleanup/previewTrash`**（RPC）
   - 输入：`{ sessionIds: readonly string[]; includeExternal: boolean }`
   - 输出：`{ items: readonly PreviewItem[]; totalSessions: number; totalSubagents: number; totalDshBytes: number; totalExternalBytes: number; totalAttachmentBytes: number; attachmentCount: number; skippedActiveCount: number }`
3. **`sessionCleanup/trash`**（RPC）
   - 输入：`{ sessionIds: readonly string[]; includeExternal: boolean }`
   - 输出：`{ results: readonly TrashBatchItemResult[]; trashedCount: number; skippedActiveCount: number; failedCount: number }`
4. **`sessionCleanup/listTrash`**（RPC）
   - 输入：`{}`
   - 输出：`{ items: readonly SessionTrashEntryView[]; totalBytes: number; corruptedCount: number }`
5. **`sessionCleanup/restore`**（RPC）
   - 输入：`{ trashIds: readonly string[] }`
   - 输出：`{ results: readonly RestoreBatchItemResult[]; restoredCount: number; failedCount: number }`
6. **`sessionCleanup/purge`**（RPC）
   - 输入：`{ trashIds: readonly string[]; emptyAll?: boolean }`
   - 输出：`{ results: readonly PurgeBatchItemResult[]; purgedCount: number; failedCount: number; attachmentGc: { scannedSessions: number; removedObjects: number; freedBytes: number; skippedShared: number; warnings: readonly string[] } }`
7. **重启删除队列衔接**：对 `sessionCleanup/trash` 返回 `canQueueRestartDeletion: true` 的活跃会话，前端可直接调用现有 `sessionDeletion/prepare` + `sessionDeletion/commit(mode: 'restart-required')`（沿用 `spec021` 成熟流程，不重复造轮子）。

## 4. 数据与状态模型

### 4.1 数据关系

- 一个 `SessionTrashEntry` 对应 **1 个根 DSH 会话 + 0..N 个级联子代理 + 0..1 个外部 Agent 清理单元 + 0..M 个用户附件引用记录**。
- `ArchiveTimestampTracker` 独立于 DSH `workspaceRegistry` 存储，仅作为归档时间增强索引；DSH 的 `archivedSessionIds` 始终是“是否归档”的唯一权威来源。

### 4.2 状态流转

| 阶段 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `live` | 正常存在（活跃或已归档） | 初始状态 / 从回收站恢复成功 | 用户确认「移入回收站」 |
| `trashed` | 已移入回收站，DSH 列表不可见，附件尚未物理删除 | 移入回收站事务成功 | 用户「恢复」回到 `live`，或「彻底删除/清空」进入 `purged` |
| `queued-restart` | 活跃会话跳过后用户选择下次重启时删除 | 转交 `spec021` 队列 | 重启回放完成或取消 |
| `purged` | 回收站目录已物理销毁，Tier 2 CLI 已执行，零引用附件已 GC | `purge` / `emptyTrash` 成功 | 终态 |

## 5. 错误处理

### 5.1 错误类型

- `SESSION_CLEANUP_FORBIDDEN` / `SESSION_CLEANUP_LOCAL_OWNER_REQUIRED`：非本地所有者或非本地请求
- `SESSION_CLEANUP_BACKEND_UNSUPPORTED`：非 JSONL 持久化后端（如实验性 SQLite 后端）
- `SESSION_CLEANUP_ACTIVE_SKIPPED`：会话或外部文件处于活跃状态，已跳过
- `SESSION_CLEANUP_PATH_UNSAFE`：路径越界、符号链接、非法 `trashId` 或重复会话目录
- `SESSION_CLEANUP_RESTORE_CONFLICT`：恢复目标路径已存在同名文件/目录
- `SESSION_CLEANUP_EXTERNAL_FAILED`：外部 Agent 文件/索引/CLI 操作失败
- `SESSION_CLEANUP_ATTACHMENT_GC_ABORTED`：全局引用扫描不完整，为防误删已中止附件物理删除

### 5.2 处理策略

1. **批量容错**：批处理中单条失败或活跃跳过绝不阻断其余会话，始终返回逐条明细表。
2. **文件移动原子回滚**：单条移入回收站或恢复时，若后半段移动失败，立即反向移回已完成的文件并恢复已摘除的 SQLite 行。
3. **跨盘安全移动**：遇到 `EXDEV` 时复制常规文件与目录（拒绝复制指向外部的 symlink），校验成功后再删除源目录。
4. **保守附件 GC**：只要全局引用扫描期间遇到任意存活会话无法读取/解压，就跳过物理删除并上报警告，宁可暂留空间也不误删共享附件。

## 6. 正确性属性

### 6.1 属性 1：零工作区文件误伤

*对于任何* 清理、回收站移动、彻底清空与附件 GC 操作，系统修改或删除的磁盘路径都必须严格落在以下受控集合内：DSH 会话持久化目录、`session_projcache`/`spill`、`DSH_HOME/attachments/v1`（及缓存目录）、插件回收站目录、以及经校验的外部 Agent 专属会话目录/索引；**绝不包含**任何工作区项目目录或 Agent 编辑过的工作区文件。

**验证需求：** 需求 2、需求 3、需求 5

### 6.2 属性 2：共享附件零误删不变量

*对于任何* 用户附件 `sha256`，当且仅当清空回收站后全量扫描证明**零个存活 DSH 会话**且**零个剩余回收站条目**引用该 `sha256` 时，其 `attachments/v1` 物理对象才允许被删除。

**验证需求：** 需求 5

### 6.3 属性 3：回收站恢复完整性

*对于任何* 成功移入回收站的本地会话（含 Tier 1 外部 Agent 与归档状态），只要原路径未被新会话占用，执行恢复后其 DSH 会话文件、工作区成员、归档状态、`cli-sessions.json`、Tier 1 外部文件与 Codex/Grok 索引行均能完整复原，且用户附件仍可读。

**验证需求：** 需求 2、需求 3、需求 4

### 6.4 属性 4：活跃会话防竞态

*对于任何* 存在活跃 DSH Turn/子代理/写句柄，或外部会话文件 60 秒内有写入记录的会话，批量清理都必须拒绝移动其文件并安全跳过。

**验证需求：** 需求 2、需求 3

## 7. 测试策略

### 7.1 单元测试

- `tests/session-cleanup-archive-timestamps.spec.ts`：归档/取消归档事件监听、持久化原子写入、历史会话回退 `updatedAt` 估算标记。
- `tests/session-cleanup-attachments.spec.ts`：JSONL & `.jsonl.zstd` 中 `user/message` 用户附件提取（排除 assistant/tool 路径）、共享 `sha256` 不删、零引用孤立图片/文件/别名/缓存正确删除、扫描报错时保守不删。
- `tests/session-cleanup-external.spec.ts`：覆盖 Tier 1（Claude、Codex 含 `codex.db` catalog 摘除与恢复、Antigravity、Grok 含 `session_search.sqlite` 摘除与恢复、Pi、CodeBuddy/WorkBuddy、CommandCode、Gemini、MCode）、Tier 2（OpenCode 移入不动 + 清空时调用 CLI）、Tier 3（Kimi/ZCode/Kiro/Doubao 降级说明）及 60s 活跃写窗口跳过。
- `tests/session-cleanup-trash-service.spec.ts`：端到端 Host 服务单测（列表多维过滤、子代理级联移入回收站、派生清理、无损恢复、恢复冲突回滚、批量清空 + 附件 GC、损坏 manifest 隔离、本地所有者权限拦截）。

### 7.2 集成与前端组件测试

- `tests/session-cleanup-ui.spec.ts`：验证「工作区会话增强」面板新增「会话清理」入口、停用灰显、筛选交互、双 Tab 切换、二次确认预览、中英文文案完整性及无 React 快照抖动。
- 能力矩阵与版本门禁测试：`tests/dsh-capabilities.spec.ts` 补齐 `session.cleanup.attachments` 能力在不同 DSH fixture（`0.1.5-rc.3`、`0.1.6-alpha.2`、`0.1.7-rc.2` 与 `0.3.0-rc.4`）下的探测与降级断言。

### 7.3 端到端验证

- 在本机 Stage0 环境（经用户明确授权启动后）创建测试工作区与原生/外部会话、上传重复与独立附件、执行归档/过滤/移入回收站/恢复/清空全流程验证，绝不触碰 Desktop Profile。

### 7.4 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| `requirements.md` 需求 1 | `design.md` §2.3.1、§3.2.1、§3.3 | `session-cleanup-archive-timestamps.spec.ts` + `session-cleanup-trash-service.spec.ts` |
| `requirements.md` 需求 2 | `design.md` §2.3.2、§3.1、§5.2 | `session-cleanup-trash-service.spec.ts` |
| `requirements.md` 需求 3 | `design.md` §3.2.3、§5.2 | `session-cleanup-external.spec.ts` |
| `requirements.md` 需求 4 | `design.md` §2.3.3、§2.3.4、§3.2.2 | `session-cleanup-trash-service.spec.ts` |
| `requirements.md` 需求 5 | `design.md` §2.3.4、§6.1、§6.2 | `session-cleanup-attachments.spec.ts` |
| `requirements.md` 需求 6 | `design.md` §1.3、§3.3 | `session-cleanup-ui.spec.ts` + `pnpm run capability:check` |

## 8. 风险与待确认项

### 8.1 风险

- **大仓库海量会话的附件引用扫描耗时**：若本机存在数千个超大压缩 JSONL 会话，清空回收站时的全局引用扫描可能耗时数秒。缓解措施：先通过 `candidateIds` 快速字符串匹配过滤，集合提前清空即短路退出，并异步支持取消。
- **DSH 未来将默认持久化后端切换为 SQLite**：一期检测到 SQLite 会话后端时安全拒绝并提示；后续如需支持，需针对 `sessions.sqlite` 的 fork 共享段单独设计离线引用计数删除。
- **外部 Agent 上游目录布局演进**：各外部 CLI 版本更新可能调整目录或 SQLite 表名。缓解措施：每次移动/删行前强制核验表结构与会话 ID，不匹配时降级跳过而非盲删。

### 8.2 待确认项

- 当前全部关键决策（归档时间口径、回收站模型、活跃跳过 + 重启删除队列、Tier 1/2/3 分级、一期 JSONL 优先）已在方案评审阶段与用户确认，暂无阻塞项。
