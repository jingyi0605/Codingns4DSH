import {
  CLOUD_COMPUTER_FRAME_STREAM_PATH,
  type CloudComputerClientRecord,
  type CloudComputerLocalContainerAction,
  type CloudComputerLocalDockerEnv,
  type CloudComputerLocalInstallInput,
  type CloudComputerLocalInstallStatus,
  type CloudComputerLocalUpgradeStatus,
  type CloudComputerScheme,
  type CloudComputerSessionBindingSnapshot,
  type CloudComputerVersionCheckResult,
  type ComputerDesktopAppName,
  type DesktopActionStep,
  type DesktopSessionInfo,
  type SessionLockState,
  type SnapshotRecord,
} from '../shared/contracts/cloud-computer.js'
import { CODINGNS_RPC_CHANNEL } from '../shared/contracts/transport.js'
import type { CodingNsRpcClient } from './features/types.js'

export class CloudComputerApiError extends Error {
  readonly code: string | undefined

  constructor(message: string, code?: string) {
    super(message)
    this.name = 'CloudComputerApiError'
    this.code = code
  }
}

export interface CloudComputerPairRequest {
  readonly displayName?: string
  readonly host: string
  readonly port: number
  readonly scheme?: CloudComputerScheme
  readonly pairingCode: string
  readonly isDefault?: boolean
}

export interface CloudComputerUpdateRequest {
  readonly computerId: string
  readonly displayName?: string
  readonly host?: string
  readonly port?: number
  readonly scheme?: CloudComputerScheme
  readonly isDefault?: boolean
  readonly screenWidth?: number
  readonly screenHeight?: number
}

export interface CloudComputerSessionActorInput {
  readonly computerId: string
  readonly sessionId: string
  readonly actorType?: 'user'
  readonly actorId: string
  readonly actorLabel?: string
  readonly expectedRevision?: number
}

export interface CloudComputerManagementApi {
  list(signal?: AbortSignal): Promise<readonly CloudComputerClientRecord[]>
  pair(input: CloudComputerPairRequest): Promise<CloudComputerClientRecord>
  update(input: CloudComputerUpdateRequest): Promise<CloudComputerClientRecord>
  remove(
    computerId: string,
    options?: { readonly removeContainer?: boolean; readonly removeVolumes?: boolean },
  ): Promise<void>
  setDefault(computerId: string): Promise<CloudComputerClientRecord>
  check(computerId: string): Promise<CloudComputerClientRecord>
  restart(
    computerId: string,
    input?: { readonly screenWidth?: number; readonly screenHeight?: number },
  ): Promise<CloudComputerClientRecord>
  getLocalDockerEnv(signal?: AbortSignal): Promise<CloudComputerLocalDockerEnv>
  installLocal(input?: CloudComputerLocalInstallInput, signal?: AbortSignal): Promise<CloudComputerClientRecord>
  getLocalInstallStatus(signal?: AbortSignal): Promise<CloudComputerLocalInstallStatus>
  controlLocal(computerId: string, action: CloudComputerLocalContainerAction): Promise<CloudComputerClientRecord>
  checkVersion(
    computerId: string,
    options?: { readonly refreshRemote?: boolean; readonly probeLive?: boolean },
    signal?: AbortSignal,
  ): Promise<CloudComputerVersionCheckResult>
  upgradeLocal(
    computerId: string,
    options?: { readonly image?: string; readonly targetVersion?: string },
    signal?: AbortSignal,
  ): Promise<CloudComputerClientRecord>
  getLocalUpgradeStatus(signal?: AbortSignal): Promise<CloudComputerLocalUpgradeStatus>
  listSessions(computerId: string, signal?: AbortSignal): Promise<readonly DesktopSessionInfo[]>
  createSession(
    computerId: string,
    input: { readonly id?: string; readonly name?: string; readonly width?: number; readonly height?: number; readonly cwd?: string },
  ): Promise<DesktopSessionInfo>
  closeSession(computerId: string, sessionId: string): Promise<{ readonly closed: boolean }>
  getSessionBinding(dshSessionId: string, signal?: AbortSignal): Promise<CloudComputerSessionBindingSnapshot | null>
  acquireLock(input: CloudComputerSessionActorInput): Promise<SessionLockState>
  takeoverLock(input: CloudComputerSessionActorInput): Promise<SessionLockState>
  releaseLock(input: CloudComputerSessionActorInput): Promise<SessionLockState>
  heartbeatLock(input: CloudComputerSessionActorInput & { readonly activity?: boolean }): Promise<SessionLockState>
  desktopAct(
    input: CloudComputerSessionActorInput & { readonly steps: readonly DesktopActionStep[] },
  ): Promise<{ readonly executed?: number; readonly stepsExecuted?: number; readonly lock?: SessionLockState }>
  readClipboard(computerId: string, sessionId: string): Promise<{ readonly text: string }>
  writeClipboard(input: CloudComputerSessionActorInput & { readonly text: string }): Promise<{ readonly ok?: true; readonly lock?: SessionLockState }>
  openApp(
    input: CloudComputerSessionActorInput & { readonly app: ComputerDesktopAppName; readonly args?: readonly string[] },
  ): Promise<{ readonly executed?: number; readonly stepsExecuted?: number; readonly lock?: SessionLockState }>
  listSnapshots(computerId: string, signal?: AbortSignal): Promise<readonly SnapshotRecord[]>
  createSnapshot(
    computerId: string,
    input: { readonly name: string; readonly description?: string },
  ): Promise<SnapshotRecord>
  jumpSnapshot(computerId: string, snapshotId: string): Promise<Record<string, unknown>>
  deleteSnapshot(computerId: string, snapshotId: string): Promise<Record<string, unknown>>
}

/** Build the same-origin Host frame proxy URL; container hosts and bearer tokens never reach the client. */
export function buildCloudComputerFrameUrl(options: {
  readonly computerId: string
  readonly sessionId: string
  readonly mode: 'mjpeg' | 'png'
  readonly fps?: number
  readonly cacheBust?: number
}): string {
  const params = new URLSearchParams()
  params.set('computerId', options.computerId)
  params.set('sessionId', options.sessionId)
  params.set('mode', options.mode)
  if (options.fps !== undefined) params.set('fps', String(options.fps))
  if (options.cacheBust !== undefined) params.set('t', String(options.cacheBust))
  return `${CLOUD_COMPUTER_FRAME_STREAM_PATH}?${params.toString()}`
}

/** Cloud Computer management RPC wrapper preserving Host error codes (e.g. SESSION_LOCKED). */
export function createCloudComputerManagementApi(rpc: CodingNsRpcClient): CloudComputerManagementApi {
  const call = async <T>(endpoint: string, payload: unknown, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted()
    let result
    try {
      result = await rpc.call(CODINGNS_RPC_CHANNEL, endpoint, payload, signal)
    } catch (error) {
      signal?.throwIfAborted()
      const message = error instanceof Error ? error.message : String(error)
      if (!/HTTP (?:404|405)\b/u.test(message)) throw error
      result = await rpc.call('/api', `codingns/${endpoint}`, payload, signal)
    }
    signal?.throwIfAborted()
    if (!result.ok) {
      throw new CloudComputerApiError(result.error.message, result.error.code)
    }
    return result.value as T
  }

  return {
    list: (signal) => call('cloudComputer/list', {}, signal),
    pair: (input) => call('cloudComputer/pair', input),
    update: (input) => call('cloudComputer/update', input),
    remove: (computerId, options) =>
      call('cloudComputer/remove', {
        computerId,
        ...(options?.removeContainer === true ? { removeContainer: true } : {}),
        ...(options?.removeVolumes === true ? { removeVolumes: true } : {}),
      }).then(() => undefined),
    setDefault: (computerId) => call('cloudComputer/setDefault', { computerId }),
    check: (computerId) => call('cloudComputer/check', { computerId }),
    restart: (computerId, input) =>
      call('cloudComputer/restart', {
        computerId,
        ...(input?.screenWidth !== undefined ? { screenWidth: input.screenWidth } : {}),
        ...(input?.screenHeight !== undefined ? { screenHeight: input.screenHeight } : {}),
      }),
    getLocalDockerEnv: (signal) => call('cloudComputer/local/env', {}, signal),
    installLocal: (input, signal) => call('cloudComputer/local/install', input ?? {}, signal),
    getLocalInstallStatus: (signal) => call('cloudComputer/local/installStatus', {}, signal),
    controlLocal: (computerId, action) => call('cloudComputer/local/action', { computerId, action }),
    checkVersion: (computerId, options, signal) =>
      call(
        'cloudComputer/version/check',
        {
          computerId,
          ...(options?.refreshRemote !== undefined ? { refreshRemote: options.refreshRemote } : {}),
          ...(options?.probeLive !== undefined ? { probeLive: options.probeLive } : {}),
        },
        signal,
      ),
    upgradeLocal: (computerId, options, signal) =>
      call(
        'cloudComputer/local/upgrade',
        {
          computerId,
          ...(options?.image !== undefined ? { image: options.image } : {}),
          ...(options?.targetVersion !== undefined ? { targetVersion: options.targetVersion } : {}),
        },
        signal,
      ),
    getLocalUpgradeStatus: (signal) => call('cloudComputer/local/upgradeStatus', {}, signal),
    listSessions: (computerId, signal) => call('cloudComputer/sessions/list', { computerId }, signal),
    createSession: (computerId, input) => call('cloudComputer/sessions/create', { computerId, ...input }),
    closeSession: (computerId, sessionId) =>
      call<Record<string, unknown>>('cloudComputer/sessions/close', { computerId, sessionId })
        .then((res) => ({ closed: res.closed === false ? false : true })),
    getSessionBinding: (dshSessionId, signal) =>
      call<CloudComputerSessionBindingSnapshot | null>('cloudComputer/session/binding', { dshSessionId }, signal),
    acquireLock: (input) =>
      call<unknown>('cloudComputer/lock/acquire', { actorType: 'user', ...input }).then(unwrapLockState),
    takeoverLock: (input) =>
      call<unknown>('cloudComputer/lock/takeover', { actorType: 'user', ...input }).then(unwrapLockState),
    releaseLock: (input) =>
      call<unknown>('cloudComputer/lock/release', { actorType: 'user', ...input }).then(unwrapLockState),
    heartbeatLock: (input) =>
      call<unknown>('cloudComputer/lock/heartbeat', { actorType: 'user', ...input }).then(unwrapLockState),
    desktopAct: (input) => call('cloudComputer/desktop/act', { actorType: 'user', ...input }),
    readClipboard: (computerId, sessionId) => call('cloudComputer/desktop/clipboard', { computerId, sessionId, mode: 'read' }),
    writeClipboard: (input) => call('cloudComputer/desktop/clipboard', { actorType: 'user', mode: 'write', ...input }),
    openApp: (input) => call('cloudComputer/desktop/openApp', { actorType: 'user', ...input }),
    listSnapshots: (computerId, signal) =>
      call<unknown>('cloudComputer/snapshots/list', { computerId }, signal).then(unwrapSnapshotsList),
    createSnapshot: (computerId, input) => call('cloudComputer/snapshots/create', { computerId, ...input }),
    jumpSnapshot: (computerId, snapshotId) => call('cloudComputer/snapshots/jump', { computerId, snapshotId }),
    deleteSnapshot: (computerId, snapshotId) => call('cloudComputer/snapshots/delete', { computerId, snapshotId }),
  }
}

function unwrapLockState(raw: unknown): SessionLockState {
  if (raw !== null && typeof raw === 'object' && 'lock' in raw) {
    const inner = (raw as { readonly lock?: unknown }).lock
    if (inner !== null && typeof inner === 'object') {
      return inner as SessionLockState
    }
  }
  return raw as SessionLockState
}

function unwrapSnapshotsList(raw: unknown): readonly SnapshotRecord[] {
  if (Array.isArray(raw)) return raw as readonly SnapshotRecord[]
  if (raw !== null && typeof raw === 'object' && Array.isArray((raw as { readonly snapshots?: unknown }).snapshots)) {
    const container = raw as {
      readonly snapshots: readonly SnapshotRecord[]
      readonly activeSnapshotId?: string | null
    }
    const activeId = container.activeSnapshotId ?? null
    return container.snapshots.map((item) => ({
      ...item,
      isActive: typeof item.isActive === 'boolean' ? item.isActive : (activeId !== null && item.id === activeId),
    }))
  }
  return []
}
