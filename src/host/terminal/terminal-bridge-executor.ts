import type { TerminalAgentAccess } from '../../shared/contracts/config.js'
import {
  TERMINAL_BRIDGE_DEFAULT_READ_BYTES,
  TERMINAL_BRIDGE_MAX_INPUT_BYTES,
  TERMINAL_BRIDGE_MAX_READ_BYTES,
  TERMINAL_BRIDGE_TOOL_NAMES,
  type TerminalBridgeToolResult,
} from '../../shared/contracts/terminal-bridge.js'
import type { TerminalBridgeAccess, TerminalBridgeRequest } from '../cli-bridge/terminal-bridge-holder.js'
import { terminalAccessRefusal } from './terminal-agent-access.js'
import type { TerminalProcessService } from './terminal-process-service.js'

export interface TerminalBridgeExecutorOptions {
  readonly processes: Pick<TerminalProcessService, 'listWorkspaceTerminalsForSession' | 'readSessionTerminalOutput' | 'writeSessionTerminalInput'>
  /** 把外部 Agent 所在的 DSH 会话解析到终端所属的工作区；解析不到时返回 undefined。 */
  readonly resolveWorkspaceId: (sessionId: string) => string | undefined
  /** 每次调用都重新读取，用户改设置后下一次请求就生效。 */
  readonly access: () => TerminalAgentAccess
}

const MAX_TERMINAL_ID_CHARS = 256
const MAX_LIST_ROWS = 100

/**
 * 外部 Agent 的终端工具执行器：不接收 workspaceId，由 Host 按会话解析工作区，
 * 因此 Agent 只能看到自己所在工作区的终端。
 */
export class TerminalBridgeExecutor implements TerminalBridgeAccess {
  constructor(private readonly options: TerminalBridgeExecutorOptions) {}

  available(): boolean {
    return this.options.access() !== 'none'
  }

  async execute(request: TerminalBridgeRequest): Promise<TerminalBridgeToolResult> {
    const needed = request.toolName === TERMINAL_BRIDGE_TOOL_NAMES.WRITE ? 'write' : 'read'
    const refusal = terminalAccessRefusal(this.options.access(), needed)
    if (refusal !== undefined) return fail(refusal.code, refusal.message)
    const sessionId = request.sessionId.trim()
    const workspaceId = sessionId === '' ? undefined : this.options.resolveWorkspaceId(sessionId)
    if (workspaceId === undefined) return fail('TERMINAL_WORKSPACE_UNAVAILABLE', 'This session is not attached to a workspace with terminals.')
    try {
      request.signal?.throwIfAborted()
      switch (request.toolName) {
        case TERMINAL_BRIDGE_TOOL_NAMES.LIST: return this.list(workspaceId, sessionId)
        case TERMINAL_BRIDGE_TOOL_NAMES.READ: return await this.read(workspaceId, sessionId, request.args)
        case TERMINAL_BRIDGE_TOOL_NAMES.WRITE: return await this.write(workspaceId, sessionId, request.args)
      }
    } catch (error) {
      if (request.signal?.aborted === true) throw error
      return fail('TERMINAL_UNAVAILABLE', error instanceof Error ? error.message : String(error))
    }
  }

  private list(workspaceId: string, sessionId: string): TerminalBridgeToolResult {
    const terminals = this.options.processes.listWorkspaceTerminalsForSession(workspaceId, sessionId)
    return {
      ok: true,
      terminals: terminals.slice(0, MAX_LIST_ROWS).map((terminal) => ({
        terminalId: terminal.id,
        title: terminal.title.slice(0, 120),
        state: terminal.state,
        origin: terminal.origin,
        cwd: terminal.cwd,
      })),
      hasMore: terminals.length > MAX_LIST_ROWS,
    }
  }

  private async read(workspaceId: string, sessionId: string, args: Record<string, unknown>): Promise<TerminalBridgeToolResult> {
    const terminalId = readTerminalId(args.terminalId)
    if (terminalId === undefined) return fail('TERMINAL_INVALID_INPUT', 'terminalId must be a terminal id returned by terminal_list.')
    const limit = args.limitBytes === undefined ? TERMINAL_BRIDGE_DEFAULT_READ_BYTES : args.limitBytes
    if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > TERMINAL_BRIDGE_MAX_READ_BYTES) {
      return fail('TERMINAL_INVALID_INPUT', `limitBytes must be an integer from 1 to ${TERMINAL_BRIDGE_MAX_READ_BYTES}.`)
    }
    const output = await this.options.processes.readSessionTerminalOutput(workspaceId, sessionId, terminalId, limit as number)
    return { ok: true, terminalId, data: output.text, truncated: output.truncated }
  }

  private async write(workspaceId: string, sessionId: string, args: Record<string, unknown>): Promise<TerminalBridgeToolResult> {
    const terminalId = readTerminalId(args.terminalId)
    if (terminalId === undefined) return fail('TERMINAL_INVALID_INPUT', 'terminalId must be a terminal id returned by terminal_list.')
    const data = args.data
    if (typeof data !== 'string' || data.length === 0 || data.includes('\u0000')) {
      return fail('TERMINAL_INVALID_INPUT', 'data must be non-empty text without NUL characters.')
    }
    if (Buffer.byteLength(data, 'utf8') > TERMINAL_BRIDGE_MAX_INPUT_BYTES) {
      return fail('TERMINAL_INPUT_TOO_LARGE', `data must be at most ${TERMINAL_BRIDGE_MAX_INPUT_BYTES} UTF-8 bytes.`)
    }
    await this.options.processes.writeSessionTerminalInput(workspaceId, sessionId, terminalId, data)
    return { ok: true, terminalId, accepted: true }
  }
}

function readTerminalId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_TERMINAL_ID_CHARS ? value : undefined
}

function fail(errorCode: string, message: string): TerminalBridgeToolResult {
  return { ok: false, errorCode, message }
}
