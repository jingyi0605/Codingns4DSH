import type { TerminalBridgeToolName, TerminalBridgeToolResult } from '../../shared/contracts/terminal-bridge.js'

export interface TerminalBridgeRequest {
  readonly sessionId: string
  readonly adapterId?: string
  readonly toolName: TerminalBridgeToolName
  readonly args: Record<string, unknown>
  readonly signal?: AbortSignal
}

export interface TerminalBridgeAccess {
  /** 用户把 Agent 终端权限设成"禁止"时为 false，此时不向外部 Agent 暴露终端工具。 */
  readonly available: () => boolean
  readonly execute: (request: TerminalBridgeRequest) => Promise<TerminalBridgeToolResult>
}

let currentBridge: TerminalBridgeAccess | undefined
const listeners = new Set<() => void>()

export function setTerminalBridge(bridge: TerminalBridgeAccess | undefined): void {
  currentBridge = bridge
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Ignore listener errors during feature start/stop transitions.
    }
  }
}

export function getTerminalBridge(): TerminalBridgeAccess | undefined {
  return currentBridge
}

export function subscribeTerminalBridge(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
