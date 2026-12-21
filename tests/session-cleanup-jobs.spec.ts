import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'
import type { DshSessionHeaderLike, DshSessionPersistenceSnapshotLike } from '../src/dsh-capabilities/host/session-deletion-adapter.js'
import { FeatureRegistry } from '../src/features/registry.js'
import { createSessionCleanupFeature } from '../src/host/features/session-cleanup.js'
import type { CodingNsHostServices } from '../src/host/features/types.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { SessionCleanupJobManager, type SessionCleanupJobExecutor } from '../src/host/session-cleanup/jobs.js'
import { SessionCleanupService } from '../src/host/session-cleanup/service.js'
import { deriveExpectedProjectSegment, encodeJsonlSegment } from '../src/host/session-deletion/target-locator.js'
import {
  SessionCleanupError,
  type SessionCleanupJobView,
  type SessionCleanupListJobsResult,
} from '../src/shared/contracts/session-cleanup.js'

function createDeferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolveFn!: () => void
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve
  })
  return { promise, resolve: resolveFn }
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

test('SessionCleanupJobManager executes trash/purge/restore asynchronously with live progress updates', async () => {
  const step1Gate = createDeferred()
  const step2Gate = createDeferred()
  let trashCount = 0

  const executor: SessionCleanupJobExecutor = {
    async trash(_callerKey, request, _signal, progress) {
      const results = []
      for (const sid of request.sessionIds) {
        if (progress?.shouldStop?.()) break
        const title = progress?.titles?.[sid] ?? sid
        progress?.onItemStart?.(sid, title)
        if (sid === 's-1') await step1Gate.promise
        if (sid === 's-2') await step2Gate.promise
        trashCount += 1
        const item = {
          sessionId: sid,
          title,
          status: 'trashed' as const,
          trashId: `trash-${sid}`,
          freedDshBytes: 1024,
          freedExternalBytes: 512,
        }
        results.push(item)
        progress?.onItemComplete?.(item)
      }
      return {
        results,
        trashedCount: results.length,
        skippedActiveCount: 0,
        failedCount: 0,
        trashSummary: { count: trashCount, totalBytes: trashCount * 1536 },
      }
    },
    async restore(_callerKey, request, _signal, progress) {
      const results = []
      for (const tid of request.trashIds) {
        if (progress?.shouldStop?.()) break
        progress?.onItemStart?.(tid, progress?.titles?.[tid] ?? tid)
        const item = {
          trashId: tid,
          rootSessionId: tid.replace(/^trash-/u, ''),
          title: progress?.titles?.[tid] ?? tid,
          status: 'restored' as const,
        }
        results.push(item)
        progress?.onItemComplete?.(item)
      }
      return {
        results,
        restoredCount: results.length,
        failedCount: 0,
        trashSummary: { count: 0, totalBytes: 0 },
      }
    },
    async purge(_callerKey, request, _signal, progress) {
      const ids = request.emptyAll ? ['trash-s-1', 'trash-s-2'] : [...(request.trashIds ?? [])]
      progress?.onTargetsResolved?.(ids.length)
      const results = []
      for (const tid of ids) {
        if (progress?.shouldStop?.()) break
        progress?.onItemStart?.(tid, progress?.titles?.[tid] ?? tid)
        const item = {
          trashId: tid,
          rootSessionId: tid.replace(/^trash-/u, ''),
          title: progress?.titles?.[tid] ?? tid,
          status: 'purged' as const,
          freedBytes: 2048,
        }
        results.push(item)
        progress?.onItemComplete?.(item)
      }
      progress?.onPhaseChange?.('attachment-gc')
      trashCount = 0
      return {
        results,
        purgedCount: results.length,
        failedCount: 0,
        totalFreedBytes: results.length * 2048 + 4096,
        attachmentGc: {
          scannedSessions: 3,
          candidateAttachments: 1,
          removedObjects: 1,
          freedBytes: 4096,
          skippedShared: 0,
          aborted: false,
          warnings: [],
        },
        trashSummary: { count: 0, totalBytes: 0 },
      }
    },
    async getTrashSummary() {
      return { count: trashCount, totalBytes: trashCount * 1536 }
    },
  }

  let tick = 1_000
  const manager = new SessionCleanupJobManager(executor, () => {
    tick += 10
    return tick
  })

  const created = await manager.startTrash('owner-1', {
    sessionIds: ['s-1', 's-2'],
    includeExternal: true,
    titles: { 's-1': 'First Session', 's-2': 'Second Session' },
  })
  assert.equal(created.status, 'queued')
  assert.equal(created.total, 2)
  assert.equal(created.completed, 0)

  // Allow macrotask pump to enter s-1.
  await new Promise<void>((resolve) => setImmediate(resolve))
  const mid1 = await manager.listJobs('owner-1')
  assert.equal(mid1.activeCount, 1)
  assert.equal(mid1.jobs[0]?.status, 'running')
  assert.equal(mid1.jobs[0]?.currentItemId, 's-1')
  assert.equal(mid1.jobs[0]?.currentItemTitle, 'First Session')
  assert.equal(mid1.jobs[0]?.completed, 0)

  // Finish s-1 and observe live progress at 1/2 while s-2 is in progress.
  step1Gate.resolve()
  await new Promise((r) => setTimeout(r, 10))
  const mid2 = await manager.listJobs('owner-1')
  assert.equal(mid2.jobs[0]?.completed, 1)
  assert.equal(mid2.jobs[0]?.succeeded, 1)
  assert.equal(mid2.jobs[0]?.freedBytes, 1536)
  assert.equal(mid2.jobs[0]?.currentItemId, 's-2')
  assert.equal(mid2.jobs[0]?.currentItemTitle, 'Second Session')
  assert.deepEqual(mid2.jobs[0]?.removedSessionIds, ['s-1'])

  // Enqueue a purge job while trash is still running — should queue behind trash.
  const queuedPurge = await manager.startPurge('owner-1', { emptyAll: true })
  assert.equal(queuedPurge.status, 'queued')

  step2Gate.resolve()
  await manager.waitForIdle()

  const done = await manager.listJobs('owner-1')
  assert.equal(done.activeCount, 0)
  assert.equal(done.jobs.length, 2)
  // Newest first: purge then trash
  assert.equal(done.jobs[0]?.kind, 'purge')
  assert.equal(done.jobs[0]?.status, 'completed')
  assert.equal(done.jobs[0]?.total, 2)
  assert.equal(done.jobs[0]?.completed, 2)
  assert.equal(done.jobs[0]?.freedBytes, 8192)
  assert.equal(done.jobs[0]?.attachmentGc?.removedObjects, 1)

  assert.equal(done.jobs[1]?.kind, 'trash')
  assert.equal(done.jobs[1]?.status, 'completed')
  assert.equal(done.jobs[1]?.completed, 2)
  assert.deepEqual(done.jobs[1]?.removedSessionIds, ['s-1', 's-2'])

  // Caller isolation: another caller sees zero jobs and cannot cancel owner-1's jobs.
  const otherList = await manager.listJobs('owner-2')
  assert.equal(otherList.jobs.length, 0)
  assert.throws(
    () => manager.cancelJob('owner-2', created.jobId),
    (err: unknown) => err instanceof SessionCleanupError && err.code === 'SESSION_CLEANUP_FORBIDDEN',
  )

  // Clear finished jobs.
  const cleared = manager.clearFinishedJobs('owner-1')
  assert.equal(cleared.removedCount, 2)
  assert.equal(cleared.jobs.length, 0)
  manager.dispose()
})

test('SessionCleanupJobManager cancels running job between items and cancels queued job immediately', async () => {
  const firstItemGate = createDeferred()
  const processed: string[] = []

  const executor: SessionCleanupJobExecutor = {
    async trash(_callerKey, request, _signal, progress) {
      const results = []
      for (const sid of request.sessionIds) {
        if (progress?.shouldStop?.()) break
        progress?.onItemStart?.(sid, sid)
        if (sid === 's-1') await firstItemGate.promise
        processed.push(sid)
        const item = { sessionId: sid, title: sid, status: 'trashed' as const, trashId: `t-${sid}`, freedDshBytes: 100 }
        results.push(item)
        progress?.onItemComplete?.(item)
      }
      return { results, trashedCount: results.length, skippedActiveCount: 0, failedCount: 0, trashSummary: { count: results.length, totalBytes: results.length * 100 } }
    },
    async restore() {
      return { results: [], restoredCount: 0, failedCount: 0, trashSummary: { count: 0, totalBytes: 0 } }
    },
    async purge() {
      return {
        results: [],
        purgedCount: 0,
        failedCount: 0,
        totalFreedBytes: 0,
        attachmentGc: { scannedSessions: 0, candidateAttachments: 0, removedObjects: 0, freedBytes: 0, skippedShared: 0, aborted: false, warnings: [] },
        trashSummary: { count: 0, totalBytes: 0 },
      }
    },
    async getTrashSummary() {
      return { count: 0, totalBytes: 0 }
    },
  }

  const manager = new SessionCleanupJobManager(executor)
  const job1 = await manager.startTrash('owner-1', { sessionIds: ['s-1', 's-2', 's-3'], includeExternal: false })
  const job2 = await manager.startTrash('owner-1', { sessionIds: ['s-4'], includeExternal: false })

  await new Promise<void>((resolve) => setImmediate(resolve))
  // Cancel queued job2 immediately.
  const cancelledJob2 = manager.cancelJob('owner-1', job2.jobId)
  assert.equal(cancelledJob2.status, 'cancelled')
  assert.equal(cancelledJob2.completed, 0)

  // Request cancel on running job1 while s-1 is in flight.
  const cancellingJob1 = manager.cancelJob('owner-1', job1.jobId)
  assert.equal(cancellingJob1.status, 'running')
  assert.equal(cancellingJob1.cancelRequested, true)

  firstItemGate.resolve()
  await manager.waitForIdle()

  const list = await manager.listJobs('owner-1')
  const finalJob1 = list.jobs.find((j) => j.jobId === job1.jobId)!
  assert.equal(finalJob1.status, 'cancelled')
  assert.equal(finalJob1.completed, 1)
  assert.deepEqual(processed, ['s-1'])
  manager.dispose()
})

test('createSessionCleanupFeature exposes async startTrash/listJobs/startPurge/clearFinishedJobs over owner-only RPC', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-cleanup-jobs-rpc-'))
  const stateDir = join(root, 'state')
  const persistenceRoot = join(root, 'sessions')
  await mkdir(stateDir, { recursive: true })
  await mkdir(persistenceRoot, { recursive: true })

  const bus = new EventEmitter()
  const headers = new Map<string, { readonly header: DshSessionHeaderLike; readonly logPath: string }>()
  const cwd = '/work/demo'
  const sessionId = 'session-async-1'
  const projectSeg = deriveExpectedProjectSegment(cwd)
  const sessionDir = join(persistenceRoot, projectSeg, encodeJsonlSegment(sessionId))
  const logPath = join(sessionDir, 'log.jsonl')
  await mkdir(sessionDir, { recursive: true })
  const header: DshSessionHeaderLike = {
    id: sessionId,
    createdAt: 1_700_000_000_000,
    cwd,
    backendKind: 'jsonl',
    metadata: { title: 'Async Cleanup Session' },
  }
  await writeFile(logPath, `${JSON.stringify({ type: 'session/header', payload: header })}\n`, 'utf8')
  headers.set(sessionId, { header, logPath })

  const snapshotOf = async (id: string): Promise<DshSessionPersistenceSnapshotLike | undefined> => {
    const entry = headers.get(id)
    if (!entry || !await exists(entry.logPath)) return undefined
    const st = await lstat(entry.logPath)
    return {
      header: entry.header,
      revision: `rev-${st.mtimeMs}`,
      sizeBytes: st.size,
      location: { kind: 'jsonl', path: entry.logPath },
    }
  }

  const persistence = {
    root: persistenceRoot,
    async stat(id: string): Promise<DshSessionPersistenceSnapshotLike | undefined> {
      return snapshotOf(id)
    },
    async list(): Promise<DshSessionPersistenceSnapshotLike[]> {
      const out: DshSessionPersistenceSnapshotLike[] = []
      for (const id of headers.keys()) {
        const snap = await snapshotOf(id)
        if (snap !== undefined) out.push(snap)
      }
      return out
    },
    async open() { return { async close() {} } },
    async create() { return { async close() {} } },
    async acquireWriteLease() { return { async release() {} } },
  }

  const ownerPeer = { principal: { kind: 'owner', id: 'owner-main' } }
  const dshContext: Record<string, unknown> = {
    on(event: string, listener: (payload: unknown) => void) {
      bus.on(event, listener)
      return () => { bus.off(event, listener) }
    },
    connection: { browserPeer: ownerPeer },
    sessionPersistence: persistence,
    sessions: { get: () => undefined, list: () => [] },
    agents: { get: () => undefined, list: () => [] },
    workspaceRegistry: {
      list: () => [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  }

  const profile = createDshCapabilityRegistry('0.3.0-rc.4', 'host', dshContext).getProfile(dshContext)
  const rpc = new CodingNsRpcTable()
  const registry = new FeatureRegistry<CodingNsHostServices>(
    { rpc, dshContext: dshContext as never, dshVersion: '0.3.0-rc.4', events: { emit: () => undefined, on: () => () => undefined } } as unknown as CodingNsHostServices,
    profile,
  )
  registry.registerMany([createSessionCleanupFeature({ stateDirectory: stateDir })])
  await registry.reconcile(['sessionCleanup'])

  const callOwner = async (action: string, payload: unknown = {}) => {
    const target = rpc.resolve(`sessionCleanup/${action}`)!
    return target.handler(target.action, payload, { peer: ownerPeer, localRequest: true })
  }

  try {
    const started = await callOwner('startTrash', {
      sessionIds: [sessionId],
      includeExternal: false,
      titles: { [sessionId]: 'Async Cleanup Session' },
    }) as SessionCleanupJobView
    assert.equal(started.kind, 'trash')
    assert.equal(started.total, 1)

    // Poll listJobs until finished.
    let listRes: SessionCleanupListJobsResult
    for (let i = 0; i < 40; i += 1) {
      listRes = await callOwner('listJobs', {}) as SessionCleanupListJobsResult
      if (listRes.activeCount === 0) break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(listRes!.activeCount, 0)
    assert.equal(listRes!.jobs[0]?.status, 'completed')
    assert.equal(listRes!.jobs[0]?.succeeded, 1)
    assert.equal(listRes!.trashSummary.count, 1)
    assert.equal(await exists(sessionDir), false)

    // Purge asynchronously via startPurge.
    await callOwner('startPurge', { emptyAll: true })
    for (let i = 0; i < 40; i += 1) {
      listRes = await callOwner('listJobs', {}) as SessionCleanupListJobsResult
      if (listRes.activeCount === 0) break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(listRes!.jobs[0]?.kind, 'purge')
    assert.equal(listRes!.jobs[0]?.status, 'completed')
    assert.equal(listRes!.trashSummary.count, 0)

    const cleared = await callOwner('clearFinishedJobs', {}) as { readonly removedCount: number; readonly jobs: readonly unknown[] }
    assert.equal(cleared.removedCount, 2)
    assert.equal(cleared.jobs.length, 0)
  } finally {
    await registry.reconcile([])
    await rm(root, { recursive: true, force: true })
  }
})

test('batch trash with multi-frame zstd logs yields to event loop and avoids O(N^2) persistence.list and search-index stalls', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codingns-cleanup-async-batch-'))
  const stateDir = join(root, 'state')
  const persistenceRoot = join(root, 'sessions')
  await mkdir(stateDir, { recursive: true })
  await mkdir(persistenceRoot, { recursive: true })

  const cwd = '/work/batch-async'
  const projectSeg = deriveExpectedProjectSegment(cwd)
  const headers = new Map<string, { readonly header: DshSessionHeaderLike; readonly logPath: string }>()
  const sessionIds: string[] = []

  for (let i = 0; i < 6; i += 1) {
    const id = `batch-zstd-${i}`
    sessionIds.push(id)
    const sessionDir = join(persistenceRoot, projectSeg, encodeJsonlSegment(id))
    const logPath = join(sessionDir, 'session.v4.jsonl.zstd')
    await mkdir(sessionDir, { recursive: true })
    const header: DshSessionHeaderLike = {
      version: 4,
      id,
      createdAt: 1_700_000_000_000 + i * 1000,
      cwd,
      isSeeded: false,
    }
    const frame1 = Buffer.from(`${JSON.stringify({ type: 'session', ...header })}\n`, 'utf8')
    const frame2 = Buffer.from(`${JSON.stringify({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `msg ${i}` }] } })}\n`, 'utf8')
    await writeFile(logPath, Buffer.concat([zstdCompressSync(frame1), zstdCompressSync(frame2)]))
    headers.set(id, { header, logPath })
  }

  let persistenceListCalls = 0
  let searchEventCalls = 0
  let searchSessionCalls = 0

  const snapshotOf = async (id: string): Promise<DshSessionPersistenceSnapshotLike | undefined> => {
    const entry = headers.get(id)
    if (!entry || !await exists(entry.logPath)) return undefined
    const st = await lstat(entry.logPath)
    return {
      header: entry.header,
      revision: `rev-${st.mtimeMs}`,
      sizeBytes: st.size,
      location: { kind: 'jsonl', path: entry.logPath },
    }
  }

  const dshContext: Record<string, unknown> = {
    sessionPersistence: {
      root: persistenceRoot,
      async stat(id: string) { return snapshotOf(id) },
      async list() {
        persistenceListCalls += 1
        const out: DshSessionPersistenceSnapshotLike[] = []
        for (const id of headers.keys()) {
          const snap = await snapshotOf(id)
          if (snap !== undefined) out.push(snap)
        }
        return out
      },
      async open() { return { async close() {} } },
      async create() { return { async close() {} } },
      async acquireWriteLease() { return { async release() {} } },
    },
    sessions: { get: () => undefined, list: () => [] },
    agents: { get: () => undefined, list: () => [] },
    workspaceRegistry: {
      list: () => [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      async unarchiveSession() {},
      async unpinSession() {},
    },
    sessionQuery: {
      config: { openAt: 'startup', path: ':memory:' },
      _db: {},
      async searchEvents() {
        searchEventCalls += 1
        throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      },
      async searchSessions() {
        searchSessionCalls += 1
        return { items: [] }
      },
    },
  }

  const service = new SessionCleanupService({ dshContext, stateDirectory: stateDir })
  service.initialize()
  try {
    const started = await service.jobs.startTrash('owner-1', {
      sessionIds,
      includeExternal: false,
    })
    // Must return queued immediately before background pump starts.
    assert.equal(started.status, 'queued')
    assert.equal(started.completed, 0)

    // Interleaved macrotasks and concurrent listJobs calls must run while the batch is in progress.
    let eventLoopTicksBeforeDone = 0
    let observedInFlight = false
    for (;;) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      const snapshot = await service.jobs.listJobs('owner-1')
      if (snapshot.activeCount > 0) {
        observedInFlight = true
        eventLoopTicksBeforeDone += 1
      } else {
        break
      }
    }

    await service.jobs.waitForIdle()
    const finalList = await service.jobs.listJobs('owner-1')
    assert.equal(finalList.jobs[0]?.status, 'completed')
    assert.equal(finalList.jobs[0]?.succeeded, 6)
    assert.equal(observedInFlight, true, 'expected listJobs to observe job running asynchronously mid-batch')
    assert.ok(eventLoopTicksBeforeDone >= 1)
    assert.equal(persistenceListCalls, 1, 'expected a single persistence.list() snapshot for the entire batch')
    assert.equal(searchEventCalls, 0, 'expected per-session searchEvents reconciliation to be skipped during batch trash')
    assert.equal(searchSessionCalls, 1, 'expected at most one post-batch search-index reconciliation pass')
  } finally {
    service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
