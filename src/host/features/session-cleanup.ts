import { homedir } from 'node:os'
import { join } from 'node:path'
import { isCodingNsOwnerPeer } from '../../dsh-capabilities/host/connection-peer-adapter.js'
import { readService } from '../../dsh-capabilities/host/session-deletion-adapter.js'
import type { FeatureModule } from '../../shared/contracts/feature.js'
import {
  SessionCleanupError,
  type SessionCleanupCancelJobRequest,
  type SessionCleanupEvictMemoryRequest,
  type SessionCleanupListRequest,
  type SessionCleanupPreviewTrashRequest,
  type SessionCleanupPurgeRequest,
  type SessionCleanupRestoreRequest,
  type SessionCleanupStartPurgeRequest,
  type SessionCleanupStartRestoreRequest,
  type SessionCleanupStartTrashRequest,
  type SessionCleanupTrashRequest,
} from '../../shared/contracts/session-cleanup.js'
import { readCliSessionRecordsFromFile, resolveCliSessionsFilePath } from '../cli-adapters/session-store.js'
import { SessionCleanupService } from '../session-cleanup/service.js'
import type { ExternalCleanupEnv } from '../session-cleanup/external/types.js'
import { deriveCallerKey } from './session-deletion.js'
import type { CodingNsHostServices } from './types.js'

export interface SessionCleanupFeatureOptions {
  readonly stateDirectory?: string
  readonly externalEnv?: ExternalCleanupEnv
  readonly reservationTimeoutMs?: number
  readonly now?: () => number
}

export function createSessionCleanupFeature(
  options: SessionCleanupFeatureOptions = {},
): FeatureModule<CodingNsHostServices> {
  return {
    descriptor: {
      name: 'sessionCleanup',
      version: '1.0.0',
      enabledByDefault: true,
      dependencies: [],
      runtime: 'host',
      requires: [{ capability: 'session.deletion.persistence-location', required: false, fallback: 'disable' }],
    },
    async start(context) {
      const host = context.services.dshContext
      const connection = readService(host, 'connection')
      const stateDirectory = options.stateDirectory
        ?? (process.env.CODINGNS4DSH_STATE_DIR?.trim() || join(homedir(), '.config', 'codingns4dsh'))
      const sharedArchiveTimestamps = options.stateDirectory === undefined && options.now === undefined
        ? context.services.archiveTimestamps
        : undefined

      const service = new SessionCleanupService({
        dshContext: host,
        stateDirectory,
        ...(sharedArchiveTimestamps === undefined ? {} : { archiveTimestamps: sharedArchiveTimestamps }),
        readCliSessions: async () => {
          const fromFile = await readCliSessionRecordsFromFile(resolveCliSessionsFilePath(stateDirectory))
          const fromSettings = context.services.settings?.get().cliSessions ?? []
          if (fromSettings.length === 0) return fromFile
          const byId = new Map(fromSettings.map((item) => [item.dshSessionId, item]))
          for (const item of fromFile) byId.set(item.dshSessionId, item)
          return [...byId.values()]
        },
        onSessionRemoved: async (sessionId) => {
          const settingsScope = context.services.settings
          if (settingsScope !== undefined) {
            try {
              const cliSessions = settingsScope.get().cliSessions
              if (Array.isArray(cliSessions) && cliSessions.some((item) => item.dshSessionId === sessionId)) {
                await settingsScope.update({
                  cliSessions: cliSessions.filter((item) => item.dshSessionId !== sessionId),
                })
              }
            } catch {
              // Optional legacy settings mirror cleanup.
            }
          }
          try {
            const target = context.services.rpc.resolve('peerHost/deleteCrossHostBinding')
            if (target !== null) await target.handler(target.action, { uiSessionId: sessionId })
          } catch {
            // PeerHost module may be disabled.
          }
        },
        emitNativeRemoved: (sessionId) => {
          try {
            context.services.events?.emit?.('api-session/removed', sessionId)
          } catch {
            // Best-effort broadcast; client also refreshes explicitly.
          }
        },
        ...(options.externalEnv === undefined ? {} : { externalEnv: options.externalEnv }),
        ...(options.reservationTimeoutMs === undefined ? {} : { reservationTimeoutMs: options.reservationTimeoutMs }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })

      service.initialize()
      context.resources.add(() => service.dispose())

      context.resources.add(context.services.rpc.register('sessionCleanup', async (action, payload, caller) => {
        const call = fields(caller ?? {})
        const peers = connection as { browserPeer?: unknown; operator?: unknown } | undefined
        if (
          !peers
          || (peers.browserPeer === undefined && peers.operator === undefined)
          || !isCodingNsOwnerPeer(connection, call.peer)
        ) {
          throw new SessionCleanupError(
            'SESSION_CLEANUP_FORBIDDEN',
            'Only the authenticated Host owner may access session cleanup',
          )
        }
        if (call.localRequest !== true) {
          throw new SessionCleanupError(
            'SESSION_CLEANUP_LOCAL_OWNER_REQUIRED',
            'Session cleanup is only permitted from a trusted local request',
          )
        }
        const callerKey = deriveCallerKey(call.peer)
        const signal = call.signal instanceof AbortSignal ? call.signal : undefined
        switch (action) {
          case 'list':
            return service.list(callerKey, fields(payload) as unknown as SessionCleanupListRequest, signal)
          case 'previewTrash':
            return service.previewTrash(callerKey, fields(payload) as unknown as SessionCleanupPreviewTrashRequest, signal)
          case 'trash':
            return service.trash(callerKey, fields(payload) as unknown as SessionCleanupTrashRequest, signal)
          case 'listTrash':
            return service.listTrash(callerKey)
          case 'restore':
            return service.restore(callerKey, fields(payload) as unknown as SessionCleanupRestoreRequest, signal)
          case 'purge':
            return service.purge(callerKey, fields(payload) as unknown as SessionCleanupPurgeRequest, signal)
          case 'startTrash':
            return service.jobs.startTrash(callerKey, fields(payload) as unknown as SessionCleanupStartTrashRequest)
          case 'startRestore':
            return service.jobs.startRestore(callerKey, fields(payload) as unknown as SessionCleanupStartRestoreRequest)
          case 'startPurge':
            return service.jobs.startPurge(callerKey, fields(payload) as unknown as SessionCleanupStartPurgeRequest)
          case 'listJobs':
            return service.jobs.listJobs(callerKey)
          case 'cancelJob': {
            const req = fields(payload) as unknown as SessionCleanupCancelJobRequest
            if (typeof req.jobId !== 'string' || req.jobId.trim() === '') {
              throw new SessionCleanupError('SESSION_CLEANUP_INVALID_REQUEST', 'jobId is required')
            }
            return service.jobs.cancelJob(callerKey, req.jobId.trim())
          }
          case 'clearFinishedJobs':
            return service.jobs.clearFinishedJobs(callerKey)
          case 'evictMemory':
            return service.evictMemory(callerKey, fields(payload) as unknown as SessionCleanupEvictMemoryRequest, signal)
          default:
            throw new SessionCleanupError('SESSION_CLEANUP_UNKNOWN_ACTION', `Unknown sessionCleanup action: ${action}`)
        }
      }))
    },
  }
}

function fields(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}
