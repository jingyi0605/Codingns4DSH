import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { createCodingNsRpcHandler, createCodingNsSettingsRpcHandler } from '../data/build/dist/host/rpc.js'
import { createCloudComputerFeature } from '../data/build/dist/host/features/cloud-computer.js'
import { CloudComputerLocalDockerManager } from '../data/build/dist/host/modules/cloud-computer/local-docker.js'
import type { CloudComputerService } from '../data/build/dist/host/modules/cloud-computer/service.js'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_PROTOCOL_VERSION,
  CLOUD_COMPUTER_RPC_ENDPOINTS,
} from '../data/build/dist/shared/contracts/cloud-computer.js'

interface MockDaemonState {
  pairingCode: string
  issuedToken: string
  protocolVersion: number
  daemonVersion: string
  buildSha: string | null
  lock: {
    mode: 'idle' | 'agent' | 'user'
    holderId: string | null
    holderLabel: string | null
    revision: number
    acquiredAt: string | null
    lastActivityAt: string | null
    expiresAt: string | null
  }
  releasedCalls: Array<{ sessionId: string; actorId: string }>
}

async function startMockDaemon(initial: Partial<MockDaemonState> = {}) {
  const state: MockDaemonState = {
    pairingCode: initial.pairingCode ?? 'pair-1234',
    issuedToken: initial.issuedToken ?? 'cc_tok_test_token',
    protocolVersion: initial.protocolVersion ?? CLOUD_COMPUTER_PROTOCOL_VERSION,
    daemonVersion: initial.daemonVersion ?? '0.1.0',
    buildSha: initial.buildSha ?? null,
    lock: initial.lock ?? {
      mode: 'idle',
      holderId: null,
      holderLabel: null,
      revision: 0,
      acquiredAt: null,
      lastActivityAt: null,
      expiresAt: null,
    },
    releasedCalls: [],
  }

  const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const text = Buffer.concat(chunks).toString('utf8').trim()
    return text ? (JSON.parse(text) as Record<string, unknown>) : {}
  }

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const method = (req.method ?? 'GET').toUpperCase()

    if (method === 'GET' && url.pathname === '/health/live') {
      sendJson(res, 200, {
        ok: true,
        version: state.daemonVersion,
        ...(state.buildSha !== null ? { buildSha: state.buildSha } : {}),
        protocolVersion: state.protocolVersion,
      })
      return
    }
    if (method === 'POST' && url.pathname === '/v1/pair') {
      const body = await readBody(req)
      if (body.pairingCode !== state.pairingCode) {
        sendJson(res, 401, {
          ok: false,
          error_code: CLOUD_COMPUTER_ERROR_CODES.PAIRING_FAILED,
          detail: 'Invalid pairing code',
          timestamp: new Date().toISOString(),
        })
        return
      }
      sendJson(res, 200, {
        ok: true,
        token: state.issuedToken,
        computerId: 'daemon-cc-1',
        protocolVersion: state.protocolVersion,
        capabilities: ['desktop', 'browser', 'terminal', 'snapshots'],
      })
      return
    }

    if (req.headers.authorization !== `Bearer ${state.issuedToken}`) {
      sendJson(res, 401, {
        ok: false,
        error_code: CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED,
        detail: 'Unauthorized',
        timestamp: new Date().toISOString(),
      })
      return
    }

    if (method === 'GET' && url.pathname === '/v1/status') {
      sendJson(res, 200, {
        ok: true,
        computerId: 'daemon-cc-1',
        version: state.daemonVersion,
        ...(state.buildSha !== null ? { buildSha: state.buildSha } : {}),
        protocolVersion: state.protocolVersion,
        activeSnapshotId: 'snap_1',
        screenWidth: 1280,
        screenHeight: 800,
        disk: { freeBytes: 10_000_000_000, totalBytes: 20_000_000_000 },
        sessions: [
          {
            id: 'default',
            name: 'Default',
            slot: 0,
            state: 'ready',
            width: 1280,
            height: 800,
            browserRunning: false,
            viewerCount: 0,
            lock: state.lock,
          },
        ],
        snapshotState: 'ready',
      })
      return
    }

    if (method === 'POST' && url.pathname === '/v1/restart') {
      const body = await readBody(req)
      const screenWidth = typeof body.screenWidth === 'number' ? body.screenWidth : 1280
      const screenHeight = typeof body.screenHeight === 'number' ? body.screenHeight : 800
      sendJson(res, 200, {
        ok: true,
        restarted: true,
        screenWidth,
        screenHeight,
        sessions: [
          {
            id: 'default',
            name: 'Default',
            slot: 0,
            state: 'ready',
            width: screenWidth,
            height: screenHeight,
            browserRunning: false,
            viewerCount: 0,
            lock: state.lock,
          },
        ],
      })
      return
    }

    if (method === 'GET' && url.pathname === '/v1/sessions') {
      sendJson(res, 200, {
        ok: true,
        sessions: [
          {
            id: 'default',
            name: 'Default',
            slot: 0,
            state: 'ready',
            width: 1280,
            height: 800,
            browserRunning: false,
            viewerCount: 0,
            lock: state.lock,
          },
        ],
      })
      return
    }

    const lockMatch = /^\/v1\/sessions\/([^/]+)\/lock$/.exec(url.pathname)
    if (lockMatch) {
      const sid = decodeURIComponent(lockMatch[1]!)
      const body = await readBody(req)
      if (method === 'POST') {
        const now = new Date().toISOString()
        state.lock = {
          mode: body.actorType === 'user' ? 'user' : 'agent',
          holderId: String(body.actorId ?? ''),
          holderLabel: String(body.actorLabel ?? ''),
          revision: state.lock.revision + 1,
          acquiredAt: now,
          lastActivityAt: now,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        }
        sendJson(res, 200, { ok: true, lock: state.lock })
        return
      }
      if (method === 'DELETE') {
        state.releasedCalls.push({ sessionId: sid, actorId: String(body.actorId ?? '') })
        if (state.lock.holderId === body.actorId) {
          state.lock = {
            mode: 'idle',
            holderId: null,
            holderLabel: null,
            revision: state.lock.revision + 1,
            acquiredAt: null,
            lastActivityAt: null,
            expiresAt: null,
          }
        }
        sendJson(res, 200, { ok: true, lock: state.lock })
        return
      }
    }

    if (method === 'GET' && url.pathname === '/v1/snapshots') {
      sendJson(res, 200, { ok: true, activeSnapshotId: null, snapshots: [] })
      return
    }

    sendJson(res, 404, {
      ok: false,
      error_code: CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
      detail: 'Not found',
      timestamp: new Date().toISOString(),
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    port: addr.port,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('settings whitelist allows modules.cloudComputer and all cloudComputer/* endpoints are reachable via RPC handler', async () => {
  let storedModules: Record<string, boolean> = {}
  const settingsHandler = createCodingNsSettingsRpcHandler({
    writable: true,
    describe: () => [{ ns: 'codingns', revision: 1, value: { modules: storedModules } }],
    get: () => ({ modules: storedModules }),
    mutate: async (_ns: string, ops: readonly { op: string; path: readonly string[]; value?: unknown }[]) => {
      for (const op of ops) {
        if (op.op === 'set' && op.path.join('.') === 'modules.cloudComputer') {
          storedModules = { ...storedModules, cloudComputer: op.value === true }
        }
      }
    },
  } as never)

  const updated = (await settingsHandler('set', {
    ops: [{ op: 'set', path: ['modules', 'cloudComputer'], value: true }],
  })) as { value: { modules: Record<string, boolean> } }
  assert.equal(updated.value.modules.cloudComputer, true)

  // Verify every endpoint in CLOUD_COMPUTER_RPC_ENDPOINTS is listed in rpc.ts CODINGNS_RPC_ENDPOINTS
  // by checking rpc.ts source or calling table.resolve when feature is enabled.
  const dir = await mkdtemp(join(tmpdir(), 'cc-feature-'))
  const rpc = new CodingNsRpcTable()
  const registry = new FeatureRegistry({ rpc, stateDirectory: dir } as never)
  const feature = createCloudComputerFeature({ stateDirectory: dir })
  assert.equal(feature.descriptor.name, 'cloudComputer')
  assert.equal(feature.descriptor.enabledByDefault, false)
  registry.register(feature)
  await registry.reconcile(['cloudComputer'])
  for (const endpoint of CLOUD_COMPUTER_RPC_ENDPOINTS) {
    assert.notEqual(rpc.resolve(endpoint), null, `Missing RPC registration for ${endpoint}`)
  }
  await registry.reconcile([])
  for (const endpoint of CLOUD_COMPUTER_RPC_ENDPOINTS) {
    assert.equal(rpc.resolve(endpoint), null, `RPC not unregistered for ${endpoint}`)
  }
})

test('createCloudComputerFeature enforces owner checks on writes, unlocks on turn end, and cleans up on disable', async () => {
  const daemon = await startMockDaemon()
  const dir = await mkdtemp(join(tmpdir(), 'cc-feature-live-'))

  const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const nativeSubscribers = new Set<(session: unknown, event: unknown) => void>()

  const connection = {
    browserPeer: { principal: { kind: 'owner' } },
  }
  const ownerPeer = { principal: { kind: 'owner' } }
  const sessionPeer = { principal: { kind: 'session' } }

  const rpc = new CodingNsRpcTable()
  let activeService: CloudComputerService | undefined

  const services = {
    rpc,
    dshContext: {
      connection,
      on(name: string, fn: (...args: unknown[]) => void) {
        let set = eventListeners.get(name)
        if (!set) {
          set = new Set()
          eventListeners.set(name, set)
        }
        set.add(fn)
        return () => set?.delete(fn)
      },
    },
    events: {
      on(name: string, fn: (...args: unknown[]) => void) {
        let set = eventListeners.get(name)
        if (!set) {
          set = new Set()
          eventListeners.set(name, set)
        }
        set.add(fn)
        return () => set?.delete(fn)
      },
    },
    nativeSessions: {
      subscribe(handlers: { onEvent?: (session: unknown, event: unknown) => void }) {
        if (handlers.onEvent) nativeSubscribers.add(handlers.onEvent)
        return () => {
          if (handlers.onEvent) nativeSubscribers.delete(handlers.onEvent)
        }
      },
    },
  }

  const registry = new FeatureRegistry(services as never)
  registry.register(
    createCloudComputerFeature({
      stateDirectory: dir,
      onServiceReady: (svc) => {
        activeService = svc
      },
    }),
  )

  try {
    await registry.reconcile(['cloudComputer'])
    assert.ok(activeService)
    const rpcHandler = createCodingNsRpcHandler(rpc, { connection })
    const sig = new AbortController().signal

    // Non-owner cannot pair
    const forbiddenPair = await rpcHandler(
      'cloudComputer/pair',
      { host: '127.0.0.1', port: daemon.port, pairingCode: 'pair-1234', displayName: 'Test Box' },
      sig,
      sessionPeer,
    )
    assert.equal(forbiddenPair.ok, false)
    if (!forbiddenPair.ok) {
      assert.equal(forbiddenPair.error.code, 'CODINGNS_RPC_FORBIDDEN')
    }

    // Wrong pairing code returns CLOUD_COMPUTER_PAIRING_FAILED and saves nothing
    const badPair = await rpcHandler(
      'cloudComputer/pair',
      { host: '127.0.0.1', port: daemon.port, pairingCode: 'wrong', displayName: 'Test Box' },
      sig,
      ownerPeer,
    )
    assert.equal(badPair.ok, false)
    if (!badPair.ok) {
      assert.equal(badPair.error.code, CLOUD_COMPUTER_ERROR_CODES.PAIRING_FAILED)
    }
    const emptyList = await rpcHandler('cloudComputer/list', {}, sig, sessionPeer)
    assert.equal(emptyList.ok, true)
    if (emptyList.ok) {
      assert.deepEqual(emptyList.value, [])
    }

    // Owner pairs successfully; token never returned in RPC result
    const paired = await rpcHandler(
      'cloudComputer/pair',
      { host: '127.0.0.1', port: daemon.port, pairingCode: 'pair-1234', displayName: 'Dev Box' },
      sig,
      ownerPeer,
    )
    assert.equal(paired.ok, true)
    assert.doesNotMatch(JSON.stringify(paired), /cc_tok_test_token|pair-1234/u)

    // Agent acquires lock bound to dshSessionId='dsh-1'
    const locked = await activeService.acquireLock({
      actorType: 'agent',
      actorId: 'agent:dsh-1',
      actorLabel: 'DSH',
      dshSessionId: 'dsh-1',
    })
    assert.equal(locked.lock.mode, 'agent')
    assert.equal(activeService.getSessionBinding('dsh-1')?.desktopSessionId, 'default')

    // Session binding RPC returns live snapshot for bound DSH session and null for unbound
    const boundRes = await rpcHandler('cloudComputer/session/binding', { dshSessionId: 'dsh-1' }, sig, sessionPeer)
    assert.equal(boundRes.ok, true)
    if (boundRes.ok) {
      const snap = boundRes.value as { computerName: string; desktopSessionId: string; isAgentActive: boolean } | null
      assert.ok(snap)
      assert.equal(snap.computerName, 'Dev Box')
      assert.equal(snap.desktopSessionId, 'default')
      assert.equal(snap.isAgentActive, true)
    }
    const unboundRes = await rpcHandler('cloudComputer/session/binding', { dshSessionId: 'unknown-session' }, sig, sessionPeer)
    assert.equal(unboundRes.ok, true)
    if (unboundRes.ok) assert.equal(unboundRes.value, null)

    // Native turn/end triggers Host unlock
    for (const fn of nativeSubscribers) {
      fn({ header: { id: 'dsh-1' } }, { type: 'turn/end' })
    }
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(daemon.state.releasedCalls.length, 1)
    assert.equal(daemon.state.releasedCalls[0]!.actorId, 'agent:dsh-1')
    assert.equal(daemon.state.lock.mode, 'idle')

    // External CLI session turn end via api-session/status also unlocks
    await activeService.acquireLock({
      actorType: 'agent',
      actorId: 'agent:ext-1',
      actorLabel: 'Claude Code',
      dshSessionId: 'ext-1',
    })
    for (const fn of eventListeners.get('api-session/status') ?? []) {
      fn('ext-1', true)
      fn('ext-1', false)
    }
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(daemon.state.releasedCalls.some((c) => c.actorId === 'agent:ext-1'), true)

    // session/archived clears sessionBindings
    for (const fn of nativeSubscribers) {
      fn({ header: { id: 'dsh-1' } }, { type: 'session/archived' })
    }
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(activeService.getSessionBinding('dsh-1'), undefined)
    const afterArchiveRes = await rpcHandler('cloudComputer/session/binding', { dshSessionId: 'dsh-1' }, sig, sessionPeer)
    assert.equal(afterArchiveRes.ok, true)
    if (afterArchiveRes.ok) assert.equal(afterArchiveRes.value, null)

    // Flush persisted bindings before restarting the module
    await activeService.flushSessionBindings()

    // Disable and re-enable verifies clean listener teardown AND binding persistence across restart
    await registry.reconcile([])
    assert.equal(activeService, undefined)
    assert.equal(nativeSubscribers.size, 0)
    assert.equal(eventListeners.get('api-session/status')?.size ?? 0, 0)

    await registry.reconcile(['cloudComputer'])
    assert.ok(activeService)

    // ext-1 binding survived Host/module restart via cloud-computer-session-bindings.json
    const persistedRes = await rpcHandler('cloudComputer/session/binding', { dshSessionId: 'ext-1' }, sig, sessionPeer)
    assert.equal(persistedRes.ok, true)
    if (persistedRes.ok) {
      const snap = persistedRes.value as { computerName: string; desktopSessionId: string } | null
      assert.ok(snap, 'Expected session binding for ext-1 to survive module restart')
      assert.equal(snap.computerName, 'Dev Box')
      assert.equal(snap.desktopSessionId, 'default')
    }
    // Archived dsh-1 remains unbound after restart
    const archivedAfterRestart = await rpcHandler('cloudComputer/session/binding', { dshSessionId: 'dsh-1' }, sig, sessionPeer)
    assert.equal(archivedAfterRestart.ok, true)
    if (archivedAfterRestart.ok) {
      assert.equal(archivedAfterRestart.value, null)
    }

    await registry.reconcile([])
  } finally {
    await daemon.close()
  }
})

test('createCloudComputerFeature supports local Docker install, start/stop, and remove with container+volumes cleanup', async () => {
  const daemon = await startMockDaemon()
  const dir = await mkdtemp(join(tmpdir(), 'cc-feature-local-'))
  const dockerCalls: Array<readonly string[]> = []

  const localDocker = new CloudComputerLocalDockerManager({
    runDocker: async (args: readonly string[]) => {
      dockerCalls.push(args)
      if (args[0] === 'version') return { code: 0, stdout: '27.4.1\n', stderr: '' }
      return { code: 0, stdout: 'ok\n', stderr: '' }
    },
    probePort: async () => true,
    waitReadyTimeoutMs: 5_000,
    waitPollIntervalMs: 10,
  })
  // Override installContainer pairingCode to match mock daemon's 'pair-1234' & live port
  const origInstall = localDocker.installContainer.bind(localDocker)
  localDocker.installContainer = async (req: Record<string, unknown>) => {
    const res = await origInstall({ ...req, port: daemon.port })
    return {
      metadata: { ...res.metadata, port: daemon.port },
      pairingCode: 'pair-1234',
    }
  }

  const connection = { browserPeer: { principal: { kind: 'owner' } } }
  const ownerPeer = { principal: { kind: 'owner' } }
  const sessionPeer = { principal: { kind: 'session' } }
  const rpc = new CodingNsRpcTable()
  const registry = new FeatureRegistry({ rpc, dshContext: { connection } } as never)
  registry.register(createCloudComputerFeature({ stateDirectory: dir, localDocker }))

  try {
    await registry.reconcile(['cloudComputer'])
    const rpcHandler = createCodingNsRpcHandler(rpc, { connection })
    const sig = new AbortController().signal

    // Non-owner cannot install local Docker container
    const forbiddenInstall = await rpcHandler('cloudComputer/local/install', {}, sig, sessionPeer)
    assert.equal(forbiddenInstall.ok, false)

    // Probe env
    const envRes = await rpcHandler('cloudComputer/local/env', {}, sig, sessionPeer)
    assert.equal(envRes.ok, true)
    if (envRes.ok) {
      const env = envRes.value as { available: boolean; daemonRunning: boolean; dockerVersion: string }
      assert.equal(env.available, true)
      assert.equal(env.daemonRunning, true)
      assert.equal(env.dockerVersion, '27.4.1')
    }

    // Owner installs and auto-pairs
    const installedRes = await rpcHandler(
      'cloudComputer/local/install',
      { displayName: 'My Local Box', memoryLimit: '3g' },
      sig,
      ownerPeer,
    )
    assert.equal(installedRes.ok, true)
    assert.ok(installedRes.ok)
    const created = installedRes.value as {
      id: string
      displayName: string
      localDocker: { containerName: string; volumePrefix: string }
    }
    assert.equal(created.displayName, 'My Local Box')
    assert.match(created.localDocker.containerName, /^dsh-cc-/)

    // Save a new target resolution first, then probe health — check must NOT clobber saved target resolution
    const updateRes = await rpcHandler(
      'cloudComputer/update',
      { computerId: created.id, screenWidth: 1920, screenHeight: 1080 },
      sig,
      ownerPeer,
    )
    assert.equal(updateRes.ok, true)
    const checkRes = await rpcHandler(
      'cloudComputer/check',
      { computerId: created.id },
      sig,
      ownerPeer,
    )
    assert.equal(checkRes.ok, true)
    if (checkRes.ok) {
      const checked = checkRes.value as { screenWidth: number; screenHeight: number }
      assert.equal(checked.screenWidth, 1920)
      assert.equal(checked.screenHeight, 1080)
    }

    // Restart computer with saved 1920x1080 resolution via cloudComputer/restart
    const restartRes = await rpcHandler(
      'cloudComputer/restart',
      { computerId: created.id },
      sig,
      ownerPeer,
    )
    assert.equal(restartRes.ok, true)
    if (restartRes.ok) {
      const restarted = restartRes.value as { screenWidth: number; screenHeight: number }
      assert.equal(restarted.screenWidth, 1920)
      assert.equal(restarted.screenHeight, 1080)
    }

    // Stop local container
    const stopRes = await rpcHandler(
      'cloudComputer/local/action',
      { computerId: created.id, action: 'stop' },
      sig,
      ownerPeer,
    )
    assert.equal(stopRes.ok, true)
    assert.ok(dockerCalls.some((c) => c[0] === 'stop' && c[1] === created.localDocker.containerName))

    // Remove computer + container + volumes
    const removeRes = await rpcHandler(
      'cloudComputer/remove',
      { computerId: created.id, removeContainer: true, removeVolumes: true },
      sig,
      ownerPeer,
    )
    assert.equal(removeRes.ok, true)
    assert.ok(dockerCalls.some((c) => c[0] === 'rm' && c[1] === '-f' && c[2] === created.localDocker.containerName))
    assert.ok(dockerCalls.some((c) => c[0] === 'volume' && c[1] === 'rm' && c.includes(`${created.localDocker.volumePrefix}_store`)))

    await registry.reconcile([])
  } finally {
    await daemon.close()
  }
})

test('cloudComputer Host feature checks remote/bundled versions and executes local container upgrade preserving volumes', async () => {
  const daemon = await startMockDaemon({ daemonVersion: '0.1.0', buildSha: 'abc12345' })
  const stateDir = await mkdtemp(join(tmpdir(), 'cc-host-upgrade-'))
  const connection = { browserPeer: { principal: { kind: 'owner' } } }
  const ownerPeer = { principal: { kind: 'owner' } }
  const rpcTable = new CodingNsRpcTable()
  const dockerCalls: Array<readonly string[]> = []

  const localDocker = new CloudComputerLocalDockerManager({
    runDocker: async (args) => {
      dockerCalls.push(args)
      if (args[0] === 'version') return { code: 0, stdout: '27.4.1\n', stderr: '' }
      if (args[0] === 'image' && args[1] === 'inspect') return { code: 0, stdout: '[]', stderr: '' }
      if (args[0] === 'inspect' && args[1] === '-f' && args[2] === '{{.Image}}') {
        return { code: 0, stdout: 'sha256:old-img-010\n', stderr: '' }
      }
      if (args[0] === 'run') {
        const pairArg = args.find((a) => a.startsWith('CLOUD_COMPUTER_PAIRING_CODE='))
        if (pairArg) {
          daemon.state.pairingCode = pairArg.slice('CLOUD_COMPUTER_PAIRING_CODE='.length)
        } else {
          // Simulating upgraded container booting with the new version.
          daemon.state.daemonVersion = '0.2.0'
          daemon.state.buildSha = 'def67890'
        }
      }
      return { code: 0, stdout: 'ok\n', stderr: '' }
    },
    probePort: async () => true,
    waitReadyTimeoutMs: 5_000,
    waitPollIntervalMs: 10,
  })

  const customFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.startsWith('https://api.github.com/')) {
      return new Response(
        JSON.stringify([
          { tag_name: 'v0.2.3-beta.10', draft: false, html_url: 'https://github.com/jingyi0605/dsh-more-agents/releases/tag/v0.2.3-beta.10' },
          { tag_name: 'cloud-computer-v0.2.0', draft: false, html_url: 'https://github.com/jingyi0605/dsh-more-agents/releases/tag/cloud-computer-v0.2.0' },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return globalThis.fetch(input, init)
  }

  try {
    const registry = new FeatureRegistry({
      rpc: rpcTable,
      dshContext: { connection },
    } as never)
    registry.register(
      createCloudComputerFeature({
        stateDirectory: stateDir,
        localDocker,
        fetchImpl: customFetch,
      }),
    )
    await registry.reconcile(['cloudComputer'])

    const rpcHandler = createCodingNsRpcHandler(rpcTable, { connection })
    const sig = new AbortController().signal

    const installRes = await rpcHandler(
      'cloudComputer/local/install',
      { displayName: 'Upgrade Box', port: daemon.port },
      sig,
      ownerPeer,
    )
    assert.equal(installRes.ok, true)
    const installed = (installRes as { ok: true; value: { id: string; daemonVersion?: string; buildSha?: string } }).value
    assert.equal(installed.daemonVersion, '0.1.0')
    assert.equal(installed.buildSha, 'abc12345')

    // Version check detects newer remote cloud-computer-v0.2.0 release
    const verRes = await rpcHandler(
      'cloudComputer/version/check',
      { computerId: installed.id, refreshRemote: true },
      sig,
      ownerPeer,
    )
    assert.equal(verRes.ok, true)
    if (verRes.ok) {
      const info = verRes.value as {
        currentVersion: string
        latestVersion: string
        latestSource: string
        status: string
        updateAvailable: boolean
        targetImage: string
        upgradeCommand: string
        composeUpgradeCommand: string
        releaseUrl: string
      }
      assert.equal(info.currentVersion, '0.1.0')
      assert.equal(info.latestVersion, '0.2.0')
      assert.equal(info.latestSource, 'remote')
      assert.equal(info.status, 'update-available')
      assert.equal(info.updateAvailable, true)
      assert.equal(info.targetImage, 'ghcr.io/jingyi0605/codingns4dsh-cloud-computer:0.2.0')
      assert.match(info.upgradeCommand, /^docker pull ghcr\.io\/jingyi0605\/codingns4dsh-cloud-computer:0\.2\.0 && docker rm -f /)
      assert.equal(info.composeUpgradeCommand, 'docker compose pull && docker compose up -d')
      assert.match(info.releaseUrl, /cloud-computer-v0\.2\.0/)
    }

    // One-click local upgrade pulls 0.2.0 image, preserves volumes, and verifies upgraded daemonVersion
    const upgradeRes = await rpcHandler(
      'cloudComputer/local/upgrade',
      { computerId: installed.id },
      sig,
      ownerPeer,
    )
    assert.equal(upgradeRes.ok, true)
    if (upgradeRes.ok) {
      const upgraded = upgradeRes.value as { daemonVersion?: string; buildSha?: string; localDocker?: { image: string } }
      assert.equal(upgraded.daemonVersion, '0.2.0')
      assert.equal(upgraded.buildSha, 'def67890')
      assert.equal(upgraded.localDocker?.image, 'ghcr.io/jingyi0605/codingns4dsh-cloud-computer:0.2.0')
    }
    assert.ok(dockerCalls.some((c) => c[0] === 'pull' && c[1] === 'ghcr.io/jingyi0605/codingns4dsh-cloud-computer:0.2.0'))
    assert.ok(!dockerCalls.some((c) => c[0] === 'volume' && c[1] === 'rm'))

    const statusAfterUpgrade = await rpcHandler('cloudComputer/local/upgradeStatus', {}, sig, ownerPeer)
    assert.equal(statusAfterUpgrade.ok, true)
    if (statusAfterUpgrade.ok) {
      assert.equal((statusAfterUpgrade.value as { stage: string }).stage, 'ready')
    }

    // Re-checking version now reports up-to-date
    const verAfterRes = await rpcHandler(
      'cloudComputer/version/check',
      { computerId: installed.id },
      sig,
      ownerPeer,
    )
    assert.equal(verAfterRes.ok, true)
    if (verAfterRes.ok) {
      const info = verAfterRes.value as { status: string; updateAvailable: boolean; currentVersion: string }
      assert.equal(info.currentVersion, '0.2.0')
      assert.equal(info.status, 'up-to-date')
      assert.equal(info.updateAvailable, false)
    }

    await registry.reconcile([])
  } finally {
    await daemon.close()
  }
})
