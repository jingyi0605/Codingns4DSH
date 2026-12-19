import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  SessionCleanupError,
  type SessionTrashExternalManifest,
} from '../../../shared/contracts/session-cleanup.js'
import {
  DEFAULT_ACTIVE_WINDOW_MS,
  isPathRecentlyModified,
  isSafeProviderSessionId,
  measurePathBytes,
  movePathsToTrashWithRollback,
  normalizeDistinctSafePaths,
  restorePathsFromTrashWithRollback,
} from './fs-utils.js'
import type {
  ExternalCleanupEnv,
  ExternalSessionCleanupHandler,
  ExternalSessionInspectResult,
  ExternalSessionTarget,
} from './types.js'

function resolveAntigravityHome(env: ExternalCleanupEnv): string {
  return env.antigravityHome ?? join(env.homeDir ?? homedir(), '.gemini', 'antigravity-cli')
}

async function discoverAntigravityPaths(
  target: ExternalSessionTarget,
  env: ExternalCleanupEnv,
): Promise<readonly string[]> {
  if (!isSafeProviderSessionId(target.providerSessionId)) return []
  const id = target.providerSessionId
  const root = resolveAntigravityHome(env)
  const dbPath = join(root, 'conversations', `${id}.db`)
  // Aligns with agy's own delete and Magpie `agy_manage.go`:
  // brain/<id>/, conversations/<id>.db (+ SQLite sidecars), annotations/<id>.pbtxt.
  const candidates = [
    join(root, 'brain', id),
    dbPath,
    `${dbPath}-wal`,
    `${dbPath}-shm`,
    `${dbPath}-journal`,
    join(root, 'annotations', `${id}.pbtxt`),
  ]
  return normalizeDistinctSafePaths(candidates)
}

export const antigravityCleanupHandler: ExternalSessionCleanupHandler = {
  adapterIds: ['antigravity'],
  support: 'trash',

  async inspect(target, { now, env }): Promise<ExternalSessionInspectResult> {
    const paths = await discoverAntigravityPaths(target, env)
    if (paths.length === 0) {
      return {
        support: 'trash',
        action: 'missing',
        bytes: 0,
        active: false,
        activeReasons: [],
        paths: [],
        reason: 'Antigravity CLI native conversation files are already absent',
      }
    }
    const windowMs = env.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS
    let active = false
    let bytes = 0
    for (const p of paths) {
      if (await isPathRecentlyModified(p, now, windowMs)) active = true
      bytes += await measurePathBytes(p)
    }
    return {
      support: 'trash',
      action: 'move-to-trash',
      bytes,
      active,
      activeReasons: active ? ['external-recently-modified'] : [],
      paths,
    }
  },

  async moveToTrash(input): Promise<SessionTrashExternalManifest> {
    const inspected = await this.inspect(input.target, {
      now: input.now,
      env: input.env,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (inspected.active) {
      throw new SessionCleanupError(
        'SESSION_CLEANUP_ACTIVE_SKIPPED',
        'Antigravity conversation files were modified recently and may still be active',
      )
    }
    if (inspected.paths.length === 0) {
      return {
        adapterId: input.target.adapterId,
        providerSessionId: input.target.providerSessionId,
        mode: 'missing',
        ...(inspected.reason === undefined ? {} : { reason: inspected.reason }),
        movedItems: [],
        bytes: 0,
      }
    }
    const movedItems = await movePathsToTrashWithRollback(inspected.paths, input.externalTrashDir)
    const bytes = movedItems.reduce((sum, item) => sum + item.bytes, 0)
    return {
      adapterId: input.target.adapterId,
      providerSessionId: input.target.providerSessionId,
      mode: 'moved',
      movedItems,
      bytes,
    }
  },

  async restoreFromTrash(input): Promise<void> {
    if (input.manifest.mode !== 'moved' || input.manifest.movedItems.length === 0) return
    await restorePathsFromTrashWithRollback(input.manifest.movedItems, input.externalTrashDir)
  },
}
