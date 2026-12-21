import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { debugWarn } from '../../shared/debug.js'

const ARCHIVE_TIMESTAMPS_FILENAME = 'session-archive-timestamps.json'

interface PersistedArchiveTimestamps {
  readonly version: 1
  readonly timestamps: Readonly<Record<string, number>>
}

export interface ArchiveTimestampTrackerOptions {
  readonly stateDirectory: string
  readonly dshContext?: unknown
  readonly now?: () => number
}

/**
 * Tracks exact archive timestamps locally by subscribing to DSH `workspace/session-archived`
 * and `workspace/session-unarchiving` events. Historical sessions archived before tracking
 * fall back to their session `updatedAt` in the catalog layer.
 */
export class ArchiveTimestampTracker {
  private readonly filePath: string
  private readonly now: () => number
  private readonly timestamps = new Map<string, number>()
  private readonly unsubscribers: Array<() => void> = []
  private writeTail: Promise<void> = Promise.resolve()
  private persistPending = false
  private persistRunning = false
  private disposed = false

  constructor(options: ArchiveTimestampTrackerOptions) {
    this.filePath = join(options.stateDirectory, ARCHIVE_TIMESTAMPS_FILENAME)
    this.now = options.now ?? Date.now
    this.loadSync()
    if (options.dshContext !== undefined) {
      this.attachDshEvents(options.dshContext)
    }
  }

  get(sessionId: string): number | undefined {
    return this.timestamps.get(sessionId)
  }

  entries(): ReadonlyMap<string, number> {
    return this.timestamps
  }

  toRecord(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.timestamps.entries())
  }

  /** Record archive timestamp without overwriting an existing timestamp for the same session. */
  record(sessionId: string, timestamp?: number, options: { readonly overwrite?: boolean } = {}): number {
    const trimmed = sessionId.trim()
    if (trimmed === '') return this.now()
    const existing = this.timestamps.get(trimmed)
    if (existing !== undefined && options.overwrite !== true) return existing
    const value = typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0
      ? Math.trunc(timestamp)
      : this.now()
    this.timestamps.set(trimmed, value)
    this.schedulePersist()
    return value
  }

  remove(sessionId: string): boolean {
    const trimmed = sessionId.trim()
    if (!this.timestamps.delete(trimmed)) return false
    this.schedulePersist()
    return true
  }

  async flush(): Promise<void> {
    let tail: Promise<void>
    do {
      tail = this.writeTail
      await tail
    } while (tail !== this.writeTail)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try {
        unsubscribe()
      } catch {
        // Ignore cleanup errors on shutdown.
      }
    }
  }

  private attachDshEvents(dshContext: unknown): void {
    if (typeof dshContext !== 'object' || dshContext === null) return
    const on = Reflect.get(dshContext, 'on')
    if (typeof on !== 'function') return
    const subscribe = (event: string, listener: (payload: unknown) => void): void => {
      try {
        const dispose = on.call(dshContext, event, listener)
        if (typeof dispose === 'function') this.unsubscribers.push(dispose as () => void)
      } catch (error) {
        // Host context may not expose event bus in minimal test environments.
        debugWarn('codingns4dsh: archive timestamp listener registration skipped', {
          event,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    subscribe('workspace/session-archived', (payload) => {
      const sessionId = extractEventSessionId(payload)
      if (sessionId !== undefined) this.record(sessionId)
    })
    subscribe('workspace/session-unarchiving', (payload) => {
      const sessionId = extractEventSessionId(payload)
      if (sessionId !== undefined) this.remove(sessionId)
    })
  }

  private loadSync(): void {
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      const map = Reflect.get(parsed, 'timestamps')
      if (typeof map !== 'object' || map === null || Array.isArray(map)) return
      for (const [sessionId, ts] of Object.entries(map as Record<string, unknown>)) {
        if (sessionId.trim() !== '' && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
          this.timestamps.set(sessionId, Math.trunc(ts))
        }
      }
    } catch {
      // Missing or corrupted file falls back cleanly to empty map.
    }
  }

  private schedulePersist(): void {
    if (this.disposed) return
    this.persistPending = true
    if (this.persistRunning) return
    this.persistRunning = true
    this.writeTail = this.writeTail
      .catch(() => undefined)
      .then(async () => {
        while (this.persistPending && !this.disposed) {
          this.persistPending = false
          const snapshot: PersistedArchiveTimestamps = {
            version: 1,
            timestamps: Object.fromEntries(this.timestamps.entries()),
          }
          await writeJsonAtomically(this.filePath, snapshot)
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.persistRunning = false
        if (this.persistPending && !this.disposed) this.schedulePersist()
      })
  }
}

function extractEventSessionId(payload: unknown): string | undefined {
  if (typeof payload === 'string' && payload.trim() !== '') return payload.trim()
  if (typeof payload !== 'object' || payload === null) return undefined
  const id = Reflect.get(payload, 'sessionId')
  return typeof id === 'string' && id.trim() !== '' ? id.trim() : undefined
}

async function writeJsonAtomically(filePath: string, data: unknown): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tempPath = join(dir, `.${ARCHIVE_TIMESTAMPS_FILENAME}.${process.pid}.${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}
