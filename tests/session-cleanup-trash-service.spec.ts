import assert from 'node:assert/strict'
import { createHash, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'
import {
  spillSessionDirName,
  type DshSessionHeaderLike,
  type DshSessionPersistenceSnapshotLike,
} from '../src/dsh-capabilities/host/session-deletion-adapter.js'
import { FeatureRegistry } from '../src/features/registry.js'
import { readCliSessionRecordsFromFile, resolveCliSessionsFilePath, upsertCliSessionRecordToFile } from '../src/host/cli-adapters/session-store.js'
import { createSessionCleanupFeature } from '../src/host/features/session-cleanup.js'
import type { CodingNsHostServices } from '../src/host/features/types.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { registerCodingNsRpc } from '../src/host/rpc.js'
import { Readable } from 'node:stream'
import { SessionCleanupService } from '../src/host/session-cleanup/service.js'
import { deriveExpectedProjectSegment, encodeJsonlSegment } from '../src/host/session-deletion/target-locator.js'

function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

interface FakeHarness {
  readonly root: string
  readonly stateDir: string
  readonly persistenceRoot: string
  readonly attachmentRoot: string
  readonly spillRoot: string
  readonly claudeDir: string
  readonly bus: EventEmitter
  readonly dshContext: Record<string, unknown>
  readonly projCache: Map<string, unknown>
  readonly removedEvents: string[]
  readonly liveSessions: Map<string, unknown>
  readonly workspaces: Array<{
    readonly id: string
    readonly title: string
    readonly path: string
    readonly sessionIds: string[]
    detachSession(id: string): Promise<void>
    attachSession(id: string): Promise<void>
  }>
  readonly archivedIds: string[]
  readonly pinnedIds: string[]
  createJsonlSession(input: {
    readonly id: string
    readonly cwd?: string
    readonly title?: string
    readonly createdAt?: number
    readonly parentSession?: string
    readonly origin?: 'subagent'
    readonly delegationDepth?: number
    readonly attachmentIds?: readonly string[]
  }): Promise<string>
  writeAttachmentImage(sha256: string, content: string): Promise<string>
}

async function createFakeHarness(): Promise<FakeHarness> {
  const root = await mkdtemp(join(tmpdir(), 'codingns-cleanup-svc-'))
  const stateDir = join(root, 'state')
  const persistenceRoot = join(root, 'dsh-home', 'sessions')
  const attachmentRoot = join(root, 'dsh-home', 'attachments', 'v1')
  const spillRoot = join(root, 'dsh-home', 'spill')
  const claudeDir = join(root, 'home', '.claude')
  await mkdir(stateDir, { recursive: true })
  await mkdir(persistenceRoot, { recursive: true })
  await mkdir(attachmentRoot, { recursive: true })
  await mkdir(spillRoot, { recursive: true })

  const bus = new EventEmitter()
  const headers = new Map<string, { readonly header: DshSessionHeaderLike; readonly logPath: string }>()
  const titles = new Map<string, string>()
  const projCache = new Map<string, unknown>()
  const liveSessions = new Map<string, unknown>()
  const removedEvents: string[] = []
  const archivedIds: string[] = []
  const pinnedIds: string[] = []

  const makeWorkspace = (id: string, title: string, wsPath: string) => {
    const sessionIds: string[] = []
    return {
      id,
      title,
      path: wsPath,
      sessionIds,
      async detachSession(sid: string) {
        const idx = sessionIds.indexOf(sid)
        if (idx >= 0) sessionIds.splice(idx, 1)
      },
      async attachSession(sid: string) {
        if (!sessionIds.includes(sid)) sessionIds.push(sid)
      },
    }
  }
  const workspaces = [
    makeWorkspace('ws-alpha', 'Alpha Project', '/work/alpha'),
    makeWorkspace('ws-beta', 'Beta Project', '/work/beta'),
  ]

  const snapshotOf = async (id: string): Promise<DshSessionPersistenceSnapshotLike | undefined> => {
    const entry = headers.get(id)
    if (entry === undefined) return undefined
    if (!await exists(entry.logPath)) return undefined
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
    async stat(id: string) {
      return snapshotOf(id)
    },
    async list() {
      const out: DshSessionPersistenceSnapshotLike[] = []
      for (const id of headers.keys()) {
        const snap = await snapshotOf(id)
        if (snap !== undefined) out.push(snap)
      }
      return out
    },
    async open() {
      return { async close() {} }
    },
    async create() {
      return { async close() {} }
    },
    async acquireWriteLease() {
      return { async release() {} }
    },
  }

  const workspaceRegistry = {
    get archivedSessionIds() { return archivedIds },
    get pinnedSessionIds() { return pinnedIds },
    defaultWorkspaceId: 'ws-alpha',
    list: () => workspaces,
    async archiveSession(sid: string) {
      if (!archivedIds.includes(sid)) archivedIds.push(sid)
      bus.emit('workspace/session-archived', { sessionId: sid })
    },
    async unarchiveSession(sid: string) {
      const idx = archivedIds.indexOf(sid)
      if (idx >= 0) {
        archivedIds.splice(idx, 1)
        bus.emit('workspace/session-unarchiving', { sessionId: sid })
      }
    },
    async pinSession(sid: string) {
      if (!pinnedIds.includes(sid)) pinnedIds.push(sid)
    },
    async unpinSession(sid: string) {
      const idx = pinnedIds.indexOf(sid)
      if (idx >= 0) pinnedIds.splice(idx, 1)
    },
  }

  const storageDomain = {
    get(name: string) {
      if (name !== 'session_projcache') return undefined
      return {
        table(tableName: string) {
          if (tableName !== 'sessions') return undefined
          return {
            has: (k: string) => projCache.has(k),
            get: (k: string) => projCache.get(k),
            async delete(k: string) { return projCache.delete(k) },
          }
        },
      }
    },
  }

  const dshContext: Record<string, unknown> = {
    on(event: string, listener: (payload: unknown) => void) {
      bus.on(event, listener)
      return () => { bus.off(event, listener) }
    },
    sessionPersistence: persistence,
    workspaceRegistry,
    storageDomain,
    spillStore: { root: spillRoot },
    attachments: { root: attachmentRoot },
    sessions: {
      get: (id: string) => liveSessions.get(id),
      list: () => [...liveSessions.values()],
    },
    agents: { get: () => undefined, list: () => [] },
    sessionTitle: { get: (id: string) => titles.get(id) },
    sessionQuery: {
      async searchEvents(req: { sessionId: string }) {
        if (await snapshotOf(req.sessionId) === undefined) {
          throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        }
        return { items: [] }
      },
      async searchSessions(req: { sessionFilters?: readonly { values: readonly string[] }[] }) {
        const ids = req.sessionFilters?.[0]?.values ?? []
        const hits: unknown[] = []
        for (const id of ids) {
          if (await snapshotOf(id) !== undefined) hits.push({ id })
        }
        return { items: hits }
      },
    },
  }

  return {
    root,
    stateDir,
    persistenceRoot,
    attachmentRoot,
    spillRoot,
    claudeDir,
    bus,
    dshContext,
    projCache,
    removedEvents,
    liveSessions,
    workspaces,
    archivedIds,
    pinnedIds,
    async createJsonlSession(input) {
      const header: DshSessionHeaderLike = {
        version: 4,
        id: input.id,
        createdAt: input.createdAt ?? 1_700_000_000_000,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.parentSession === undefined ? {} : { parentSession: input.parentSession }),
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        ...(input.delegationDepth === undefined ? {} : { delegationDepth: input.delegationDepth }),
        isSeeded: false,
      }
      const projSeg = deriveExpectedProjectSegment(header.cwd)
      const sessSeg = encodeJsonlSegment(header.id)
      const sessionDir = join(persistenceRoot, projSeg, sessSeg)
      const logPath = join(sessionDir, 'session.jsonl')
      await mkdir(sessionDir, { recursive: true })
      const lines: string[] = [JSON.stringify({ type: 'session', ...header })]
      for (const attId of input.attachmentIds ?? []) {
        lines.push(JSON.stringify({
          type: 'user/message',
          data: {
            source: { kind: 'user' },
            content: [{ type: 'image', attachment: { attachmentId: attId, bytes: 256, name: 'pic.png' } }],
          },
        }))
      }
      await writeFile(logPath, `${lines.join('\n')}\n`, 'utf8')
      headers.set(header.id, { header, logPath })
      if (input.title !== undefined) titles.set(header.id, input.title)
      projCache.set(header.id, { title: input.title ?? header.id })
      return sessionDir
    },
    async writeAttachmentImage(sha256: string, content: string) {
      const objPath = join(attachmentRoot, 'objects', sha256.slice(0, 2), sha256)
      await mkdir(join(objPath, '..'), { recursive: true })
      await writeFile(objPath, content, 'utf8')
      return objPath
    },
  }
}

test('SessionCleanupService filters sessions, trashes with cascade + external + derived cleanup, restores cleanly, and GCs only orphaned attachments on purge', async () => {
  const h = await createFakeHarness()
  try {
    let clock = 1_700_100_000_000
    const sharedSha = sha256Of('shared-pic')
    const orphanSha = sha256Of('orphan-pic')
    const sharedObjPath = await h.writeAttachmentImage(sharedSha, 'shared-image-bytes')
    const orphanObjPath = await h.writeAttachmentImage(orphanSha, 'orphan-image-bytes')

    const s1Dir = await h.createJsonlSession({
      id: 'sess-claude',
      cwd: '/work/alpha',
      title: 'Refactor Auth',
      createdAt: 1_700_000_000_000,
      attachmentIds: [`sha256:${sharedSha}`, `sha256:${orphanSha}`],
    })
    const s1SubDir = await h.createJsonlSession({
      id: 'sess-claude-sub',
      cwd: '/work/alpha',
      parentSession: 'sess-claude',
      origin: 'subagent',
      delegationDepth: 1,
    })
    const s2Dir = await h.createJsonlSession({
      id: 'sess-opencode',
      cwd: '/work/beta',
      title: 'Fix CSS',
      createdAt: 1_700_050_000_000,
    })
    await h.createJsonlSession({
      id: 'sess-surviving',
      cwd: '/work/alpha',
      title: 'Surviving Active',
      createdAt: 1_700_080_000_000,
      attachmentIds: [`sha256:${sharedSha}`],
    })

    // Spill dir for sess-claude.
    const spillDir = join(h.spillRoot, spillSessionDirName('sess-claude'))
    await mkdir(spillDir, { recursive: true })
    await writeFile(join(spillDir, 'out.txt'), 'spill', 'utf8')

    // External Claude Code native transcript (aged > 60s).
    const claudeTranscript = join(h.claudeDir, 'projects', '-work-alpha', 'ext-claude-1.jsonl')
    await mkdir(join(claudeTranscript, '..'), { recursive: true })
    await writeFile(claudeTranscript, '{"type":"user"}\n', 'utf8')
    const oldTime = new Date(clock - 120_000)
    await utimes(claudeTranscript, oldTime, oldTime)

    // External cli-sessions.json records.
    const cliFile = resolveCliSessionsFilePath(h.stateDir)
    await upsertCliSessionRecordToFile(cliFile, {
      dshSessionId: 'sess-claude',
      adapterId: 'claude-code',
      providerSessionId: 'ext-claude-1',
      rawStoreRef: claudeTranscript,
      title: 'Refactor Auth',
      status: 'idle',
      createdAt: new Date(1_700_000_000_000).toISOString(),
      updatedAt: new Date(1_700_000_000_000).toISOString(),
    })
    await upsertCliSessionRecordToFile(cliFile, {
      dshSessionId: 'sess-opencode',
      adapterId: 'opencode',
      providerSessionId: 'oc-99',
      title: 'Fix CSS',
      status: 'idle',
      createdAt: new Date(1_700_050_000_000).toISOString(),
      updatedAt: new Date(1_700_050_000_000).toISOString(),
    })

    await h.workspaces[0]!.attachSession('sess-claude')
    await h.workspaces[0]!.attachSession('sess-surviving')
    await h.workspaces[1]!.attachSession('sess-opencode')

    const openCodeDeleted: string[] = []
    const service = new SessionCleanupService({
      dshContext: h.dshContext,
      stateDirectory: h.stateDir,
      now: () => clock,
      emitNativeRemoved: (sid) => h.removedEvents.push(sid),
      externalEnv: {
        homeDir: join(h.root, 'home'),
        claudeConfigDir: h.claudeDir,
        runOpenCodeDelete: async (id) => { openCodeDeleted.push(id) },
      },
    })
    service.initialize()

    // Archive sess-claude AFTER service init so ArchiveTimestampTracker records exact timestamp.
    await (h.dshContext.workspaceRegistry as { archiveSession(id: string): Promise<void> }).archiveSession('sess-claude')
    // Mark sess-surviving as live/active.
    h.liveSessions.set('sess-surviving', { id: 'sess-surviving' })

    // 1. Verify catalog listing & filters.
    const allList = await service.list('owner-1', {})
    assert.equal(allList.backendSupported, true)
    assert.equal(allList.items.length, 3) // subagent folded into sess-claude!
    const claudeItem = allList.items.find((i) => i.sessionId === 'sess-claude')!
    assert.equal(claudeItem.subagentCount, 1)
    assert.equal(claudeItem.archived, true)
    assert.equal(claudeItem.archivedAt, clock)
    assert.equal(claudeItem.archivedAtSource, 'recorded')
    assert.equal(claudeItem.externalSupport, 'trash')

    const archivedOnly = await service.list('owner-1', { archiveFilter: 'archived', workspaceId: 'ws-alpha' })
    assert.deepEqual(archivedOnly.items.map((i) => i.sessionId), ['sess-claude'])

    const byAdapter = await service.list('owner-1', { adapterId: 'opencode' })
    assert.deepEqual(byAdapter.items.map((i) => i.sessionId), ['sess-opencode'])

    // 2. Preview trash.
    const preview = await service.previewTrash('owner-1', {
      sessionIds: ['sess-claude', 'sess-opencode', 'sess-surviving'],
      includeExternal: true,
    })
    assert.equal(preview.totalSessions, 3)
    assert.equal(preview.totalSubagents, 1)
    assert.equal(preview.attachmentCount, 2)
    assert.equal(preview.skippedActiveCount, 1)

    // 3. Move to trash (sess-surviving skipped as active).
    const trashRes = await service.trash('owner-1', {
      sessionIds: ['sess-claude', 'sess-opencode', 'sess-surviving'],
      includeExternal: true,
    })
    assert.equal(trashRes.trashedCount, 2)
    assert.equal(trashRes.skippedActiveCount, 1)
    assert.equal(trashRes.failedCount, 0)
    const activeRes = trashRes.results.find((r) => r.sessionId === 'sess-surviving')!
    assert.equal(activeRes.status, 'skipped-active')
    assert.equal(activeRes.canQueueRestartDeletion, true)

    // Verify DSH dirs, Claude native file, spill, projCache, workspace membership, and cli-sessions are removed.
    assert.equal(await exists(s1Dir), false)
    assert.equal(await exists(s1SubDir), false)
    assert.equal(await exists(s2Dir), false)
    assert.equal(await exists(claudeTranscript), false)
    assert.equal(await exists(spillDir), false)
    assert.equal(h.projCache.has('sess-claude'), false)
    assert.equal(h.workspaces[0]!.sessionIds.includes('sess-claude'), false)
    assert.equal(h.archivedIds.includes('sess-claude'), false)
    assert.equal((await readCliSessionRecordsFromFile(cliFile)).some((r) => r.dshSessionId === 'sess-claude'), false)
    // Attachments & OpenCode CLI MUST NOT be deleted yet while in Trash!
    assert.equal(await exists(orphanObjPath), true)
    assert.equal(await exists(sharedObjPath), true)
    assert.deepEqual(openCodeDeleted, [])

    // 4. Restore sess-claude cleanly.
    const claudeTrashId = trashRes.results.find((r) => r.sessionId === 'sess-claude')!.trashId!
    const restoreRes = await service.restore('owner-1', { trashIds: [claudeTrashId] })
    assert.equal(restoreRes.restoredCount, 1)
    assert.equal(await exists(s1Dir), true)
    assert.equal(await exists(s1SubDir), true)
    assert.equal(await exists(claudeTranscript), true)
    assert.equal(h.workspaces[0]!.sessionIds.includes('sess-claude'), true)
    assert.equal(h.archivedIds.includes('sess-claude'), true)
    assert.equal(service.archiveTimestamps.get('sess-claude'), clock)
    assert.equal((await readCliSessionRecordsFromFile(cliFile)).some((r) => r.dshSessionId === 'sess-claude'), true)

    // 5. Re-trash sess-claude and Empty Trash -> deletes orphan attachment + calls OpenCode CLI, preserves shared attachment!
    clock += 5_000
    const reTrash = await service.trash('owner-1', { sessionIds: ['sess-claude'], includeExternal: true })
    assert.equal(reTrash.trashedCount, 1)

    const purgeRes = await service.purge('owner-1', { emptyAll: true })
    assert.equal(purgeRes.purgedCount, 2)
    assert.equal(purgeRes.failedCount, 0)
    assert.deepEqual(openCodeDeleted, ['oc-99'])
    assert.equal(purgeRes.attachmentGc.aborted, false)
    assert.equal(purgeRes.attachmentGc.removedObjects, 1)
    assert.equal(purgeRes.attachmentGc.skippedShared, 1)
    assert.equal(await exists(orphanObjPath), false)
    assert.equal(await exists(sharedObjPath), true)

    service.dispose()
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('createSessionCleanupFeature enforces local owner RPC authorization', async () => {
  const h = await createFakeHarness()
  try {
    const ownerPeer = { principal: { kind: 'owner', id: 'owner-main' } }
    const guestPeer = { principal: { kind: 'guest', id: 'guest-1' } }
    h.dshContext.connection = { browserPeer: ownerPeer }

    const profile = createDshCapabilityRegistry('0.3.0-rc.4', 'host', h.dshContext).getProfile(h.dshContext)
    const rpc = new CodingNsRpcTable()
    const registry = new FeatureRegistry<CodingNsHostServices>(
      { rpc, dshContext: h.dshContext as never, dshVersion: '0.3.0-rc.4' },
      profile,
    )
    registry.registerMany([createSessionCleanupFeature({ stateDirectory: h.stateDir })])
    await registry.reconcile(['sessionCleanup'])

    const resolved = rpc.resolve('sessionCleanup/list')
    assert.ok(resolved)

    // Non-owner peer rejected.
    await assert.rejects(
      () => resolved.handler(resolved.action, {}, { peer: guestPeer, localRequest: true }),
      /SESSION_CLEANUP_FORBIDDEN|Host owner/u,
    )
    // Non-local request rejected.
    await assert.rejects(
      () => resolved.handler(resolved.action, {}, { peer: ownerPeer, localRequest: false }),
      /SESSION_CLEANUP_LOCAL_OWNER_REQUIRED|trusted local request/u,
    )
    // Local owner succeeds.
    const listed = await resolved.handler(resolved.action, {}, { peer: ownerPeer, localRequest: true }) as { backendSupported: boolean }
    assert.equal(listed.backendSupported, true)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('sessionCleanup channel RPC accepts DSH Desktop origin-stripped loopback forwards and enforces Desktop profile, port, auth, and relay boundaries', async () => {
  const h = await createFakeHarness()
  const disposers: Array<() => unknown> = []
  try {
    const ownerPeer = { principal: { kind: 'owner', id: 'desktop-owner' } }
    const desktopSecret = 'V1StGXR8_Z5jdHi6B-myT_1234567890abcdefghijk'
    const expectedSecretBuf = Buffer.from(desktopSecret, 'ascii')
    const desktopCookie = `dsh-desktop-session=${desktopSecret}`
    const forgedDesktopCookie = 'dsh-desktop-session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    const webCookie = 'dsh-auth-test=session-cookie'
    const bearerHeader = 'Bearer valid-owner-token'
    const connection = {
      browserPeer: ownerPeer,
      admit: ({ headers }: { headers: Record<string, string | undefined> }) => {
        if (headers.authorization === bearerHeader) return { peer: ownerPeer }
        if (headers.cookie === webCookie) return { peer: ownerPeer }
        if (typeof headers.cookie === 'string') {
          let desktopValue: string | undefined
          for (const part of headers.cookie.split(';')) {
            const equals = part.indexOf('=')
            if (equals < 0 || part.slice(0, equals).trim() !== 'dsh-desktop-session') continue
            if (desktopValue !== undefined) return { rejection: 401 }
            desktopValue = part.slice(equals + 1).trim()
          }
          if (desktopValue !== undefined && /^[A-Za-z0-9_-]{43}$/u.test(desktopValue)) {
            const actual = Buffer.from(desktopValue, 'ascii')
            if (actual.length === expectedSecretBuf.length && timingSafeEqual(actual, expectedSecretBuf)) {
              return { peer: ownerPeer }
            }
          }
        }
        return { rejection: 401 }
      },
      fetch: { register: () => () => undefined },
    }
    h.dshContext.connection = connection

    const profile = createDshCapabilityRegistry('0.3.0-rc.4', 'host', h.dshContext).getProfile(h.dshContext)
    const rpc = new CodingNsRpcTable()
    const registry = new FeatureRegistry<CodingNsHostServices>(
      { rpc, dshContext: h.dshContext as never, dshVersion: '0.3.0-rc.4' },
      profile,
    )
    registry.registerMany([createSessionCleanupFeature({ stateDirectory: h.stateDir })])
    await registry.reconcile(['sessionCleanup'])

    const mountChannel = (profileName: string, listenPort = 43210) => {
      let channelHandler: ((req: unknown, res: unknown) => Promise<void> | void) | undefined
      const fakeCtx = {
        connection,
        get: (name: string) => (name === 'profileContext' ? { name: profileName } : undefined),
        webServer: {
          port: listenPort,
          protocol: 'http:',
          register: (route: { path: string; handler: (req: unknown, res: unknown) => Promise<void> | void }) => {
            if (route.path === '/codingns') channelHandler = route.handler
            return () => undefined
          },
        },
        effect: (factory: () => unknown) => {
          const dispose = factory()
          if (typeof dispose === 'function') disposers.push(dispose as () => unknown)
        },
      }
      registerCodingNsRpc(fakeCtx as never, rpc)
      assert.ok(channelHandler, 'channel handler registered')
      return async (headers: Record<string, string | undefined>) => {
        const payload = JSON.stringify({
          type: 'client-request',
          rpcId: 'rpc-1',
          method: 'sessionCleanup/list',
          payload: {},
        })
        const req = Readable.from([Buffer.from(payload, 'utf8')]) as Readable & {
          method: string
          url: string
          headers: Record<string, string | undefined>
          socket: { remoteAddress: string; localPort: number }
          complete: boolean
        }
        req.method = 'POST'
        req.url = '/codingns/sessionCleanup/list'
        req.headers = { 'content-type': 'application/json', ...headers }
        req.socket = { remoteAddress: '127.0.0.1', localPort: listenPort }
        req.complete = true
        let rawBody = ''
        const res = Object.assign(new EventEmitter(), {
          writableFinished: false,
          statusCode: 200,
          setHeader() { /* noop */ },
          end(chunk?: string) {
            if (chunk !== undefined) rawBody += chunk
            res.writableFinished = true
          },
        })
        await channelHandler!(req, res)
        return { statusCode: res.statusCode, body: rawBody }
      }
    }

    const invokeDesktop = mountChannel('desktop', 43210)
    const invokeWeb = mountChannel('web', 43210)

    // DSH Desktop forwardWebRequest strips Origin & Sec-Fetch-Site and attaches exclusive dsh-desktop-session cookie.
    const desktopRes = await invokeDesktop({ host: '127.0.0.1:43210', cookie: desktopCookie })
    assert.equal(desktopRes.statusCode, 200)
    const desktopJson = JSON.parse(desktopRes.body) as { result: { ok: boolean; value?: { backendSupported: boolean } } }
    assert.equal(desktopJson.result.ok, true)
    assert.equal(desktopJson.result.value?.backendSupported, true)

    // Forged dsh-desktop-session fails Connection.admit with 401 before reaching handler.
    const forgedRes = await invokeDesktop({ host: '127.0.0.1:43210', cookie: forgedDesktopCookie })
    assert.equal(forgedRes.statusCode, 401)

    // Mismatched Host port or implicit default port is rejected even on Desktop profile.
    const wrongPortRes = await invokeDesktop({ host: '127.0.0.1:9999', cookie: desktopCookie })
    assert.equal(wrongPortRes.statusCode, 200)
    assert.equal((JSON.parse(wrongPortRes.body) as { result: { error?: { code: string } } }).result.error?.code, 'SESSION_CLEANUP_LOCAL_OWNER_REQUIRED')

    const defaultPortRes = await invokeDesktop({ host: '127.0.0.1', cookie: desktopCookie })
    assert.equal(defaultPortRes.statusCode, 200)
    assert.equal((JSON.parse(defaultPortRes.body) as { result: { error?: { code: string } } }).result.error?.code, 'SESSION_CLEANUP_LOCAL_OWNER_REQUIRED')

    // Bearer auth cannot piggyback a forged dsh-desktop-session cookie to bypass originless check.
    const bearerPiggybackRes = await invokeDesktop({
      host: '127.0.0.1:43210',
      authorization: bearerHeader,
      cookie: forgedDesktopCookie,
    })
    assert.equal(bearerPiggybackRes.statusCode, 200)
    assert.equal((JSON.parse(bearerPiggybackRes.body) as { result: { error?: { code: string } } }).result.error?.code, 'SESSION_CLEANUP_LOCAL_OWNER_REQUIRED')

    // Non-Desktop (web) Host never permits originless desktop-cookie fallback.
    const nonDesktopRes = await invokeWeb({ host: '127.0.0.1:43210', cookie: desktopCookie })
    assert.equal(nonDesktopRes.statusCode, 200)
    assert.equal((JSON.parse(nonDesktopRes.body) as { result: { error?: { code: string } } }).result.error?.code, 'SESSION_CLEANUP_LOCAL_OWNER_REQUIRED')

    // Originless request with ordinary Web cookie must still be rejected as non-local.
    const webOriginlessRes = await invokeDesktop({ host: '127.0.0.1:43210', cookie: webCookie })
    assert.equal(webOriginlessRes.statusCode, 200)
    const webOriginlessJson = JSON.parse(webOriginlessRes.body) as { result: { ok: boolean; error?: { code: string } } }
    assert.equal(webOriginlessJson.result.ok, false)
    assert.equal(webOriginlessJson.result.error?.code, 'SESSION_CLEANUP_LOCAL_OWNER_REQUIRED')

    // Relayed request must be rejected even if headers resemble local origin.
    const relayedRes = await invokeDesktop({
      host: '127.0.0.1:43210',
      origin: 'http://127.0.0.1:43210',
      cookie: webCookie,
      'x-codingns-relayed': '1',
    })
    assert.equal(relayedRes.statusCode, 200)
    const relayedJson = JSON.parse(relayedRes.body) as { result: { ok: boolean; error?: { code: string } } }
    assert.equal(relayedJson.result.ok, false)
    assert.equal(relayedJson.result.error?.code, 'SESSION_CLEANUP_LOCAL_OWNER_REQUIRED')
  } finally {
    for (const dispose of disposers.reverse()) await dispose()
    await rm(h.root, { recursive: true, force: true })
  }
})

test('SessionCleanupService resolves live sessionTitle via Session handle and falls back to acceptLowerFormatVersion projection cache', async () => {
  const h = await createFakeHarness()
  try {
    await h.createJsonlSession({ id: 'session-live', cwd: '/work/alpha' })
    await h.createJsonlSession({ id: 'session-legacy', cwd: '/work/alpha' })
    await h.createJsonlSession({ id: 'session-blank', cwd: '/work/alpha' })
    h.workspaces[0]!.sessionIds.push('session-live', 'session-legacy', 'session-blank')

    const liveSessionObj = { id: 'session-live' }
    h.liveSessions.set('session-live', liveSessionObj)

    // Mirror real DSH SessionTitleService.get(session): rejects string IDs and returns a TitleSnapshot object.
    h.dshContext.sessionTitle = {
      get(session: unknown) {
        if (session !== liveSessionObj) throw new Error('expected live Session handle')
        return { eventSeq: 5, title: '  实时重命名标题  ', messageSeqs: [1], source: { kind: 'user' } }
      },
    }
    // Mirror real DSH sessionProjections.getProjectionsFromCache:
    // - session-live has a stale/null cache entry (live title must win)
    // - session-legacy only resolves when acceptLowerFormatVersion is true
    // - session-blank has null title and should fall back to sessionId
    h.dshContext.sessionProjections = {
      getProjectionsFromCache(
        header: { readonly id: string },
        keys?: readonly string[],
        options?: { readonly acceptLowerFormatVersion?: boolean },
      ) {
        if (!keys?.includes('title')) return undefined
        if (header.id === 'session-live') return { values: { title: '过期缓存标题' } }
        if (header.id === 'session-legacy') {
          return options?.acceptLowerFormatVersion ? { values: { title: '旧版历史标题' } } : undefined
        }
        return { values: { title: null } }
      },
    }

    const service = new SessionCleanupService({
      dshContext: h.dshContext,
      stateDirectory: h.stateDir,
    })
    service.initialize()
    try {
      const listed = await service.list('local-owner')
      const byId = new Map(listed.items.map((item) => [item.sessionId, item]))
      assert.equal(byId.get('session-live')?.title, '实时重命名标题')
      assert.equal(byId.get('session-legacy')?.title, '旧版历史标题')
      assert.equal(byId.get('session-blank')?.title, 'session-blank')
    } finally {
      service.dispose()
    }
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})
