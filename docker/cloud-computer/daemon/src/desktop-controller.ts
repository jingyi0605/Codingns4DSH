import { spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  DaemonHttpError,
  type SessionLockActorType,
  type SessionLockState,
} from './contracts.js'
import type { LockManager } from './lock-manager.js'
import {
  buildSessionEnv,
  getOperationalIdentity,
  type DesktopSessionRuntime,
  type SessionManager,
} from './session-manager.js'

export type DesktopActionKind =
  | 'screenshot'
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'move'
  | 'drag'
  | 'type'
  | 'key'
  | 'scroll'
  | 'wait'
  | 'open_app'
  | 'clipboard_read'
  | 'clipboard_write'

export interface DesktopActionInput {
  readonly action: DesktopActionKind
  readonly x?: number
  readonly y?: number
  readonly x2?: number
  readonly y2?: number
  readonly path?: readonly { readonly x: number; readonly y: number }[]
  readonly button?: 'left' | 'middle' | 'right'
  readonly count?: number
  readonly holdDurationMs?: number
  readonly modifiers?: string
  readonly text?: string
  readonly key?: string
  readonly direction?: 'up' | 'down' | 'left' | 'right'
  readonly amount?: number
  readonly durationMs?: number
  readonly app?: 'chromium' | 'thunar' | 'terminal' | 'editor'
  readonly args?: readonly string[]
}

export interface DesktopActorContext {
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly expectedRevision?: number
}

export interface RunCommandOptions {
  readonly env: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly captureStdout?: boolean
  readonly failOnStderr?: boolean
  readonly signal?: AbortSignal
}

export type BoxCommandRunner = (
  session: DesktopSessionRuntime,
  command: string,
  args: readonly string[],
  options: RunCommandOptions,
) => Promise<Buffer>

export type MjpegFeedFactory = (
  session: DesktopSessionRuntime,
  fps: number,
  onFrame: (frame: Buffer) => void,
  onError: (error: Error) => void,
) => () => void

export const MJPEG_BOUNDARY = 'cloud-computer-frame'
export const MJPEG_CONTENT_TYPE = `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`
const MAX_STREAM_VIEWERS = 4
const MAX_CLIPBOARD_BYTES = 4_000_000

const KEY_ALIASES: Record<string, string> = {
  enter: 'Return',
  return: 'Return',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  backspace: 'BackSpace',
  delete: 'Delete',
  del: 'Delete',
  space: 'space',
  spacebar: 'space',
  home: 'Home',
  end: 'End',
  insert: 'Insert',
  pageup: 'Prior',
  pagedown: 'Next',
  arrowleft: 'Left',
  left: 'Left',
  arrowright: 'Right',
  right: 'Right',
  arrowup: 'Up',
  up: 'Up',
  arrowdown: 'Down',
  down: 'Down',
  control: 'ctrl',
  controlormeta: 'ctrl',
  command: 'super',
  cmd: 'super',
  meta: 'super',
  '-': 'minus',
  '=': 'equal',
  '+': 'plus',
  '[': 'bracketleft',
  ']': 'bracketright',
  ';': 'semicolon',
  "'": 'apostrophe',
  ',': 'comma',
  '.': 'period',
  '/': 'slash',
  '\\': 'backslash',
  '`': 'grave',
}

export function normalizeXKey(key: string): string {
  const parts =
    key === '+'
      ? ['+']
      : key.endsWith('++')
        ? [...key.slice(0, -2).split('+'), '+']
        : key.split('+')
  return parts
    .map(
      (part) =>
        KEY_ALIASES[part.toLowerCase()] ??
        (/^f(?:[1-9]|[12]\d|3[0-5])$/i.test(part) ? part.toUpperCase() : part),
    )
    .join('+')
}

function defaultCommandRunner(
  session: DesktopSessionRuntime,
  command: string,
  args: readonly string[],
  options: RunCommandOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason instanceof Error ? options.signal.reason : new Error('Aborted'))
      return
    }
    const identity = getOperationalIdentity()
    const child = spawn(command, [...args], {
      env: options.env,
      cwd: options.cwd ?? session.cwd,
      ...identity,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout: Buffer[] = []
    let stderr = ''
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      child.kill('SIGTERM')
      killTimer = setTimeout(() => child.kill('SIGKILL'), 500)
      killTimer.unref()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4_000)
    })
    child.once('error', (error) => {
      options.signal?.removeEventListener('abort', onAbort)
      clearTimeout(killTimer)
      reject(error)
    })
    child.once('close', (code) => {
      options.signal?.removeEventListener('abort', onAbort)
      clearTimeout(killTimer)
      if (options.signal?.aborted) {
        reject(options.signal.reason instanceof Error ? options.signal.reason : new Error('Aborted'))
        return
      }
      if (code === 0 && !(options.failOnStderr && stderr.trim())) {
        resolve(options.captureStdout ? Buffer.concat(stdout) : Buffer.alloc(0))
      } else {
        reject(new Error(`${command} exited ${code ?? 'null'}${stderr ? `: ${stderr.trim()}` : ''}`))
      }
    })
  })
}

function defaultMjpegFeedFactory(
  session: DesktopSessionRuntime,
  fps: number,
  onFrame: (frame: Buffer) => void,
  onError: (error: Error) => void,
): () => void {
  const identity = getOperationalIdentity()
  const child = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-f',
      'x11grab',
      '-framerate',
      String(fps),
      '-video_size',
      `${session.width}x${session.height}`,
      '-i',
      `:${session.display}`,
      '-an',
      '-c:v',
      'mjpeg',
      '-threads',
      '1',
      '-q:v',
      '5',
      '-f',
      'mpjpeg',
      '-boundary_tag',
      MJPEG_BOUNDARY,
      'pipe:1',
    ],
    {
      env: buildSessionEnv(session),
      ...identity,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )

  let stopped = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(startupTimer)
    child.stdout?.destroy()
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), 500)
    killTimer.unref()
  }

  const startupTimer = setTimeout(() => {
    if (!stopped) onError(new Error('MJPEG frame stream did not start in time'))
  }, 15_000)

  child.once('error', (error) => {
    if (!stopped) onError(error)
  })
  child.once('close', () => {
    clearTimeout(killTimer)
    clearTimeout(startupTimer)
    if (!stopped) onError(new Error('MJPEG encoder exited'))
  })

  void (async () => {
    let pending: Buffer = Buffer.alloc(0)
    try {
      if (!child.stdout) return
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        if (stopped) break
        pending = Buffer.concat([pending, chunk])
        for (;;) {
          const headerEnd = pending.indexOf('\r\n\r\n')
          if (headerEnd < 0) {
            if (pending.length > 4096) throw new Error('Invalid MJPEG frame header')
            break
          }
          const headerText = pending.subarray(0, headerEnd).toString('ascii')
          const length = Number(/Content-length:\s*(\d+)/i.exec(headerText)?.[1])
          if (!Number.isSafeInteger(length) || length < 4 || length > 32 * 1024 * 1024) {
            throw new Error('Invalid MJPEG frame length')
          }
          const frameEnd = headerEnd + 4 + length
          if (pending.length < frameEnd) break
          const jpeg = pending.subarray(headerEnd + 4, frameEnd)
          const framed = Buffer.concat([
            Buffer.from(
              `--${MJPEG_BOUNDARY}\r\nContent-type: image/jpeg\r\nContent-length: ${length}\r\n\r\n`,
            ),
            jpeg,
            Buffer.from('\r\n'),
          ])
          pending = pending.subarray(frameEnd)
          clearTimeout(startupTimer)
          onFrame(framed)
        }
      }
    } catch (error) {
      if (!stopped) {
        onError(error instanceof Error ? error : new Error(String(error)))
      }
    }
  })()

  return stop
}

interface MjpegSubscriber {
  next?: Buffer | undefined
  wake?: (() => void) | undefined
  close?: (() => void) | undefined
  closed: boolean
  error?: Error | undefined
}

interface ActiveFeed {
  fps: number
  subscribers: Set<MjpegSubscriber>
  latest?: Buffer | undefined
  stopped: boolean
  stop: () => void
}

export interface DesktopControllerOptions {
  readonly sessionManager: SessionManager
  readonly lockManager: LockManager
  readonly screenLaunchPath?: string
  readonly runCommand?: BoxCommandRunner
  readonly mjpegFeedFactory?: MjpegFeedFactory
  readonly captureScreenshotFn?: (
    session: DesktopSessionRuntime,
    signal?: AbortSignal,
  ) => Promise<Buffer>
}

export class DesktopController {
  private readonly sessionManager: SessionManager
  private readonly lockManager: LockManager
  private readonly screenLaunchPath: string
  private readonly runCommand: BoxCommandRunner
  private readonly mjpegFeedFactory: MjpegFeedFactory
  private readonly captureScreenshotOverride?: (
    session: DesktopSessionRuntime,
    signal?: AbortSignal,
  ) => Promise<Buffer>
  private readonly feeds = new Map<string, ActiveFeed>()
  private readonly clipboardOwners = new Map<string, ChildProcess>()

  constructor(options: DesktopControllerOptions) {
    this.sessionManager = options.sessionManager
    this.lockManager = options.lockManager
    this.screenLaunchPath =
      options.screenLaunchPath ?? '/usr/lib/cloud-computer/bin/screen-launch'
    this.runCommand = options.runCommand ?? defaultCommandRunner
    this.mjpegFeedFactory = options.mjpegFeedFactory ?? defaultMjpegFeedFactory
    if (options.captureScreenshotFn !== undefined) {
      this.captureScreenshotOverride = options.captureScreenshotFn
    }
  }

  async captureScreenshot(sessionId: string, signal?: AbortSignal): Promise<Buffer> {
    const session = this.sessionManager.getSession(sessionId)
    if (session.state !== 'ready') {
      throw new DaemonHttpError(
        503,
        CLOUD_COMPUTER_ERROR_CODES.DESKTOP_UNAVAILABLE,
        `Desktop session ${sessionId} is not ready (${session.state})`,
      )
    }
    if (this.captureScreenshotOverride) {
      return await this.captureScreenshotOverride(session, signal)
    }
    const deadline = AbortSignal.timeout(10_000)
    const combinedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
    return await this.runCommand(
      session,
      'import',
      ['-display', `:${session.display}`, '-window', 'root', 'png:-'],
      {
        env: buildSessionEnv(session),
        captureStdout: true,
        signal: combinedSignal,
      },
    )
  }

  openMjpegStream(
    sessionId: string,
    requestedFps: number,
    signal: AbortSignal,
  ): { stream: ReadableStream<Uint8Array>; close: () => void } {
    const session = this.sessionManager.getSession(sessionId)
    if (session.state !== 'ready') {
      throw new DaemonHttpError(
        503,
        CLOUD_COMPUTER_ERROR_CODES.DESKTOP_UNAVAILABLE,
        `Desktop session ${sessionId} is not ready (${session.state})`,
      )
    }

    const fps = Math.max(1, Math.min(10, Math.round(requestedFps || 4)))
    let feed = this.feeds.get(sessionId)
    if (feed && feed.subscribers.size >= MAX_STREAM_VIEWERS) {
      throw new DaemonHttpError(
        429,
        CLOUD_COMPUTER_ERROR_CODES.DESKTOP_UNAVAILABLE,
        'Too many active desktop viewers',
      )
    }
    if (!feed || feed.stopped) {
      feed = this.startFeed(session, fps)
      this.feeds.set(sessionId, feed)
    }

    const currentFeed = feed
    const subscriber: MjpegSubscriber = { closed: false }
    if (currentFeed.latest) {
      subscriber.next = currentFeed.latest
    }
    currentFeed.subscribers.add(subscriber)
    this.sessionManager.adjustViewerCount(sessionId, 1)

    const cleanup = () => {
      if (subscriber.closed) return
      subscriber.closed = true
      subscriber.next = undefined
      signal.removeEventListener('abort', onAbort)
      currentFeed.subscribers.delete(subscriber)
      this.sessionManager.adjustViewerCount(sessionId, -1)
      subscriber.wake?.()
      subscriber.wake = undefined
      if (currentFeed.subscribers.size === 0) {
        currentFeed.stop()
      }
    }
    subscriber.close = cleanup

    const onAbort = () => {
      subscriber.error =
        signal.reason instanceof Error ? signal.reason : new Error('Stream aborted')
      cleanup()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()

    const waitForFrame = async (): Promise<void> => {
      while (!subscriber.next && !subscriber.closed && !subscriber.error) {
        await new Promise<void>((resolve) => {
          subscriber.wake = resolve
        })
        subscriber.wake = undefined
      }
      if (subscriber.error) throw subscriber.error
    }

    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            await waitForFrame()
            if (subscriber.closed) {
              controller.close()
              return
            }
            const frame = subscriber.next
            subscriber.next = undefined
            if (frame) controller.enqueue(frame)
          } catch (error) {
            controller.error(error)
            cleanup()
          }
        },
        cancel: cleanup,
      },
      { highWaterMark: 0 },
    )

    return { stream, close: cleanup }
  }

  hasActiveFeed(sessionId: string): boolean {
    const feed = this.feeds.get(sessionId)
    return Boolean(feed && !feed.stopped && feed.subscribers.size > 0)
  }

  stopAllFeeds(): void {
    for (const feed of this.feeds.values()) {
      feed.stop()
    }
    this.feeds.clear()
    for (const owner of this.clipboardOwners.values()) {
      owner.kill()
    }
    this.clipboardOwners.clear()
  }

  async performActions(
    sessionId: string,
    actor: DesktopActorContext,
    steps: readonly DesktopActionInput[],
  ): Promise<{ lock: SessionLockState; screenshotBase64?: string }> {
    const session = this.sessionManager.getSession(sessionId)
    if (session.state !== 'ready') {
      throw new DaemonHttpError(
        503,
        CLOUD_COMPUTER_ERROR_CODES.DESKTOP_UNAVAILABLE,
        `Desktop session ${sessionId} is not ready (${session.state})`,
      )
    }

    const lock = await this.lockManager.assertWriteAccess({
      sessionId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorLabel: actor.actorLabel,
      ...(actor.expectedRevision !== undefined ? { expectedRevision: actor.expectedRevision } : {}),
    })

    const abortController = new AbortController()
    const unregister = this.lockManager.registerActiveOperation(
      sessionId,
      lock.holderId!,
      'desktop',
      () => {
        abortController.abort(new Error('Desktop operation aborted by lock takeover'))
      },
    )

    try {
      for (const step of steps) {
        abortController.signal.throwIfAborted()
        await this.executeStepWithReleaseGuard(session, step, abortController.signal)
      }
      const png = await this.captureScreenshot(sessionId, abortController.signal).catch(() => null)
      return {
        lock: this.lockManager.getLock(sessionId),
        ...(png ? { screenshotBase64: png.toString('base64') } : {}),
      }
    } finally {
      unregister()
    }
  }

  async readClipboard(sessionId: string): Promise<string> {
    const session = this.sessionManager.getSession(sessionId)
    const env = buildSessionEnv(session)
    const buf = await this.runCommand(
      session,
      'xclip',
      ['-selection', 'clipboard', '-out', '-target', 'UTF8_STRING'],
      {
        env,
        captureStdout: true,
        signal: AbortSignal.timeout(2_000),
      },
    ).catch(() => Buffer.alloc(0))
    return buf.toString('utf8')
  }

  async writeClipboard(
    sessionId: string,
    actor: DesktopActorContext,
    text: string,
  ): Promise<SessionLockState> {
    const session = this.sessionManager.getSession(sessionId)
    const lock = await this.lockManager.assertWriteAccess({
      sessionId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorLabel: actor.actorLabel,
      ...(actor.expectedRevision !== undefined ? { expectedRevision: actor.expectedRevision } : {}),
    })

    const payload = Buffer.from(text.replace(/\r\n?/g, '\n'), 'utf8')
    if (payload.byteLength > MAX_CLIPBOARD_BYTES) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Clipboard text exceeds maximum size',
      )
    }

    const previousOwner = this.clipboardOwners.get(sessionId)
    if (previousOwner) {
      previousOwner.kill()
      this.clipboardOwners.delete(sessionId)
    }

    const env = buildSessionEnv(session)
    const identity = getOperationalIdentity()
    const owner = spawn(
      'xclip',
      ['-selection', 'clipboard', '-in', '-target', 'UTF8_STRING', '-quiet'],
      {
        env,
        ...identity,
        stdio: ['pipe', 'ignore', 'ignore'],
      },
    )
    owner.stdin?.on('error', () => undefined)
    owner.stdin?.end(payload)
    this.clipboardOwners.set(sessionId, owner)
    owner.once('exit', () => {
      if (this.clipboardOwners.get(sessionId) === owner) {
        this.clipboardOwners.delete(sessionId)
      }
    })
    return lock
  }

  async openApp(
    sessionId: string,
    actor: DesktopActorContext,
    app: 'chromium' | 'thunar' | 'terminal' | 'editor',
    args: readonly string[] = [],
  ): Promise<SessionLockState> {
    const result = await this.performActions(sessionId, actor, [
      { action: 'open_app', app, args },
    ])
    return result.lock
  }

  private startFeed(session: DesktopSessionRuntime, fps: number): ActiveFeed {
    const feed: ActiveFeed = {
      fps,
      subscribers: new Set(),
      stopped: false,
      stop: () => undefined,
    }
    const stopUnderlying = this.mjpegFeedFactory(
      session,
      fps,
      (frame) => {
        if (feed.stopped) return
        feed.latest = frame
        for (const subscriber of feed.subscribers) {
          subscriber.next = frame
          subscriber.wake?.()
        }
      },
      (error) => {
        for (const subscriber of feed.subscribers) {
          subscriber.next = undefined
          subscriber.error = error
          subscriber.wake?.()
        }
        feed.stop()
      },
    )
    feed.stop = () => {
      if (feed.stopped) return
      feed.stopped = true
      if (this.feeds.get(session.id) === feed) {
        this.feeds.delete(session.id)
      }
      feed.latest = undefined
      stopUnderlying()
      for (const subscriber of [...feed.subscribers]) {
        subscriber.close?.()
      }
      feed.subscribers.clear()
    }
    return feed
  }

  private async executeStepWithReleaseGuard(
    session: DesktopSessionRuntime,
    step: DesktopActionInput,
    signal: AbortSignal,
  ): Promise<void> {
    const env = buildSessionEnv(session)
    try {
      await this.executeStep(session, step, env, signal)
    } finally {
      if (signal.aborted && step.action !== 'wait' && step.action !== 'screenshot') {
        // Release all X11 keycodes and mouse buttons so an interrupted xdotool leaves no stuck keys.
        const keycodes = Array.from({ length: 248 }, (_, index) =>
          String(index + 8).padStart(3, '0'),
        )
        await this.runCommand(
          session,
          'xdotool',
          ['keyup', '--delay', '0', ...keycodes, 'mouseup', '1', 'mouseup', '2', 'mouseup', '3'],
          { env },
        ).catch(() => undefined)
      }
    }
  }

  private async executeStep(
    session: DesktopSessionRuntime,
    step: DesktopActionInput,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
  ): Promise<void> {
    const button = step.button === 'right' ? '3' : step.button === 'middle' ? '2' : '1'
    const modifiers = step.modifiers ? step.modifiers.split('+').filter(Boolean) : []
    const held = modifiers.flatMap((mod) => ['keydown', normalizeXKey(mod)])
    const released = [...modifiers].reverse().flatMap((mod) => ['keyup', normalizeXKey(mod)])
    const position =
      step.x !== undefined && step.y !== undefined
        ? ['mousemove', String(Math.round(step.x)), String(Math.round(step.y))]
        : []

    switch (step.action) {
      case 'screenshot':
        return
      case 'move':
        if (position.length > 0) {
          await this.runCommand(session, 'xdotool', position, { env, signal })
        }
        return
      case 'click':
      case 'double_click':
      case 'right_click': {
        const effectiveButton = step.action === 'right_click' ? '3' : button
        const repeat = step.action === 'double_click' ? 2 : (step.count ?? 1)
        if (step.holdDurationMs !== undefined && step.action === 'click') {
          await this.runCommand(
            session,
            'xdotool',
            [...position, ...held, 'mousedown', effectiveButton],
            { env, signal },
          )
          try {
            await delay(step.holdDurationMs, undefined, { signal })
          } finally {
            await this.runCommand(session, 'xdotool', ['mouseup', effectiveButton, ...released], {
              env,
            }).catch(() => undefined)
          }
          return
        }
        await this.runCommand(
          session,
          'xdotool',
          [
            ...position,
            ...held,
            'click',
            '--repeat',
            String(repeat),
            '--delay',
            '120',
            effectiveButton,
            ...released,
          ],
          { env, signal },
        )
        return
      }
      case 'drag': {
        const points = step.path?.length
          ? step.path
          : [
              { x: step.x ?? 0, y: step.y ?? 0 },
              { x: step.x2 ?? step.x ?? 0, y: step.y2 ?? step.y ?? 0 },
            ]
        const first = points[0]!
        const moves = points
          .slice(1)
          .flatMap((pt) => ['mousemove', String(Math.round(pt.x)), String(Math.round(pt.y))])
        await this.runCommand(
          session,
          'xdotool',
          [
            'mousemove',
            String(Math.round(first.x)),
            String(Math.round(first.y)),
            ...held,
            'mousedown',
            button,
            ...moves,
            'mouseup',
            button,
            ...released,
          ],
          { env, signal },
        )
        return
      }
      case 'type': {
        const text = step.text ?? ''
        const lines = text.replace(/\r\n?/g, '\n').split('\n')
        for (let i = 0; i < lines.length; i += 1) {
          if (i > 0) {
            await this.runCommand(session, 'xdotool', ['key', '--clearmodifiers', 'Return'], {
              env,
              signal,
              failOnStderr: true,
            })
          }
          const line = lines[i]
          if (line) {
            await this.runCommand(
              session,
              'xdotool',
              ['type', '--clearmodifiers', '--delay', '2', '--', line],
              { env: { ...env, LC_ALL: 'C.UTF-8' }, signal, failOnStderr: true },
            )
          }
        }
        return
      }
      case 'key': {
        if (!step.key) return
        const combo = normalizeXKey([...modifiers, step.key].join('+'))
        await this.runCommand(session, 'xdotool', ['key', '--clearmodifiers', combo], {
          env,
          signal,
          failOnStderr: true,
        })
        return
      }
      case 'scroll': {
        const dirMap = { up: '4', down: '5', left: '6', right: '7' } as const
        const scrollBtn = dirMap[step.direction ?? 'down']
        await this.runCommand(
          session,
          'xdotool',
          [
            ...position,
            ...held,
            'click',
            '--repeat',
            String(step.amount ?? 3),
            '--delay',
            '30',
            scrollBtn,
            ...released,
          ],
          { env, signal },
        )
        return
      }
      case 'wait':
        await delay(Math.max(0, Math.min(30_000, step.durationMs ?? 500)), undefined, { signal })
        return
      case 'open_app': {
        const app = step.app ?? 'terminal'
        if (app === 'chromium') {
          await this.sessionManager.ensureBrowserRunning(session.id)
          if (step.args?.length) {
            const child = this.sessionManager.spawnBoxProcess(
              session,
              this.screenLaunchPath,
              ['chromium', ...step.args],
              { detached: true, stdio: 'ignore' },
            )
            child.unref()
          }
          return
        }
        const child = this.sessionManager.spawnBoxProcess(
          session,
          this.screenLaunchPath,
          [app, ...(step.args ?? [])],
          { detached: true, stdio: 'ignore' },
        )
        child.unref()
        return
      }
      case 'clipboard_read':
      case 'clipboard_write':
        return
    }
  }
}
