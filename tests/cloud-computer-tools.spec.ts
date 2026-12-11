import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { createCloudComputerFeature } from '../data/build/dist/host/features/cloud-computer.js'
import { executeCloudComputerTool } from '../data/build/dist/host/modules/cloud-computer/tools.js'
import type { CloudComputerService } from '../data/build/dist/host/modules/cloud-computer/service.js'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_PROTOCOL_VERSION,
  CLOUD_COMPUTER_TOOL_NAMES,
} from '../data/build/dist/shared/contracts/cloud-computer.js'

async function startToolsMockDaemon() {
  const token = 'cc_tok_tools'
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42])
  let lock = {
    mode: 'idle' as 'idle' | 'agent' | 'user',
    holderId: null as string | null,
    holderLabel: null as string | null,
    revision: 0,
    acquiredAt: null as string | null,
    lastActivityAt: null as string | null,
    expiresAt: null as string | null,
  }
  const sessions = new Map([
    ['default', { id: 'default', name: 'Default', slot: 0, state: 'ready', width: 1280, height: 800, browserRunning: false, viewerCount: 0 }],
  ])
  const recordedExecs: Array<{ sessionId: string; actorId: string; command: string }> = []

  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  }

  const server = createServer(async (req, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'POST' && url.pathname === '/v1/pair') {
      await readBody(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, token, computerId: 'cc-tools', protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION, capabilities: ['desktop', 'browser', 'terminal'] }))
      return
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error_code: CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED, detail: 'unauth' }))
      return
    }
    if (method === 'GET' && url.pathname === '/v1/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, computerId: 'cc-tools', version: '0.1.0', protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION, activeSnapshotId: null, disk: { freeBytes: 1000, totalBytes: 2000 }, sessions: [...sessions.values()].map((s) => ({ ...s, lock })), snapshotState: 'ready' }))
      return
    }
    if (method === 'GET' && url.pathname === '/v1/sessions') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, sessions: [...sessions.values()].map((s) => ({ ...s, lock })) }))
      return
    }
    if (method === 'POST' && url.pathname === '/v1/sessions') {
      const body = await readBody(req)
      const id = String(body.id ?? 'sess-2')
      const created = { id, name: String(body.name ?? id), slot: 1, state: 'ready', width: 1280, height: 800, browserRunning: false, viewerCount: 0 }
      sessions.set(id, created)
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, session: { ...created, lock } }))
      return
    }
    const match = /^\/v1\/sessions\/([^/]+)\/(.*)$/.exec(url.pathname)
    if (match) {
      const sid = decodeURIComponent(match[1]!)
      const sub = match[2]!
      if (sub === 'desktop/screenshot' && method === 'GET') {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(pngBytes)
        return
      }
      if (sub === 'browser/call' && method === 'POST') {
        const body = await readBody(req)
        if (body.action === 'screenshot') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, action: 'screenshot', viewId: 'tab_1', url: 'https://example.com', screenshotBase64: pngBytes.toString('base64'), lock }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, action: body.action, viewId: 'tab_1', url: 'https://example.com', lock }))
        return
      }
      if (sub === 'terminal/exec' && method === 'POST') {
        const body = await readBody(req)
        const actorId = String(body.actorId ?? '')
        if (lock.mode !== 'idle' && lock.holderId !== actorId) {
          res.writeHead(423, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error_code: CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED, detail: 'locked', lock }))
          return
        }
        lock = { mode: 'agent', holderId: actorId, holderLabel: String(body.actorLabel ?? actorId), revision: lock.revision + 1, acquiredAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString() }
        recordedExecs.push({ sessionId: sid, actorId, command: String(body.command ?? '') })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, exitCode: 0, signal: null, stdout: 'hello-cc\n', stderr: '', lock }))
        return
      }
      if (sub === 'lock' && method === 'POST') {
        const body = await readBody(req)
        lock = {
          mode: body.actorType === 'user' ? 'user' : 'agent',
          holderId: String(body.actorId ?? ''),
          holderLabel: String(body.actorLabel ?? ''),
          revision: lock.revision + 1,
          acquiredAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, lock }))
        return
      }
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  return {
    port,
    pngBytes,
    recordedExecs,
    setUserLock: () => {
      lock = {
        mode: 'user',
        holderId: 'user:tab-1',
        holderLabel: 'Current User',
        revision: lock.revision + 1,
        acquiredAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('Cloud Computer native tools register via scoped inject/effect, route via sessionBindings, save PNGs, and guide on SESSION_LOCKED', async () => {
  const daemon = await startToolsMockDaemon()
  const dir = await mkdtemp(join(tmpdir(), 'cc-tools-'))
  const registeredTools = new Map<string, Record<string, unknown>>()
  let activeService: CloudComputerService | undefined

  const dshContext = {
    inject(services: readonly string[], callback: (scoped: Record<string, unknown>) => void) {
      assert.deepEqual(services, ['tools'])
      const effectCleanups: Array<() => void> = []
      callback({
        tools: {
          register(def: Record<string, unknown>) {
            registeredTools.set(String(def.name), def)
            return () => {
              registeredTools.delete(String(def.name))
            }
          },
        },
        effect(factory: () => () => void) {
          effectCleanups.push(factory())
        },
      })
      return {
        dispose() {
          for (const fn of effectCleanups.reverse()) fn()
        },
      }
    },
  }

  const registry = new FeatureRegistry({
    rpc: new CodingNsRpcTable(),
    dshContext,
  } as never)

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
    assert.deepEqual(
      [...registeredTools.keys()].sort(),
      [
        CLOUD_COMPUTER_TOOL_NAMES.BROWSER,
        CLOUD_COMPUTER_TOOL_NAMES.DESKTOP,
        CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
        CLOUD_COMPUTER_TOOL_NAMES.TERMINAL,
      ].sort(),
    )
    assert.ok(activeService)

    await activeService.pairComputer({
      host: '127.0.0.1',
      port: daemon.port,
      pairingCode: 'pair-1',
      displayName: 'Tools Box',
    })

    // Native tool output.render must be a function
    const desktopTool = registeredTools.get(CLOUD_COMPUTER_TOOL_NAMES.DESKTOP) as {
      output: { render: (a: unknown, r: unknown) => Array<{ type: string; text: string }> }
      execute: (args: Record<string, unknown>, exec: { agent: { session: { header: { id: string } } } }) => Promise<Record<string, unknown>>
    }
    assert.equal(typeof desktopTool.output.render, 'function')

    // Native desktop screenshot saves PNG to temp path and omits screenshotBase64
    const shotResult = await desktopTool.execute(
      { action: 'screenshot' },
      { agent: { session: { header: { id: 'dsh-native-1' } } } },
    )
    assert.equal(shotResult.ok, true)
    assert.equal(typeof shotResult.screenshotPath, 'string')
    assert.equal(shotResult.screenshotBase64, undefined)
    assert.deepEqual(await readFile(String(shotResult.screenshotPath)), daemon.pngBytes)

    // Create a new desktop session via computer_manage; subsequent terminal exec omits desktopSessionId and routes to bound session
    const manageTool = registeredTools.get(CLOUD_COMPUTER_TOOL_NAMES.MANAGE) as typeof desktopTool
    const created = await manageTool.execute(
      { action: 'create_session', name: 'Work 2' },
      { agent: { session: { header: { id: 'dsh-native-1' } } } },
    )
    assert.equal(created.ok, true)
    const boundSid = String(created.desktopSessionId)

    const terminalTool = registeredTools.get(CLOUD_COMPUTER_TOOL_NAMES.TERMINAL) as typeof desktopTool
    const execRes = await terminalTool.execute(
      { action: 'exec', command: 'echo hi' },
      { agent: { session: { header: { id: 'dsh-native-1' } } } },
    )
    assert.equal(execRes.ok, true)
    assert.equal(daemon.recordedExecs[0]!.sessionId, boundSid)
    assert.equal(daemon.recordedExecs[0]!.actorId, 'agent:dsh-native-1')

    // Browser screenshot with includeBase64: true (used by MCP stdio) returns both path and base64
    const browserShot = await executeCloudComputerTool(
      activeService,
      CLOUD_COMPUTER_TOOL_NAMES.BROWSER,
      { action: 'screenshot' },
      { dshSessionId: 'dsh-native-1', includeBase64: true },
    )
    assert.equal(browserShot.ok, true)
    assert.equal(typeof browserShot.screenshotPath, 'string')
    assert.equal(browserShot.screenshotBase64, daemon.pngBytes.toString('base64'))

    // When user holds the lock, Agent gets SESSION_LOCKED with clear guidance
    daemon.setUserLock()
    const lockedRes = await terminalTool.execute(
      { action: 'exec', command: 'echo blocked' },
      { agent: { session: { header: { id: 'dsh-native-1' } } } },
    )
    assert.equal(lockedRes.ok, false)
    assert.equal(lockedRes.error_code, CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED)
    assert.match(String(lockedRes.message), /Read-only|locked/u)

    // Disabling feature unregisters all 4 native tools via effect
    await registry.reconcile([])
    assert.equal(registeredTools.size, 0)
  } finally {
    await daemon.close()
  }
})
