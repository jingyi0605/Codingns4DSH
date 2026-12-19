import type { DshSessionPersistenceLike } from '../../dsh-capabilities/host/session-deletion-adapter.js'
import { SessionAdmissionGuard } from './admission-guard.js'

interface SharedSessionCoordinator {
  readonly guard: SessionAdmissionGuard
  readonly queues: Map<string, Promise<unknown>>
  refCount: number
  uninstall: (() => void) | undefined
}

const coordinators = new WeakMap<object, SharedSessionCoordinator>()

export interface AcquiredSessionCoordinator {
  readonly guard: SessionAdmissionGuard
  serialize<T>(sessionId: string, operation: () => Promise<T>): Promise<T>
  release(): void
}

/**
 * Share one SessionAdmissionGuard and per-session serialization queue per DSH
 * `sessionPersistence` instance so single permanent deletion (spec021) and batch
 * session cleanup/trash (spec025) never race on the same sessionId.
 */
export function acquireSharedSessionCoordinator(
  persistence: DshSessionPersistenceLike | undefined,
): AcquiredSessionCoordinator {
  if (persistence === undefined) {
    const localGuard = new SessionAdmissionGuard()
    const localQueues = new Map<string, Promise<unknown>>()
    return {
      guard: localGuard,
      serialize: (sessionId, operation) => runSerialized(localQueues, sessionId, operation),
      release: () => undefined,
    }
  }

  let coordinator = coordinators.get(persistence)
  if (coordinator === undefined) {
    const guard = new SessionAdmissionGuard()
    const uninstall = guard.install(persistence)
    coordinator = {
      guard,
      queues: new Map<string, Promise<unknown>>(),
      refCount: 0,
      uninstall,
    }
    coordinators.set(persistence, coordinator)
  }
  coordinator.refCount += 1

  let released = false
  return {
    guard: coordinator.guard,
    serialize: (sessionId, operation) => runSerialized(coordinator.queues, sessionId, operation),
    release: () => {
      if (released) return
      released = true
      coordinator.refCount -= 1
      if (coordinator.refCount <= 0) {
        coordinator.uninstall?.()
        coordinator.uninstall = undefined
        coordinators.delete(persistence)
      }
    },
  }
}

function runSerialized<T>(
  queues: Map<string, Promise<unknown>>,
  sessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const prior = queues.get(sessionId) ?? Promise.resolve()
  const next = prior.then(operation, operation)
  const settled = next.then(() => undefined, () => undefined)
  queues.set(sessionId, settled)
  void settled.then(() => {
    if (queues.get(sessionId) === settled) {
      queues.delete(sessionId)
    }
  })
  return next
}
