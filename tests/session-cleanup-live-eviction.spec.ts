import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  hasMemoryResidencyReason,
  isMemoryResidencyOnlyReasons,
  readLiveSessionEvictionAdapter,
} from '../src/dsh-capabilities/host/live-session-eviction-adapter.js'
import type {
  DshSessionHeaderLike,
  DshSessionPersistenceSnapshotLike,
} from '../src/dsh-capabilities/host/session-deletion-adapter.js'
import { ArchivedSessionAutoEvictor } from '../src/host/session-cleanup/live-eviction.js'
import { createSessionCleanupFeature } from '../src/host/features/session-cleanup.js'
import type { CodingNsHostServices } from '../src/host/features/types.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { SessionCleanupService } from '../src/host/session-cleanup/service.js'
import { deriveExpectedProjectSegment, encodeJsonlSegment } from '../src/host/session-deletion/target-locator.js'

const EFFECT_SYMBOL = Symbol('cordis.effect')

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

function attachEffectLabel(fn: () => Promise<void> | void, label: string): () => Promise<void> | void {
  Object.defineProperty(fn, EFFECT_SYMBOL, {
    value: { label, children: [] },
    configurable: true,
  })
  return fn
}

interface EvictionTestHarness {
  readonly root: string
  readonly stateDir: string
  readonly persistenceRoot: string
  readonly bus: EventEmitter
  readonly dshContext: Record<string, unknown>
  readonly liveSessions: Map<string, { readonly id: string; readonly header: DshSessionHeaderLike }>
  readonly liveAgents: Map<string, { id: string; status: string; readonly session: { readonly id: string; readonly header: DshSessionHeaderLike } }>
  readonly jobsBySession: Map<string, Array<{ readonly owner: string; readonly status: string }>>
  readonly archivedIds: string[]
  readonly addedSummaries: Array<Record<string, unknown>>
  readonly removedSessionIds: string[]
  readonly disposedCountById: Map<string, number>
  createResidentSession(input: {
    readonly id: string
    readonly status?: 'idle' | 'running'
    readonly archived?: boolean
    readonly parentSession?: string
    readonly origin?: 'subagent'
    readonly delegationDepth?: number
  }): Promise<string>
  cleanup(): Promise<void>
}

async function createEvictionHarness(): Promise<EvictionTestHarness> {
  const root = await mkdtemp(join(tmpdir(), 'codingns-live-evict-'))
  const stateDir = join(root, 'state')
  const persistenceRoot = join(root, 'sessions')
  await mkdir(stateDir, { recursive: true })
  await mkdir(persistenceRoot, { recursive: true })

  const bus = new EventEmitter()
  const headers = new Map<string, { readonly header: DshSessionHeaderLike; readonly logPath: string }>()
  const liveSessions = new Map<string, { readonly id: string; readonly header: DshSessionHeaderLike }>()
  const liveAgents = new Map<string, { id: string; status: string; readonly session: { readonly id: string; readonly header: DshSessionHeaderLike } }>()
  const jobsBySession = new Map<string, Array<{ readonly owner: string; readonly status: string }>>()
  const openWriteHandles = new Map<string, { close(): Promise<void> }>()
  const archivedIds: string[] = []
  const pinnedIds: string[] = []
  const addedSummaries: Array<Record<string, unknown>> = []
  const removedSessionIds: string[] = []
  const disposedCountById = new Map<string, number>()

  const fiberDisposables = new Set<() => Promise<void> | void>()
  const fakeRegistry = {
    values: () => [{ fibers: [{ _disposables: fiberDisposables }] }],
  }

  const persistence = {
    root: persistenceRoot,
    async stat(id: string): Promise<DshSessionPersistenceSnapshotLike | undefined> {
      const entry = headers.get(id)
      if (entry === undefined || !(await exists(entry.logPath))) return undefined
      return {
        header: entry.header,
        revision: 'rev-1',
        sizeBytes: 128,
        location: { kind: 'jsonl', path: entry.logPath },
      }
    },
    async list(): Promise<readonly DshSessionPersistenceSnapshotLike[]> {
      const out: DshSessionPersistenceSnapshotLike[] = []
      for (const id of headers.keys()) {
        const snap = await persistence.stat(id)
        if (snap !== undefined) out.push(snap)
      }
      return out
    },
    async open(id: string, access: 'read' | 'write') {
      const handle = {
        id,
        access,
        closed: false,
        async close() {
          this.closed = true
        },
      }
      if (access === 'write') openWriteHandles.set(id, handle)
      return handle
    },
    async create(header: { readonly id: string }) {
      const handle = {
        id: header.id,
        access: 'write',
        closed: false,
        async close() {
          this.closed = true
        },
      }
      openWriteHandles.set(header.id, handle)
      return handle
    },
    async acquireWriteLease() {
      return { async release() { /* noop */ } }
    },
  }

  const wsSessionIds: string[] = []
  const workspaceRegistry = {
    get archivedSessionIds() { return archivedIds },
    get pinnedSessionIds() { return pinnedIds },
    list() {
      return [{
        id: 'ws-1',
        title: 'Test Workspace',
        path: join(root, 'workspace'),
        sessionIds: wsSessionIds,
        async detachSession(sid: string) {
          const idx = wsSessionIds.indexOf(sid)
          if (idx >= 0) wsSessionIds.splice(idx, 1)
        },
        async attachSession(sid: string) {
          if (!wsSessionIds.includes(sid)) wsSessionIds.push(sid)
        },
      }]
    },
    async archiveSession(sid: string) {
      if (!archivedIds.includes(sid)) archivedIds.push(sid)
      bus.emit('workspace/session-archived', { sessionId: sid })
    },
    async unarchiveSession(sid: string) {
      const idx = archivedIds.indexOf(sid)
      if (idx >= 0) archivedIds.splice(idx, 1)
      bus.emit('workspace/session-unarchiving', { sessionId: sid })
    },
    async unpinSession(sid: string) {
      const idx = pinnedIds.indexOf(sid)
      if (idx >= 0) pinnedIds.splice(idx, 1)
    },
  }

  const sessionController = {
    listState: {
      summaryFor(session: { readonly id: string; readonly header: DshSessionHeaderLike }) {
        return {
          sessionId: session.id,
          updatedAt: session.header.createdAt,
          agentAvailable: liveAgents.has(session.id),
          formatStatus: 'current',
          running: liveAgents.get(session.id)?.status === 'running',
          blank: false,
        }
      },
    },
  }

  const services: Record<string, unknown> = {
    sessionPersistence: persistence,
    workspaceRegistry,
    sessionController,
    sessions: {
      get: (id: string) => liveSessions.get(id),
      list: () => [...liveSessions.values()],
    },
    agents: {
      get: (id: string) => liveAgents.get(id),
      list: () => [...liveAgents.values()],
    },
    jobs: {
      list: (id?: string) => (id === undefined ? [] : jobsBySession.get(id) ?? []),
    },
    waterfall: async (name: string, req: { readonly sessionId: string }) => {
      if (name === 'workspace/session-activity') {
        const agent = liveAgents.get(req.sessionId)
        if (agent?.status === 'running') return [{ kind: 'turn' }]
      }
      return []
    },
  }

  class FakeCordisContext {
    static effect = EFFECT_SYMBOL
    readonly registry = fakeRegistry
    get(name: string): unknown {
      return services[name]
    }
    on(event: string, listener: (...args: unknown[]) => void): () => void {
      bus.on(event, listener)
      return () => { bus.off(event, listener) }
    }
    emit(event: string, ...args: unknown[]): void {
      if (event === 'api-session/added' && typeof args[0] === 'object' && args[0] !== null) {
        addedSummaries.push(args[0] as Record<string, unknown>)
      } else if (event === 'api-session/removed' && typeof args[0] === 'string') {
        removedSessionIds.push(args[0])
      }
      bus.emit(event, ...args)
    }
  }

  const dshContext = new FakeCordisContext() as unknown as Record<string, unknown>

  return {
    root,
    stateDir,
    persistenceRoot,
    bus,
    dshContext,
    liveSessions,
    liveAgents,
    jobsBySession,
    archivedIds,
    addedSummaries,
    removedSessionIds,
    disposedCountById,
    async createResidentSession(input) {
      const cwd = join(root, 'workspace')
      await mkdir(cwd, { recursive: true })
      const projectSeg = deriveExpectedProjectSegment(cwd)
      const sessionSeg = encodeJsonlSegment(input.id)
      const sessionDir = join(persistenceRoot, projectSeg, sessionSeg)
      await mkdir(sessionDir, { recursive: true })
      const logPath = join(sessionDir, 'log.jsonl')
      const header: DshSessionHeaderLike = {
        version: 4,
        id: input.id,
        createdAt: Date.now() - 60_000,
        cwd,
        isSeeded: false,
        ...(input.parentSession === undefined ? {} : { parentSession: input.parentSession }),
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        ...(input.delegationDepth === undefined ? {} : { delegationDepth: input.delegationDepth }),
      }
      await writeFile(logPath, `${JSON.stringify({ type: 'header', header })}\n`, 'utf8')
      headers.set(input.id, { header, logPath })
      if (input.origin !== 'subagent' && !wsSessionIds.includes(input.id)) {
        wsSessionIds.push(input.id)
      }
      if (input.archived && !archivedIds.includes(input.id)) {
        archivedIds.push(input.id)
      }

      // Open write handle through persistence (so SessionAdmissionGuard tracks it if installed).
      const writeHandle = await persistence.open(input.id, 'write') as { close(): Promise<void> }
      const liveSession = { id: input.id, header }
      const liveAgent = { id: input.id, status: input.status ?? 'idle', session: liveSession }
      liveSessions.set(input.id, liveSession)
      liveAgents.set(input.id, liveAgent)

      const disposer = attachEffectLabel(async () => {
        disposedCountById.set(input.id, (disposedCountById.get(input.id) ?? 0) + 1)
        await writeHandle.close()
        openWriteHandles.delete(input.id)
        liveAgents.delete(input.id)
        liveSessions.delete(input.id)
        fiberDisposables.delete(disposer)
        // Mirror dsh-api-session-controller emitting api-session/removed on session/disposed.
        removedSessionIds.push(input.id)
      }, `agentLoop.lifecycle(${input.id})`)
      fiberDisposables.add(disposer)
      return logPath
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('memory residency reason classifiers distinguish idle residency from real runtime work', () => {
  assert.equal(isMemoryResidencyOnlyReasons([]), false)
  assert.equal(isMemoryResidencyOnlyReasons(['live-session']), true)
  assert.equal(isMemoryResidencyOnlyReasons(['live-session', 'live-agent', 'live-writer', 'active-writer']), true)
  assert.equal(isMemoryResidencyOnlyReasons(['live-session', 'active-turn']), false)
  assert.equal(isMemoryResidencyOnlyReasons(['live-session', 'turn']), false)
  assert.equal(isMemoryResidencyOnlyReasons(['live-session', 'active-job']), false)
  assert.equal(isMemoryResidencyOnlyReasons(['live-session', 'schedule']), false)
  assert.equal(isMemoryResidencyOnlyReasons(['live-session', 'external-recently-modified']), false)
  assert.equal(isMemoryResidencyOnlyReasons(['unknown-custom-reason']), false)

  assert.equal(hasMemoryResidencyReason(['live-session', 'active-turn']), true)
  assert.equal(hasMemoryResidencyReason(['active-turn']), false)
})

test('readLiveSessionEvictionAdapter returns undefined without Cordis registry and evicts safely when present', async () => {
  assert.equal(readLiveSessionEvictionAdapter({ sessions: { get: () => undefined } }), undefined)

  const harness = await createEvictionHarness()
  try {
    await harness.createResidentSession({ id: 'sess-idle-1', status: 'idle', archived: true })
    await harness.createResidentSession({ id: 'sess-run-1', status: 'running', archived: false })

    const adapter = readLiveSessionEvictionAdapter(harness.dshContext)
    assert.ok(adapter !== undefined)
    assert.equal(adapter.canEvict('sess-idle-1'), true)
    assert.equal(adapter.canEvict('sess-run-1'), false)

    // Running session must be blocked.
    const blocked = await adapter.evict('sess-run-1', { preserveInSessionList: true })
    assert.equal(blocked.status, 'blocked')
    assert.equal(harness.liveSessions.has('sess-run-1'), true)

    // Idle session evicts cleanly and re-announces a cold summary when preserveInSessionList=true.
    const evicted = await adapter.evict('sess-idle-1', { preserveInSessionList: true })
    assert.equal(evicted.status, 'evicted')
    assert.equal(harness.liveSessions.has('sess-idle-1'), false)
    assert.equal(harness.liveAgents.has('sess-idle-1'), false)
    assert.equal(harness.removedSessionIds.includes('sess-idle-1'), true)
    assert.equal(harness.addedSummaries.length, 1)
    assert.equal(harness.addedSummaries[0]!.sessionId, 'sess-idle-1')
    assert.equal(harness.addedSummaries[0]!.agentAvailable, false)
    assert.equal(harness.addedSummaries[0]!.running, false)

    // Evicting again reports not-resident.
    const again = await adapter.evict('sess-idle-1', { preserveInSessionList: true })
    assert.equal(again.status, 'not-resident')
  } finally {
    await harness.cleanup()
  }
})

test('SessionCleanupService distinguishes memory residency, auto-evicts idle sessions on trash, and supports manual evictMemory', async () => {
  const harness = await createEvictionHarness()
  const service = new SessionCleanupService({
    dshContext: harness.dshContext,
    stateDirectory: harness.stateDir,
  })
  service.initialize()

  try {
    const idleLogPath = await harness.createResidentSession({ id: 'sess-archived-idle', status: 'idle', archived: true })
    await harness.createResidentSession({
      id: 'sess-archived-sub',
      status: 'idle',
      parentSession: 'sess-archived-idle',
      origin: 'subagent',
      delegationDepth: 1,
    })
    await harness.createResidentSession({ id: 'sess-running', status: 'running', archived: false })
    await harness.createResidentSession({ id: 'sess-manual-evict', status: 'idle', archived: true })

    // 1. Catalog distinguishes memory-resident-only vs truly running.
    const catalog = await service.list('owner', {})
    const idleItem = catalog.items.find((i) => i.sessionId === 'sess-archived-idle')
    const runItem = catalog.items.find((i) => i.sessionId === 'sess-running')
    assert.ok(idleItem !== undefined)
    assert.equal(idleItem.active, true)
    assert.equal(idleItem.memoryResident, true)
    assert.equal(idleItem.memoryResidentOnly, true)
    assert.equal(idleItem.canEvictMemory, true)

    assert.ok(runItem !== undefined)
    assert.equal(runItem.active, true)
    assert.equal(runItem.memoryResident, true)
    assert.equal(runItem.memoryResidentOnly, false)
    assert.equal(runItem.canEvictMemory, false)

    // 2. Preview reports autoEvictCount for idle resident and skippedActiveCount only for running.
    const preview = await service.previewTrash('owner', {
      sessionIds: ['sess-archived-idle', 'sess-running'],
      includeExternal: false,
    })
    assert.equal(preview.autoEvictCount, 1)
    assert.equal(preview.skippedActiveCount, 1)

    // 3. Manual evictMemory releases idle session without deleting disk files, while skipping running.
    const manual = await service.evictMemory('owner', {
      sessionIds: ['sess-manual-evict', 'sess-running'],
    })
    assert.equal(manual.supported, true)
    assert.equal(manual.evictedCount, 1)
    assert.equal(manual.skippedRunningCount, 1)
    assert.equal(harness.liveSessions.has('sess-manual-evict'), false)
    assert.equal(harness.liveSessions.has('sess-running'), true)
    assert.ok(harness.addedSummaries.some((s) => s.sessionId === 'sess-manual-evict' && s.agentAvailable === false))

    // After manual release, catalog shows sess-manual-evict as completely inactive/cold.
    const catalogAfterManual = await service.list('owner', {})
    const manualItem = catalogAfterManual.items.find((i) => i.sessionId === 'sess-manual-evict')
    assert.equal(manualItem?.active, false)
    assert.equal(manualItem?.memoryResident, false)
    assert.equal(manualItem?.canEvictMemory, false)

    // 4. Trash auto-evicts idle root + idle subagent and moves to Trash without needing Host restart,
    //    while still skipping truly running session.
    const trashed = await service.trash('owner', {
      sessionIds: ['sess-archived-idle', 'sess-running'],
      includeExternal: false,
    })
    assert.equal(trashed.trashedCount, 1)
    assert.equal(trashed.skippedActiveCount, 1)
    assert.equal(trashed.results.find((r) => r.sessionId === 'sess-archived-idle')?.status, 'trashed')
    assert.equal(trashed.results.find((r) => r.sessionId === 'sess-running')?.status, 'skipped-active')
    assert.equal(harness.liveSessions.has('sess-archived-idle'), false)
    assert.equal(harness.liveSessions.has('sess-archived-sub'), false)
    assert.equal(await exists(idleLogPath), false)
  } finally {
    service.dispose()
    await harness.cleanup()
  }
})

test('ArchivedSessionAutoEvictor evicts archived idle sessions, cancels on unarchive, and retries once when stopping', async () => {
  const harness = await createEvictionHarness()
  const evictor = new ArchivedSessionAutoEvictor({
    dshContext: harness.dshContext,
    settleDelayMs: 30,
    retryDelayMs: 60,
  })

  try {
    await harness.createResidentSession({ id: 'sess-auto-1', status: 'idle', archived: false })
    await harness.createResidentSession({ id: 'sess-unarchive-1', status: 'idle', archived: false })
    await harness.createResidentSession({ id: 'sess-stopping-1', status: 'running', archived: false })

    const wsReg = (harness.dshContext as { get(k: string): unknown }).get('workspaceRegistry') as {
      archiveSession(id: string): Promise<void>
      unarchiveSession(id: string): Promise<void>
    }

    const waitUntil = async (predicate: () => boolean, timeoutMs = 1000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (!predicate() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
    }

    // Archive idle session -> auto-evicted after settle delay.
    await wsReg.archiveSession('sess-auto-1')
    await waitUntil(() => !harness.liveSessions.has('sess-auto-1'))
    assert.equal(harness.liveSessions.has('sess-auto-1'), false)
    assert.ok(harness.addedSummaries.some((s) => s.sessionId === 'sess-auto-1' && s.agentAvailable === false))

    // Archive then immediately unarchive -> timer cancelled, stays resident.
    await wsReg.archiveSession('sess-unarchive-1')
    await wsReg.unarchiveSession('sess-unarchive-1')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(harness.liveSessions.has('sess-unarchive-1'), true)

    // Archive while running -> first check sees running, transitions to idle before retry -> evicted on retry.
    await wsReg.archiveSession('sess-stopping-1')
    await new Promise((r) => setTimeout(r, 45))
    assert.equal(harness.liveSessions.has('sess-stopping-1'), true)
    harness.liveAgents.get('sess-stopping-1')!.status = 'idle'
    await waitUntil(() => !harness.liveSessions.has('sess-stopping-1'))
    assert.equal(harness.liveSessions.has('sess-stopping-1'), false)
  } finally {
    evictor.dispose()
    await harness.cleanup()
  }
})

test('createSessionCleanupFeature exposes sessionCleanup/evictMemory RPC with local-owner guard', async () => {
  const harness = await createEvictionHarness()
  const ownerPeer = { id: 'owner-peer', principal: { kind: 'owner' } }
  const origGet = (harness.dshContext as { get(k: string): unknown }).get.bind(harness.dshContext)
  ;(harness.dshContext as { get: (k: string) => unknown }).get = (key: string) => (
    key === 'connection' ? { browserPeer: ownerPeer } : origGet(key)
  )

  const rpc = new CodingNsRpcTable()
  const disposables: Array<() => void> = []
  const feature = createSessionCleanupFeature({ stateDirectory: harness.stateDir })
  await feature.start({
    services: {
      rpc,
      dshContext: harness.dshContext,
    } as unknown as CodingNsHostServices,
    resources: {
      add(fn: () => void) { disposables.push(fn) },
    } as never,
  } as never)

  try {
    await harness.createResidentSession({ id: 'sess-rpc-idle', status: 'idle', archived: true })
    const route = rpc.resolve('sessionCleanup/evictMemory')
    assert.ok(route !== null)

    await assert.rejects(
      () => route.handler(route.action, { archivedOnly: true }, { peer: { principal: { kind: 'guest' } }, localRequest: true }),
      /Only the authenticated Host owner/u,
    )
    await assert.rejects(
      () => route.handler(route.action, { archivedOnly: true }, { peer: ownerPeer, localRequest: false }),
      /trusted local request/u,
    )

    const result = await route.handler(
      route.action,
      { archivedOnly: true },
      { peer: ownerPeer, localRequest: true },
    ) as { supported: boolean; evictedCount: number }
    assert.equal(result.supported, true)
    assert.equal(result.evictedCount, 1)
    assert.equal(harness.liveSessions.has('sess-rpc-idle'), false)
  } finally {
    for (const dispose of disposables.reverse()) dispose()
    await harness.cleanup()
  }
})
