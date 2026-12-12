import type {
  CrossHostAgentSessionMeta,
  PeerWorkspaceToolName,
  PeerWorkspaceToolResult,
} from '../../shared/contracts/cross-host-agent.js'

export interface PeerWorkspaceBridgeRequest {
  readonly sessionId: string
  readonly adapterId?: string
  readonly toolName: PeerWorkspaceToolName
  readonly args: Record<string, unknown>
  readonly signal?: AbortSignal
}

export interface PeerWorkspaceBridgeAccess {
  /** Synchronous check for whether a local DSH session is cross-host bound. */
  readonly getSessionMeta: (sessionId: string) => CrossHostAgentSessionMeta | undefined
  /** Execute a `peer_workspace_*` tool call for that session. */
  readonly execute: (request: PeerWorkspaceBridgeRequest) => Promise<PeerWorkspaceToolResult>
  /** Optional list of relative paths written/edited by the Agent during this binding. */
  readonly getTouchedPaths?: (bindingId: string) => readonly string[]
}

let currentBridge: PeerWorkspaceBridgeAccess | undefined
const listeners = new Set<() => void>()

export function setPeerWorkspaceBridge(bridge: PeerWorkspaceBridgeAccess | undefined): void {
  currentBridge = bridge
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Ignore listener errors during feature start/stop transitions.
    }
  }
}

export function getPeerWorkspaceBridge(): PeerWorkspaceBridgeAccess | undefined {
  return currentBridge
}

export function subscribePeerWorkspaceBridge(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
