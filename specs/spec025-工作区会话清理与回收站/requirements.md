# 需求文档 - 工作区会话清理与回收站

状态：Implemented

## 简介

目前 Codingns4DSH 已通过 `spec021` 提供了单条本地会话的右键永久删除能力，但随着长期使用，用户在多个工作区中会积累大量历史原生会话、外部 Agent 会话（Claude Code、Codex、Antigravity、Grok Build、OpenCode 等）以及对话中上传的图片与文件附件。单条删除效率低、缺乏按工作区/归档状态/归档时间筛选的全局视图，且不会关联清理外部 Agent 留在各自目录中的原生会话与 DSH 本地附件存储中的孤立附件，同时直接永久删除缺少后悔缓冲。

本 Spec 在「工作区会话增强」设置模块中新增 **「会话清理」** 管理能力，为本地 DSH 所有者提供可筛选、可预览、可移入回收站、可一键恢复、可彻底清空的一站式会话与资源清理工具。

## 术语表

- **System**：Codingns4DSH 插件（包含 DSH 能力边界层、Host 会话清理与回收站服务、共享契约与 Client 设置管理界面）
- **本地 DSH 会话**：由当前 Host 持久化落盘的原生 DSH 会话与已绑定外部 Agent 的 DSH 会话（不含 PeerHost 远端虚拟会话）
- **外部 Agent 原生会话**：各外部 CLI/Agent 在其自身数据目录或数据库中保存的对应会话（通过 `cli-sessions.json` 中的 `adapterId`、`providerSessionId`、`rawStoreRef` 与 DSH 会话关联）
- **用户对话附件**：用户在会话消息（`user/message` 且 `source.kind === 'user'`）中上传并由 DSH `dsh-attachment-local` 落盘到 `DSH_HOME/attachments/v1` 的内容寻址图片或文件对象（`sha256:...`），**不包含**工作区内的项目代码文件或 Agent 工具创建/修改的任何文件
- **回收站（Trash）**：位于插件状态目录（或与 DSH 同文件系统的私有目录）下的受控隔离目录，保存被移入回收站的 DSH 会话文件、外部 Agent 会话文件、索引备份与 `manifest.json` 元数据，支持无损恢复与手动彻底清空
- **孤立附件**：在清空回收站（或彻底删除单个回收站条目）时，不再被任何存活 DSH 会话或其他未清空回收站条目引用的用户对话附件对象

## 范围说明

### In Scope

- 「工作区会话增强」设置面板新增「会话清理」入口与双标签管理弹窗（「会话清理」与「回收站」）
- 列出当前 Host 本地全部原生与外部 Agent 会话（含归档与未归档、带子代理折叠归组）
- 按工作区、归档状态、归档时间、Agent 类型与关键词过滤会话，并展示体积估算、外部联动能力与活跃状态
- 插件本地记录新归档会话的准确 `archivedAt`；历史已归档会话回退使用 `updatedAt` 并在 UI 标注估算
- 参考 `yetone/magpie` 的安全回收站机制：
  - 将选中会话（含级联子代理）移入回收站，同时清理工作区成员/归档/置顶、`session_projcache`、`spill`、全文检索索引与 `cli-sessions.json`
  - 关联处理 Tier 1（文件/目录型，含 Codex catalog 与 Grok search 索引备份恢复）外部 Agent 原生会话移入回收站与恢复
  - 关联处理 Tier 2（如 OpenCode）不可逆 CLI 删除：延迟至清空回收站阶段执行 `opencode session delete <id>`
  - 对 Tier 3（无安全原生删除能力的外部 Agent）安全降级为仅清理 DSH 侧并明确标注原因
- 回收站管理：单条/批量恢复（DSH 会话 + 工作区/归档状态 + `cli-sessions.json` + Tier 1 外部 Agent 原生会话与索引）、单条彻底删除、清空回收站
- 清空回收站时执行两阶段全局零引用检查，安全清理孤立的用户对话附件对象、文件别名与图片缩放缓存
- 活跃会话跳过保护，并支持将 DSH 运行时持有的活跃会话一键加入 `spec021` 的「下次重启时删除」队列
- 本地所有者权限控制（复用 `spec021` 的 `isCodingNsOwnerPeer` 与 `localRequest === true` 校验）与中英文双语文案

### Out of Scope

- 删除或修改工作区目录中的项目源码、文档或 Agent 通过文件/终端工具修改的任何工作区文件
- 删除远端 PeerHost 虚拟会话（跨机清理需在目标 Host 本地执行）
- 直接修改实验性 `dsh-session-persistence-sqlite` 共享数据库文件内的行（一期检测到该后端时只读提示不支持，聚焦默认 JSONL 后端及 `session-query-sqlite` 等派生存储）
- 自动定时清空回收站（必须由用户显式手动清空，参考 Magpie 原则）
- 自动强杀运行中的 Agent Turn 或外部 CLI 进程
- 操作或触碰 Desktop Profile 或本仓库/Stage0 之外的用户配置

## 需求

### 需求 1：列出本地全部原生与外部 Agent 会话并支持多维过滤

**用户故事：** 作为本地 DSH 所有者，我希望在「工作区会话增强」的「会话清理」设置中查看本机所有原生与外部 Agent 会话，并按工作区、归档状态、归档时间、Agent 类型和关键词快速筛选，以便精准定位需要清理的历史会话。

#### 验收标准

1. WHEN 用户打开「工作区会话增强」中的「会话清理」弹窗 THEN System SHALL 列出当前 Host 全部已物化的本地根会话（自动将子代理归组统计到其父会话，排除 PeerHost 远端虚拟会话），并展示标题、所属工作区、Agent 类型与图标、归档状态、归档时间（或估算标记）、活跃状态、DSH 与外部 Agent 占用空间估算以及外部联动支持等级。
2. WHEN 用户按工作区（全部 / 指定工作区 / 无工作区）、归档状态（全部 / 已归档 / 未归档）、归档时间（全部 / 7 天前 / 30 天前 / 90 天前 / 自定义起止日期）、Agent 类型或标题/ID 关键词筛选 THEN System SHALL 准确返回匹配会话并实时汇总选中数量与预计释放空间。
3. WHEN 会话通过 DSH 原生归档操作进入已归档状态 THEN System SHALL 通过监听 `workspace/session-archived` 记录准确的本地归档时间戳；WHEN 取消归档 THEN System SHALL 通过 `workspace/session-unarchiving` 移除该时间戳；WHEN 展示历史已归档且无本地记录的会话 THEN System SHALL 回退使用会话最后活跃时间（`updatedAt`）并在 UI 明确标注「估算」。
4. WHEN 当前 Host 启用了非 JSONL 会话持久化后端（如实验性 `dsh-session-persistence-sqlite`）THEN System SHALL 在列表中明确标示后端受限原因并禁止对其进行危险文件操作，不产生部分损坏状态。

### 需求 2：移入回收站（安全隔离与派生数据清理）

**用户故事：** 作为本地 DSH 所有者，我希望批量清理筛选出的会话时先将它们安全移入回收站，确保 DSH 列表、缓存、检索索引不再出现幽灵条目，同时保留反悔恢复的机会。

#### 验收标准

1. WHEN 用户勾选过滤后的会话并点击「移入回收站」THEN System SHALL 展示清晰的确认预览（含会话数、级联子代理数、外部 Agent 联动明细、关联用户附件估算体积、以及“移入回收站后可恢复，清空回收站后彻底删除”的说明），仅在用户显式确认后执行。
2. WHEN 执行移入回收站 THEN System SHALL 复用 `spec021` 的本地所有者鉴权、进程内准入保护、路径安全校验（防 symlink/越界/重复目录）与跨进程写锁，将验证后的 DSH 会话目录（及级联子代理目录）原子移入受控回收站目录，并写入包含原路径、工作区归属、归档/置顶状态、`archivedAt`、外部会话绑定记录、用户附件 `attachmentId` 清单的 `manifest.json`。
3. WHEN DSH 会话目录确认已移入回收站 THEN System SHALL 清理工作区成员/归档/置顶、`session_projcache`、`spill` 目录、`cli-sessions.json` 索引，并协调核验 `sessionQuery` 全文检索索引中已无目标会话；随后刷新原生会话列表，且仅当主视图当前正显示被移入回收站的会话时清空主视图。
4. WHEN 批量操作中某个会话当前处于活跃状态（存在运行中 Turn、子代理、后台 Job、定时提醒、活跃写句柄或外部文件近 60 秒内被写入）THEN System SHALL 自动跳过该会话且不中断其余会话执行，在结果明细中说明跳过原因，并对 DSH 运行时持有的活跃会话提供一键加入 `spec021`「下次重启时删除」队列的入口。

### 需求 3：外部 Agent 原生会话关联清理

**用户故事：** 作为使用多种外部 Agent 的用户，我希望在清理 DSH 会话时一并清理外部 Agent 本地保留的对应会话与索引，避免外部工具目录和历史列表持续膨胀，同时不会误删其他未选中的会话或损坏正在运行的共享数据库。

#### 验收标准

1. WHEN 用户勾选「同时关联清理外部 Agent 原生会话」（默认开启）且目标会话绑定的外部 Agent 属于 Tier 1（文件/目录型：`claude-code`、`codex`、`antigravity`、`grok`、`pi`、`codebuddy`、`workbuddy`、`command-code`、`gemini`、`mcode`，以及可精确校验独立目录的 `cursor-cli`/`qoder`/`qoder-cn`）THEN System SHALL 在校验 ID 一致性、路径合法性与非活跃写窗口后，将其对应原生会话文件/目录及专属附属文件移入同一回收站条目，并备份/摘除必要的专属索引行（如 Codex `codex.db` `local_thread_catalog`、Grok `session_search.sqlite` `session_docs`），绝不删除或破坏全局共享历史文件（如 `history.jsonl`、`session_index.jsonl`）。
2. WHEN 目标会话绑定的是 Tier 2 不可逆 CLI 型外部 Agent（如 `opencode`）THEN System SHALL 在「移入回收站」阶段保留外部原生会话并在 `manifest.json` 标记待清空时执行原生 CLI 删除；仅当用户执行「彻底删除 / 清空回收站」时调用 `opencode session delete <providerSessionId>` 完成不可逆删除，确保回收站阶段仍可无损恢复。
3. WHEN 目标会话绑定的是 Tier 3 外部 Agent（如 `kimi`、`zcode`、`kiro-cli`、`doubao`，或运行在不可安全定位数据库模式的适配器）THEN System SHALL 仅将 DSH 侧会话移入回收站，保留外部原生数据，并在预览与结果报告中明确标注外部未删除的具体原因。
4. WHEN 同一外部原生会话文件/索引删除失败或发现不存在（`missing`）THEN System SHALL 按结果明确区分「外部原本已不存在（视为干净）」与「外部清理失败（保留明细供排查/重试）」，不造成静默丢失或虚假成功。

### 需求 4：回收站浏览、无损恢复与手动彻底清空

**用户故事：** 作为本地 DSH 所有者，我希望随时查看回收站中的历史清理条目，误删时可以一键完整恢复，确认不需要时再手动单条彻底删除或一键清空回收站真正释放磁盘空间。

#### 验收标准

1. WHEN 用户切换到「回收站」标签页 THEN System SHALL 按移入时间倒序展示所有有效回收站条目（含原会话标题、原工作区、Agent 类型、删除时间、DSH 与外部占用空间、关联附件数量与外部状态标记）。
2. WHEN 用户对单条或多条回收站条目点击「恢复」THEN System SHALL 校验 DSH 目标路径与外部 Agent 目标路径均无同名冲突，按事务性回滚语义将 DSH 会话目录与 Tier 1 外部会话文件移回原位，恢复 Codex catalog / Grok search 备份行，重建 `cli-sessions.json`、工作区成员关系（若原工作区已删除则挂回默认工作区并提示）、归档/置顶状态与 `archivedAt`，最后移除该回收站条目并刷新原生会话列表。
3. WHEN 恢复过程中任一步移动失败或目标路径已被新会话占用 THEN System SHALL 拒绝覆盖已有文件并回滚已移回的文件回回收站，返回明确错误提示，保证数据零损坏。
4. WHEN 用户点击单条「彻底删除」或「清空回收站」并完成二次确认 THEN System SHALL 物理删除对应回收站目录、对标记了 Tier 2 外部 CLI 的条目执行原生删除命令，并触发需求 5 定义的孤立用户附件 GC，返回释放字节数与逐项清理结果。

### 需求 5：用户对话附件精准识别与零引用安全 GC

**用户故事：** 作为本地 DSH 所有者，我希望彻底清空会话时能回收该会话中用户发送的图片和文件附件所占磁盘空间，但绝不能误删工作区代码文件，也不能误删其他存活会话仍在使用的相同附件。

#### 验收标准

1. WHEN 扫描会话关联附件 THEN System SHALL 仅解析该会话（及其级联子代理）中 `type === 'user/message'` 且 `source.kind === 'user'` 事件里的 `attachmentId`（匹配 `^sha256:[a-f0-9]{64}$`），绝不将任何工作区路径或 Agent 工具调用引用的路径纳入附件清理范围。
2. WHEN 会话处于「移入回收站」阶段 THEN System SHALL 仅在 `manifest.json` 记录关联附件清单与体积估算，不物理删除 `DSH_HOME/attachments/v1` 中的对象，以保证回收站恢复无损。
3. WHEN 用户执行「彻底删除」或「清空回收站」THEN System SHALL 汇总待彻底销毁条目的 `attachmentId` 集合，并对当前所有存活 DSH 会话以及回收站中未被清空的其他条目执行一次批量引用检查；仅当某个 `sha256` 全局引用计数为 0 时，才物理删除 `DSH_HOME/attachments/v1/objects/<p2>/<sha256>`、`file-objects/<p2>/<sha256>`、`files/<p2>/<sha256>/` 目录及 `dshCachePath('attachments')` 中对应的缩放缓存变体。
4. WHEN 附件存储目录不可访问、存在符号链接越界或引用扫描期间发生未完成读取异常 THEN System SHALL 采取安全保守策略（中止该附件物理删除并记录原因），绝不在无法证明零引用时删除共享附件对象。

### 需求 6：设置页规范、权限隔离与国际化

**用户故事：** 作为本地 DSH 所有者，我希望「会话清理」入口自然融入「工作区会话增强」设置卡片，遵守模块启停与安全权限约束，并完整支持中英文界面。

#### 验收标准

1. WHEN 「工作区会话增强」模块处于停用状态或设置不可写时 THEN System SHALL 灰显并禁用「会话清理」入口按钮，与同面板其他选项保持视觉与无障碍行为一致。
2. WHEN 非本地所有者或非可信本地请求调用任意 `sessionCleanup/*` RPC THEN System SHALL 拒绝请求并返回结构化权限错误（沿用 `spec021` 本地所有者校验）。
3. WHEN 用户切换中英文语言设置 THEN System SHALL 完整呈现对应语言的筛选条件、列表标签、外部 Agent 联动说明、确认弹窗、进度与错误提示，无硬编码未翻译文案。

## 非功能需求

### 非功能需求 1：性能

1. WHEN 本地会话数量在 1,000 条以内时打开「会话清理」弹窗 THEN System SHALL 在 2 秒内完成列表首屏渲染（依赖缓存元数据与轻量 stat，避免首屏全量解压解析所有历史 JSONL 正文）。
2. WHEN 批量清空回收站触发孤立附件 GC THEN System SHALL 在一次批量任务中仅执行**单次**全局引用扫描（而非逐条重复全盘扫描），并支持取消信号（`AbortSignal`）与异步进度/分批反馈，避免阻塞 Host 事件循环。

### 非功能需求 2：可靠性

1. WHEN 移入回收站与原始目录跨磁盘分区（`EXDEV`）THEN System SHALL 自动降级为安全复制（保留权限/时间戳、拒绝 symlink 逃逸）校验完成后再删除源目录，避免移动失败或半截状态。
2. WHEN 回收站 `manifest.json` 写入时发生异常或进程崩溃 THEN System SHALL 通过临时文件 + 原子 `rename` 写盘，并在加载回收站时隔离损坏条目而不影响其他正常条目的恢复与清空。

### 非功能需求 3：可维护性

1. WHEN 未来新增外部 Agent 适配器或调整现有适配器存储结构 THEN System SHALL 通过统一的外部会话清理适配器注册表（`ExternalSessionCleanupHandler`）扩展，不将各 Agent 路径硬编码散落到编排服务中。
2. WHEN DSH 版本升级导致 `attachments`、`workspaceRegistry` 或 `sessionPersistence` 接口变化 THEN System SHALL 将所有结构探测收敛在 `src/dsh-capabilities/` 边界层并受 `pnpm run capability:check` 门禁保护。

## 成功定义

- 用户可在「工作区会话增强」设置中列出全部本地原生与外部 Agent 会话，并按工作区、归档状态、归档时间、Agent 类型和关键词过滤；
- 支持批量移入回收站、一键无损恢复（含 DSH 会话、工作区/归档状态、`cli-sessions.json` 与 Tier 1 外部 Agent 原生会话/索引）以及手动彻底清空；
- 彻底清空时可准确回收全局零引用的用户对话附件，测试证明工作区文件与被其他会话共享的附件 100% 不被误删；
- 活跃会话自动跳过且可一键转入 `spec021` 重启后删除队列；Tier 2/3 外部 Agent 行为清晰可控且有测试覆盖；
- 全量通过 `pnpm run typecheck`、`pnpm run version:check`、`pnpm run capability:check` 与 `pnpm test`。
