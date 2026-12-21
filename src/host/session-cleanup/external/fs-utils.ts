import { copyFile, lstat, mkdir, readdir, realpath, rename, rm, utimes } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  SessionCleanupError,
  type SessionTrashMovedItem,
} from '../../../shared/contracts/session-cleanup.js'
import { isEnoent } from '../../session-deletion/target-locator.js'

export const DEFAULT_ACTIVE_WINDOW_MS = 60_000
const SAFE_PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/u

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown; errcode?: unknown }).code
  const errcode = (error as { errcode?: unknown }).errcode
  const message = error instanceof Error ? error.message : String(error)
  return (
    code === 'ERR_SQLITE_ERROR'
    && (errcode === 5 || errcode === 6 || /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/iu.test(message))
  ) || /SQLITE_BUSY|database is locked/iu.test(message)
}

/**
 * Execute a short synchronous SQLite operation with `PRAGMA busy_timeout = 0` and
 * non-blocking async backoff retries on `SQLITE_BUSY`, so lock contention never
 * freezes the Node.js main thread.
 */
export async function runSqliteWithAsyncBusyRetry<T>(
  operation: () => T,
  signal?: AbortSignal,
  maxWaitMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + maxWaitMs
  let delayMs = 25
  for (;;) {
    signal?.throwIfAborted()
    try {
      const result = operation()
      await yieldToEventLoop()
      return result
    } catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= deadline) throw error
      const remaining = Math.max(1, deadline - Date.now())
      await sleepAbortable(Math.min(delayMs, remaining), signal)
      delayMs = Math.min(250, delayMs * 2)
    }
  }
}

export function isSafeProviderSessionId(id: string): boolean {
  const trimmed = id.trim()
  return (
    trimmed !== ''
    && trimmed === id
    && trimmed !== '.'
    && trimmed !== '..'
    && !trimmed.includes('/')
    && !trimmed.includes('\\')
    && SAFE_PROVIDER_ID_PATTERN.test(trimmed)
  )
}

export function isInsideDirectory(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export async function lstatIfExists(targetPath: string) {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

/**
 * Returns true if `targetPath` or any regular file/dir inside it has been modified
 * within `activeWindowMs` of `now`, preventing deletion races with running agents.
 */
export async function isPathRecentlyModified(
  targetPath: string,
  now: number,
  activeWindowMs = DEFAULT_ACTIVE_WINDOW_MS,
): Promise<boolean> {
  if (activeWindowMs <= 0) return false
  const st = await lstatIfExists(targetPath)
  if (st === undefined) return false
  if (st.isSymbolicLink()) return false
  if (!st.isDirectory()) {
    return now - st.mtimeMs < activeWindowMs && now >= st.mtimeMs - 5_000
  }
  const entries = await readdir(targetPath, { withFileTypes: true })
  if (entries.length === 0) {
    return now - st.mtimeMs < activeWindowMs && now >= st.mtimeMs - 5_000
  }
  for (const entry of entries) {
    const childPath = join(targetPath, entry.name)
    if (await isPathRecentlyModified(childPath, now, activeWindowMs)) return true
  }
  return false
}

export async function measurePathBytes(targetPath: string): Promise<number> {
  const st = await lstatIfExists(targetPath)
  if (st === undefined || st.isSymbolicLink()) return 0
  if (st.isFile()) return st.size
  if (!st.isDirectory()) return 0
  let total = 0
  const entries = await readdir(targetPath, { withFileTypes: true })
  for (const entry of entries) {
    total += await measurePathBytes(join(targetPath, entry.name))
  }
  return total
}

/** Walk a directory tree without following symlinks, yielding periodically to keep the event loop responsive. */
export async function walkSafeEntries(
  root: string,
  maxDepth: number,
  signal?: AbortSignal,
): Promise<readonly { readonly path: string; readonly entry: Dirent }[]> {
  signal?.throwIfAborted()
  const rootStat = await lstatIfExists(root)
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return []
  const found: Array<{ readonly path: string; readonly entry: Dirent }> = []
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [{ dir: root, depth: 0 }]
  let inspectedCount = 0
  while (queue.length > 0) {
    signal?.throwIfAborted()
    const current = queue.shift()!
    let entries: Dirent[]
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch (error) {
      if (isEnoent(error)) continue
      throw error
    }
    for (const entry of entries) {
      inspectedCount += 1
      if ((inspectedCount & 63) === 0) {
        await yieldToEventLoop()
        signal?.throwIfAborted()
      }
      const fullPath = join(current.dir, entry.name)
      const st = await lstatIfExists(fullPath)
      if (st === undefined || st.isSymbolicLink()) continue
      found.push({ path: fullPath, entry })
      if (st.isDirectory() && current.depth < maxDepth) {
        queue.push({ dir: fullPath, depth: current.depth + 1 })
      }
    }
  }
  return found
}

/**
 * Filter candidate paths so no returned path is nested inside another returned path,
 * and verify each path is a real non-symlink file or directory.
 */
export async function normalizeDistinctSafePaths(paths: readonly string[]): Promise<readonly string[]> {
  const seen = new Set<string>()
  const realPaths: string[] = []
  for (const raw of paths) {
    const st = await lstatIfExists(raw)
    if (st === undefined || st.isSymbolicLink()) continue
    if (!st.isFile() && !st.isDirectory()) continue
    const resolved = await realpath(raw)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    realPaths.push(resolved)
  }
  // Sort shortest first so parent directories precede descendants.
  realPaths.sort((a, b) => a.length - b.length)
  const out: string[] = []
  for (const candidate of realPaths) {
    if (out.some((parent) => isInsideDirectory(parent, candidate))) continue
    out.push(candidate)
  }
  return out
}

/**
 * Move a file or directory atomically via `rename`, falling back to safe recursive copy
 * (rejecting symlinks) + source removal when crossing filesystems (`EXDEV`).
 */
export async function safeMovePath(fromPath: string, toPath: string): Promise<void> {
  const srcStat = await lstatIfExists(fromPath)
  if (srcStat === undefined) {
    throw new SessionCleanupError('SESSION_CLEANUP_NOT_FOUND', `Source path does not exist: ${fromPath}`)
  }
  if (srcStat.isSymbolicLink()) {
    throw new SessionCleanupError('SESSION_CLEANUP_PATH_UNSAFE', `Refusing to move symlink: ${fromPath}`)
  }
  if (await lstatIfExists(toPath) !== undefined) {
    throw new SessionCleanupError('SESSION_CLEANUP_RESTORE_CONFLICT', `Destination path already exists: ${toPath}`)
  }
  await mkdir(dirname(toPath), { recursive: true, mode: 0o700 })
  try {
    await rename(fromPath, toPath)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'EXDEV') throw error
  }
  try {
    await copySafeRecursive(fromPath, toPath)
  } catch (error) {
    await rm(toPath, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  await rm(fromPath, { recursive: true, force: true })
}

async function copySafeRecursive(fromPath: string, toPath: string): Promise<void> {
  const st = await lstat(fromPath)
  if (st.isSymbolicLink()) {
    throw new SessionCleanupError('SESSION_CLEANUP_PATH_UNSAFE', `Refusing to copy symlink: ${fromPath}`)
  }
  if (st.isFile()) {
    await mkdir(dirname(toPath), { recursive: true, mode: 0o700 })
    await copyFile(fromPath, toPath)
    await utimes(toPath, st.atime, st.mtime).catch(() => undefined)
    return
  }
  if (st.isDirectory()) {
    await mkdir(toPath, { recursive: true, mode: 0o700 })
    const entries = await readdir(fromPath, { withFileTypes: true })
    for (const entry of entries) {
      await copySafeRecursive(join(fromPath, entry.name), join(toPath, entry.name))
    }
    await utimes(toPath, st.atime, st.mtime).catch(() => undefined)
    return
  }
  throw new SessionCleanupError('SESSION_CLEANUP_PATH_UNSAFE', `Unsupported filesystem entry: ${fromPath}`)
}

/**
 * Move multiple verified paths into `destDir` with full transactional rollback on failure.
 */
export async function movePathsToTrashWithRollback(
  paths: readonly string[],
  destDir: string,
  sessionIds?: ReadonlyMap<string, string>,
): Promise<readonly SessionTrashMovedItem[]> {
  if (paths.length === 0) return []
  await mkdir(destDir, { recursive: true, mode: 0o700 })
  const moved: SessionTrashMovedItem[] = []
  try {
    for (let index = 0; index < paths.length; index += 1) {
      const fromPath = paths[index]!
      const st = await lstat(fromPath)
      if (st.isSymbolicLink()) {
        throw new SessionCleanupError('SESSION_CLEANUP_PATH_UNSAFE', `Refusing to trash symlink: ${fromPath}`)
      }
      const bytes = await measurePathBytes(fromPath)
      const safeLeaf = sanitizeEntryLeaf(basename(fromPath))
      const entryName = `${String(index).padStart(3, '0')}-${safeLeaf}`
      const destPath = join(destDir, entryName)
      await safeMovePath(fromPath, destPath)
      const sessionId = sessionIds?.get(fromPath)
      moved.push({
        ...(sessionId === undefined ? {} : { sessionId }),
        fromPath,
        entryName,
        bytes,
        kind: st.isDirectory() ? 'dir' : 'file',
      })
    }
    return moved
  } catch (error) {
    for (let i = moved.length - 1; i >= 0; i -= 1) {
      const item = moved[i]!
      await safeMovePath(join(destDir, item.entryName), item.fromPath).catch(() => undefined)
    }
    throw error
  }
}

/**
 * Restore multiple previously trashed items back to their original paths, checking for
 * destination conflicts first and rolling back all restored items if any step fails.
 */
export async function restorePathsFromTrashWithRollback(
  items: readonly SessionTrashMovedItem[],
  srcDir: string,
): Promise<void> {
  // Validate every entry name and verify zero destination conflicts before moving anything.
  for (const item of items) {
    if (
      item.entryName === ''
      || item.entryName === '.'
      || item.entryName === '..'
      || item.entryName !== basename(item.entryName)
      || item.entryName.includes('/')
      || item.entryName.includes('\\')
    ) {
      throw new SessionCleanupError('SESSION_CLEANUP_PATH_UNSAFE', `Invalid trash entry name: "${item.entryName}"`)
    }
    if (!isAbsolute(item.fromPath)) {
      throw new SessionCleanupError('SESSION_CLEANUP_PATH_UNSAFE', `Invalid original path: "${item.fromPath}"`)
    }
    if (await lstatIfExists(item.fromPath) !== undefined) {
      throw new SessionCleanupError(
        'SESSION_CLEANUP_RESTORE_CONFLICT',
        `Destination already exists and cannot be overwritten: ${item.fromPath}`,
      )
    }
    if (await lstatIfExists(join(srcDir, item.entryName)) === undefined) {
      throw new SessionCleanupError(
        'SESSION_CLEANUP_NOT_FOUND',
        `Trashed item is missing from trash storage: ${item.entryName}`,
      )
    }
  }

  const restored: SessionTrashMovedItem[] = []
  try {
    for (const item of items) {
      await safeMovePath(join(srcDir, item.entryName), item.fromPath)
      restored.push(item)
    }
  } catch (error) {
    for (let i = restored.length - 1; i >= 0; i -= 1) {
      const item = restored[i]!
      await safeMovePath(item.fromPath, join(srcDir, item.entryName)).catch(() => undefined)
    }
    throw error
  }
}

function sanitizeEntryLeaf(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/gu, '_')
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'item' : cleaned.slice(0, 80)
}
