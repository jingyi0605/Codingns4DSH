# Changelog

All notable changes to Codingns4DSH (`@jingyi0605/codingns4dsh`) are documented in this file.

## v0.3.0-beta.4 (2026-12-14)

### 修复 / Fixed

- 适配上游 DSH `v0.3.0-rc.2`：确认 `compaction-basic` 接口签名未变，将外部 CLI Agent 自动压缩守护能力 `session.external-compaction-pressure` 的支持上限从 `<=0.3.0-rc.1` 扩展至 `<=0.3.0-rc.2`，避免在 DSH `0.3.0-rc.2` 上失去自动压缩保护。

### 优化 / Improved

- 将插件测试基线与依赖矩阵同步至 DSH `0.3.0-rc.2`（`version.json`、`package.json`、`pnpm-lock.yaml`、`profile/`、`src/shared/contracts/version.ts`、`scripts/run-dsh-stage0.sh`、中英文 README），最低兼容范围保持 `DSH >=0.2.2-alpha.2`。
- 补充 DSH `0.3.0-rc.2` 兼容性调查报告（`docs/调查报告/20261214-DSH-0.3.0-rc.2接口与调用变化.md`）、适配记录与能力路由/压缩守护回归测试。
