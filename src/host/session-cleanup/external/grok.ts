import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  SessionCleanupError,
  type SessionTrashExternalManifest,
  type SessionTrashSqlValue,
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
  runSqliteWithAsyncBusyRetry,
  walkSafeEntries,
} from './fs-utils.js'
import type {
  ExternalCleanupEnv,
  ExternalSessionCleanupHandler,
  ExternalSessionInspectResult,
  ExternalSessionTarget,
} from './types.js'

const GROK_SEARCH_BACKUP_FILENAME = 'grok_search.json'

interface GrokSearchBackupRow {
  readonly cols: readonly string[]
  readonly vals: readonly SessionTrashSqlValue[]
}

function resolveGrokHome(env: ExternalCleanupEnv): string {
  return env.grokHome ?? process.env.GROK_HOME ?? join(env.homeDir ?? homedir(), '.grok')
}

async function discoverGrokSessionDirs(
  target: ExternalSessionTarget,
  env: ExternalCleanupEnv,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (!isSafeProviderSessionId(target.providerSessionId)) return []
  const id = target.providerSessionId
  const sessionsRoot = join(resolveGrokHome(env), 'sessions')
  const candidates: string[] = []

  let foundViaRef = false
  if (target.rawStoreRef) {
    const st = await lstatIfExists(target.rawStoreRef)
    if (st !== undefined && !st.isSymbolicLink()) {
      const dir = st.isDirectory() ? target.rawStoreRef : dirname(target.rawStoreRef)
      if (basename(dir) === id) {
        candidates.push(dir)
        foundViaRef = true
      }
    }
  }

  if (!foundViaRef) {
    const entries = await walkSafeEntries(sessionsRoot, 4, signal)
    for (const { path, entry } of entries) {
      if (entry.isDirectory() && entry.name === id) {
        candidates.push(path)
      }
    }
  }

  return normalizeDistinctSafePaths(candidates)
}

function encodeSqlValue(value: unknown): SessionTrashSqlValue {
  if (typeof value === 'number') return Number.isInteger(value) ? { i: value } : { r: value }
  if (typeof value === 'bigint') return { i: Number(value) }
  if (typeof value === 'string') return { s: value }
  if (value instanceof Uint8Array) return { b: Buffer.from(value).toString('base64') }
  return {}
}

function decodeSqlValue(value: SessionTrashSqlValue): SQLInputValue {
  if (value.i !== undefined) return value.i
  if (value.r !== undefined) return value.r
  if (value.s !== undefined) return value.s
  if (value.b !== undefined) return Buffer.from(value.b, 'base64')
  return null
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
    throw new Error(`Unsafe SQL identifier: ${name}`)
  }
  return `"${name}"`
}

async function dropGrokSearchRows(
  grokHome: string,
  sessionIds: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly dbPath: string; readonly rows: readonly GrokSearchBackupRow[] }> {
  const dbPath = join(grokHome, 'sessions', 'session_search.sqlite')
  const st = await lstatIfExists(dbPath)
  if (st === undefined || st.isSymbolicLink() || !st.isFile() || sessionIds.length === 0) {
    return { dbPath, rows: [] }
  }
  return runSqliteWithAsyncBusyRetry(() => {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(dbPath)
      db.exec('PRAGMA busy_timeout = 0')
      const countRow = db.prepare(
        `SELECT count(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('session_docs', 'session_docs_fts')`,
      ).get() as { cnt?: number } | undefined
      if ((countRow?.cnt ?? 0) !== 2) return { dbPath, rows: [] }

      const columns = (db.prepare(`PRAGMA table_info(session_docs)`).all() as Array<{ name: string }>)
        .map((col) => col.name)
      if (!columns.includes('session_id')) return { dbPath, rows: [] }

      const quotedCols = columns.map(quoteIdent).join(', ')
      const taken: GrokSearchBackupRow[] = []
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const id of sessionIds) {
          const rows = db.prepare(`SELECT ${quotedCols} FROM session_docs WHERE session_id = ?`).all(id) as Array<Record<string, unknown>>
          if (rows.length > 0) {
            db.prepare(`DELETE FROM session_docs WHERE session_id = ?`).run(id)
            for (const row of rows) {
              taken.push({
                cols: columns,
                vals: columns.map((col) => encodeSqlValue(row[col])),
              })
            }
          }
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
      return { dbPath, rows: taken }
    } finally {
      db?.close()
    }
  }, signal)
}

async function restoreGrokSearchRows(
  dbPath: string,
  rows: readonly GrokSearchBackupRow[],
  signal?: AbortSignal,
): Promise<void> {
  if (rows.length === 0) return
  const st = await lstatIfExists(dbPath)
  if (st === undefined || st.isSymbolicLink() || !st.isFile()) return
  await runSqliteWithAsyncBusyRetry(() => {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(dbPath)
      db.exec('PRAGMA busy_timeout = 0')
      const existingCols = new Set(
        (db.prepare(`PRAGMA table_info(session_docs)`).all() as Array<{ name: string }>).map((c) => c.name),
      )
      if (existingCols.size === 0) return
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const row of rows) {
          const indices = row.cols
            .map((col, idx) => (existingCols.has(col) ? idx : -1))
            .filter((idx) => idx >= 0)
          if (indices.length === 0) continue
          const colsSql = indices.map((i) => quoteIdent(row.cols[i]!)).join(', ')
          const placeholders = indices.map(() => '?').join(', ')
          const values = indices.map((i) => decodeSqlValue(row.vals[i] ?? {}))
          db.prepare(`INSERT OR REPLACE INTO session_docs (${colsSql}) VALUES (${placeholders})`).run(...values)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
    } finally {
      db?.close()
    }
  }, signal)
}

export const grokCleanupHandler: ExternalSessionCleanupHandler = {
  adapterIds: ['grok'],
  support: 'trash',

  async inspect(target, { now, env, signal }): Promise<ExternalSessionInspectResult> {
    const paths = await discoverGrokSessionDirs(target, env, signal)
    if (paths.length === 0) {
      return {
        support: 'trash',
        action: 'missing',
        bytes: 0,
        active: false,
        activeReasons: [],
        paths: [],
        reason: 'Grok Build native session folder is already absent',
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
        'Grok Build session directory was modified recently and may still be active',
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
    const grokHome = resolveGrokHome(input.env)
    const dropped = await dropGrokSearchRows(grokHome, [input.target.providerSessionId], input.signal)
    const backupPath = join(input.trashEntryDir, GROK_SEARCH_BACKUP_FILENAME)
    try {
      if (dropped.rows.length > 0) {
        await mkdir(input.trashEntryDir, { recursive: true, mode: 0o700 })
        await writeFile(backupPath, `${JSON.stringify(dropped.rows, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      }
      const movedItems = await movePathsToTrashWithRollback(inspected.paths, input.externalTrashDir)
      const bytes = movedItems.reduce((sum, item) => sum + item.bytes, 0)
      return {
        adapterId: input.target.adapterId,
        providerSessionId: input.target.providerSessionId,
        mode: 'moved',
        movedItems,
        bytes,
        ...(dropped.rows.length > 0
          ? { grokSearchBackupFile: GROK_SEARCH_BACKUP_FILENAME, grokSearchDbPath: dropped.dbPath }
          : {}),
      }
    } catch (error) {
      await restoreGrokSearchRows(dropped.dbPath, dropped.rows).catch(() => undefined)
      await rm(backupPath, { force: true }).catch(() => undefined)
      throw error
    }
  },

  async restoreFromTrash(input): Promise<void> {
    if (input.manifest.mode !== 'moved') return
    if (input.manifest.movedItems.length > 0) {
      await restorePathsFromTrashWithRollback(input.manifest.movedItems, input.externalTrashDir)
    }
    if (input.manifest.grokSearchBackupFile && input.manifest.grokSearchDbPath) {
      const backupFile = join(input.trashEntryDir, basename(input.manifest.grokSearchBackupFile))
      try {
        const raw = await readFile(backupFile, 'utf8')
        const rows = JSON.parse(raw) as GrokSearchBackupRow[]
        if (Array.isArray(rows) && rows.length > 0) {
          await restoreGrokSearchRows(input.manifest.grokSearchDbPath, rows, input.signal)
        }
      } catch {
        // Best-effort restore of optional search index backup.
      }
    }
  },
}
