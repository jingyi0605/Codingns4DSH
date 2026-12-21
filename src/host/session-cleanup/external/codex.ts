import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  SessionCleanupError,
  type SessionTrashCodexCatalogRow,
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

const CODEX_CATALOG_NAMES = ['codex.db', 'codex-dev.db'] as const

function resolveCodexHome(env: ExternalCleanupEnv): string {
  return env.codexHome ?? process.env.CODEX_HOME ?? join(env.homeDir ?? homedir(), '.codex')
}

async function discoverCodexPaths(
  target: ExternalSessionTarget,
  env: ExternalCleanupEnv,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (!isSafeProviderSessionId(target.providerSessionId)) return []
  const id = target.providerSessionId
  const codexHome = resolveCodexHome(env)
  const roots = [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')]
  const candidates: string[] = []

  let foundViaRef = false
  if (target.rawStoreRef && (target.rawStoreRef.endsWith(`${id}.jsonl`) || target.rawStoreRef.endsWith(`${id}.jsonl.zst`))) {
    const twin = rolloutTwin(target.rawStoreRef)
    for (const candidate of [target.rawStoreRef, twin]) {
      const st = await lstatIfExists(candidate)
      if (st !== undefined && !st.isSymbolicLink() && st.isFile()) {
        candidates.push(candidate)
        foundViaRef = true
      }
    }
  }

  if (!foundViaRef) {
    for (const root of roots) {
      const entries = await walkSafeEntries(root, 6, signal)
      for (const { path, entry } of entries) {
        if (!entry.isFile()) continue
        if (entry.name.endsWith(`${id}.jsonl`) || entry.name.endsWith(`${id}.jsonl.zst`)) {
          candidates.push(path)
        }
      }
    }
  }

  return normalizeDistinctSafePaths(candidates)
}

function rolloutTwin(filePath: string): string {
  return filePath.endsWith('.jsonl.zst')
    ? filePath.slice(0, -'.zst'.length)
    : `${filePath}.zst`
}

function encodeSqlValue(value: unknown): SessionTrashSqlValue {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { i: value } : { r: value }
  }
  if (typeof value === 'bigint') {
    return { i: Number(value) }
  }
  if (typeof value === 'string') {
    return { s: value }
  }
  if (value instanceof Uint8Array) {
    return { b: Buffer.from(value).toString('base64') }
  }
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

async function dropCodexCatalogRows(
  codexHome: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<readonly SessionTrashCodexCatalogRow[]> {
  const taken: SessionTrashCodexCatalogRow[] = []
  for (const name of CODEX_CATALOG_NAMES) {
    const dbPath = join(codexHome, 'sqlite', name)
    const st = await lstatIfExists(dbPath)
    if (st === undefined || st.isSymbolicLink() || !st.isFile()) continue
    const dbTaken = await runSqliteWithAsyncBusyRetry(() => {
      const rowsForDb: SessionTrashCodexCatalogRow[] = []
      let db: DatabaseSync | undefined
      try {
        db = new DatabaseSync(dbPath)
        db.exec('PRAGMA busy_timeout = 0')
        const tableCheck = db.prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_thread_catalog'`,
        ).get() as { name?: string } | undefined
        if (tableCheck === undefined) return rowsForDb

        const columns = (db.prepare(`PRAGMA table_info(local_thread_catalog)`).all() as Array<{ name: string }>)
          .map((col) => col.name)
        const idCol = columns.includes('thread_id')
          ? 'thread_id'
          : (columns.includes('id') ? 'id' : undefined)
        if (idCol === undefined) return rowsForDb

        db.exec('BEGIN IMMEDIATE')
        try {
          const quotedCols = columns.map(quoteIdent).join(', ')
          const rows = db.prepare(
            `SELECT ${quotedCols} FROM local_thread_catalog WHERE ${quoteIdent(idCol)} = ?`,
          ).all(threadId) as Array<Record<string, unknown>>
          if (rows.length > 0) {
            db.prepare(
              `DELETE FROM local_thread_catalog WHERE ${quoteIdent(idCol)} = ?`,
            ).run(threadId)
            // Bump catalog_revision when sync state table exists, matching Codex app behavior.
            const syncState = db.prepare(
              `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_thread_catalog_sync_state'`,
            ).get() as { name?: string } | undefined
            if (syncState !== undefined) {
              const syncCols = (db.prepare(`PRAGMA table_info(local_thread_catalog_sync_state)`).all() as Array<{ name: string }>)
                .map((col) => col.name)
              if (syncCols.includes('catalog_revision')) {
                db.exec(`UPDATE local_thread_catalog_sync_state SET catalog_revision = COALESCE(catalog_revision, 0) + 1`)
              }
            }
            for (const row of rows) {
              rowsForDb.push({
                dbPath,
                cols: columns,
                vals: columns.map((col) => encodeSqlValue(row[col])),
              })
            }
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
        return rowsForDb
      } finally {
        db?.close()
      }
    }, signal)
    taken.push(...dbTaken)
  }
  return taken
}

async function restoreCodexCatalogRows(
  rows: readonly SessionTrashCodexCatalogRow[],
  signal?: AbortSignal,
): Promise<void> {
  if (rows.length === 0) return
  const byDb = new Map<string, SessionTrashCodexCatalogRow[]>()
  for (const row of rows) {
    const bucket = byDb.get(row.dbPath) ?? []
    bucket.push(row)
    byDb.set(row.dbPath, bucket)
  }
  for (const [dbPath, dbRows] of byDb) {
    const st = await lstatIfExists(dbPath)
    if (st === undefined || st.isSymbolicLink() || !st.isFile()) continue
    await runSqliteWithAsyncBusyRetry(() => {
      let db: DatabaseSync | undefined
      try {
        db = new DatabaseSync(dbPath)
        db.exec('PRAGMA busy_timeout = 0')
        const tableCheck = db.prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_thread_catalog'`,
        ).get() as { name?: string } | undefined
        if (tableCheck === undefined) return
        const existingCols = new Set(
          (db.prepare(`PRAGMA table_info(local_thread_catalog)`).all() as Array<{ name: string }>).map((c) => c.name),
        )
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const row of dbRows) {
            const indices = row.cols
              .map((col, index) => (existingCols.has(col) ? index : -1))
              .filter((index) => index >= 0)
            if (indices.length === 0) continue
            const colsSql = indices.map((i) => quoteIdent(row.cols[i]!)).join(', ')
            const placeholders = indices.map(() => '?').join(', ')
            const values = indices.map((i) => decodeSqlValue(row.vals[i] ?? {}))
            db.prepare(
              `INSERT OR REPLACE INTO local_thread_catalog (${colsSql}) VALUES (${placeholders})`,
            ).run(...values)
          }
          const syncState = db.prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_thread_catalog_sync_state'`,
          ).get() as { name?: string } | undefined
          if (syncState !== undefined) {
            const syncCols = (db.prepare(`PRAGMA table_info(local_thread_catalog_sync_state)`).all() as Array<{ name: string }>)
              .map((col) => col.name)
            if (syncCols.includes('catalog_revision')) {
              db.exec(`UPDATE local_thread_catalog_sync_state SET catalog_revision = COALESCE(catalog_revision, 0) + 1`)
            }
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
}

export const codexCleanupHandler: ExternalSessionCleanupHandler = {
  adapterIds: ['codex'],
  support: 'trash',

  async inspect(target, { now, env, signal }): Promise<ExternalSessionInspectResult> {
    const paths = await discoverCodexPaths(target, env, signal)
    if (paths.length === 0) {
      return {
        support: 'trash',
        action: 'missing',
        bytes: 0,
        active: false,
        activeReasons: [],
        paths: [],
        reason: 'Codex native rollout files are already absent',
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
        'Codex session rollout files were modified recently and may still be active',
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
    const codexHome = resolveCodexHome(input.env)
    const droppedRows = await dropCodexCatalogRows(codexHome, input.target.providerSessionId, input.signal)
    try {
      const movedItems = await movePathsToTrashWithRollback(inspected.paths, input.externalTrashDir)
      const bytes = movedItems.reduce((sum, item) => sum + item.bytes, 0)
      return {
        adapterId: input.target.adapterId,
        providerSessionId: input.target.providerSessionId,
        mode: 'moved',
        movedItems,
        bytes,
        ...(droppedRows.length > 0 ? { codexCatalogRows: droppedRows } : {}),
      }
    } catch (error) {
      await restoreCodexCatalogRows(droppedRows).catch(() => undefined)
      throw error
    }
  },

  async restoreFromTrash(input): Promise<void> {
    if (input.manifest.mode !== 'moved') return
    if (input.manifest.movedItems.length > 0) {
      await restorePathsFromTrashWithRollback(input.manifest.movedItems, input.externalTrashDir)
    }
    if (input.manifest.codexCatalogRows && input.manifest.codexCatalogRows.length > 0) {
      await restoreCodexCatalogRows(input.manifest.codexCatalogRows, input.signal)
    }
  },
}
