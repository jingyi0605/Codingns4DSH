/**
 * 外部 Agent 通过 CLI bridge 使用的终端工具。
 *
 * 这三个工具读写的是用户在 DSH 侧栏里看到的终端，不是本机桌面上的 Terminal.app，
 * 因此描述里明确要求"用户说看终端时用它们，而不是 Computer Use"。
 */

export const TERMINAL_BRIDGE_TOOL_NAMES = {
  LIST: 'terminal_list',
  READ: 'terminal_read',
  WRITE: 'terminal_write',
} as const

export type TerminalBridgeToolName = typeof TERMINAL_BRIDGE_TOOL_NAMES[keyof typeof TERMINAL_BRIDGE_TOOL_NAMES]

export const ALL_TERMINAL_BRIDGE_TOOL_NAMES: readonly TerminalBridgeToolName[] = [
  TERMINAL_BRIDGE_TOOL_NAMES.LIST,
  TERMINAL_BRIDGE_TOOL_NAMES.READ,
  TERMINAL_BRIDGE_TOOL_NAMES.WRITE,
] as const

export function isTerminalBridgeToolName(value: unknown): value is TerminalBridgeToolName {
  return typeof value === 'string' && (ALL_TERMINAL_BRIDGE_TOOL_NAMES as readonly string[]).includes(value)
}

export const TERMINAL_BRIDGE_MAX_READ_BYTES = 64 * 1024
export const TERMINAL_BRIDGE_DEFAULT_READ_BYTES = 16 * 1024
export const TERMINAL_BRIDGE_MAX_INPUT_BYTES = 16 * 1024

export interface TerminalBridgeToolSchema {
  readonly name: TerminalBridgeToolName
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
}

export interface TerminalBridgeToolResult {
  readonly ok: boolean
  readonly errorCode?: string
  readonly message?: string
  readonly [key: string]: unknown
}

export const TERMINAL_BRIDGE_TOOL_SCHEMAS: readonly TerminalBridgeToolSchema[] = [
  {
    name: TERMINAL_BRIDGE_TOOL_NAMES.LIST,
    description: 'List the terminals open in the side panel of the current DSH workspace: the interactive terminals the user opened themselves (origin=manual) and processes started from debug launch profiles (origin=launch). Use this, not desktop or Computer Use tools, whenever the user asks you to look at, check or continue "the terminal". Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: TERMINAL_BRIDGE_TOOL_NAMES.READ,
    description: 'Read the recent output of one DSH side-panel terminal returned by terminal_list. Returns the latest screen history, bounded by limitBytes. Read-only; does not change the terminal.',
    parameters: {
      type: 'object',
      properties: {
        terminalId: { type: 'string', description: 'Terminal id from terminal_list.' },
        limitBytes: { type: 'integer', minimum: 1, maximum: TERMINAL_BRIDGE_MAX_READ_BYTES, description: `Maximum UTF-8 bytes to return (default ${TERMINAL_BRIDGE_DEFAULT_READ_BYTES}).` },
      },
      required: ['terminalId'],
      additionalProperties: false,
    },
  },
  {
    name: TERMINAL_BRIDGE_TOOL_NAMES.WRITE,
    description: 'Type input into one DSH side-panel terminal returned by terminal_list. It is refused unless the user set terminal agent access to "read and write" in Terminal settings. The text is typed into the user\'s visible terminal and runs with the user\'s own permissions: read the terminal first, and end a command with "\\r" to press Enter. Never type passwords or one-time codes; ask the user to enter them.',
    parameters: {
      type: 'object',
      properties: {
        terminalId: { type: 'string', description: 'Terminal id from terminal_list.' },
        data: { type: 'string', description: `Text to type, at most ${TERMINAL_BRIDGE_MAX_INPUT_BYTES} UTF-8 bytes.` },
      },
      required: ['terminalId', 'data'],
      additionalProperties: false,
    },
  },
] as const
