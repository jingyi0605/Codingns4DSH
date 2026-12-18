import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { isCodingNsOwnerPeer } from '../../dsh-capabilities/host/connection-peer-adapter.js'
import {
  CLOUD_COMPUTER_DEFAULT_PORT,
  CLOUD_COMPUTER_DEFAULT_SESSION_ID,
  CLOUD_COMPUTER_ERROR_CODES,
  type CloudComputerLocalContainerAction,
  type CloudComputerScheme,
  type ComputerDesktopAppName,
  type DesktopActionStep,
  type SessionLockActorType,
} from '../../shared/contracts/cloud-computer.js'
import type { FeatureModule } from '../../shared/contracts/feature.js'
import { CloudComputerHttpClient } from '../modules/cloud-computer/client.js'
import { CloudComputerFrameProxy } from '../modules/cloud-computer/frame-proxy.js'
import { CloudComputerLocalDockerManager } from '../modules/cloud-computer/local-docker.js'
import { CloudComputerService } from '../modules/cloud-computer/service.js'
import { createNativeCloudComputerTools, executeCloudComputerTool } from '../modules/cloud-computer/tools.js'
import { getAdapterRegistry } from '../cli-adapters/registry-holder.js'
import { setCloudComputerBridge } from '../cli-bridge/cloud-computer-bridge-holder.js'
import {
  CloudComputerStore,
  EncryptedFileCloudComputerCredentialStore,
  FileCloudComputerRecordStore,
  FileCloudComputerSessionBindingStore,
  loadCloudComputerKey,
} from '../modules/cloud-computer/store.js'
import { CodingNsRpcError } from '../rpc-table.js'
import type { CodingNsHostServices } from './types.js'

export interface CloudComputerFeatureOptions {
  readonly stateDirectory?: string
  readonly encryptionKey?: Uint8Array
  readonly fetchImpl?: typeof fetch
  readonly localDocker?: CloudComputerLocalDockerManager
  readonly hostId?: string
  readonly clientName?: string
  readonly defaultTimeoutMs?: number
  readonly snapshotTimeoutMs?: number
  readonly onServiceReady?: (service: CloudComputerService | undefined) => void
}

/** Optional Host module for Cloud Computer multi-machine management and Agent control. */
export function createCloudComputerFeature(
  options: CloudComputerFeatureOptions = {},
): FeatureModule<CodingNsHostServices> {
  return {
    descriptor: {
      name: 'cloudComputer',
      version: '0.1.0',
      enabledByDefault: false,
      dependencies: [],
      runtime: 'host',
    },
    async start(context) {
      const stateDirectory =
        options.stateDirectory ??
        process.env.CODINGNS4DSH_STATE_DIR?.trim() ??
        join(homedir(), '.config', 'codingns4dsh')
      const encryptionKey =
        options.encryptionKey ??
        (await loadCloudComputerKey(join(stateDirectory, 'cloud-computer-key.bin')))
      const credentials = new EncryptedFileCloudComputerCredentialStore(
        join(stateDirectory, 'cloud-computer-credentials.enc'),
        encryptionKey,
      )
      const recordStore = new FileCloudComputerRecordStore(
        join(stateDirectory, 'cloud-computer-records.json'),
      )
      const sessionBindingStore = new FileCloudComputerSessionBindingStore(
        join(stateDirectory, 'cloud-computer-session-bindings.json'),
      )
      const store = new CloudComputerStore(recordStore, credentials)
      const client = new CloudComputerHttpClient({
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.defaultTimeoutMs !== undefined ? { defaultTimeoutMs: options.defaultTimeoutMs } : {}),
        ...(options.snapshotTimeoutMs !== undefined ? { snapshotTimeoutMs: options.snapshotTimeoutMs } : {}),
      })
      const localDocker =
        options.localDocker ??
        new CloudComputerLocalDockerManager({
          ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        })
      const service = new CloudComputerService({
        store,
        credentials,
        client,
        sessionBindingStore,
        localDocker,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.hostId !== undefined ? { hostId: options.hostId } : {}),
        ...(options.clientName !== undefined ? { clientName: options.clientName } : {}),
      })

      const frameProxy = new CloudComputerFrameProxy({ service, client })
      const resolveWorkspaceName = (dshSessionId: string, agentHint?: unknown): string | undefined => {
        const fromHint = extractWorkspaceName(agentHint)
        if (fromHint !== undefined) return fromHint
        try {
          const nativeFromBridge = context.services.nativeSessions?.get(dshSessionId)
          const fromNativeBridge = extractWorkspaceName(nativeFromBridge)
          if (fromNativeBridge !== undefined) return fromNativeBridge
        } catch {
          // ignore
        }
        try {
          const registry = getAdapterRegistry()
          const nativeFromReg = registry?.nativeSession(dshSessionId)
          const fromRegNative = extractWorkspaceName(nativeFromReg)
          if (fromRegNative !== undefined) return fromRegNative
          const record = registry?.sessionRecords?.get(dshSessionId)
          const fromRecord = extractWorkspaceName(record)
          if (fromRecord !== undefined) return fromRecord
        } catch {
          // ignore
        }
        return undefined
      }
      const resolveWorkspaceDir = (dshSessionId: string, agentHint?: unknown): string | undefined => {
        const fromHint = extractWorkspacePath(agentHint)
        if (fromHint !== undefined) return fromHint
        try {
          const nativeFromBridge = context.services.nativeSessions?.get(dshSessionId)
          const fromNativeBridge = extractWorkspacePath(nativeFromBridge)
          if (fromNativeBridge !== undefined) return fromNativeBridge
        } catch {
          // ignore
        }
        try {
          const registry = getAdapterRegistry()
          const nativeFromReg = registry?.nativeSession(dshSessionId)
          const fromRegNative = extractWorkspacePath(nativeFromReg)
          if (fromRegNative !== undefined) return fromRegNative
          const record = registry?.sessionRecords?.get(dshSessionId)
          const fromRecord = extractWorkspacePath(record)
          if (fromRecord !== undefined) return fromRecord
        } catch {
          // ignore
        }
        return undefined
      }
      setCloudComputerBridge(async (request) => {
        const registryRecord = (() => {
          try {
            return getAdapterRegistry()?.sessionRecords?.get(request.sessionId)
          } catch {
            return undefined
          }
        })()
        const resolvedAdapterId = request.adapterId ?? registryRecord?.adapterId
        const agentName = formatAgentDisplayName(resolvedAdapterId)
        const workspaceName = resolveWorkspaceName(request.sessionId, registryRecord)
        const workspaceDir = resolveWorkspaceDir(request.sessionId, registryRecord) ?? request.localCwd
        const actorLabel = formatAgentWorkspaceLabel(agentName, workspaceName)
        return executeCloudComputerTool(service, request.toolName, request.args, {
          dshSessionId: request.sessionId,
          actorLabel,
          ...(workspaceDir !== undefined ? { workspaceDir } : {}),
          includeBase64: request.includeBase64 === true,
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        })
      })
      options.onServiceReady?.(service)
      context.resources.add(() => {
        setCloudComputerBridge(undefined)
        frameProxy.abortAll()
        options.onServiceReady?.(undefined)
        service.dispose()
      })
      if (context.services.registerCloudComputerFrameRoute !== undefined) {
        context.resources.add(
          context.services.registerCloudComputerFrameRoute((request) => frameProxy.handleRequest(request)),
        )
      }

      const dshContext = context.services.dshContext as
        | {
            readonly connection?: unknown
            readonly inject?: (
              services: readonly string[],
              callback: (scoped: {
                readonly get?: (name: string) => unknown
                readonly tools?: { register(definition: Record<string, unknown>): unknown }
                readonly effect?: (fn: () => unknown, label?: string) => unknown
              }) => unknown,
            ) => { dispose?: () => void } | undefined
          }
        | undefined
      if (dshContext && typeof dshContext.inject === 'function') {
        const directDisposers: Array<() => void> = []
        let effectBound = false
        const toolsScope = dshContext.inject(['tools'], (scoped) => {
          const tools = (scoped.tools ?? scoped.get?.('tools')) as
            | { register(definition: Record<string, unknown>): unknown }
            | undefined
          if (!tools || typeof tools.register !== 'function') return
          const registered: Array<() => void> = []
          for (const tool of createNativeCloudComputerTools(service, {
            resolveActorLabel: (dshSessionId, agent) =>
              formatAgentWorkspaceLabel('DSH Agent', resolveWorkspaceName(dshSessionId, agent)),
            resolveWorkspaceDir: (dshSessionId, agent) =>
              resolveWorkspaceDir(dshSessionId, agent),
          })) {
            const dispose = tools.register(tool)
            if (typeof dispose === 'function') {
              registered.push(dispose as () => void)
              directDisposers.push(dispose as () => void)
            }
          }
          if (typeof scoped.effect === 'function') {
            effectBound = true
            scoped.effect(() => () => {
              for (const dispose of registered.splice(0).reverse()) dispose()
            }, 'CodingNS Cloud Computer native tools')
          }
        })
        context.resources.add(() => {
          if (toolsScope && typeof toolsScope.dispose === 'function') {
            toolsScope.dispose()
          }
          if (!effectBound) {
            for (const dispose of directDisposers.splice(0).reverse()) dispose()
          }
        })
      }

      const connection = (context.services.dshContext as { readonly connection?: unknown } | undefined)?.connection
      const requireOwner = (rpcContext: unknown): void => {
        const peer = isRecord(rpcContext) ? rpcContext.peer : undefined
        if (connection !== undefined && !isCodingNsOwnerPeer(connection, peer)) {
          throw new CodingNsRpcError(
            'CODINGNS_RPC_FORBIDDEN',
            'Cloud Computer write operations require the Host owner',
          )
        }
      }

      // Subscribe to native DSH session events and Host event bus for turn-end / interrupt unlock.
      if (context.services.nativeSessions !== undefined) {
        const unsubscribeNative = context.services.nativeSessions.subscribe({
          onEvent: (session, event) => {
            const sessionId = readSessionId(session)
            const eventType = readEventType(event)
            if (!sessionId || !eventType) return
            if (eventType === 'turn/end' || eventType === 'turn/abort' || eventType === 'session/abort') {
              void service.releaseSessionLocksForDshSession(sessionId)
              return
            }
            if (
              eventType === 'session/archive' ||
              eventType === 'session/archived' ||
              eventType === 'session/close' ||
              eventType === 'session/delete' ||
              eventType === 'session/deleted'
            ) {
              void service.cleanupDshSession(sessionId)
            }
          },
        })
        context.resources.add(unsubscribeNative)
      }

      const eventBus = context.services.events ?? (context.services.dshContext as unknown as {
        on?: (name: string, listener: (...args: any[]) => any, options?: unknown) => unknown
      } | undefined)
      if (eventBus && typeof eventBus.on === 'function') {
        const runningSessions = new Set<string>()
        const disposeStatus = eventBus.on(
          'api-session/status',
          (sessionId: unknown, isRunning: unknown) => {
            if (typeof sessionId !== 'string' || typeof isRunning !== 'boolean') return
            const trimmed = sessionId.trim()
            if (!trimmed) return
            if (isRunning) {
              runningSessions.add(trimmed)
              return
            }
            const wasRunning = runningSessions.delete(trimmed)
            if (wasRunning || service.hasAgentLock(trimmed)) {
              void service.releaseSessionLocksForDshSession(trimmed)
            }
          },
          { global: true },
        )
        if (typeof disposeStatus === 'function') {
          context.resources.add(disposeStatus as () => void)
        }

        for (const closeEvent of ['session/archived', 'session/closed', 'session/deleted', 'cli/session/archive']) {
          const disposeClose = eventBus.on(
            closeEvent,
            (payload: unknown) => {
              const sessionId =
                typeof payload === 'string'
                  ? payload.trim()
                  : isRecord(payload) && typeof payload.sessionId === 'string'
                    ? payload.sessionId.trim()
                    : ''
              if (sessionId) {
                runningSessions.delete(sessionId)
                void service.cleanupDshSession(sessionId)
              }
            },
            { global: true },
          )
          if (typeof disposeClose === 'function') {
            context.resources.add(disposeClose as () => void)
          }
        }
      }

      const unregisterRpc = context.services.rpc.register(
        'cloudComputer',
        async (action, payload, rpcContext) => {
          const input = isRecord(payload) ? payload : {}
          switch (action) {
            case 'list':
              return await service.listComputers()

            case 'pair': {
              requireOwner(rpcContext)
              return await service.pairComputer({
                ...(typeof input.computerId === 'string' && input.computerId.trim()
                  ? { computerId: input.computerId.trim() }
                  : {}),
                ...(typeof input.displayName === 'string' && input.displayName.trim()
                  ? { displayName: input.displayName.trim() }
                  : {}),
                host: requiredString(input.host, 'host'),
                port:
                  input.port === undefined
                    ? CLOUD_COMPUTER_DEFAULT_PORT
                    : integerInRange(input.port, 'port', 1, 65535),
                scheme: parseScheme(input.scheme),
                pairingCode: requiredString(input.pairingCode, 'pairingCode'),
                ...(typeof input.isDefault === 'boolean' ? { isDefault: input.isDefault } : {}),
              })
            }

            case 'update': {
              requireOwner(rpcContext)
              return await service.updateComputer({
                computerId: requiredString(input.computerId, 'computerId'),
                ...(typeof input.displayName === 'string' ? { displayName: input.displayName } : {}),
                ...(typeof input.host === 'string' ? { host: input.host } : {}),
                ...(input.port !== undefined
                  ? { port: integerInRange(input.port, 'port', 1, 65535) }
                  : {}),
                ...(input.scheme !== undefined ? { scheme: parseScheme(input.scheme) } : {}),
                ...(typeof input.isDefault === 'boolean' ? { isDefault: input.isDefault } : {}),
                ...(input.screenWidth !== undefined
                  ? { screenWidth: integerInRange(input.screenWidth, 'screenWidth', 640, 3840) }
                  : {}),
                ...(input.screenHeight !== undefined
                  ? { screenHeight: integerInRange(input.screenHeight, 'screenHeight', 480, 2160) }
                  : {}),
              })
            }

            case 'remove': {
              requireOwner(rpcContext)
              await service.removeComputer(requiredString(input.computerId, 'computerId'), {
                ...(input.removeContainer === true ? { removeContainer: true } : {}),
                ...(input.removeVolumes === true ? { removeVolumes: true } : {}),
              })
              return { removed: true }
            }

            case 'setDefault': {
              requireOwner(rpcContext)
              return await service.setDefaultComputer(requiredString(input.computerId, 'computerId'))
            }

            case 'check':
              return await service.checkComputer(requiredString(input.computerId, 'computerId'))

            case 'restart': {
              requireOwner(rpcContext)
              const hasWidth = input.screenWidth !== undefined
              const hasHeight = input.screenHeight !== undefined
              if (hasWidth !== hasHeight) {
                throw new CodingNsRpcError(
                  CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
                  'screenWidth and screenHeight must be provided together',
                )
              }
              return await service.restartComputer(requiredString(input.computerId, 'computerId'), {
                ...(hasWidth ? { screenWidth: integerInRange(input.screenWidth, 'screenWidth', 640, 3840) } : {}),
                ...(hasHeight ? { screenHeight: integerInRange(input.screenHeight, 'screenHeight', 480, 2160) } : {}),
              })
            }

            case 'sessions/list':
              return await service.listSessions(optionalString(input.computerId))

            case 'sessions/create': {
              requireOwner(rpcContext)
              const sessionId = optionalString(input.id)
              const name = optionalString(input.name)
              const cwd = optionalString(input.cwd)
              return await service.createSession(optionalString(input.computerId), {
                ...(sessionId !== undefined ? { id: sessionId } : {}),
                ...(name !== undefined ? { name } : {}),
                ...(typeof input.width === 'number' ? { width: input.width } : {}),
                ...(typeof input.height === 'number' ? { height: input.height } : {}),
                ...(cwd !== undefined ? { cwd } : {}),
              })
            }

            case 'sessions/close': {
              requireOwner(rpcContext)
              return await service.closeSession(
                optionalString(input.computerId),
                requiredString(input.sessionId, 'sessionId'),
              )
            }

            case 'session/binding':
              return await service.getSessionBindingSnapshot(
                requiredString(input.dshSessionId ?? input.sessionId, 'dshSessionId'),
              )

            case 'lock/acquire': {
              requireOwner(rpcContext)
              const actor = parseUserOrAgentActor(input)
              const computerId = optionalString(input.computerId)
              return await service.acquireLock({
                ...(computerId !== undefined ? { computerId } : {}),
                desktopSessionId: optionalString(input.sessionId) ?? CLOUD_COMPUTER_DEFAULT_SESSION_ID,
                ...actor,
              })
            }

            case 'lock/takeover': {
              requireOwner(rpcContext)
              const actor = parseUserOrAgentActor(input, 'user')
              const computerId = optionalString(input.computerId)
              return await service.takeoverLock({
                ...(computerId !== undefined ? { computerId } : {}),
                desktopSessionId: optionalString(input.sessionId) ?? CLOUD_COMPUTER_DEFAULT_SESSION_ID,
                ...actor,
              })
            }

            case 'lock/release': {
              requireOwner(rpcContext)
              const computerId = optionalString(input.computerId)
              return await service.releaseLock({
                ...(computerId !== undefined ? { computerId } : {}),
                desktopSessionId: optionalString(input.sessionId) ?? CLOUD_COMPUTER_DEFAULT_SESSION_ID,
                actorType: input.actorType === 'agent' ? 'agent' : 'user',
                actorId: requiredString(input.actorId, 'actorId'),
                ...(typeof input.expectedRevision === 'number' && Number.isInteger(input.expectedRevision)
                  ? { expectedRevision: input.expectedRevision }
                  : {}),
              })
            }

            case 'lock/heartbeat': {
              requireOwner(rpcContext)
              const actor = parseUserOrAgentActor(input, 'user')
              const computerId = optionalString(input.computerId)
              return await service.heartbeatLock({
                ...(computerId !== undefined ? { computerId } : {}),
                desktopSessionId: optionalString(input.sessionId) ?? CLOUD_COMPUTER_DEFAULT_SESSION_ID,
                ...actor,
                ...(typeof input.activity === 'boolean' ? { activity: input.activity } : {}),
              })
            }

            case 'desktop/act': {
              requireOwner(rpcContext)
              const actor = parseUserOrAgentActor(input, 'user')
              const computerId = optionalString(input.computerId)
              const steps = Array.isArray(input.steps)
                ? (input.steps as DesktopActionStep[])
                : [input as unknown as DesktopActionStep]
              if (steps.length === 0) {
                throw new CodingNsRpcError(
                  CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
                  'At least one desktop action step is required',
                )
              }
              return await service.performDesktopActions({
                ...(computerId !== undefined ? { computerId } : {}),
                desktopSessionId: optionalString(input.sessionId) ?? CLOUD_COMPUTER_DEFAULT_SESSION_ID,
                ...actor,
                steps,
              })
            }

            case 'desktop/clipboard': {
              const mode = input.mode === 'write' || typeof input.text === 'string' ? 'write' : 'read'
              const computerId = optionalString(input.computerId)
              const desktopSessionId = optionalString(input.sessionId) ?? CLOUD_COMPUTER_DEFAULT_SESSION_ID
              if (mode === 'read') {
                return await service.readClipboard({
                  ...(computerId !== undefined ? { computerId } : {}),
                  desktopSessionId,
                })
              }
              requireOwner(rpcContext)
              const actor = parseUserOrAgentActor(input, 'user')
              return await service.writeClipboard({
                ...(computerId !== undefined ? { computerId } : {}),
                desktopSessionId,
                ...actor,
                text: typeof input.text === 'string' ? input.text : '',
              })
            }

            case 'desktop/openApp': {
              requireOwner(rpcContext)
              const actor = parseUserOrAgentActor(input, 'user')
              const computerId = optionalString(input.computerId)
              const app = requiredString(input.app, 'app') as ComputerDesktopAppName
              const args = Array.isArray(input.args)
                ? input.args.filter((item): item is string => typeof item === 'string')
                : undefined
              return await service.performDesktopActions({
                ...(computerId !== undefined ? { computerId } : {}),
                desktopSessionId: optionalString(input.sessionId) ?? CLOUD_COMPUTER_DEFAULT_SESSION_ID,
                ...actor,
                steps: [{ action: 'open_app', app, ...(args !== undefined ? { args } : {}) }],
              })
            }

            case 'snapshots/list':
              return await service.listSnapshots(optionalString(input.computerId))

            case 'snapshots/create': {
              requireOwner(rpcContext)
              const description = optionalString(input.description)
              return await service.createSnapshot(optionalString(input.computerId), {
                name: requiredString(input.name, 'name'),
                ...(description !== undefined ? { description } : {}),
              })
            }

            case 'snapshots/jump': {
              requireOwner(rpcContext)
              return await service.jumpToSnapshot(
                optionalString(input.computerId),
                requiredString(input.snapshotId, 'snapshotId'),
              )
            }

            case 'snapshots/delete': {
              requireOwner(rpcContext)
              return await service.deleteSnapshot(
                optionalString(input.computerId),
                requiredString(input.snapshotId, 'snapshotId'),
              )
            }

            case 'local/env':
              return await service.getLocalDockerEnv()

            case 'local/installStatus':
              return service.getLocalInstallStatus()

            case 'local/install': {
              requireOwner(rpcContext)
              const displayName = optionalString(input.displayName)
              const memoryLimit = optionalString(input.memoryLimit)
              const cpus = optionalString(input.cpus)
              const image = optionalString(input.image)
              return await service.installLocalComputer(
                {
                  ...(displayName !== undefined ? { displayName } : {}),
                  ...(input.port !== undefined
                    ? { port: integerInRange(input.port, 'port', 1024, 65535) }
                    : {}),
                  ...(memoryLimit !== undefined ? { memoryLimit } : {}),
                  ...(cpus !== undefined ? { cpus } : {}),
                  ...(input.screenWidth !== undefined
                    ? { screenWidth: integerInRange(input.screenWidth, 'screenWidth', 640, 3840) }
                    : {}),
                  ...(input.screenHeight !== undefined
                    ? { screenHeight: integerInRange(input.screenHeight, 'screenHeight', 480, 2160) }
                    : {}),
                  ...(image !== undefined ? { image } : {}),
                  ...(typeof input.isDefault === 'boolean' ? { isDefault: input.isDefault } : {}),
                },
                isRecord(rpcContext) && rpcContext.signal instanceof AbortSignal ? rpcContext.signal : undefined,
              )
            }

            case 'local/action': {
              requireOwner(rpcContext)
              const computerId = requiredString(input.computerId, 'computerId')
              const localAction = requiredString(input.action, 'action')
              if (localAction !== 'start' && localAction !== 'stop' && localAction !== 'restart') {
                throw new CodingNsRpcError(
                  CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
                  'action must be start, stop, or restart',
                )
              }
              return await service.controlLocalComputer(
                computerId,
                localAction as CloudComputerLocalContainerAction,
              )
            }

            case 'version/check': {
              const computerId = requiredString(input.computerId, 'computerId')
              return await service.checkComputerVersion(computerId, {
                ...(typeof input.refreshRemote === 'boolean' ? { refreshRemote: input.refreshRemote } : {}),
                ...(typeof input.probeLive === 'boolean' ? { probeLive: input.probeLive } : {}),
              })
            }

            case 'local/upgradeStatus':
              return service.getLocalUpgradeStatus()

            case 'local/upgrade': {
              requireOwner(rpcContext)
              const computerId = requiredString(input.computerId, 'computerId')
              const image = optionalString(input.image)
              const targetVersion = optionalString(input.targetVersion)
              return await service.upgradeLocalComputer(
                computerId,
                {
                  ...(image !== undefined ? { image } : {}),
                  ...(targetVersion !== undefined ? { targetVersion } : {}),
                },
                isRecord(rpcContext) && rpcContext.signal instanceof AbortSignal ? rpcContext.signal : undefined,
              )
            }

            default:
              throw new CodingNsRpcError(
                'CODINGNS_RPC_NOT_FOUND',
                `Unknown Cloud Computer RPC: cloudComputer/${action}`,
              )
          }
        },
      )
      context.resources.add(unregisterRpc)
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CodingNsRpcError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `${field} must be a non-empty string`,
    )
  }
  return value.trim()
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function integerInRange(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new CodingNsRpcError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `${field} must be an integer between ${min} and ${max}`,
    )
  }
  return value
}

function parseScheme(value: unknown): CloudComputerScheme {
  if (value === undefined) return 'http'
  if (value === 'http' || value === 'https') return value
  throw new CodingNsRpcError(
    CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
    'scheme must be http or https',
  )
}

function parseUserOrAgentActor(
  input: Record<string, unknown>,
  defaultType: SessionLockActorType = 'user',
): {
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly expectedRevision?: number
} {
  const actorType: SessionLockActorType =
    input.actorType === 'agent' || input.actorType === 'user' ? input.actorType : defaultType
  const actorId =
    typeof input.actorId === 'string' && input.actorId.trim() !== ''
      ? input.actorId.trim()
      : `${actorType}:owner`
  const actorLabel =
    typeof input.actorLabel === 'string' && input.actorLabel.trim() !== ''
      ? input.actorLabel.trim()
      : actorType === 'user'
        ? 'Current User'
        : actorId
  const expectedRevision =
    typeof input.expectedRevision === 'number' && Number.isInteger(input.expectedRevision)
      ? input.expectedRevision
      : undefined
  return {
    actorType,
    actorId,
    actorLabel,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  }
}

function readSessionId(session: unknown): string {
  if (!isRecord(session)) return ''
  const header = isRecord(session.header) ? session.header : undefined
  if (header && typeof header.id === 'string' && header.id.trim()) return header.id.trim()
  if (typeof session.id === 'string' && session.id.trim()) return session.id.trim()
  if (typeof session.sessionId === 'string' && session.sessionId.trim()) return session.sessionId.trim()
  return ''
}

function readEventType(event: unknown): string {
  if (!isRecord(event)) return ''
  return typeof event.type === 'string' ? event.type : ''
}

const AGENT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  pi: 'Pi',
  'command-code': 'Command Code',
  kimi: 'Kimi',
  zcode: 'ZCode',
  grok: 'Grok',
  codebuddy: 'CodeBuddy',
  qoder: 'Qoder',
  mcode: 'MCode',
  kiro: 'Kiro',
  'kiro-cli': 'Kiro',
}

function formatAgentDisplayName(adapterId: string | undefined): string {
  const trimmed = adapterId?.trim() ?? ''
  if (trimmed === '') return 'Agent'
  return AGENT_DISPLAY_NAMES[trimmed.toLowerCase()] ?? trimmed
}

function formatAgentWorkspaceLabel(agentName: string, workspaceName: string | undefined): string {
  return workspaceName ? `${agentName}（${workspaceName}）` : agentName
}

function extractWorkspacePath(source: unknown): string | undefined {
  if (!isRecord(source)) return undefined
  const pathCandidates = [
    source.cwd,
    source.workspacePath,
    isRecord(source.workspace) ? source.workspace.path : undefined,
    isRecord(source.header) ? source.header.cwd : undefined,
    isRecord(source.header) ? source.header.workspacePath : undefined,
    isRecord(source.header) && typeof source.header.workspace === 'string' ? source.header.workspace : undefined,
    isRecord(source.session) ? extractWorkspacePath(source.session) : undefined,
  ]
  for (const rawPath of pathCandidates) {
    if (typeof rawPath === 'string' && rawPath.trim() !== '') {
      return rawPath.trim()
    }
  }
  return undefined
}

function extractWorkspaceName(source: unknown): string | undefined {
  if (!isRecord(source)) return undefined
  const directNames = [
    source.workspaceName,
    isRecord(source.workspace) ? source.workspace.name : undefined,
    isRecord(source.header) ? source.header.workspaceName : undefined,
    isRecord(source.header) && isRecord(source.header.workspace) ? source.header.workspace.name : undefined,
    isRecord(source.session) ? extractWorkspaceName(source.session) : undefined,
  ]
  for (const candidate of directNames) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate.trim()
    }
  }
  const pathCandidates = [
    source.cwd,
    source.workspacePath,
    isRecord(source.workspace) ? source.workspace.path : undefined,
    isRecord(source.header) ? source.header.cwd : undefined,
    isRecord(source.header) ? source.header.workspacePath : undefined,
    isRecord(source.header) && typeof source.header.workspace === 'string' ? source.header.workspace : undefined,
  ]
  for (const rawPath of pathCandidates) {
    if (typeof rawPath === 'string' && rawPath.trim() !== '') {
      const cleaned = rawPath.trim().replace(/[\\/]+$/u, '')
      const base = basename(cleaned)
      if (base !== '' && base !== '.' && base !== '/') return base
    }
  }
  return undefined
}
