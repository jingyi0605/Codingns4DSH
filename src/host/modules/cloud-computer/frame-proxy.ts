import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLOUD_COMPUTER_DEFAULT_SESSION_ID,
  CLOUD_COMPUTER_ERROR_CODES,
} from '../../../shared/contracts/cloud-computer.js'
import { CloudComputerClientError, CloudComputerHttpClient } from './client.js'
import type { CloudComputerService } from './service.js'

const DEFAULT_SCREENSHOT_DIR = join(tmpdir(), 'codingns-cloud-computer-screenshots')
const DEFAULT_MAX_ARTIFACTS = 50
const DEFAULT_MAX_ARTIFACT_AGE_MS = 30 * 60_000

export interface SaveScreenshotArtifactOptions {
  readonly artifactRoot?: string
  readonly prefix?: string
  readonly maxArtifacts?: number
  readonly maxArtifactAgeMs?: number
}

export interface SaveScreenshotArtifactResult {
  readonly path: string
  readonly bytesWritten: number
}

/**
 * Writes a PNG screenshot into a controlled Host temporary directory and prunes
 * older artifacts to prevent unbounded disk growth.
 */
export async function saveScreenshotArtifact(
  png: Uint8Array,
  options: SaveScreenshotArtifactOptions = {},
): Promise<SaveScreenshotArtifactResult> {
  const root = options.artifactRoot?.trim() || DEFAULT_SCREENSHOT_DIR
  const maxArtifacts = Math.max(1, options.maxArtifacts ?? DEFAULT_MAX_ARTIFACTS)
  const maxAgeMs = Math.max(1_000, options.maxArtifactAgeMs ?? DEFAULT_MAX_ARTIFACT_AGE_MS)
  const prefix = (options.prefix ?? 'cc-shot').replace(/[^a-zA-Z0-9_-]/g, '') || 'cc-shot'

  await mkdir(root, { recursive: true, mode: 0o700 })

  const fileName = `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}.png`
  const targetPath = join(root, fileName)
  const tempPath = `${targetPath}.${process.pid}.tmp`
  await writeFile(tempPath, png, { mode: 0o600 })
  await rename(tempPath, targetPath)

  await pruneOldArtifacts(root, maxArtifacts, maxAgeMs, targetPath).catch(() => undefined)
  return { path: targetPath, bytesWritten: png.byteLength }
}

async function pruneOldArtifacts(
  root: string,
  maxArtifacts: number,
  maxAgeMs: number,
  keepPath: string,
): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true })
  const now = Date.now()
  const files: Array<{ path: string; mtimeMs: number }> = []

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.png')) continue
    const fullPath = join(root, entry.name)
    if (fullPath === keepPath) {
      files.push({ path: fullPath, mtimeMs: now })
      continue
    }
    const info = await stat(fullPath).catch(() => null)
    if (!info) continue
    if (now - info.mtimeMs > maxAgeMs) {
      await rm(fullPath, { force: true }).catch(() => undefined)
    } else {
      files.push({ path: fullPath, mtimeMs: info.mtimeMs })
    }
  }

  if (files.length > maxArtifacts) {
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const toRemove = files.slice(maxArtifacts)
    await Promise.all(toRemove.map((item) => rm(item.path, { force: true }).catch(() => undefined)))
  }
}

export interface CloudComputerFrameProxyOptions {
  readonly service: CloudComputerService
  readonly client: CloudComputerHttpClient
}

/**
 * Exact-path frame proxy for `/api/codingns/cloud-computer/frame`.
 *
 * Owner authorization is enforced by `connection.fetch.register` (`rpc-host.ts`).
 * Container host/port and Bearer tokens are never exposed to the browser.
 */
export class CloudComputerFrameProxy {
  private readonly activeControllers = new Set<AbortController>()
  private disposed = false

  constructor(private readonly options: CloudComputerFrameProxyOptions) {}

  async handleRequest(request: Request): Promise<Response> {
    if (this.disposed) {
      return jsonError(503, CLOUD_COMPUTER_ERROR_CODES.MODULE_DISABLED, 'Cloud Computer module is disabled')
    }
    if (request.method.toUpperCase() !== 'GET') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { allow: 'GET', 'cache-control': 'no-store' },
      })
    }

    const url = new URL(request.url, 'http://127.0.0.1')
    const computerId = url.searchParams.get('computerId')?.trim() || undefined
    const sessionId = url.searchParams.get('sessionId')?.trim() || CLOUD_COMPUTER_DEFAULT_SESSION_ID
    const mode = url.searchParams.get('mode')?.trim() === 'png' ? 'png' : 'mjpeg'
    const rawFps = Number(url.searchParams.get('fps') ?? '4')
    const fps = Number.isFinite(rawFps) ? Math.max(1, Math.min(10, Math.round(rawFps))) : 4

    let target: { baseUrl: string; accessToken: string }
    try {
      const resolved = await this.options.service.resolveTarget(computerId)
      target = resolved.target
    } catch (error) {
      return mapProxyError(error)
    }

    const controller = new AbortController()
    this.activeControllers.add(controller)
    const onAbort = () => controller.abort(request.signal.reason)
    if (request.signal.aborted) {
      controller.abort(request.signal.reason)
    } else {
      request.signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      if (mode === 'png') {
        const png = await this.options.client.captureScreenshot(target, sessionId, {
          signal: controller.signal,
        })
        return new Response(Buffer.from(png), {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': String(png.byteLength),
            'cache-control': 'no-store, no-cache',
            'x-content-type-options': 'nosniff',
          },
        })
      }

      const upstream = await this.options.client.openDesktopStream(target, sessionId, {
        fps,
        signal: controller.signal,
      })

      const body = upstream.body
        ? wrapAbortableStream(upstream.body, () => {
            this.activeControllers.delete(controller)
            request.signal.removeEventListener('abort', onAbort)
            controller.abort()
          })
        : null

      return new Response(body, {
        status: 200,
        headers: {
          'content-type':
            upstream.headers.get('content-type') ??
            'multipart/x-mixed-replace; boundary=cloud-computer-frame',
          'cache-control': 'no-store, no-cache',
          'x-content-type-options': 'nosniff',
        },
      })
    } catch (error) {
      this.activeControllers.delete(controller)
      request.signal.removeEventListener('abort', onAbort)
      if (controller.signal.aborted && this.disposed) {
        return jsonError(503, CLOUD_COMPUTER_ERROR_CODES.MODULE_DISABLED, 'Cloud Computer module disabled')
      }
      return mapProxyError(error)
    } finally {
      if (mode === 'png') {
        this.activeControllers.delete(controller)
        request.signal.removeEventListener('abort', onAbort)
      }
    }
  }

  abortAll(): void {
    this.disposed = true
    for (const controller of this.activeControllers) {
      controller.abort(new Error('Cloud Computer frame proxy disposed'))
    }
    this.activeControllers.clear()
  }
}

function wrapAbortableStream(
  source: ReadableStream<Uint8Array>,
  onDone: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read()
        if (done) {
          onDone()
          controller.close()
          return
        }
        if (value) controller.enqueue(value)
      } catch (error) {
        onDone()
        controller.error(error)
      }
    },
    async cancel(reason) {
      onDone()
      await reader.cancel(reason).catch(() => undefined)
    },
  })
}

function mapProxyError(error: unknown): Response {
  if (error instanceof CloudComputerClientError) {
    const status =
      error.statusCode ??
      (error.code === CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND
        ? 404
        : error.code === CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED
          ? 401
          : error.code === CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE
            ? 502
            : error.code === CLOUD_COMPUTER_ERROR_CODES.DESKTOP_UNAVAILABLE
              ? 503
              : 500)
    return jsonError(status, error.code, sanitizeErrorMessage(error.message))
  }
  return jsonError(
    502,
    CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
    sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
  )
}

function jsonError(status: number, errorCode: string, detail: string): Response {
  return Response.json(
    {
      ok: false,
      error_code: errorCode,
      detail,
    },
    {
      status,
      headers: {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    },
  )
}

function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/https?:\/\/[^\s/]+/giu, '[redacted-host]')
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]')
    .replace(/cc_tok_[A-Za-z0-9_-]+/gu, '[redacted-token]')
}
