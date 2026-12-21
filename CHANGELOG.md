# Changelog

All notable changes to Codingns4DSH (`@jingyi0605/codingns4dsh`) are documented in this file.

## v0.3.0-rc.6 (2026-12-21)

### 变更 / Changed

- 最后一个过渡版：Codingns4DSH 已改名为 DSH More Agents，npm 包名改为 `@jingyi0605/dsh-more-agents`。本包页面右下角会出现一张可关闭的升级提示卡片，给出新包的安装命令和旧包的卸载命令；点“知道了”后不再显示。新包会自动继承本包的设置和凭据。
- 检测到新包已启用时，本包自动暂停加载并在页面顶部提示卸载旧包，避免两个版本同时注册同一批路由而崩溃。
- 版本号与新包 `@jingyi0605/dsh-more-agents@0.3.0-rc.6` 相同，已升级到本版本的主机连接新包时不会因为版本更低被拒绝。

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
