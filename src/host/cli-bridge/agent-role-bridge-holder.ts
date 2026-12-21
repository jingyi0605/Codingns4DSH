import type { AgentRoleToolName, AgentRoleToolResult } from '../../shared/contracts/agent-role.js'

export interface AgentRoleBridgeRequest {
  readonly sessionId: string
  readonly adapterId?: string
  readonly toolName: AgentRoleToolName
  readonly args: Record<string, unknown>
  readonly signal?: AbortSignal
}

export interface AgentRoleBridgeAccess {
  readonly available?: () => boolean
  readonly execute: (request: AgentRoleBridgeRequest) => Promise<AgentRoleToolResult>
}

let currentBridge: AgentRoleBridgeAccess | undefined
const listeners = new Set<() => void>()

export function setAgentRoleBridge(bridge: AgentRoleBridgeAccess | undefined): void {
  currentBridge = bridge
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Ignore listener errors during feature start/stop transitions.
    }
  }
}

export function getAgentRoleBridge(): AgentRoleBridgeAccess | undefined {
  return currentBridge
}

export function subscribeAgentRoleBridge(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyAgentRoleBridgeChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Ignore listener errors during feature start/stop transitions.
    }
  }
}
