import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  SessionCleanupError,
  type SessionTrashExternalManifest,
} from '../../../shared/contracts/session-cleanup.js'
import { readFirstJsonRecord } from '../../cli-adapters/session-probe.js'
import {
  DEFAULT_ACTIVE_WINDOW_MS,
  isInsideDirectory,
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

function createFileTrashHandler(config: {
  readonly adapterIds: readonly string[]
  readonly label: string
  readonly discover: (
    target: ExternalSessionTarget,
    env: ExternalCleanupEnv,
    signal?: AbortSignal,
  ) => Promise<{ readonly paths: readonly string[]; readonly degradeReason?: string }>
}): ExternalSessionCleanupHandler {
  return {
    adapterIds: config.adapterIds,
    support: 'trash',

    async inspect(target, { now, env, signal }): Promise<ExternalSessionInspectResult> {
      const discovered = await config.discover(target, env, signal)
      if (discovered.degradeReason !== undefined) {
        return {
          support: 'unsupported',
          action: 'dsh-only',
          bytes: 0,
          active: false,
          activeReasons: [],
          paths: [],
          reason: discovered.degradeReason,
        }
      }
      if (discovered.paths.length === 0) {
        return {
          support: 'trash',
          action: 'missing',
          bytes: 0,
          active: false,
          activeReasons: [],
          paths: [],
          reason: `${config.label} native session files are already absent`,
        }
      }
      const windowMs = env.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS
      let active = false
      let bytes = 0
      for (const p of discovered.paths) {
        if (await isPathRecentlyModified(p, now, windowMs)) active = true
        bytes += await measurePathBytes(p)
      }
      return {
        support: 'trash',
        action: 'move-to-trash',
        bytes,
        active,
        activeReasons: active ? ['external-recently-modified'] : [],
        paths: discovered.paths,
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
          `${config.label} session files were modified recently and may still be active`,
        )
      }
      if (inspected.action === 'dsh-only') {
        return {
          adapterId: input.target.adapterId,
          providerSessionId: input.target.providerSessionId,
          mode: 'dsh-only',
          ...(inspected.reason === undefined ? {} : { reason: inspected.reason }),
          movedItems: [],
          bytes: 0,
        }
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
}

export const piCleanupHandler = createFileTrashHandler({
  adapterIds: ['pi'],
  label: 'Pi Agent',
  async discover(target, env, signal) {
    if (!isSafeProviderSessionId(target.providerSessionId)) return { paths: [] }
    const id = target.providerSessionId
    const home = env.homeDir ?? homedir()
    const defaultRoot = process.env.PI_CODING_AGENT_SESSION_DIR
      ?? join(process.env.PI_CODING_AGENT_DIR ?? join(home, '.pi', 'agent'), 'sessions')
    const roots = env.piSessionRoots ?? [defaultRoot]
    const candidates: string[] = []
    for (const root of roots) {
      const entries = await walkSafeEntries(root, 5, signal)
      for (const { path, entry } of entries) {
        if (!entry.isFile() || !basename(path).endsWith(`${id}.jsonl`)) continue
        const head = await readFirstJsonRecord(path, signal).catch(() => null)
        if (head !== null && typeof head.id === 'string' && head.id !== id) continue
        candidates.push(path)
      }
    }
    return { paths: await normalizeDistinctSafePaths(candidates) }
  },
})

export const codebuddyCleanupHandler = createFileTrashHandler({
  adapterIds: ['codebuddy', 'workbuddy'],
  label: 'CodeBuddy / WorkBuddy',
  async discover(target, env, signal) {
    if (!isSafeProviderSessionId(target.providerSessionId)) return { paths: [] }
    const id = target.providerSessionId
    const home = env.homeDir ?? homedir()
    const baseDirs = target.adapterId === 'workbuddy'
      ? [join(home, '.workbuddy')]
      : [join(home, '.codebuddy'), join(home, '.codebuddy-international-home'), join(home, '.codebuddy-cn-home')]
    const candidates: string[] = []
    for (const baseDir of baseDirs) {
      for (const sub of ['projects', 'sessions']) {
        const entries = await walkSafeEntries(join(baseDir, sub), 4, signal)
        for (const { path, entry } of entries) {
          if (entry.isFile() && basename(path) === `${id}.jsonl`) {
            candidates.push(path)
            const sibling = join(dirname(path), id)
            const sibStat = await lstatIfExists(sibling)
            if (sibStat !== undefined && !sibStat.isSymbolicLink() && sibStat.isDirectory()) {
              candidates.push(sibling)
            }
          }
        }
      }
    }
    return { paths: await normalizeDistinctSafePaths(candidates) }
  },
})

export const commandCodeCleanupHandler = createFileTrashHandler({
  adapterIds: ['command-code'],
  label: 'Command Code',
  async discover(target, env, signal) {
    if (!isSafeProviderSessionId(target.providerSessionId)) return { paths: [] }
    const id = target.providerSessionId
    const root = env.commandCodeHome ?? join(env.homeDir ?? homedir(), '.commandcode')
    const candidates: string[] = []
    const entries = await walkSafeEntries(root, 5, signal)
    for (const { path, entry } of entries) {
      if (entry.isFile() && basename(path) === `${id}.jsonl`) {
        candidates.push(path)
      }
    }
    return { paths: await normalizeDistinctSafePaths(candidates) }
  },
})

export const geminiCleanupHandler = createFileTrashHandler({
  adapterIds: ['gemini'],
  label: 'Gemini CLI',
  async discover(target, env, signal) {
    if (!isSafeProviderSessionId(target.providerSessionId)) return { paths: [] }
    const id = target.providerSessionId
    const shortId = id.split('-')[0] ?? id
    const root = join(env.geminiHome ?? process.env.GEMINI_CLI_HOME ?? join(env.homeDir ?? homedir(), '.gemini'), 'tmp')
    const candidates: string[] = []
    const entries = await walkSafeEntries(root, 5, signal)
    for (const { path, entry } of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !entry.name.includes(shortId)) continue
      const head = await readFirstJsonRecord(path, signal).catch(() => null)
      if (head === null) continue
      const recordSessionId = typeof head.sessionId === 'string'
        ? head.sessionId
        : (typeof head.id === 'string' ? head.id : undefined)
      if (recordSessionId !== id) continue
      candidates.push(path)
    }
    return { paths: await normalizeDistinctSafePaths(candidates) }
  },
})

export const mcodeCleanupHandler = createFileTrashHandler({
  adapterIds: ['mcode'],
  label: 'MiniMax Code',
  async discover(target, env, signal) {
    if (!isSafeProviderSessionId(target.providerSessionId)) return { paths: [] }
    const id = target.providerSessionId
    const minimaxHome = env.minimaxHome ?? process.env.MINIMAX_HOME ?? join(env.homeDir ?? homedir(), '.minimax')
    const roots = [join(minimaxHome, 'v2', 'sessions'), join(minimaxHome, 'sessions')]
    const candidates: string[] = []
    for (const root of roots) {
      const entries = await walkSafeEntries(root, 4, signal)
      for (const { path, entry } of entries) {
        if (entry.isFile() && (entry.name === `${id}.jsonl` || entry.name === `${id}.json`)) {
          candidates.push(path)
        } else if (entry.isDirectory() && entry.name === id) {
          candidates.push(path)
        }
      }
    }
    return { paths: await normalizeDistinctSafePaths(candidates) }
  },
})

export const qoderCleanupHandler = createFileTrashHandler({
  adapterIds: ['qoder', 'qoder-cn'],
  label: 'Qoder',
  async discover(target, env, signal) {
    if (!isSafeProviderSessionId(target.providerSessionId)) return { paths: [] }
    const id = target.providerSessionId
    const home = env.homeDir ?? homedir()
    const configDir = join(home, target.adapterId === 'qoder-cn' ? '.qoder-cn' : '.qoder')
    const projectsDir = join(configDir, 'projects')
    const candidates: string[] = []
    const entries = await walkSafeEntries(projectsDir, 4, signal)
    for (const { path, entry } of entries) {
      if (entry.isFile() && basename(path) === `${id}.jsonl`) {
        candidates.push(path)
        const sibling = join(dirname(path), id)
        const sibStat = await lstatIfExists(sibling)
        if (sibStat !== undefined && !sibStat.isSymbolicLink() && sibStat.isDirectory()) {
          candidates.push(sibling)
        }
      }
    }
    const resolved = await normalizeDistinctSafePaths(candidates)
    if (resolved.length === 0) {
      return {
        paths: [],
        degradeReason: 'No standalone Qoder session file found; only the DSH session will be cleaned',
      }
    }
    return { paths: resolved }
  },
})

export const cursorCliCleanupHandler = createFileTrashHandler({
  adapterIds: ['cursor-cli'],
  label: 'Cursor CLI',
  async discover(target, env, signal) {
    if (!isSafeProviderSessionId(target.providerSessionId)) return { paths: [] }
    const id = target.providerSessionId
    const chatsRoot = env.cursorChatsRoot ?? join(env.homeDir ?? homedir(), '.cursor', 'chats')
    const candidates: string[] = []
    let foundViaRef = false
    if (target.rawStoreRef) {
      const refStat = await lstatIfExists(target.rawStoreRef)
      if (refStat !== undefined && !refStat.isSymbolicLink() && isInsideDirectory(chatsRoot, target.rawStoreRef)) {
        candidates.push(refStat.isDirectory() ? target.rawStoreRef : dirname(target.rawStoreRef))
        foundViaRef = true
      }
    }
    if (!foundViaRef) {
      const entries = await walkSafeEntries(chatsRoot, 3, signal)
      for (const { path, entry } of entries) {
        if (entry.isDirectory() && entry.name === id) {
          candidates.push(path)
        }
      }
    }
    const resolved = await normalizeDistinctSafePaths(candidates)
    if (resolved.length === 0) {
      return {
        paths: [],
        degradeReason: 'Cursor CLI standalone chat directory not found (Cursor Editor DB is intentionally preserved); only the DSH session will be cleaned',
      }
    }
    return { paths: resolved }
  },
})

export function createUnsupportedExternalHandler(
  adapterId: string,
  reason: string,
): ExternalSessionCleanupHandler {
  return {
    adapterIds: [adapterId],
    support: 'unsupported',
    unsupportedReason: reason,
    async inspect(): Promise<ExternalSessionInspectResult> {
      return {
        support: 'unsupported',
        action: 'dsh-only',
        bytes: 0,
        active: false,
        activeReasons: [],
        paths: [],
        reason,
      }
    },
    async moveToTrash(input): Promise<SessionTrashExternalManifest> {
      return {
        adapterId: input.target.adapterId,
        providerSessionId: input.target.providerSessionId,
        mode: 'dsh-only',
        reason,
        movedItems: [],
        bytes: 0,
      }
    },
    async restoreFromTrash(): Promise<void> {
      // Nothing was moved on the external side.
    },
  }
}
