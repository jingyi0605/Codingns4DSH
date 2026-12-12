import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  CROSS_HOST_ERROR_CODES,
  type CrossHostWorkspacePlatform,
} from '../../../shared/contracts/cross-host-agent.js'
import type { DshNativeDispatch } from './peer-host-native-dispatch.js'
import { normalizeWorkspacePlatform } from './peer-workspace-tool-executor.js'

export interface WorkspaceAnchorRecord {
  readonly workspaceId: string
  readonly sessionId: string
  readonly workspacePath: string
  readonly updatedAt: number
}

export interface EnsureWorkspaceAnchorResult {
  readonly workspaceId: string
  readonly workspacePath: string
  readonly workspaceAnchorSessionId: string
  readonly platform: CrossHostWorkspacePlatform
  readonly hostname: string
}

interface PersistedAnchorFile {
  readonly version: 1
  readonly anchors: Record<string, WorkspaceAnchorRecord>
}

export class WorkspaceAnchorError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'WorkspaceAnchorError'
  }
}

/**
 * Maintains one archived, hidden anchor DSH session per workspace on the Workspace Host.
 *
 * Cross-host sessions live on Agent Host A, so Workspace Host W's native Typert Gateway
 * lookups (`workspaceFileScope` / `agent`) cannot resolve A's sessionId. Rewriting
 * Workspace-Plane requests to W's anchor session makes native Files, Terminal, and
 * Path-Open RPCs work seamlessly with zero DSH core changes.
 */
export class WorkspaceAnchorStore {
  private loaded = false
  private anchors = new Map<string, WorkspaceAnchorRecord>()
  private anchorSessionIds = new Set<string>()
  private readonly inflight = new Map<string, Promise<EnsureWorkspaceAnchorResult>>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as unknown
      if (!isPersistedAnchorFile(raw)) return
      for (const [workspaceId, entry] of Object.entries(raw.anchors)) {
        if (isAnchorRecord(entry) && entry.workspaceId === workspaceId) {
          this.anchors.set(workspaceId, entry)
          this.anchorSessionIds.add(entry.sessionId)
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
  }

  /** Fast synchronous check used by summary sources and projections to hide anchor sessions. */
  isAnchorSession(sessionId: string): boolean {
    return this.anchorSessionIds.has(sessionId)
  }

  listAnchorSessionIds(): readonly string[] {
    return [...this.anchorSessionIds]
  }

  getCachedAnchor(workspaceId: string): WorkspaceAnchorRecord | null {
    return this.anchors.get(workspaceId) ?? null
  }

  /**
   * Idempotently return a live anchor session for `workspaceId` on this Host.
   * Deduplicates concurrent calls per workspaceId to avoid creating duplicate sessions.
   */
  async ensureAnchor(input: {
    readonly workspaceId: string
    readonly resolveWorkspaceRoot: (workspaceId: string) => string | null | undefined
    readonly nativeDispatch: DshNativeDispatch | undefined
    readonly signal?: AbortSignal
  }): Promise<EnsureWorkspaceAnchorResult> {
    const workspaceId = input.workspaceId.trim()
    if (workspaceId === '') {
      throw new WorkspaceAnchorError(CROSS_HOST_ERROR_CODES.WORKSPACE_NOT_FOUND, 'workspaceId cannot be empty')
    }
    const existing = this.inflight.get(workspaceId)
    if (existing !== undefined) return existing
    const promise = this.ensureAnchorNow(workspaceId, input).finally(() => {
      if (this.inflight.get(workspaceId) === promise) this.inflight.delete(workspaceId)
    })
    this.inflight.set(workspaceId, promise)
    return promise
  }

  private async ensureAnchorNow(
    workspaceId: string,
    input: {
      readonly resolveWorkspaceRoot: (workspaceId: string) => string | null | undefined
      readonly nativeDispatch: DshNativeDispatch | undefined
      readonly signal?: AbortSignal
    },
  ): Promise<EnsureWorkspaceAnchorResult> {
    await this.load()
    const workspacePath = input.resolveWorkspaceRoot(workspaceId)
    if (typeof workspacePath !== 'string' || workspacePath.trim() === '') {
      throw new WorkspaceAnchorError(CROSS_HOST_ERROR_CODES.WORKSPACE_NOT_FOUND, `Workspace not found: ${workspaceId}`)
    }
    if (input.nativeDispatch === undefined) {
      throw new WorkspaceAnchorError('CODINGNS_RPC_UNSUPPORTED', 'Current Host does not provide DSH Typert Gateway')
    }

    const cached = this.anchors.get(workspaceId)
    if (cached !== undefined) {
      const stillAlive = await sessionExistsOnHost(input.nativeDispatch, cached.sessionId, input.signal)
      if (stillAlive) {
        return {
          workspaceId,
          workspacePath: workspacePath.trim(),
          workspaceAnchorSessionId: cached.sessionId,
          platform: normalizeWorkspacePlatform(this.platform),
          hostname: hostname().trim() || 'unknown',
        }
      }
      this.anchorSessionIds.delete(cached.sessionId)
      this.anchors.delete(workspaceId)
    }

    const createdSessionId = await createAnchorSession(input.nativeDispatch, workspaceId, workspacePath.trim(), input.signal)
    // Archive immediately so the anchor never appears in active workspace session lists.
    await archiveAnchorSessionBestEffort(input.nativeDispatch, workspaceId, createdSessionId, input.signal)

    const record: WorkspaceAnchorRecord = {
      workspaceId,
      sessionId: createdSessionId,
      workspacePath: workspacePath.trim(),
      updatedAt: this.now(),
    }
    this.anchors.set(workspaceId, record)
    this.anchorSessionIds.add(createdSessionId)
    await this.persist()

    return {
      workspaceId,
      workspacePath: record.workspacePath,
      workspaceAnchorSessionId: createdSessionId,
      platform: normalizeWorkspacePlatform(this.platform),
      hostname: hostname().trim() || 'unknown',
    }
  }

  private async persist(): Promise<void> {
    const operation = this.writeQueue.then(async () => {
      const payload: PersistedAnchorFile = {
        version: 1,
        anchors: Object.fromEntries(this.anchors.entries()),
      }
      await mkdir(dirname(this.filePath), { recursive: true })
      const tempPath = `${this.filePath}.${randomUUID()}.tmp`
      await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      await rename(tempPath, this.filePath)
    })
    this.writeQueue = operation.then(() => undefined, () => undefined)
    return operation
  }
}

async function sessionExistsOnHost(
  nativeDispatch: DshNativeDispatch,
  sessionId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const result = await nativeDispatch.rpc('session/list', { args: { _request: {} } }, signal)
    const items = asRecord(result)?.items
    if (!Array.isArray(items)) return false
    return items.some((item) => {
      const rec = asRecord(item)
      return rec?.sessionId === sessionId || rec?.id === sessionId
    })
  } catch {
    return false
  }
}

async function createAnchorSession(
  nativeDispatch: DshNativeDispatch,
  workspaceId: string,
  workspacePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await nativeDispatch.rpc('session/create', {
    args: {
      request: {
        workspaceId,
        cwd: workspacePath,
      },
    },
  }, signal)
  const record = asRecord(result)
  const sessionId = typeof record?.sessionId === 'string' && record.sessionId.trim() !== ''
    ? record.sessionId.trim()
    : typeof record?.id === 'string' && record.id.trim() !== ''
      ? record.id.trim()
      : null
  if (sessionId === null) {
    throw new WorkspaceAnchorError('PEER_HOST_ANCHOR_CREATE_FAILED', 'DSH session/create did not return a sessionId for workspace anchor')
  }
  return sessionId
}

async function archiveAnchorSessionBestEffort(
  nativeDispatch: DshNativeDispatch,
  workspaceId: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await nativeDispatch.rpc('workspace/archiveSession', {
      args: {
        request: {
          workspaceId,
          sessionId,
        },
      },
    }, signal)
  } catch {
    // Some DSH versions accept top-level wire args without nested request.
    try {
      await nativeDispatch.rpc('workspace/archiveSession', {
        args: { workspaceId, sessionId },
      }, signal)
    } catch {
      // Summary/projection filtering still hides the anchor session even if archive fails.
    }
  }
}

function isPersistedAnchorFile(value: unknown): value is PersistedAnchorFile {
  const rec = asRecord(value)
  return rec?.version === 1 && asRecord(rec.anchors) !== null
}

function isAnchorRecord(value: unknown): value is WorkspaceAnchorRecord {
  const rec = asRecord(value)
  return rec !== null
    && typeof rec.workspaceId === 'string' && rec.workspaceId.trim() !== ''
    && typeof rec.sessionId === 'string' && rec.sessionId.trim() !== ''
    && typeof rec.workspacePath === 'string'
    && typeof rec.updatedAt === 'number'
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}
