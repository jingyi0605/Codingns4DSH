import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { AptTracker } from './apt-tracker.js'
import { AuthManager } from './auth.js'
import { BrowserController, type BrowserActionName } from './browser-controller.js'
import {
  CLOUD_COMPUTER_DEFAULT_PORT,
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_PROTOCOL_VERSION,
  DaemonHttpError,
  formatErrorResponse,
  resolveCloudComputerBuildSha,
  resolveCloudComputerDaemonVersion,
  type SessionLockActorType,
} from './contracts.js'
import {
  DesktopController,
  MJPEG_CONTENT_TYPE,
  type DesktopActionInput,
} from './desktop-controller.js'
import { LockManager } from './lock-manager.js'
import { SessionManager } from './session-manager.js'
import { SnapshotEngine } from './snapshot-engine.js'
import { MAX_RAW_TRANSFER_BYTES, TerminalFileController } from './terminal-file-controller.js'

export interface CloudComputerDaemonOptions {
  readonly port?: number
  readonly host?: string
  readonly storeRoot?: string
  readonly workspaceRoot?: string
  readonly boxHome?: string
  readonly initialPairingCode?: string
  readonly dryRunSessions?: boolean
  readonly authManager?: AuthManager
  readonly lockManager?: LockManager
  readonly sessionManager?: SessionManager
  readonly desktopController?: DesktopController
  readonly browserController?: BrowserController
  readonly terminalFileController?: TerminalFileController
  readonly snapshotEngine?: SnapshotEngine
}

async function readJsonBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length
    if (total > maxBytes) {
      throw new DaemonHttpError(
        413,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Request body too large',
      )
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object')
    }
    return parsed as Record<string, unknown>
  } catch {
    throw new DaemonHttpError(
      400,
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Invalid JSON body',
    )
  }
}

async function readRawBody(req: IncomingMessage, maxBytes = MAX_RAW_TRANSFER_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length
    if (total > maxBytes) {
      throw new DaemonHttpError(
        413,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Request body too large (limit ${maxBytes} bytes)`,
      )
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function decodeHeaderValue(raw: string | string[] | undefined): string {
  const text = Array.isArray(raw) ? raw[0] ?? '' : raw ?? ''
  if (!text) return ''
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

function parseActorFromHeaders(req: IncomingMessage): {
  actorType: SessionLockActorType
  actorId: string
  actorLabel: string
  expectedRevision?: number
} {
  const rawType = decodeHeaderValue(req.headers['x-cc-actor-type']).trim()
  const actorType: SessionLockActorType = rawType === 'user' ? 'user' : 'agent'
  const rawId = decodeHeaderValue(req.headers['x-cc-actor-id']).trim()
  const actorId = rawId || 'anonymous'
  const rawLabel = decodeHeaderValue(req.headers['x-cc-actor-label']).trim()
  const actorLabel = rawLabel || (actorType === 'user' ? 'Current User' : actorId)
  const rawRev = decodeHeaderValue(req.headers['x-cc-expected-revision']).trim()
  const parsedRev = rawRev !== '' ? Number(rawRev) : Number.NaN
  const expectedRevision = Number.isInteger(parsedRev) ? parsedRev : undefined
  return {
    actorType,
    actorId,
    actorLabel,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  }
}

function parseOctalModeHeader(req: IncomingMessage): number | undefined {
  const raw = decodeHeaderValue(req.headers['x-cc-file-mode']).trim()
  if (!raw || !/^[0-7]{3,4}$/u.test(raw)) return undefined
  return Number.parseInt(raw, 8)
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const json = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(json)
}

function parseActor(body: Record<string, unknown>): {
  actorType: SessionLockActorType
  actorId: string
  actorLabel: string
  expectedRevision?: number
} {
  const actorType = body.actorType === 'user' ? 'user' : 'agent'
  const actorId = typeof body.actorId === 'string' && body.actorId.trim() ? body.actorId.trim() : 'anonymous'
  const actorLabel =
    typeof body.actorLabel === 'string' && body.actorLabel.trim()
      ? body.actorLabel.trim()
      : actorType === 'user'
        ? 'Current User'
        : actorId
  const expectedRevision =
    typeof body.expectedRevision === 'number' && Number.isInteger(body.expectedRevision)
      ? body.expectedRevision
      : undefined
  return {
    actorType,
    actorId,
    actorLabel,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  }
}

export class CloudComputerDaemon {
  readonly authManager: AuthManager
  readonly lockManager: LockManager
  readonly sessionManager: SessionManager
  readonly desktopController: DesktopController
  readonly browserController: BrowserController
  readonly terminalFileController: TerminalFileController
  readonly aptTracker: AptTracker
  readonly snapshotEngine: SnapshotEngine
  private readonly host: string
  private readonly port: number
  private server: Server | null = null

  constructor(options: CloudComputerDaemonOptions = {}) {
    const storeRoot =
      options.storeRoot ?? process.env.CLOUD_COMPUTER_STORE_ROOT ?? '/computer-store'
    const workspaceRoot =
      options.workspaceRoot ?? process.env.CLOUD_COMPUTER_WORKSPACE ?? '/workspace'
    const boxHome = options.boxHome ?? process.env.CLOUD_COMPUTER_BOX_HOME ?? '/home/box'

    this.host = options.host ?? '0.0.0.0'
    this.port = options.port ?? (Number(process.env.CLOUD_COMPUTER_PORT) || CLOUD_COMPUTER_DEFAULT_PORT)

    this.authManager =
      options.authManager ??
      new AuthManager({
        storeRoot,
        ...(options.initialPairingCode !== undefined
          ? { initialPairingCode: options.initialPairingCode }
          : {}),
      })
    this.lockManager = options.lockManager ?? new LockManager()
    this.sessionManager =
      options.sessionManager ??
      new SessionManager({
        lockManager: this.lockManager,
        storeRoot,
        workspaceRoot,
        boxHome,
        ...(options.dryRunSessions !== undefined ? { dryRun: options.dryRunSessions } : {}),
      })
    this.desktopController =
      options.desktopController ??
      new DesktopController({
        sessionManager: this.sessionManager,
        lockManager: this.lockManager,
      })
    this.browserController =
      options.browserController ??
      new BrowserController({
        sessionManager: this.sessionManager,
        lockManager: this.lockManager,
      })
    this.terminalFileController =
      options.terminalFileController ??
      new TerminalFileController({
        sessionManager: this.sessionManager,
        lockManager: this.lockManager,
        workspaceRoot,
      })
    this.aptTracker = new AptTracker({ storeRoot })
    this.snapshotEngine =
      options.snapshotEngine ??
      new SnapshotEngine({
        storeRoot,
        aptTracker: this.aptTracker,
        beforeJumpRestore: async () => {
          await this.lockManager.forceReleaseAll()
          await this.terminalFileController.terminateAllPtys()
          this.desktopController.stopAllFeeds()
          await this.sessionManager.stopAllSessions()
        },
        afterJumpRestore: async () => {
          await this.sessionManager.restartAllSessions()
        },
      })
  }

  async init(): Promise<void> {
    await this.authManager.init()
    await this.snapshotEngine.init()
    await this.sessionManager.init()
  }

  async start(): Promise<{ port: number; host: string }> {
    await this.init()
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.port, this.host, () => resolve())
    })
    const addr = this.server.address()
    const boundPort = typeof addr === 'object' && addr ? addr.port : this.port
    return { port: boundPort, host: this.host }
  }

  async stop(): Promise<void> {
    this.desktopController.stopAllFeeds()
    await this.terminalFileController.terminateAllPtys()
    await this.sessionManager.stopAllSessions()
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve())
      })
      this.server = null
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname

    try {
      if (method === 'GET' && pathname === '/health/live') {
        const buildSha = resolveCloudComputerBuildSha()
        sendJson(res, 200, {
          ok: true,
          version: resolveCloudComputerDaemonVersion(),
          ...(buildSha !== null ? { buildSha } : {}),
          protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION,
        })
        return
      }

      if (method === 'POST' && pathname === '/v1/pair') {
        const body = await readJsonBody(req)
        const remoteIp = req.socket.remoteAddress ?? 'unknown'
        const result = await this.authManager.pair({
          pairingCode: String(body.pairingCode ?? ''),
          hostId: String(body.hostId ?? ''),
          clientName: String(body.clientName ?? ''),
          ...(typeof body.minProtocolVersion === 'number'
            ? { minProtocolVersion: body.minProtocolVersion }
            : {}),
          clientKey: remoteIp,
        })
        sendJson(res, 200, result)
        return
      }

      // All /v1/* endpoints below require valid Bearer token authentication.
      this.authManager.verifyBearerHeader(req.headers.authorization)

      if (method === 'GET' && pathname === '/v1/status') {
        const disk = await this.snapshotEngine.getDiskSpace()
        const activeSnapshotId = await this.snapshotEngine.getActiveSnapshotId()
        const resolution = this.sessionManager.getDefaultResolution()
        const buildSha = resolveCloudComputerBuildSha()
        sendJson(res, 200, {
          ok: true,
          computerId: this.authManager.getComputerId(),
          version: resolveCloudComputerDaemonVersion(),
          ...(buildSha !== null ? { buildSha } : {}),
          protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION,
          activeSnapshotId,
          screenWidth: resolution.width,
          screenHeight: resolution.height,
          disk,
          sessions: this.sessionManager.listSessions(),
          snapshotState: this.snapshotEngine.getState(),
        })
        return
      }

      if (method === 'POST' && pathname === '/v1/restart') {
        const body = await readJsonBody(req)
        const hasWidth = body.screenWidth !== undefined
        const hasHeight = body.screenHeight !== undefined
        if (hasWidth !== hasHeight) {
          throw new DaemonHttpError(
            400,
            CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
            'screenWidth and screenHeight must be provided together',
          )
        }
        if (hasWidth && hasHeight) {
          await this.sessionManager.setDefaultResolution(Number(body.screenWidth), Number(body.screenHeight))
        }
        await this.lockManager.forceReleaseAll()
        await this.terminalFileController.terminateAllPtys()
        this.desktopController.stopAllFeeds()
        await this.sessionManager.stopAllSessions()
        await this.sessionManager.restartAllSessions()
        const resolution = this.sessionManager.getDefaultResolution()
        sendJson(res, 200, {
          ok: true,
          restarted: true,
          screenWidth: resolution.width,
          screenHeight: resolution.height,
          sessions: this.sessionManager.listSessions(),
        })
        return
      }

      if (pathname === '/v1/sessions') {
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, sessions: this.sessionManager.listSessions() })
          return
        }
        if (method === 'POST') {
          const body = await readJsonBody(req)
          const session = await this.sessionManager.createSession({
            ...(typeof body.id === 'string' ? { id: body.id } : {}),
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(typeof body.width === 'number' ? { width: body.width } : {}),
            ...(typeof body.height === 'number' ? { height: body.height } : {}),
            ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
          })
          sendJson(res, 201, { ok: true, session })
          return
        }
      }

      const sessionMatch = /^\/v1\/sessions\/([^/]+)(?:\/(.*))?$/.exec(pathname)
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]!)
        const subRoute = sessionMatch[2] ?? ''

        if (subRoute === '' && method === 'DELETE') {
          await this.browserController.disconnectSession(sessionId).catch(() => undefined)
          await this.sessionManager.closeSession(sessionId)
          sendJson(res, 200, { ok: true, deletedSessionId: sessionId })
          return
        }

        if (subRoute === 'lock') {
          this.sessionManager.getSession(sessionId)
          if (method === 'GET') {
            sendJson(res, 200, { ok: true, lock: this.lockManager.getLock(sessionId) })
            return
          }
          if (method === 'POST') {
            const body = await readJsonBody(req)
            const actor = parseActor(body)
            const mode =
              body.mode === 'takeover' || body.mode === 'renew' ? body.mode : 'acquire'
            const lock = await this.lockManager.mutateLock({
              sessionId,
              ...actor,
              mode,
              ...(typeof body.activity === 'boolean' ? { activity: body.activity } : {}),
            })
            sendJson(res, 200, { ok: true, lock })
            return
          }
          if (method === 'DELETE') {
            const body = await readJsonBody(req)
            const actor = parseActor(body)
            const lock = await this.lockManager.release({
              sessionId,
              actorId: actor.actorId,
              ...(actor.expectedRevision !== undefined
                ? { expectedRevision: actor.expectedRevision }
                : {}),
            })
            sendJson(res, 200, { ok: true, lock })
            return
          }
        }

        if (subRoute === 'desktop/stream' && method === 'GET') {
          const fps = Number(url.searchParams.get('fps') ?? '4')
          const ac = new AbortController()
          req.once('close', () => ac.abort())
          res.once('close', () => ac.abort())
          req.socket?.setNoDelay?.(true)
          const { stream, close } = this.desktopController.openMjpegStream(
            sessionId,
            fps,
            ac.signal,
          )
          res.writeHead(200, {
            'content-type': MJPEG_CONTENT_TYPE,
            'cache-control': 'no-store, no-cache',
            connection: 'close',
          })
          const reader = stream.getReader()
          try {
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              if (value && !res.write(value)) {
                // Respect TCP backpressure so DesktopController drops stale frames instead of
                // piling megabytes into the kernel send queue; abort if a viewer stalls >15s.
                const drained = await waitForResponseDrain(res, ac.signal, 15_000)
                if (!drained) {
                  ac.abort()
                  break
                }
              }
            }
          } catch {
            // Client disconnected or stalled.
          } finally {
            close()
            if (!res.writableEnded) {
              res.end()
            }
          }
          return
        }

        if (subRoute === 'desktop/screenshot' && method === 'GET') {
          const png = await this.desktopController.captureScreenshot(sessionId)
          res.writeHead(200, {
            'content-type': 'image/png',
            'cache-control': 'no-store',
          })
          res.end(png)
          return
        }

        if (subRoute === 'desktop/actions' && method === 'POST') {
          const body = await readJsonBody(req)
          const actor = parseActor(body)
          const steps = Array.isArray(body.steps)
            ? (body.steps as DesktopActionInput[])
            : [body as unknown as DesktopActionInput]
          const result = await this.desktopController.performActions(sessionId, actor, steps)
          sendJson(res, 200, { ok: true, ...result })
          return
        }

        if (subRoute === 'desktop/clipboard') {
          if (method === 'GET') {
            const text = await this.desktopController.readClipboard(sessionId)
            sendJson(res, 200, { ok: true, text })
            return
          }
          if (method === 'POST') {
            const body = await readJsonBody(req)
            const actor = parseActor(body)
            const lock = await this.desktopController.writeClipboard(
              sessionId,
              actor,
              String(body.text ?? ''),
            )
            sendJson(res, 200, { ok: true, lock })
            return
          }
        }

        if (subRoute === 'browser/call' && method === 'POST') {
          const body = await readJsonBody(req)
          const actor = parseActor(body)
          const action = String(body.action ?? '') as BrowserActionName
          if (!action) {
            throw new DaemonHttpError(
              400,
              CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
              'browser action is required',
            )
          }
          const result = await this.browserController.call(sessionId, {
            action,
            ...(body.args && typeof body.args === 'object'
              ? { args: body.args as Record<string, unknown> }
              : {}),
            ...actor,
          })
          sendJson(res, 200, result)
          return
        }

        if (subRoute === 'terminal/exec' && method === 'POST') {
          const body = await readJsonBody(req)
          const actor = parseActor(body)
          const result = await this.terminalFileController.exec(sessionId, {
            command: String(body.command ?? ''),
            ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
            ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
            ...actor,
          })
          sendJson(res, 200, result)
          return
        }

        if (subRoute === 'terminal/pty') {
          if (method === 'POST') {
            const body = await readJsonBody(req)
            const actor = parseActor(body)
            if (typeof body.ptyId === 'string' && body.ptyId) {
              const result = await this.terminalFileController.writePty({
                sessionId,
                ptyId: body.ptyId,
                ...(typeof body.input === 'string' ? { input: body.input } : {}),
                ...(typeof body.cols === 'number' ? { cols: body.cols } : {}),
                ...(typeof body.rows === 'number' ? { rows: body.rows } : {}),
                ...actor,
              })
              sendJson(res, 200, { ok: true, ...result })
              return
            }
            const started = await this.terminalFileController.startPty({
              sessionId,
              ...actor,
              ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
              ...(typeof body.cols === 'number' ? { cols: body.cols } : {}),
              ...(typeof body.rows === 'number' ? { rows: body.rows } : {}),
            })
            sendJson(res, 201, { ok: true, ...started })
            return
          }
          if (method === 'GET') {
            const ptyId = url.searchParams.get('ptyId') ?? ''
            const offset = Number(url.searchParams.get('offset') ?? '0')
            const result = this.terminalFileController.readPty(sessionId, ptyId, offset)
            sendJson(res, 200, { ok: true, ...result })
            return
          }
          if (method === 'DELETE') {
            const body = await readJsonBody(req)
            const actor = parseActor(body)
            const ptyId = String(body.ptyId ?? url.searchParams.get('ptyId') ?? '')
            const result = await this.terminalFileController.killPty({
              sessionId,
              ptyId,
              ...actor,
            })
            sendJson(res, 200, { ok: true, ...result })
            return
          }
        }

        if (subRoute === 'files/raw') {
          if (method === 'GET') {
            const targetPath = url.searchParams.get('path') ?? ''
            const autoArchive = url.searchParams.get('autoArchive') === '1'
            const exclude = url.searchParams.getAll('exclude').filter((item) => item.trim() !== '')
            const result = await this.terminalFileController.readFileRaw(sessionId, targetPath, {
              autoArchive,
              ...(exclude.length > 0 ? { exclude } : {}),
            })
            if (result.kind === 'directory') {
              res.writeHead(200, {
                'content-type': 'application/gzip',
                'content-length': String(result.archive.byteLength),
                'cache-control': 'no-store',
                'x-cc-entry-kind': 'directory',
                'x-cc-resolved-path': encodeURIComponent(result.path),
                'x-cc-files-packed': String(result.filesPacked),
                'x-cc-total-bytes': String(result.totalBytes),
              })
              res.end(result.archive)
              return
            }
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': String(result.size),
              'cache-control': 'no-store',
              'x-cc-entry-kind': 'file',
              'x-cc-resolved-path': encodeURIComponent(result.path),
              'x-cc-file-size': String(result.size),
              'x-cc-file-mode': result.mode.toString(8),
            })
            await new Promise<void>((resolveStream, rejectStream) => {
              const stream = result.createStream()
              stream.once('error', (err) => {
                if (!res.writableEnded) res.destroy(err)
                rejectStream(err)
              })
              res.once('finish', () => resolveStream())
              res.once('close', () => resolveStream())
              stream.pipe(res)
            })
            return
          }
          if (method === 'PUT') {
            const targetPath = url.searchParams.get('path') ?? ''
            const actor = parseActorFromHeaders(req)
            const mode = parseOctalModeHeader(req)
            const result = await this.terminalFileController.writeFileRaw(
              sessionId,
              actor,
              targetPath,
              req as AsyncIterable<Buffer>,
              ...(mode !== undefined ? [{ mode }] : []),
            )
            sendJson(res, 200, { ok: true, kind: 'file', ...result })
            return
          }
        }

        if (subRoute === 'files/archive') {
          if (method === 'GET') {
            const targetPath = url.searchParams.get('path') ?? '.'
            const exclude = url.searchParams.getAll('exclude').filter((item) => item.trim() !== '')
            const result = await this.terminalFileController.packArchive(sessionId, targetPath, {
              ...(exclude.length > 0 ? { exclude } : {}),
            })
            res.writeHead(200, {
              'content-type': 'application/gzip',
              'content-length': String(result.archive.byteLength),
              'cache-control': 'no-store',
              'x-cc-entry-kind': 'directory',
              'x-cc-resolved-path': encodeURIComponent(result.path),
              'x-cc-files-packed': String(result.filesPacked),
              'x-cc-total-bytes': String(result.totalBytes),
            })
            res.end(result.archive)
            return
          }
          if (method === 'PUT') {
            const targetPath = url.searchParams.get('path') ?? '.'
            const actor = parseActorFromHeaders(req)
            const archive = await readRawBody(req)
            const result = await this.terminalFileController.extractArchive(
              sessionId,
              actor,
              targetPath,
              archive,
            )
            sendJson(res, 200, { ok: true, kind: 'directory', ...result })
            return
          }
        }

        if (subRoute === 'files') {
          if (method === 'GET') {
            const mode = url.searchParams.get('mode') ?? 'read'
            const targetPath = url.searchParams.get('path') ?? '.'
            if (mode === 'list') {
              const result = await this.terminalFileController.listFiles(sessionId, targetPath)
              sendJson(res, 200, { ok: true, ...result })
              return
            }
            const result = await this.terminalFileController.readFile(sessionId, targetPath)
            sendJson(res, 200, { ok: true, ...result })
            return
          }
          if (method === 'PUT') {
            const body = await readJsonBody(req)
            const actor = parseActor(body)
            const result = await this.terminalFileController.writeFile(
              sessionId,
              actor,
              String(body.path ?? ''),
              String(body.content ?? ''),
            )
            sendJson(res, 200, { ok: true, ...result })
            return
          }
        }
      }

      if (pathname === '/v1/snapshots') {
        if (method === 'GET') {
          const snapshots = await this.snapshotEngine.listSnapshots()
          const activeSnapshotId = await this.snapshotEngine.getActiveSnapshotId()
          sendJson(res, 200, { ok: true, activeSnapshotId, snapshots })
          return
        }
        if (method === 'POST') {
          const body = await readJsonBody(req)
          const snapshot = await this.snapshotEngine.createSnapshot({
            name: String(body.name ?? ''),
            ...(typeof body.description === 'string' ? { description: body.description } : {}),
          })
          sendJson(res, 201, { ok: true, snapshot })
          return
        }
      }

      const snapJumpMatch = /^\/v1\/snapshots\/([^/]+)\/jump$/.exec(pathname)
      if (snapJumpMatch && method === 'POST') {
        const snapId = decodeURIComponent(snapJumpMatch[1]!)
        const result = await this.snapshotEngine.jumpToSnapshot(snapId)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      const snapMatch = /^\/v1\/snapshots\/([^/]+)$/.exec(pathname)
      if (snapMatch && method === 'DELETE') {
        const snapId = decodeURIComponent(snapMatch[1]!)
        const result = await this.snapshotEngine.deleteSnapshot(snapId)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      sendJson(
        res,
        404,
        formatErrorResponse(
          CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
          `Route not found: ${method} ${pathname}`,
        ),
      )
    } catch (error) {
      if (error instanceof DaemonHttpError) {
        sendJson(
          res,
          error.statusCode,
          formatErrorResponse(error.errorCode, error.message, error.lock),
        )
        return
      }
      sendJson(
        res,
        500,
        formatErrorResponse(
          CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          error instanceof Error ? error.message : String(error),
        ),
      )
    }
  }
}

function waitForResponseDrain(
  res: ServerResponse,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<boolean> {
  if (signal.aborted || res.destroyed || res.writableEnded) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      res.off('drain', onDrain)
      res.off('close', onClose)
      res.off('error', onClose)
      signal.removeEventListener('abort', onClose)
      resolve(ok)
    }
    const onDrain = () => finish(true)
    const onClose = () => finish(false)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref()
    res.once('drain', onDrain)
    res.once('close', onClose)
    res.once('error', onClose)
    signal.addEventListener('abort', onClose, { once: true })
  })
}

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isEntrypoint) {
  const daemon = new CloudComputerDaemon()
  const shutdown = async () => {
    await daemon.stop()
    process.exit(0)
  }
  process.once('SIGTERM', () => void shutdown())
  process.once('SIGINT', () => void shutdown())
  daemon
    .start()
    .then(({ host, port }) => {
      console.info(`[cloud-computer] Daemon listening on http://${host}:${port}`)
    })
    .catch((error) => {
      console.error('[cloud-computer] Failed to start daemon:', error)
      process.exit(1)
    })
}
