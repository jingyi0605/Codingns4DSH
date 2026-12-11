import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AuthManager } from '../src/auth.js'
import { CLOUD_COMPUTER_ERROR_CODES, DaemonHttpError } from '../src/contracts.js'
import { LockManager } from '../src/lock-manager.js'
import { CloudComputerDaemon } from '../src/server.js'

test('AuthManager: protocol version check, rate limiting, token hashing & 0600 auth.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-auth-'))
  try {
    let nowMs = 1_700_000_000_000
    const auth = new AuthManager({
      storeRoot: dir,
      initialPairingCode: 'SECRET-PAIR-1234',
      maxFailuresPerWindow: 3,
      failureWindowMs: 60_000,
      lockoutDurationMs: 60_000,
      now: () => nowMs,
    })
    await auth.init()

    // Rejects incompatible minimum protocol version
    await assert.rejects(
      () =>
        auth.pair({
          pairingCode: 'SECRET-PAIR-1234',
          hostId: 'host-1',
          clientName: 'DSH Host',
          minProtocolVersion: 99,
          clientKey: '10.0.0.1',
        }),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.PROTOCOL_MISMATCH &&
        err.statusCode === 426,
    )

    // Rate-limits repeated wrong pairing codes
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(
        () =>
          auth.pair({
            pairingCode: 'WRONG',
            hostId: 'host-1',
            clientName: 'DSH Host',
            clientKey: '10.0.0.2',
          }),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.errorCode === CLOUD_COMPUTER_ERROR_CODES.PAIRING_FAILED &&
          err.statusCode === 401,
      )
    }

    // 4th attempt (even with right code) is locked out for that clientKey
    await assert.rejects(
      () =>
        auth.pair({
          pairingCode: 'SECRET-PAIR-1234',
          hostId: 'host-1',
          clientName: 'DSH Host',
          clientKey: '10.0.0.2',
        }),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.PAIRING_FAILED &&
        err.statusCode === 429,
    )

    // Advance clock past lockout window -> succeeds
    nowMs += 61_000
    const paired = await auth.pair({
      pairingCode: 'SECRET-PAIR-1234',
      hostId: 'host-1',
      clientName: 'DSH Host',
      minProtocolVersion: 1,
      clientKey: '10.0.0.2',
    })
    assert.equal(paired.ok, true)
    assert.ok(paired.token.startsWith('cc_tok_'))
    assert.equal(paired.protocolVersion, 1)

    // Token verified in memory and hashed on disk (never plaintext)
    const verified = auth.verifyBearerHeader(`Bearer ${paired.token}`)
    assert.equal(verified.hostId, 'host-1')

    const authFile = join(dir, 'auth.json')
    const rawDisk = await readFile(authFile, 'utf8')
    assert.equal(rawDisk.includes(paired.token), false)
    assert.equal(rawDisk.includes('SECRET-PAIR-1234'), false)

    const fileStat = await stat(authFile)
    assert.equal(fileStat.mode & 0o777, 0o600)

    assert.throws(
      () => auth.verifyBearerHeader('Bearer cc_tok_invalid'),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('LockManager: single writer invariant, expectedRevision, typed takeover abort, and TTL/heartbeat expiry', async () => {
  let nowMs = 1_000_000
  const lockManager = new LockManager({
    lockTtlMs: 5 * 60_000,
    userHeartbeatTimeoutMs: 45_000,
    now: () => nowMs,
  })

  // Idle initially
  const initial = lockManager.getLock('default')
  assert.equal(initial.mode, 'idle')
  assert.equal(initial.revision, 0)

  // Agent A auto-acquires on write
  const lockA = await lockManager.assertWriteAccess({
    sessionId: 'default',
    actorType: 'agent',
    actorId: 'sess-a',
    actorLabel: 'Claude Code',
  })
  assert.equal(lockA.mode, 'agent')
  assert.equal(lockA.holderId, 'agent:sess-a')
  assert.equal(lockA.revision, 1)

  // Agent B rejected with SESSION_LOCKED
  await assert.rejects(
    () =>
      lockManager.assertWriteAccess({
        sessionId: 'default',
        actorType: 'agent',
        actorId: 'sess-b',
        actorLabel: 'Codex',
      }),
    (err: unknown) =>
      err instanceof DaemonHttpError &&
      err.errorCode === CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED &&
      err.lock?.holderId === 'agent:sess-a',
  )

  // Stale expectedRevision rejected
  await assert.rejects(
    () =>
      lockManager.assertWriteAccess({
        sessionId: 'default',
        actorType: 'agent',
        actorId: 'sess-a',
        actorLabel: 'Claude Code',
        expectedRevision: 0,
      }),
    (err: unknown) =>
      err instanceof DaemonHttpError &&
      err.errorCode === CLOUD_COMPUTER_ERROR_CODES.LOCK_REVISION_MISMATCH,
  )

  // Register active ops for Agent A, then trigger user takeover
  const abortedOps: string[] = []
  lockManager.registerActiveOperation('default', 'agent:sess-a', 'desktop', () => {
    abortedOps.push('desktop')
  })
  lockManager.registerActiveOperation('default', 'agent:sess-a', 'terminal_exec', () => {
    abortedOps.push('terminal_exec')
  })
  lockManager.registerActiveOperation('default', 'agent:sess-a', 'pty', () => {
    abortedOps.push('pty')
  })

  const userLock = await lockManager.mutateLock({
    sessionId: 'default',
    actorType: 'user',
    actorId: 'tab-1',
    actorLabel: 'Current User',
    mode: 'takeover',
  })
  assert.equal(userLock.mode, 'user')
  assert.equal(userLock.holderId, 'user:tab-1')
  assert.equal(userLock.revision, 2)
  assert.deepEqual(abortedOps.sort(), ['desktop', 'pty', 'terminal_exec'])

  // Multi-tab user takeover: tab-2 takes over from tab-1, bumping revision
  const tab2Lock = await lockManager.mutateLock({
    sessionId: 'default',
    actorType: 'user',
    actorId: 'tab-2',
    actorLabel: 'User Tab 2',
    mode: 'takeover',
  })
  assert.equal(tab2Lock.holderId, 'user:tab-2')
  assert.equal(tab2Lock.revision, 3)

  await assert.rejects(
    () =>
      lockManager.assertWriteAccess({
        sessionId: 'default',
        actorType: 'user',
        actorId: 'tab-1',
        actorLabel: 'Current User',
        expectedRevision: 2,
      }),
    (err: unknown) =>
      err instanceof DaemonHttpError &&
      err.errorCode === CLOUD_COMPUTER_ERROR_CODES.LOCK_REVISION_MISMATCH,
  )

  // User heartbeat timeout after 45s releases lock back to idle
  nowMs += 46_000
  const afterHeartbeatExpiry = lockManager.getLock('default')
  assert.equal(afterHeartbeatExpiry.mode, 'idle')
  assert.equal(afterHeartbeatExpiry.revision, 4)

  // Agent lock 5-minute fallback TTL
  await lockManager.assertWriteAccess({
    sessionId: 'default',
    actorType: 'agent',
    actorId: 'sess-c',
    actorLabel: 'Gemini',
  })
  nowMs += 4 * 60_000
  assert.equal(lockManager.getLock('default').mode, 'agent')
  nowMs += 61_000
  assert.equal(lockManager.getLock('default').mode, 'idle')
})

test('HTTP server: /health/live, /v1/pair, /v1/sessions, and lock endpoints end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-http-'))
  const wsDir = join(dir, 'workspace')
  const homeDir = join(dir, 'home')
  const storeDir = join(dir, 'store')
  const daemon = new CloudComputerDaemon({
    host: '127.0.0.1',
    port: 0,
    storeRoot: storeDir,
    workspaceRoot: wsDir,
    boxHome: homeDir,
    initialPairingCode: 'HTTP-PAIR-CODE',
    dryRunSessions: true,
  })
  try {
    const { port } = await daemon.start()
    const base = `http://127.0.0.1:${port}`

    const health = await fetch(`${base}/health/live`)
    assert.equal(health.status, 200)
    const healthJson = (await health.json()) as { ok: boolean; protocolVersion: number }
    assert.equal(healthJson.ok, true)
    assert.equal(healthJson.protocolVersion, 1)

    const unauth = await fetch(`${base}/v1/sessions`)
    assert.equal(unauth.status, 401)

    const pairRes = await fetch(`${base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: 'HTTP-PAIR-CODE',
        hostId: 'host-test',
        clientName: 'Test Host',
        minProtocolVersion: 1,
      }),
    })
    assert.equal(pairRes.status, 200)
    const pairJson = (await pairRes.json()) as { token: string }
    const authHeaders = {
      authorization: `Bearer ${pairJson.token}`,
      'content-type': 'application/json',
    }

    const createSessRes = await fetch(`${base}/v1/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'extra-desk', name: 'Extra Desk', width: 1440, height: 900 }),
    })
    assert.equal(createSessRes.status, 201)

    const listRes = await fetch(`${base}/v1/sessions`, { headers: authHeaders })
    const listJson = (await listRes.json()) as { sessions: Array<{ id: string }> }
    assert.deepEqual(
      listJson.sessions.map((s) => s.id).sort(),
      ['default', 'extra-desk'],
    )

    // Cannot delete default session
    const delDefault = await fetch(`${base}/v1/sessions/default`, {
      method: 'DELETE',
      headers: authHeaders,
    })
    assert.equal(delDefault.status, 400)

    const delExtra = await fetch(`${base}/v1/sessions/extra-desk`, {
      method: 'DELETE',
      headers: authHeaders,
    })
    assert.equal(delExtra.status, 200)

    // Restart with new resolution updates active session and persists display.json
    const restartRes = await fetch(`${base}/v1/restart`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ screenWidth: 1920, screenHeight: 1080 }),
    })
    assert.equal(restartRes.status, 200)
    const restartJson = (await restartRes.json()) as {
      ok: boolean
      restarted: boolean
      screenWidth: number
      screenHeight: number
      sessions: Array<{ id: string; width: number; height: number }>
    }
    assert.equal(restartJson.ok, true)
    assert.equal(restartJson.restarted, true)
    assert.equal(restartJson.screenWidth, 1920)
    assert.equal(restartJson.screenHeight, 1080)
    assert.equal(restartJson.sessions[0]!.width, 1920)
    assert.equal(restartJson.sessions[0]!.height, 1080)

    const statusAfter = await fetch(`${base}/v1/status`, { headers: authHeaders })
    const statusJson = (await statusAfter.json()) as { screenWidth: number; screenHeight: number }
    assert.equal(statusJson.screenWidth, 1920)
    assert.equal(statusJson.screenHeight, 1080)

    // Fresh daemon instance against the same storeDir loads persisted 1920x1080
    await daemon.stop()
    const rebooted = new CloudComputerDaemon({
      host: '127.0.0.1',
      port: 0,
      storeRoot: storeDir,
      workspaceRoot: wsDir,
      boxHome: homeDir,
      dryRunSessions: true,
    })
    try {
      const { port: port2 } = await rebooted.start()
      const status2 = await fetch(`http://127.0.0.1:${port2}/v1/status`, { headers: authHeaders })
      const status2Json = (await status2.json()) as { screenWidth: number; screenHeight: number }
      assert.equal(status2Json.screenWidth, 1920)
      assert.equal(status2Json.screenHeight, 1080)
    } finally {
      await rebooted.stop()
    }
  } finally {
    await daemon.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('CloudComputerDaemon reports runtime CLOUD_COMPUTER_VERSION and CLOUD_COMPUTER_BUILD_SHA', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-daemon-ver-'))
  const storeDir = join(dir, 'store')
  const wsDir = join(dir, 'workspace')
  const homeDir = join(dir, 'home')
  await mkdir(storeDir, { recursive: true })
  await mkdir(wsDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })

  const prevVersion = process.env.CLOUD_COMPUTER_VERSION
  const prevSha = process.env.CLOUD_COMPUTER_BUILD_SHA
  process.env.CLOUD_COMPUTER_VERSION = '0.2.5'
  process.env.CLOUD_COMPUTER_BUILD_SHA = 'deadbeef'

  const daemon = new CloudComputerDaemon({
    host: '127.0.0.1',
    port: 0,
    storeRoot: storeDir,
    workspaceRoot: wsDir,
    boxHome: homeDir,
    initialPairingCode: 'VER-PAIR-CODE',
    dryRunSessions: true,
  })

  try {
    const { port } = await daemon.start()
    const base = `http://127.0.0.1:${port}`

    const health = await fetch(`${base}/health/live`)
    assert.equal(health.status, 200)
    const healthJson = (await health.json()) as { ok: boolean; version: string; buildSha?: string }
    assert.equal(healthJson.version, '0.2.5')
    assert.equal(healthJson.buildSha, 'deadbeef')

    const pairRes = await fetch(`${base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairingCode: 'VER-PAIR-CODE',
        hostId: 'host-ver',
        clientName: 'Version Test',
        minProtocolVersion: 1,
      }),
    })
    assert.equal(pairRes.status, 200)
    const pairJson = (await pairRes.json()) as { token: string; daemonVersion?: string; buildSha?: string }
    assert.equal(pairJson.daemonVersion, '0.2.5')
    assert.equal(pairJson.buildSha, 'deadbeef')

    const statusRes = await fetch(`${base}/v1/status`, {
      headers: { authorization: `Bearer ${pairJson.token}` },
    })
    assert.equal(statusRes.status, 200)
    const statusJson = (await statusRes.json()) as { version: string; buildSha?: string }
    assert.equal(statusJson.version, '0.2.5')
    assert.equal(statusJson.buildSha, 'deadbeef')
  } finally {
    if (prevVersion === undefined) delete process.env.CLOUD_COMPUTER_VERSION
    else process.env.CLOUD_COMPUTER_VERSION = prevVersion
    if (prevSha === undefined) delete process.env.CLOUD_COMPUTER_BUILD_SHA
    else process.env.CLOUD_COMPUTER_BUILD_SHA = prevSha
    await daemon.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
