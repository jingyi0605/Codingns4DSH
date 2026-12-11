import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { createCloudComputerFeature } from '../data/build/dist/host/features/cloud-computer.js'
import { saveScreenshotArtifact } from '../data/build/dist/host/modules/cloud-computer/frame-proxy.js'
import {
  CLOUD_COMPUTER_FRAME_STREAM_PATH,
  CLOUD_COMPUTER_PROTOCOL_VERSION,
} from '../data/build/dist/shared/contracts/cloud-computer.js'
import type { CloudComputerService } from '../data/build/dist/host/modules/cloud-computer/service.js'

async function startFrameDaemon() {
  const secretToken = 'cc_tok_frame_proxy_secret'
  let streamAborted = false
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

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
      res.end(
        JSON.stringify({
          ok: true,
          token: secretToken,
          computerId: 'cc-frame-1',
          protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION,
          capabilities: ['desktop'],
        }),
      )
      return
    }
    if (req.headers.authorization !== `Bearer ${secretToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error_code: 'CLOUD_COMPUTER_AUTH_REQUIRED', detail: 'bad token' }))
      return
    }
    if (method === 'GET' && url.pathname === '/v1/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          computerId: 'cc-frame-1',
          version: '0.1.0',
          protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION,
          activeSnapshotId: null,
          disk: { freeBytes: 1000, totalBytes: 2000 },
          sessions: [],
          snapshotState: 'ready',
        }),
      )
      return
    }
    if (method === 'GET' && url.pathname === '/v1/sessions/default/desktop/screenshot') {
      res.writeHead(200, {
        'content-type': 'image/png',
        'x-internal-daemon-secret': secretToken,
      })
      res.end(pngBytes)
      return
    }
    if (method === 'GET' && url.pathname === '/v1/sessions/default/desktop/stream') {
      res.writeHead(200, {
        'content-type': 'multipart/x-mixed-replace; boundary=cloud-computer-frame',
        'x-internal-daemon-secret': secretToken,
      })
      res.write('--cloud-computer-frame\r\nContent-Type: image/jpeg\r\n\r\nFRAME1\r\n')
      const timer = setInterval(() => {
        if (!res.writableEnded) {
          res.write('--cloud-computer-frame\r\nContent-Type: image/jpeg\r\n\r\nFRAME2\r\n')
        }
      }, 25)
      req.once('close', () => {
        streamAborted = true
        clearInterval(timer)
      })
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  return {
    port,
    secretToken,
    pngBytes,
    isStreamAborted: () => streamAborted,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('frame proxy serves exact path with owner auth, forwards PNG/MJPEG without leaking token/host, and aborts on disable', async () => {
  const daemon = await startFrameDaemon()
  const dir = await mkdtemp(join(tmpdir(), 'cc-frame-proxy-'))
  const rpc = new CodingNsRpcTable()
  let registeredPath: string | null = null
  let registeredHandler: ((req: Request) => Promise<Response>) | null = null
  let activeService: CloudComputerService | undefined

  // Simulate DSH rpc-host.ts owner-only exact route dispatch
  const dispatchWithPeer = async (request: Request, peerKind: 'owner' | 'session'): Promise<Response> => {
    const pathname = new URL(request.url).pathname
    if (pathname !== registeredPath || registeredHandler === null) {
      return new Response('not found', { status: 404 })
    }
    if (peerKind !== 'owner') {
      return new Response('forbidden', { status: 403 })
    }
    return registeredHandler(request)
  }

  const registry = new FeatureRegistry({
    rpc,
    registerCloudComputerFrameRoute: (handler: (req: Request) => Promise<Response>) => {
      registeredPath = CLOUD_COMPUTER_FRAME_STREAM_PATH
      registeredHandler = handler
      return async () => {
        registeredPath = null
        registeredHandler = null
      }
    },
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
    assert.equal(registeredPath, '/api/codingns/cloud-computer/frame')
    assert.ok(activeService)

    const record = await activeService.pairComputer({
      host: '127.0.0.1',
      port: daemon.port,
      pairingCode: 'pair-ok',
      displayName: 'Frame Box',
    })

    // Non-owner peer gets 403
    const forbidden = await dispatchWithPeer(
      new Request(`http://localhost${CLOUD_COMPUTER_FRAME_STREAM_PATH}?computerId=${record.id}&sessionId=default&mode=png`),
      'session',
    )
    assert.equal(forbidden.status, 403)

    // Owner gets PNG frame without leaking container address or token
    const pngRes = await dispatchWithPeer(
      new Request(`http://localhost${CLOUD_COMPUTER_FRAME_STREAM_PATH}?computerId=${record.id}&sessionId=default&mode=png`),
      'owner',
    )
    assert.equal(pngRes.status, 200)
    assert.equal(pngRes.headers.get('content-type'), 'image/png')
    assert.equal(pngRes.headers.get('x-internal-daemon-secret'), null)
    const bodyBuf = Buffer.from(await pngRes.arrayBuffer())
    assert.deepEqual(bodyBuf, daemon.pngBytes)

    // Missing computer returns error without leaking host/token
    const missingRes = await dispatchWithPeer(
      new Request(`http://localhost${CLOUD_COMPUTER_FRAME_STREAM_PATH}?computerId=cc_missing&mode=png`),
      'owner',
    )
    assert.equal(missingRes.status, 404)
    const missingText = await missingRes.text()
    assert.doesNotMatch(missingText, new RegExp(`${daemon.port}|${daemon.secretToken}`, 'u'))

    // Owner gets MJPEG stream, then disabling module unregisters route and aborts active stream
    const mjpegRes = await dispatchWithPeer(
      new Request(`http://localhost${CLOUD_COMPUTER_FRAME_STREAM_PATH}?computerId=${record.id}&sessionId=default&mode=mjpeg&fps=4`),
      'owner',
    )
    assert.equal(mjpegRes.status, 200)
    assert.match(mjpegRes.headers.get('content-type') ?? '', /multipart\/x-mixed-replace/u)
    assert.equal(mjpegRes.headers.get('x-internal-daemon-secret'), null)

    const reader = mjpegRes.body!.getReader()
    const firstChunk = await reader.read()
    assert.equal(firstChunk.done, false)
    assert.match(Buffer.from(firstChunk.value!).toString('utf8'), /FRAME1/u)

    await registry.reconcile([])
    assert.equal(registeredPath, null)

    // Cancel reader / drain after abort
    await reader.cancel().catch(() => undefined)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(daemon.isStreamAborted(), true)
  } finally {
    await daemon.close()
  }
})

test('saveScreenshotArtifact writes PNG to controlled directory and prunes old artifacts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-shot-'))
  const stalePath = join(dir, 'cc-shot-stale.png')
  await writeFile(stalePath, Buffer.from([1, 2, 3]))
  const oldTime = new Date(Date.now() - 120_000)
  await utimes(stalePath, oldTime, oldTime)

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7])
  const saved1 = await saveScreenshotArtifact(png, {
    artifactRoot: dir,
    maxArtifacts: 2,
    maxArtifactAgeMs: 60_000,
  })
  assert.deepEqual(await readFile(saved1.path), png)
  assert.equal(saved1.bytesWritten, png.byteLength)

  // Stale file should be pruned
  let files = await readdir(dir)
  assert.equal(files.includes('cc-shot-stale.png'), false)

  await new Promise((r) => setTimeout(r, 10))
  await saveScreenshotArtifact(png, { artifactRoot: dir, maxArtifacts: 2 })
  await new Promise((r) => setTimeout(r, 10))
  await saveScreenshotArtifact(png, { artifactRoot: dir, maxArtifacts: 2 })

  files = (await readdir(dir)).filter((name) => name.endsWith('.png'))
  assert.equal(files.length, 2)
})
