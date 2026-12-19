import type { TerminalAgentAccess } from '../../shared/contracts/config.js'

export const TERMINAL_ACCESS_DISABLED_MESSAGE = 'The user has disabled agent access to terminals in the terminal settings.'
export const TERMINAL_READ_ONLY_MESSAGE = 'The user allows agents to read terminals but not write to them; ask the user to change the terminal agent-access setting to write.'

/**
 * 读取用户设置的 Agent 终端权限。设置读不到时按保守默认值（只读）处理，
 * 不会因为读取失败而悄悄放开写入。
 */
export function resolveTerminalAgentAccess(settings: { get(): unknown } | undefined): TerminalAgentAccess {
  let access: unknown
  try {
    const value = settings?.get() as { terminalEnhancement?: { agentAccess?: unknown } } | undefined
    access = value?.terminalEnhancement?.agentAccess
  } catch {
    return 'read'
  }
  return access === 'none' || access === 'read' || access === 'write' ? access : 'read'
}

/** 当前权限不满足 `needed` 时返回拒绝原因，满足时返回 undefined。 */
export function terminalAccessRefusal(
  access: TerminalAgentAccess,
  needed: 'read' | 'write',
): { readonly code: 'WORKSPACE_MCP_TERMINAL_ACCESS_DISABLED' | 'WORKSPACE_MCP_TERMINAL_READ_ONLY'; readonly message: string } | undefined {
  if (access === 'none') return { code: 'WORKSPACE_MCP_TERMINAL_ACCESS_DISABLED', message: TERMINAL_ACCESS_DISABLED_MESSAGE }
  if (needed === 'write' && access !== 'write') return { code: 'WORKSPACE_MCP_TERMINAL_READ_ONLY', message: TERMINAL_READ_ONLY_MESSAGE }
  return undefined
}
