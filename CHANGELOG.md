# Changelog

All notable changes to DSH More Agents (`@jingyi0605/dsh-more-agents`, formerly Codingns4DSH / `@jingyi0605/codingns4dsh`) are documented in this file.

## v0.3.0-rc.7 (2026-12-24)

### 修复 / Fixed

- 适配上游 DSH `v0.3.0-rc.5`：核对上游 `tool-pwsh` 省略 `description` 参数兼容变更及 `ui-tool` 前台命令超时转入后台状态展示优化无破坏影响，确认 `compaction-basic` 接口签名未变，将外部 CLI Agent 自动压缩守护能力 `session.external-compaction-pressure` 的支持上限从 `<=0.3.0-rc.4` 扩展至 `<=0.3.0-rc.5`，避免在 DSH `0.3.0-rc.5` 上失去自动压缩保护。
- 修复外部 Agent 回合展示未消费的 DSH 上下文注入、Fork 首轮历史被系统注入污染，以及外部会话仍对 DSH 原生系统提示与目录发起冗余翻译的问题（PR #161，感谢 @yrt083）。
- 修复 Antigravity 进程退出或重启后遗留 `running` 后台任务不结算的问题，新增 `detached` 断开跟踪状态与跨 runtime 隔离保护（PR #162，感谢 @yrt083）。

### 优化 / Improved

- 将插件版本递进至 `0.3.0-rc.7`，测试基线与依赖矩阵同步至 DSH `0.3.0-rc.5`（`version.json`、`package.json`、`pnpm-lock.yaml`、`profile/`、`src/shared/contracts/version.ts`、`scripts/run-dsh-stage0.sh`、中英文 README），最低兼容范围保持 `DSH >=0.2.2-alpha.2`。
- 优化设置页中未验证 DSH 版本提示条样式：采用随宿主缩放的小字号（`12px`）、柔和琥珀色浅底与描边、圆角及圆点状态指示，与设置页视觉风格保持一致。
- 补充 DSH `0.3.0-rc.5` 兼容性调查报告（`docs/调查报告/20261223-DSH-0.3.0-rc.5接口与调用变化.md`）、适配记录以及版本兼容、能力路由与 `pwsh` 省略 `description` / 超时转后台投影回归测试。

## v0.3.0-rc.6 (2026-12-21)

### 变更 / Changed

- 产品改名为 DSH More Agents，npm 包名从 `@jingyi0605/codingns4dsh` 改为 `@jingyi0605/dsh-more-agents`，GitHub 仓库改为 `jingyi0605/dsh-more-agents`。版本号接着旧包 `0.3.0-rc.5` 递增，保证 PeerHost 跨机版本校验仍然通过。
- 老用户升级不丢数据：新包启动时自动继承旧包条目（`cordis.patch.yml`）里的设置，写入完成后在状态目录留下已迁移标记；旧设置行保持原样，可随时降级。设置里含 `!!js` 表达式时不会自动迁移，日志会提示手动处理。
- Host 状态目录统一由 `src/host/state-directory.ts` 解析：环境变量 `DMA_STATE_DIR`（兼容旧变量 `CODINGNS4DSH_STATE_DIR`）优先；已有 `~/.config/codingns4dsh` 时继续使用，不搬迁；全新安装使用 `~/.config/dma`。加密凭据与密钥文件名保持不变。
- 新旧两个包同时启用时有两层防呆：`dsh.bundle.patch` 安装时停用旧包；Host 启动时再检测一次，发现旧包仍启用就暂停加载并在页面顶部给出卸载提示。

### 修复 / Fixed

- 环境变量 `CODINGNS4DSH_STATE_DIR`、`CODINGNS4DSH_OWNER_ID` 为空串时，PeerHost、云电脑、会话删除等模块不再把状态文件写到当前工作目录。
- PeerHost 握手同时接受新旧两个包名；对外握手继续上报旧 ID 并附带 `packageName`，已发布的旧版主机仍能识别新版。

## v0.3.0-rc.3 (2026-12-18)

### 修复 / Fixed

- 适配上游 DSH `v0.3.0-rc.4`：核对上游 `tool-bash` 与 `ui-tool` 省略 `description` 兼容变更无破坏影响，确认 `compaction-basic` 接口签名未变，将外部 CLI Agent 自动压缩守护能力 `session.external-compaction-pressure` 的支持上限从 `<=0.3.0-rc.3` 扩展至 `<=0.3.0-rc.4`，避免在 DSH `0.3.0-rc.4` 上失去自动压缩保护。

### 优化 / Improved

- 将插件版本递进至 `0.3.0-rc.3`，测试基线与依赖矩阵同步至 DSH `0.3.0-rc.4`（`version.json`、`package.json`、`pnpm-lock.yaml`、`profile/`、`src/shared/contracts/version.ts`、`scripts/run-dsh-stage0.sh`、中英文 README），最低兼容范围保持 `DSH >=0.2.2-alpha.2`。
- 补充 DSH `0.3.0-rc.4` 兼容性调查报告（`docs/调查报告/20261218-DSH-0.3.0-rc.4接口与调用变化.md`）、适配记录以及版本兼容与能力路由回归测试。

## v0.3.0-rc.2 (2026-12-16)

### 修复 / Fixed

- 适配上游 DSH `v0.3.0-rc.3`：确认 `compaction-basic` 接口签名未变，将外部 CLI Agent 自动压缩守护能力 `session.external-compaction-pressure` 的支持上限从 `<=0.3.0-rc.2` 扩展至 `<=0.3.0-rc.3`，避免在 DSH `0.3.0-rc.3` 上失去自动压缩保护。
- 补齐 PeerHost 与跨 Host 原生协议对 DSH `v0.3.0-rc.3` 新增 `userQuestions/watchTimeout`（流式）和 `userQuestions/holdTimeout` 端点的白名单与 `agentId` 路由支持，确保远端会话的阻塞审批超时倒计时与保持等待正常工作。

### 优化 / Improved

- 将插件版本递进至 `0.3.0-rc.2`，测试基线与依赖矩阵同步至 DSH `0.3.0-rc.3` 及 Cordis `4.2.1` 家族依赖（`version.json`、`package.json`、`pnpm-lock.yaml`、`profile/`、`src/shared/contracts/version.ts`、`scripts/run-dsh-stage0.sh`、中英文 README），最低兼容范围保持 `DSH >=0.2.2-alpha.2`。
- 补充 DSH `0.3.0-rc.3` 兼容性调查报告（`docs/调查报告/20261216-DSH-0.3.0-rc.3接口与调用变化.md`）、适配记录以及 PeerHost 超时转发与能力路由回归测试。

## v0.3.0-beta.4 (2026-12-14)

### 修复 / Fixed

- 适配上游 DSH `v0.3.0-rc.2`：确认 `compaction-basic` 接口签名未变，将外部 CLI Agent 自动压缩守护能力 `session.external-compaction-pressure` 的支持上限从 `<=0.3.0-rc.1` 扩展至 `<=0.3.0-rc.2`，避免在 DSH `0.3.0-rc.2` 上失去自动压缩保护。

### 优化 / Improved

- 将插件测试基线与依赖矩阵同步至 DSH `0.3.0-rc.2`（`version.json`、`package.json`、`pnpm-lock.yaml`、`profile/`、`src/shared/contracts/version.ts`、`scripts/run-dsh-stage0.sh`、中英文 README），最低兼容范围保持 `DSH >=0.2.2-alpha.2`。
- 补充 DSH `0.3.0-rc.2` 兼容性调查报告（`docs/调查报告/20261214-DSH-0.3.0-rc.2接口与调用变化.md`）、适配记录与能力路由/压缩守护回归测试。
