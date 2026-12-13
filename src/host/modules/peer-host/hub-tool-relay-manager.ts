import {
  CROSS_HOST_ERROR_CODES,
  type CrossHostEndpointId,
  type CrossHostSessionBinding,
  type PeerWorkspaceToolName,
  type PeerWorkspaceToolRelayCall,
  type PeerWorkspaceToolResult,
} from '../../../shared/contracts/cross-host-agent.js'
import type { CrossHostBindingStore } from './cross-host-binding-store.js'

const BACKOFF_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const
const DEFAULT_PULL_WAIT_MS = 20_000

export type HubToolRelayState = 'idle' | 'polling' | 'backoff'

export interface HubToolRelayManagerOptions {
  readonly bindingStore: CrossHostBindingStore
  /** Outbound pull RPC to a remote Agent Host (`peerHost/toolRelayPull`). */
  readonly pullFromAgentHost: (
    agentHostId: string,
    bindingIds: readonly string[],
    waitMs: number,
    signal: AbortSignal,
  ) => Promise<readonly PeerWorkspaceToolRelayCall[]>
  /** Outbound reply RPC to a remote Agent Host (`peerHost/toolRelayReply`). */
  readonly replyToAgentHost: (
    agentHostId: string,
    callId: string,
    bindingId: string,
    result: PeerWorkspaceToolResult,
    signal?: AbortSignal,
  ) => Promise<void>
  /** Execute a verified workspace tool call on Workspace Host W (local or PeerHost). */
  readonly executeOnWorkspaceHost: (
    binding: CrossHostSessionBinding,
    toolName: PeerWorkspaceToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<PeerWorkspaceToolResult>
  readonly pullWaitMs?: number
  readonly backoffDelaysMs?: readonly number[]
}

interface ActiveHostLoop {
  readonly controller: AbortController
  pullController: AbortController | null
  bindingKey: string
  state: HubToolRelayState
  readonly promise: Promise<void>
}

/**
 * Hub-side coordinator for N-to-M Reverse Tool Relay.
 *
 * Maintains outbound long-poll loops ONLY for remote Agent Hosts that currently have
 * active cross-host bindings. Dispatches multiple tool calls concurrently and enforces
 * Hub-side binding authorization before forwarding to local or peer Workspace Hosts.
 */
export class HubToolRelayManager {
  private readonly loops = new Map<string, ActiveHostLoop>()
  private readonly inflightTasks = new Set<Promise<void>>()
  private readonly unsubscribeStore: () => void
  private disposed = false

  constructor(private readonly options: HubToolRelayManagerOptions) {
    this.unsubscribeStore = options.bindingStore.subscribe(() => {
      this.reconcile()
    })
  }

  /** Synchronize active outbound relay loops with current cross-host bindings. */
  reconcile(): void {
    if (this.disposed) return
    const activeRemoteAgentHosts = new Set<string>()
    for (const binding of this.options.bindingStore.listSync()) {
      if (binding.agentHostId !== 'local') {
        activeRemoteAgentHosts.add(binding.agentHostId)
      }
    }

    for (const [hostId, loop] of [...this.loops.entries()]) {
      if (!activeRemoteAgentHosts.has(hostId)) {
        loop.controller.abort()
        this.loops.delete(hostId)
      }
    }

    for (const hostId of activeRemoteAgentHosts) {
      const nextBindingKey = this.bindingKeyForHost(hostId)
      const existing = this.loops.get(hostId)
      if (existing === undefined) {
        this.startHostLoop(hostId, nextBindingKey)
      } else if (existing.bindingKey !== nextBindingKey) {
        // Wake the active long-poll immediately so newly created bindings are included
        // in toolRelayPull without aborting any in-flight tool executions.
        existing.bindingKey = nextBindingKey
        existing.pullController?.abort()
      }
    }
  }

  getState(agentHostId: CrossHostEndpointId): HubToolRelayState {
    if (agentHostId === 'local') return 'idle'
    return this.loops.get(agentHostId)?.state ?? 'idle'
  }

  stopHost(agentHostId: string): void {
    const loop = this.loops.get(agentHostId)
    if (loop === undefined) return
    loop.controller.abort()
    this.loops.delete(agentHostId)
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribeStore()
    for (const loop of this.loops.values()) {
      loop.controller.abort()
    }
    this.loops.clear()
  }

  private bindingKeyForHost(agentHostId: string): string {
    return this.options.bindingStore
      .listByAgentHostSync(agentHostId)
      .map((item) => item.bindingId)
      .sort()
      .join(',')
  }

  private startHostLoop(agentHostId: string, initialBindingKey: string): void {
    const controller = new AbortController()
    const loop: ActiveHostLoop = {
      controller,
      pullController: null,
      bindingKey: initialBindingKey,
      state: 'polling',
      promise: Promise.resolve(),
    }
    const run = async (): Promise<void> => {
      const waitMs = this.options.pullWaitMs ?? DEFAULT_PULL_WAIT_MS
      const delays = this.options.backoffDelaysMs ?? BACKOFF_DELAYS_MS
      let failureCount = 0

      while (!controller.signal.aborted && !this.disposed) {
        const bindings = this.options.bindingStore.listByAgentHostSync(agentHostId)
        if (bindings.length === 0) break
        const bindingIds = bindings.map((item) => item.bindingId)
        loop.bindingKey = [...bindingIds].sort().join(',')
        loop.state = 'polling'
        const startedAt = Date.now()
        const pullController = new AbortController()
        loop.pullController = pullController
        const onLoopAbort = (): void => pullController.abort()
        controller.signal.addEventListener('abort', onLoopAbort, { once: true })
        try {
          const calls = await this.options.pullFromAgentHost(agentHostId, bindingIds, waitMs, pullController.signal)
          failureCount = 0
          for (const call of calls) {
            // Dispatch each tool call concurrently so independent reads/searches do not head-of-line block.
            const task = this.handleCall(agentHostId, call, controller.signal).finally(() => {
              this.inflightTasks.delete(task)
            })
            this.inflightTasks.add(task)
          }
          // Guard against hot-spinning if a peer returns an empty pull immediately.
          if (calls.length === 0 && Date.now() - startedAt < 25) {
            await sleepAbortable(25, controller.signal)
          }
        } catch {
          if (controller.signal.aborted || this.disposed) break
          if (pullController.signal.aborted) continue
          loop.state = 'backoff'
          const delay = delays[Math.min(failureCount, delays.length - 1)] ?? 15_000
          failureCount += 1
          await sleepAbortable(delay, controller.signal)
        } finally {
          controller.signal.removeEventListener('abort', onLoopAbort)
          if (loop.pullController === pullController) loop.pullController = null
        }
      }

      if (this.loops.get(agentHostId) === loop) {
        this.loops.delete(agentHostId)
      }
      loop.state = 'idle'
    }

    ;(loop as { promise: Promise<void> }).promise = run()
    this.loops.set(agentHostId, loop)
  }

  private async handleCall(
    agentHostId: string,
    call: PeerWorkspaceToolRelayCall,
    signal: AbortSignal,
  ): Promise<void> {
    const binding = this.options.bindingStore.getByBindingIdSync(call.bindingId)
    let result: PeerWorkspaceToolResult
    if (binding === null || binding.agentHostId !== agentHostId) {
      result = {
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
        message: 'Unauthorized or unknown cross-host session binding.',
      }
    } else {
      try {
        result = await this.options.executeOnWorkspaceHost(binding, call.toolName, call.args, signal)
      } catch (error) {
        result = {
          ok: false,
          errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }

    await this.options.replyToAgentHost(agentHostId, call.callId, call.bindingId, result, signal).catch(() => undefined)
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    ;(timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
