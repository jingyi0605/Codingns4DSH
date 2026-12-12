import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  CROSS_HOST_ERROR_CODES,
  type CrossHostAgentSessionMeta,
  type CrossHostRelayMode,
  type CrossHostWorkspacePlatform,
  type PeerWorkspaceToolName,
  type PeerWorkspaceToolRelayCall,
  type PeerWorkspaceToolResult,
} from '../../../shared/contracts/cross-host-agent.js'
import type { DshNativeDispatch } from './peer-host-native-dispatch.js'

const MAX_RELAY_PULL_WAIT_MS = 25_000
const DEFAULT_PICKUP_TIMEOUT_MS = 10_000
const DEFAULT_EXECUTION_TIMEOUT_MS = 70_000
const MAX_EXECUTION_TIMEOUT_MS = 310_000

interface PersistedAgentSessionFile {
  readonly version: 1
  readonly sessions: readonly CrossHostAgentSessionMeta[]
}

interface PendingRelayCall {
  readonly call: PeerWorkspaceToolRelayCall
  pickedUp: boolean
  pickupTimer: ReturnType<typeof setTimeout> | undefined
  executionTimer: ReturnType<typeof setTimeout> | undefined
  readonly resolve: (result: PeerWorkspaceToolResult) => void
  readonly cleanup: () => void
}

interface RelayPullWaiter {
  readonly bindingIds: ReadonlySet<string>
  readonly resolve: (calls: readonly PeerWorkspaceToolRelayCall[]) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanup: () => void
}

/**
 * In-memory Reverse Tool Relay broker on an Agent Host.
 *
 * When a remote Agent Host executes `peer_workspace_*` tools in `hub-relay` mode,
 * tool calls are queued here and pulled outbound by the Hub Host via `peerHost/toolRelayPull`,
 * then resolved via `peerHost/toolRelayReply` without requiring inbound ports or credentials.
 */
export class PeerToolRelayBroker {
  private readonly queuedByCallId = new Map<string, PendingRelayCall>()
  private readonly inflightByCallId = new Map<string, PendingRelayCall>()
  private readonly waiters = new Set<RelayPullWaiter>()
  private disposed = false

  constructor(
    private readonly defaults: {
      readonly pickupTimeoutMs?: number
      readonly executionTimeoutMs?: number
    } = {},
  ) {}

  invoke(input: {
    readonly bindingId: string
    readonly toolName: PeerWorkspaceToolName
    readonly args: Record<string, unknown>
    readonly timeoutMs?: number
    readonly pickupTimeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<PeerWorkspaceToolResult> {
    if (this.disposed) {
      return Promise.resolve({
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
        message: 'PeerHost tool relay broker is closed.',
      })
    }
    if (input.signal?.aborted === true) {
      return Promise.resolve({
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.TOOL_ABORTED,
        message: 'Tool call aborted before relay enqueue.',
      })
    }

    const callId = randomUUID()
    const call: PeerWorkspaceToolRelayCall = {
      callId,
      bindingId: input.bindingId,
      toolName: input.toolName,
      args: input.args,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    }
    const pickupTimeoutMs = Math.max(200, input.pickupTimeoutMs ?? this.defaults.pickupTimeoutMs ?? DEFAULT_PICKUP_TIMEOUT_MS)
    const executionTimeoutMs = Math.min(
      MAX_EXECUTION_TIMEOUT_MS,
      Math.max(
        500,
        input.timeoutMs !== undefined ? input.timeoutMs + 10_000 : (this.defaults.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS),
      ),
    )

    return new Promise<PeerWorkspaceToolResult>((resolveResult) => {
      let settled = false
      const cleanup = (): void => {
        if (entry.pickupTimer !== undefined) clearTimeout(entry.pickupTimer)
        if (entry.executionTimer !== undefined) clearTimeout(entry.executionTimer)
        entry.pickupTimer = undefined
        entry.executionTimer = undefined
        input.signal?.removeEventListener('abort', onAbort)
        this.queuedByCallId.delete(callId)
        this.inflightByCallId.delete(callId)
      }
      const settle = (result: PeerWorkspaceToolResult): void => {
        if (settled) return
        settled = true
        cleanup()
        resolveResult(result)
      }
      const onAbort = (): void => {
        settle({
          ok: false,
          errorCode: CROSS_HOST_ERROR_CODES.TOOL_ABORTED,
          message: 'Remote workspace tool call aborted.',
        })
      }

      const entry: PendingRelayCall = {
        call,
        pickedUp: false,
        pickupTimer: undefined,
        executionTimer: undefined,
        resolve: settle,
        cleanup,
      }

      entry.pickupTimer = setTimeout(() => {
        if (!entry.pickedUp) {
          settle({
            ok: false,
            errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
            message: 'Hub Host did not pick up the remote workspace tool call in time (Hub offline or relay disconnected).',
          })
        }
      }, pickupTimeoutMs)
      ;(entry.pickupTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.()

      entry.executionTimer = setTimeout(() => {
        settle({
          ok: false,
          errorCode: CROSS_HOST_ERROR_CODES.TOOL_TIMEOUT,
          message: `Remote workspace tool call timed out after ${executionTimeoutMs}ms.`,
        })
      }, executionTimeoutMs)
      ;(entry.executionTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.()

      input.signal?.addEventListener('abort', onAbort, { once: true })
      this.queuedByCallId.set(callId, entry)
      this.notifyWaiters()
    })
  }

  /** Called by Hub Host via `peerHost/toolRelayPull`. Returns immediately if calls are queued. */
  pull(bindingIds: readonly string[], waitMs = 20_000, signal?: AbortSignal): Promise<readonly PeerWorkspaceToolRelayCall[]> {
    if (this.disposed || bindingIds.length === 0 || signal?.aborted === true) {
      return Promise.resolve([])
    }
    const allowed = new Set(bindingIds)
    const immediate = this.drainMatching(allowed)
    if (immediate.length > 0) return Promise.resolve(immediate)

    const boundedWait = Math.max(0, Math.min(MAX_RELAY_PULL_WAIT_MS, Math.trunc(waitMs)))
    if (boundedWait === 0) return Promise.resolve([])

    return new Promise<readonly PeerWorkspaceToolRelayCall[]>((resolveWaiter) => {
      let settled = false
      const finish = (calls: readonly PeerWorkspaceToolRelayCall[]): void => {
        if (settled) return
        settled = true
        waiter.cleanup()
        resolveWaiter(calls)
      }
      const onAbort = (): void => finish([])
      const timer = setTimeout(() => finish([]), boundedWait)
      ;(timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.()

      const waiter: RelayPullWaiter = {
        bindingIds: allowed,
        resolve: finish,
        timer,
        cleanup: () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          this.waiters.delete(waiter)
        },
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.add(waiter)
    })
  }

  /** Called by Hub Host via `peerHost/toolRelayReply` after executing the tool on Workspace Host W. */
  deliverReply(callId: string, bindingId: string, result: PeerWorkspaceToolResult): boolean {
    const pending = this.inflightByCallId.get(callId) ?? this.queuedByCallId.get(callId)
    if (pending === undefined || pending.call.bindingId !== bindingId) return false
    pending.resolve(result)
    return true
  }

  cancelBinding(bindingId: string): void {
    for (const entry of [...this.queuedByCallId.values(), ...this.inflightByCallId.values()]) {
      if (entry.call.bindingId !== bindingId) continue
      entry.resolve({
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.TOOL_ABORTED,
        message: 'Cross-host session binding was unregistered.',
      })
    }
  }

  dispose(): void {
    this.disposed = true
    for (const waiter of [...this.waiters]) {
      waiter.resolve([])
    }
    for (const entry of [...this.queuedByCallId.values(), ...this.inflightByCallId.values()]) {
      entry.resolve({
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
        message: 'PeerHost tool relay broker disposed.',
      })
    }
  }

  private drainMatching(allowed: ReadonlySet<string>): PeerWorkspaceToolRelayCall[] {
    const matched: PeerWorkspaceToolRelayCall[] = []
    for (const [callId, entry] of [...this.queuedByCallId.entries()]) {
      if (!allowed.has(entry.call.bindingId)) continue
      this.queuedByCallId.delete(callId)
      entry.pickedUp = true
      if (entry.pickupTimer !== undefined) {
        clearTimeout(entry.pickupTimer)
        entry.pickupTimer = undefined
      }
      this.inflightByCallId.set(callId, entry)
      matched.push(entry.call)
    }
    return matched
  }

  private notifyWaiters(): void {
    for (const waiter of [...this.waiters]) {
      const matched = this.drainMatching(waiter.bindingIds)
      if (matched.length > 0) {
        waiter.resolve(matched)
      }
    }
  }
}

export type DirectPeerWorkspaceExecutor = (
  meta: CrossHostAgentSessionMeta,
  toolName: PeerWorkspaceToolName,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<PeerWorkspaceToolResult>

export interface RegisterCrossHostAgentSessionInput {
  readonly bindingId: string
  readonly workspaceHostId: string
  readonly workspaceHostLabel: string
  readonly workspaceId: string
  readonly workspacePath: string
  readonly workspacePlatform: CrossHostWorkspacePlatform
  readonly relayMode: CrossHostRelayMode
  /** Optional pre-existing local session ID (used when inheriting binding on session/fork). */
  readonly existingSessionId?: string
  readonly nativeDispatch?: DshNativeDispatch
  readonly signal?: AbortSignal
}

/**
 * Agent-Host-side runtime managing cross-host sessions hosted on this machine.
 *
 * Responsibilities:
 * - Prepares isolated empty scratch `cwd` per binding under `<stateDir>/cross-host-cwd/<bindingId>`.
 * - Persists `(sessionId -> CrossHostAgentSessionMeta)` so restarts preserve remote workspace bindings.
 * - Exposes hidden scratch workspace IDs so summary sources keep them out of the sidebar.
 * - Executes `peer_workspace_*` tool calls via `hub-direct` (when Agent Host is Hub) or `PeerToolRelayBroker` (when Agent Host is a PeerHost).
 */
export class CrossHostAgentRuntime {
  private loaded = false
  private readonly bySessionId = new Map<string, CrossHostAgentSessionMeta>()
  private readonly byBindingId = new Map<string, CrossHostAgentSessionMeta>()
  private readonly scratchWorkspaceIds = new Set<string>()
  private readonly touchedPathsByBinding = new Map<string, Set<string>>()
  private writeQueue: Promise<void> = Promise.resolve()
  private directExecutor: DirectPeerWorkspaceExecutor | undefined
  readonly broker: PeerToolRelayBroker

  constructor(
    private readonly stateDirectory: string,
    private readonly now: () => number = Date.now,
    brokerOptions: { readonly pickupTimeoutMs?: number; readonly executionTimeoutMs?: number } = {},
  ) {
    this.broker = new PeerToolRelayBroker(brokerOptions)
  }

  private get metaFilePath(): string {
    return join(this.stateDirectory, 'cross-host-agent-sessions.json')
  }

  private get scratchRootDir(): string {
    return join(this.stateDirectory, 'cross-host-cwd')
  }

  setDirectExecutor(executor: DirectPeerWorkspaceExecutor | undefined): void {
    this.directExecutor = executor
  }

  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed = JSON.parse(await readFile(this.metaFilePath, 'utf8')) as unknown
      if (!isPersistedAgentFile(parsed)) return
      for (const meta of parsed.sessions) {
        if (isValidMeta(meta)) this.index(meta)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
  }

  getBySessionId(sessionId: string): CrossHostAgentSessionMeta | undefined {
    const found = this.bySessionId.get(sessionId)
    return found === undefined ? undefined : { ...found }
  }

  getByBindingId(bindingId: string): CrossHostAgentSessionMeta | undefined {
    const found = this.byBindingId.get(bindingId)
    return found === undefined ? undefined : { ...found }
  }

  listSessions(): readonly CrossHostAgentSessionMeta[] {
    return [...this.bySessionId.values()].map((item) => ({ ...item }))
  }

  isScratchWorkspace(workspaceId: string): boolean {
    return this.scratchWorkspaceIds.has(workspaceId)
  }

  getTouchedPaths(bindingId: string): readonly string[] {
    return [...(this.touchedPathsByBinding.get(bindingId) ?? [])]
  }

  async registerSession(input: RegisterCrossHostAgentSessionInput): Promise<CrossHostAgentSessionMeta> {
    await this.load()
    const safeBindingDir = sanitizeBindingSegment(input.bindingId)
    const scratchCwd = join(this.scratchRootDir, safeBindingDir)
    await mkdir(scratchCwd, { recursive: true })
    await writeFile(
      join(scratchCwd, '.codingns-remote-workspace.txt'),
      [
        'This directory is an isolated placeholder for a CodingNS cross-host session.',
        `Target Workspace Host: ${input.workspaceHostLabel} (${input.workspacePlatform})`,
        `Target Workspace Path: ${input.workspacePath}`,
        'Use peer_workspace_* tools to inspect, edit, search, or run commands in the remote workspace.',
      ].join('\n') + '\n',
      'utf8',
    )

    let sessionId = input.existingSessionId?.trim() ?? ''
    let scratchWorkspaceId = ''

    if (sessionId === '') {
      if (input.nativeDispatch === undefined) {
        throw new Error('Current Agent Host does not provide DSH Typert Gateway for session creation')
      }
      // Create or reuse a hidden scratch workspace on Agent Host so DSH session/create has a valid workspace.
      scratchWorkspaceId = await createOrReuseScratchWorkspace(input.nativeDispatch, scratchCwd, input.signal)
      sessionId = await createAgentSession(input.nativeDispatch, scratchWorkspaceId, scratchCwd, input.signal)
    } else {
      scratchWorkspaceId = `cross-host-scratch-${safeBindingDir}`
    }

    const meta: CrossHostAgentSessionMeta = {
      bindingId: input.bindingId,
      sessionId,
      scratchWorkspaceId,
      scratchCwd,
      workspaceHostId: input.workspaceHostId,
      workspaceHostLabel: input.workspaceHostLabel,
      workspaceId: input.workspaceId,
      workspacePath: input.workspacePath,
      workspacePlatform: input.workspacePlatform,
      relayMode: input.relayMode,
      createdAt: this.now(),
    }
    this.index(meta)
    await this.persist()
    return { ...meta }
  }

  async unregisterSession(input: { readonly bindingId?: string; readonly sessionId?: string }): Promise<boolean> {
    await this.load()
    const meta = (input.bindingId ? this.byBindingId.get(input.bindingId) : undefined)
      ?? (input.sessionId ? this.bySessionId.get(input.sessionId) : undefined)
    if (meta === undefined) return false
    this.byBindingId.delete(meta.bindingId)
    this.bySessionId.delete(meta.sessionId)
    this.touchedPathsByBinding.delete(meta.bindingId)
    this.broker.cancelBinding(meta.bindingId)
    await this.persist()
    await rm(meta.scratchCwd, { recursive: true, force: true }).catch(() => undefined)
    return true
  }

  /** Execute a `peer_workspace_*` tool call on behalf of a cross-host session running on this Host. */
  async executeToolForSession(input: {
    readonly sessionId: string
    readonly toolName: PeerWorkspaceToolName
    readonly args: Record<string, unknown>
    readonly signal?: AbortSignal
  }): Promise<PeerWorkspaceToolResult> {
    await this.load()
    const meta = this.bySessionId.get(input.sessionId)
    if (meta === undefined) {
      return {
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
        message: 'Current session is not bound to a remote workspace.',
      }
    }

    let result: PeerWorkspaceToolResult
    if (meta.relayMode === 'hub-direct') {
      if (this.directExecutor === undefined) {
        return {
          ok: false,
          errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
          message: 'Hub direct workspace tool executor is not configured.',
        }
      }
      result = await this.directExecutor(meta, input.toolName, input.args, input.signal)
    } else {
      const requestedTimeout = typeof input.args.timeoutMs === 'number' && Number.isFinite(input.args.timeoutMs)
        ? input.args.timeoutMs
        : undefined
      result = await this.broker.invoke({
        bindingId: meta.bindingId,
        toolName: input.toolName,
        args: input.args,
        ...(requestedTimeout === undefined ? {} : { timeoutMs: requestedTimeout }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
    }

    if (result.ok && (input.toolName === 'peer_workspace_write' || input.toolName === 'peer_workspace_edit')) {
      const touched = typeof result.data?.path === 'string' ? result.data.path : typeof input.args.path === 'string' ? input.args.path : undefined
      if (touched !== undefined && touched.trim() !== '') {
        const set = this.touchedPathsByBinding.get(meta.bindingId) ?? new Set<string>()
        set.add(touched.trim())
        this.touchedPathsByBinding.set(meta.bindingId, set)
      }
    }

    return result
  }

  dispose(): void {
    this.broker.dispose()
  }

  private index(meta: CrossHostAgentSessionMeta): void {
    this.bySessionId.set(meta.sessionId, meta)
    this.byBindingId.set(meta.bindingId, meta)
    if (meta.scratchWorkspaceId !== '') {
      this.scratchWorkspaceIds.add(meta.scratchWorkspaceId)
    }
  }

  private async persist(): Promise<void> {
    const operation = this.writeQueue.then(async () => {
      const payload: PersistedAgentSessionFile = {
        version: 1,
        sessions: [...this.bySessionId.values()],
      }
      await mkdir(dirname(this.metaFilePath), { recursive: true })
      const tempPath = `${this.metaFilePath}.${randomUUID()}.tmp`
      await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      await rename(tempPath, this.metaFilePath)
    })
    this.writeQueue = operation.then(() => undefined, () => undefined)
    return operation
  }
}

async function createOrReuseScratchWorkspace(
  nativeDispatch: DshNativeDispatch,
  scratchCwd: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const created = await nativeDispatch.rpc('workspace/create', {
      args: {
        request: {
          path: scratchCwd,
          title: 'CodingNS Cross-Host Scratch',
        },
      },
    }, signal)
    const rec = asRecord(created)
    const id = readId(rec, ['workspaceId', 'id'])
    if (id !== null) return id
  } catch {
    // Fallback if DSH expects top-level args or default workspace.
    try {
      const created = await nativeDispatch.rpc('workspace/create', {
        args: { path: scratchCwd },
      }, signal)
      const id = readId(asRecord(created), ['workspaceId', 'id'])
      if (id !== null) return id
    } catch {
      // Fall through to default workspace placeholder.
    }
  }
  return ''
}

async function createAgentSession(
  nativeDispatch: DshNativeDispatch,
  scratchWorkspaceId: string,
  scratchCwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const created = await nativeDispatch.rpc('session/create', {
    args: {
      request: {
        ...(scratchWorkspaceId !== '' ? { workspaceId: scratchWorkspaceId } : {}),
        cwd: scratchCwd,
      },
    },
  }, signal)
  const sessionId = readId(asRecord(created), ['sessionId', 'id'])
  if (sessionId === null) {
    throw new Error('Agent Host session/create did not return a sessionId')
  }
  return sessionId
}

function sanitizeBindingSegment(bindingId: string): string {
  const safe = bindingId.replace(/[^A-Za-z0-9._-]/gu, '_')
  return safe === '' || safe === '.' || safe === '..' ? `binding-${randomUUID()}` : safe
}

function readId(record: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (record === null) return null
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function isPersistedAgentFile(value: unknown): value is PersistedAgentSessionFile {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as { version?: unknown }).version === 1
    && Array.isArray((value as { sessions?: unknown }).sessions)
}

function isValidMeta(value: unknown): value is CrossHostAgentSessionMeta {
  const rec = asRecord(value)
  return rec !== null
    && typeof rec.bindingId === 'string' && rec.bindingId.trim() !== ''
    && typeof rec.sessionId === 'string' && rec.sessionId.trim() !== ''
    && typeof rec.scratchWorkspaceId === 'string'
    && typeof rec.scratchCwd === 'string'
    && typeof rec.workspaceHostId === 'string'
    && typeof rec.workspaceHostLabel === 'string'
    && typeof rec.workspaceId === 'string'
    && typeof rec.workspacePath === 'string'
    && (rec.relayMode === 'hub-direct' || rec.relayMode === 'hub-relay')
}
