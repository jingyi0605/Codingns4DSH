export interface CloudComputerBridgeRequest {
  readonly sessionId: string
  readonly adapterId?: string
  readonly toolName: string
  readonly args: Record<string, unknown>
  readonly localCwd?: string
  readonly includeBase64?: boolean
  readonly signal?: AbortSignal
}

export type CloudComputerBridgeHandler = (
  request: CloudComputerBridgeRequest,
) => Promise<Record<string, unknown>>

let currentHandler: CloudComputerBridgeHandler | undefined
const listeners = new Set<() => void>()

export function setCloudComputerBridge(handler: CloudComputerBridgeHandler | undefined): void {
  currentHandler = handler
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Ignore listener errors during feature lifecycle transitions.
    }
  }
}

export function getCloudComputerBridge(): CloudComputerBridgeHandler | undefined {
  return currentHandler
}

export function subscribeCloudComputerBridge(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
