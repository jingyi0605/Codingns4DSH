import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * 浏览器 localStorage / sessionStorage 键名是用户数据的一部分：改名等于让所有用户
 * 丢失终端绑定、Git 面板状态、订阅缓存等。改产品名时这些键名必须保持不变。
 * 这里直接锁定源码里的键名字面量；谁想改，必须同时写迁移并更新本测试。
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')

const LOCKED_KEYS: ReadonlyArray<readonly [file: string, literal: string]> = [
  ['client/terminal/model.ts', "'dsh.codingns.terminal.binding.v1.'"],
  ['client/terminal/model.ts', "'dsh.codingns.terminal.close.v1'"],
  ['client/terminal/model.ts', "'dsh.codingns.terminal.shell.v1'"],
  ['client/terminal/model.ts', "'dsh.codingns.terminal.selection.v1.'"],
  ['client/terminal/model.ts', "'dsh.codingns.terminal.workspace-state.v1.'"],
  ['client/git-management.ts', "'codingns4dsh.git.open.'"],
  ['client/git-management.ts', '`codingns4dsh.git.${scope}`'],
  ['client/delegate-command.ts', '`codingns.delegate.last:${agentHostIdForSession(sessionId)}:${adapterId}`'],
  ['client/cross-host-bindings-store.ts', "'codingns4dsh:cross-host:active-session'"],
  ['client/environment-subscription-strip.ts', "'codingns4dsh:env-subscription-overview:v1'"],
  ['client/workspace-session-rightbar-dom.ts', "'codingns4dsh.workspace.rightbar-ratio.v1'"],
  ['client/features/login-protection-session.ts', "'codingns4dsh.login-protection.relay-token'"],
  ['client/pwa-install-prompt.ts', "'codingns4dsh.pwa.installPromptDismissed'"],
  ['shared/debug.ts', "'codingns4dsh-debug-level'"],
  ['shared/debug.ts', "'codingns4dsh-debug-warn'"],
  ['shared/debug.ts', "'codingns4dsh-debug'"],
  ['shared/debug.ts', "'codingns4dsh-tunnel-debug'"],
]

for (const [file, literal] of LOCKED_KEYS) {
  test(`存储键名保持不变：${file} ${literal}`, () => {
    const source = readFileSync(join(root, file), 'utf8')
    assert.ok(source.includes(literal), `${file} 不再包含 ${literal}；浏览器存储键名不能随改名变化`)
  })
}
