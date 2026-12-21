import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  SessionCleanupError,
  type SessionTrashExternalManifest,
} from '../../../shared/contracts/session-cleanup.js'
import {
  DEFAULT_ACTIVE_WINDOW_MS,
  isPathRecentlyModified,
  isSafeProviderSessionId,
  lstatIfExists,
  measurePathBytes,
  movePathsToTrashWithRollback,
  normalizeDistinctSafePaths,
  restorePathsFromTrashWithRollback,
  walkSafeEntries,
} from './fs-utils.js'
import type {
  ExternalCleanupEnv,
  ExternalSessionCleanupHandler,
  ExternalSessionInspectResult,
  ExternalSessionTarget,
} from './types.js'

function resolveClaudeConfigDir(env: ExternalCleanupEnv): string {
  return env.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(env.homeDir ?? homedir(), '.claude')
}

async function discoverClaudePaths(
  target: ExternalSessionTarget,
  env: ExternalCleanupEnv,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (!isSafeProviderSessionId(target.providerSessionId)) return []
  const id = target.providerSessionId
  const configDir = resolveClaudeConfigDir(env)
  const candidates: string[] = []

  // Primary transcript `<configDir>/projects/<project>/<id>.jsonl` and sibling `<id>/` dir.
  let foundTranscriptViaRef = false
  if (target.rawStoreRef && basename(target.rawStoreRef) === `${id}.jsonl`) {
    const st = await lstatIfExists(target.rawStoreRef)
    if (st !== undefined && !st.isSymbolicLink() && st.isFile()) {
      candidates.push(target.rawStoreRef)
      foundTranscriptViaRef = true
      const siblingDir = join(dirname(target.rawStoreRef), id)
      const sibStat = await lstatIfExists(siblingDir)
      if (sibStat !== undefined && !sibStat.isSymbolicLink() && sibStat.isDirectory()) {
        candidates.push(siblingDir)
      }
    }
  }

  if (!foundTranscriptViaRef) {
    const projectsRoot = join(configDir, 'projects')
    const entries = await walkSafeEntries(projectsRoot, 4, signal)
    for (const { path, entry } of entries) {
      if (entry.isFile() && basename(path) === `${id}.jsonl`) {
        candidates.push(path)
        const siblingDir = join(dirname(path), id)
        const sibStat = await lstatIfExists(siblingDir)
        if (sibStat !== undefined && !sibStat.isSymbolicLink() && sibStat.isDirectory()) {
          candidates.push(siblingDir)
        }
      }
    }
  }

  // Per-session sidecar folders/files owned solely by this session ID (never global history.jsonl).
  candidates.push(join(configDir, 'file-history', id))
  candidates.push(join(configDir, 'session-env', id))

  const todosDir = join(configDir, 'todos')
  const todoEntries = await walkSafeEntries(todosDir, 1, signal)
  for (const { path, entry } of todoEntries) {
    if (entry.isFile() && entry.name.startsWith(`${id}-`) && entry.name.endsWith('.json')) {
      candidates.push(path)
    }
  }

  return normalizeDistinctSafePaths(candidates)
}

export const claudeCleanupHandler: ExternalSessionCleanupHandler = {
  adapterIds: ['claude-code'],
  support: 'trash',

  async inspect(target, { now, env, signal }): Promise<ExternalSessionInspectResult> {
    const paths = await discoverClaudePaths(target, env, signal)
    if (paths.length === 0) {
      return {
        support: 'trash',
        action: 'missing',
        bytes: 0,
        active: false,
        activeReasons: [],
        paths: [],
        reason: 'Claude Code native session files are already absent',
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
        'Claude Code session files were modified recently and may still be active',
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
