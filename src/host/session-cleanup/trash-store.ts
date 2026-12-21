import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  SessionCleanupError,
  validateTrashId,
  type SessionCleanupTrashSummary,
  type SessionTrashEntryView,
  type SessionTrashManifest,
} from '../../shared/contracts/session-cleanup.js'
import { isEnoent } from '../session-deletion/target-locator.js'
import { isInsideDirectory } from './external/fs-utils.js'

const MANIFEST_FILENAME = 'manifest.json'

export function generateTrashId(now = Date.now()): string {
  const iso = new Date(now).toISOString().replace(/[-:]/gu, '').replace(/\.\d+Z$/u, '')
  const suffix = randomUUID().replace(/-/gu, '').slice(0, 8)
  return `${iso}-${suffix}`
}

export function toTrashEntryView(manifest: SessionTrashManifest): SessionTrashEntryView {
  const attachmentBytes = manifest.userAttachments.reduce((sum, item) => sum + (item.bytes ?? 0), 0)
  const subagentCount = Math.max(0, manifest.dshItems.length - 1)
  return {
    trashId: manifest.trashId,
    trashedAt: manifest.trashedAt,
    rootSessionId: manifest.rootSessionId,
    title: manifest.title,
    adapterId: manifest.adapterId,
    adapterName: manifest.adapterName,
    workspaceId: manifest.workspace.workspaceId,
    workspaceTitle: manifest.workspace.workspaceTitle,
    archived: manifest.workspace.archived,
    subagentCount,
    dshBytes: manifest.dshBytes,
    externalBytes: manifest.external?.bytes ?? 0,
    externalMode: manifest.external?.mode ?? 'none',
    ...(manifest.external?.reason === undefined ? {} : { externalReason: manifest.external.reason }),
    attachmentCount: manifest.userAttachments.length,
    attachmentBytes,
  }
}

/**
 * Manages `<stateDirectory>/trash/sessions/<trashId>/` entries with atomic manifest
 * persistence, path containment verification, and corrupted-entry isolation.
 */
export class SessionTrashStore {
  readonly trashRoot: string
  private cachedSummary: {
    readonly rootMtimeMs: number
    readonly all: SessionCleanupTrashSummary
    readonly byCaller: ReadonlyMap<string, SessionCleanupTrashSummary>
  } | undefined

  constructor(stateDirectory: string) {
    this.trashRoot = join(stateDirectory, 'trash', 'sessions')
  }

  entryDir(trashId: string): string {
    const validated = validateTrashId(trashId)
    return join(this.trashRoot, validated)
  }

  dshDir(trashId: string): string {
    return join(this.entryDir(trashId), 'dsh')
  }

  externalDir(trashId: string): string {
    return join(this.entryDir(trashId), 'external')
  }

  async writeManifest(manifest: SessionTrashManifest): Promise<void> {
    const dir = this.entryDir(manifest.trashId)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const target = join(dir, MANIFEST_FILENAME)
    const temp = join(dir, `.${MANIFEST_FILENAME}.${process.pid}.${randomUUID()}.tmp`)
    try {
      await writeFile(temp, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temp, target)
      this.cachedSummary = undefined
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async readManifest(trashId: string): Promise<SessionTrashManifest | undefined> {
    const dir = this.entryDir(trashId)
    const manifestPath = join(dir, MANIFEST_FILENAME)
    try {
      const st = await lstat(manifestPath)
      if (st.isSymbolicLink() || !st.isFile()) return undefined
      const raw = await readFile(manifestPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!isValidManifest(parsed, trashId)) return undefined
      return parsed
    } catch (error) {
      if (isEnoent(error)) return undefined
      return undefined
    }
  }

  async listManifests(callerKey?: string): Promise<{
    readonly manifests: readonly SessionTrashManifest[]
    readonly corruptedCount: number
  }> {
    let entries
    try {
      const rootStat = await lstat(this.trashRoot)
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { manifests: [], corruptedCount: 0 }
      }
      entries = await readdir(this.trashRoot, { withFileTypes: true })
    } catch (error) {
      if (isEnoent(error)) return { manifests: [], corruptedCount: 0 }
      throw error
    }

    const manifests: SessionTrashManifest[] = []
    let corruptedCount = 0
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      let trashId: string
      try {
        trashId = validateTrashId(entry.name)
      } catch {
        corruptedCount += 1
        continue
      }
      const entryPath = join(this.trashRoot, trashId)
      const st = await lstat(entryPath).catch(() => undefined)
      if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) {
        corruptedCount += 1
        continue
      }
      const manifest = await this.readManifest(trashId)
      if (manifest === undefined) {
        corruptedCount += 1
        continue
      }
      if (callerKey !== undefined && manifest.callerKey !== callerKey) continue
      manifests.push(manifest)
    }
    manifests.sort((a, b) => b.trashedAt - a.trashedAt)
    return { manifests, corruptedCount }
  }

  async summary(callerKey?: string): Promise<SessionCleanupTrashSummary> {
    let rootStat
    try {
      rootStat = await lstat(this.trashRoot)
    } catch (error) {
      if (isEnoent(error)) {
        this.cachedSummary = undefined
        return { count: 0, totalBytes: 0 }
      }
      throw error
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      this.cachedSummary = undefined
      return { count: 0, totalBytes: 0 }
    }
    if (this.cachedSummary !== undefined && this.cachedSummary.rootMtimeMs === rootStat.mtimeMs) {
      if (callerKey === undefined) return this.cachedSummary.all
      return this.cachedSummary.byCaller.get(callerKey) ?? { count: 0, totalBytes: 0 }
    }
    const { manifests } = await this.listManifests()
    let allBytes = 0
    const byCallerMutable = new Map<string, { count: number; totalBytes: number }>()
    for (const m of manifests) {
      const bytes = m.dshBytes + (m.external?.bytes ?? 0)
      allBytes += bytes
      const bucket = byCallerMutable.get(m.callerKey)
      if (bucket === undefined) {
        byCallerMutable.set(m.callerKey, { count: 1, totalBytes: bytes })
      } else {
        bucket.count += 1
        bucket.totalBytes += bytes
      }
    }
    this.cachedSummary = {
      rootMtimeMs: rootStat.mtimeMs,
      all: { count: manifests.length, totalBytes: allBytes },
      byCaller: byCallerMutable,
    }
    if (callerKey === undefined) return this.cachedSummary.all
    return this.cachedSummary.byCaller.get(callerKey) ?? { count: 0, totalBytes: 0 }
  }

  async removeEntry(trashId: string): Promise<void> {
    const validated = validateTrashId(trashId)
    const rootStat = await lstat(this.trashRoot).catch((err) => {
      if (isEnoent(err)) return undefined
      throw err
    })
    if (rootStat === undefined) return
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new SessionCleanupError('SESSION_CLEANUP_PATH_UNSAFE', 'Trash root is not a real directory')
    }
    const realRoot = await realpath(this.trashRoot)
    const entryPath = join(realRoot, validated)
    const entryStat = await lstat(entryPath).catch((err) => {
      if (isEnoent(err)) return undefined
      throw err
    })
    if (entryStat === undefined) return
    if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
      throw new SessionCleanupError('SESSION_CLEANUP_PATH_UNSAFE', `Trash entry "${validated}" is unsafe`)
    }
    const realEntry = await realpath(entryPath)
    if (!isInsideDirectory(realRoot, realEntry)) {
      throw new SessionCleanupError('SESSION_CLEANUP_PATH_UNSAFE', `Trash entry "${validated}" escaped trash root`)
    }
    await rm(realEntry, { recursive: true, force: true })
    this.cachedSummary = undefined
  }
}

function isValidManifest(value: unknown, expectedTrashId: string): value is SessionTrashManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    record.version === 1
    && record.trashId === expectedTrashId
    && typeof record.trashedAt === 'number'
    && typeof record.callerKey === 'string'
    && typeof record.rootSessionId === 'string'
    && typeof record.title === 'string'
    && typeof record.adapterId === 'string'
    && typeof record.adapterName === 'string'
    && typeof record.dshBytes === 'number'
    && Array.isArray(record.dshItems)
    && Array.isArray(record.userAttachments)
    && typeof record.workspace === 'object'
    && record.workspace !== null
  )
}
