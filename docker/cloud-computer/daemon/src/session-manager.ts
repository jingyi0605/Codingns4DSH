import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname, join } from 'node:path'
import {
  CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH,
  CLOUD_COMPUTER_DEFAULT_SESSION_ID,
  CLOUD_COMPUTER_ERROR_CODES,
  DaemonHttpError,
  type DesktopSessionInfo,
  type DesktopSessionState,
} from './contracts.js'
import type { LockManager } from './lock-manager.js'

const MAX_SLOTS = 32
const SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,47}$/

export interface BoxIdentity {
  readonly uid: number
  readonly gid: number
}

export interface DesktopSessionRuntime {
  readonly id: string
  name: string
  readonly slot: number
  readonly display: number
  readonly cdpPort: number
  width: number
  height: number
  readonly cwd: string
  readonly home: string
  readonly profileDirectory: string
  readonly runtimeDirectory: string
  state: DesktopSessionState
  error: string | null
  viewerCount: number
  browserRunning: boolean
  xvfbProcess: ChildProcess | null
  desktopProcess: ChildProcess | null
  browserProcess: ChildProcess | null
  extraProcesses: Set<ChildProcess>
}

export interface SessionManagerOptions {
  readonly lockManager: LockManager
  readonly storeRoot?: string
  readonly workspaceRoot?: string
  readonly boxHome?: string
  readonly boxUid?: number
  readonly boxGid?: number
  readonly screenLaunchPath?: string
  readonly dryRun?: boolean
  readonly defaultWidth?: number
  readonly defaultHeight?: number
}

export function getOperationalIdentity(uid = 1000, gid = 1000): { uid?: number; gid?: number } {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return { uid, gid }
  }
  return {}
}

const PASSTHROUGH_PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
] as const

export function buildSessionEnv(
  session: DesktopSessionRuntime,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: session.home,
    USER: 'box',
    LOGNAME: 'box',
    LANG: sourceEnv.LANG || 'C.UTF-8',
    PATH: '/usr/lib/cloud-computer/node/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    DISPLAY: `:${session.display}`,
    XDG_RUNTIME_DIR: session.runtimeDirectory,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(session.runtimeDirectory, 'bus')}`,
    XDG_CONFIG_HOME: join(session.home, '.config'),
    XDG_CACHE_HOME: join(session.runtimeDirectory, 'cache'),
    XDG_DATA_HOME: join(session.runtimeDirectory, 'data'),
    XDG_CURRENT_DESKTOP: 'XFCE',
    XDG_SESSION_DESKTOP: 'xfce',
    DESKTOP_SESSION: 'xfce',
    XDG_SESSION_TYPE: 'x11',
    GDK_BACKEND: 'x11',
    GTK_THEME: 'Adwaita',
    CLOUD_COMPUTER_SCREEN_CWD: session.cwd,
    CLOUD_COMPUTER_BROWSER_PROFILE: session.profileDirectory,
    CLOUD_COMPUTER_BROWSER_DEBUG_PORT: String(session.cdpPort),
  }
  for (const key of PASSTHROUGH_PROXY_ENV_KEYS) {
    const value = sourceEnv[key]
    if (typeof value === 'string' && value.trim() !== '') {
      env[key] = value
    }
  }
  return env
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await stat(filePath).catch(() => null)) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

export async function isLocalTcpPortReady(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    let settled = false
    const finish = (ready: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ready)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}

async function terminateChild(child: ChildProcess | null, timeoutMs = 2_500): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolve) => {
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
      setTimeout(done, 300)
    }, timeoutMs)
    child.once('exit', done)
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
  })
}

export class SessionManager {
  private readonly lockManager: LockManager
  private readonly storeRoot: string | undefined
  private readonly workspaceRoot: string
  private readonly boxHome: string
  private readonly boxUid: number
  private readonly boxGid: number
  private readonly screenLaunchPath: string
  private readonly dryRun: boolean
  private defaultWidth: number
  private defaultHeight: number
  private readonly sessions = new Map<string, DesktopSessionRuntime>()
  private readonly usedSlots = new Set<number>()

  constructor(options: SessionManagerOptions) {
    this.lockManager = options.lockManager
    this.storeRoot = options.storeRoot
    this.workspaceRoot = options.workspaceRoot ?? process.env.CLOUD_COMPUTER_WORKSPACE ?? '/workspace'
    this.boxHome = options.boxHome ?? process.env.CLOUD_COMPUTER_BOX_HOME ?? '/home/box'
    this.boxUid = options.boxUid ?? Number(process.env.CLOUD_COMPUTER_BOX_UID ?? '1000')
    this.boxGid = options.boxGid ?? Number(process.env.CLOUD_COMPUTER_BOX_GID ?? '1000')
    this.screenLaunchPath =
      options.screenLaunchPath ?? '/usr/lib/cloud-computer/bin/screen-launch'
    this.dryRun = options.dryRun ?? false
    this.defaultWidth =
      options.defaultWidth ??
      (Number(process.env.CLOUD_COMPUTER_SCREEN_WIDTH) || CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH)
    this.defaultHeight =
      options.defaultHeight ??
      (Number(process.env.CLOUD_COMPUTER_SCREEN_HEIGHT) || CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT)
  }

  async init(): Promise<void> {
    await this.loadPersistedDisplayConfig()
    await this.createSession({
      id: CLOUD_COMPUTER_DEFAULT_SESSION_ID,
      name: 'Default Desktop',
      width: this.defaultWidth,
      height: this.defaultHeight,
      cwd: this.workspaceRoot,
    })
  }

  getDefaultResolution(): { readonly width: number; readonly height: number } {
    return { width: this.defaultWidth, height: this.defaultHeight }
  }

  async setDefaultResolution(width: number, height: number): Promise<{ readonly width: number; readonly height: number }> {
    const validWidth = validateResolutionAxis(width, 640, 3840, 'screenWidth')
    const validHeight = validateResolutionAxis(height, 480, 2160, 'screenHeight')
    this.defaultWidth = validWidth
    this.defaultHeight = validHeight
    for (const session of this.sessions.values()) {
      session.width = validWidth
      session.height = validHeight
    }
    await this.persistDisplayConfig(validWidth, validHeight)
    return { width: validWidth, height: validHeight }
  }

  private displayConfigPath(): string | undefined {
    return this.storeRoot ? join(this.storeRoot, 'display.json') : undefined
  }

  private async loadPersistedDisplayConfig(): Promise<void> {
    const filePath = this.displayConfigPath()
    if (!filePath) return
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as { width?: unknown; height?: unknown }
      if (
        typeof parsed.width === 'number' &&
        Number.isInteger(parsed.width) &&
        parsed.width >= 640 &&
        parsed.width <= 3840 &&
        typeof parsed.height === 'number' &&
        Number.isInteger(parsed.height) &&
        parsed.height >= 480 &&
        parsed.height <= 2160
      ) {
        this.defaultWidth = parsed.width
        this.defaultHeight = parsed.height
      }
    } catch {
      // Ignore missing or corrupt display.json; keep env/default resolution.
    }
  }

  private async persistDisplayConfig(width: number, height: number): Promise<void> {
    const filePath = this.displayConfigPath()
    if (!filePath) return
    await mkdir(dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.${process.pid}.tmp`
    await writeFile(tmpPath, `${JSON.stringify({ width, height }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmpPath, filePath)
  }

  listSessions(): DesktopSessionInfo[] {
    return [...this.sessions.values()].map((session) => this.toInfo(session))
  }

  getSession(sessionId: string): DesktopSessionRuntime {
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new DaemonHttpError(
        404,
        CLOUD_COMPUTER_ERROR_CODES.SESSION_NOT_FOUND,
        `Desktop session not found: ${sessionId}`,
      )
    }
    return session
  }

  getSessionInfo(sessionId: string): DesktopSessionInfo {
    return this.toInfo(this.getSession(sessionId))
  }

  async createSession(input: {
    id?: string
    name?: string
    width?: number
    height?: number
    cwd?: string
  }): Promise<DesktopSessionInfo> {
    const id = input.id?.trim() || `sess-${Date.now().toString(36)}`
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Invalid desktop session id: ${id}`,
      )
    }
    if (this.sessions.has(id)) {
      throw new DaemonHttpError(
        409,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Desktop session already exists: ${id}`,
      )
    }

    const slot = this.allocateSlot()
    const width = Math.max(640, Math.min(3840, Math.trunc(input.width ?? this.defaultWidth)))
    const height = Math.max(480, Math.min(2160, Math.trunc(input.height ?? this.defaultHeight)))
    const name = (input.name?.trim() || id).slice(0, 64)
    const runtimeDirectory = join('/tmp', `cloud-computer-run-${slot}`)
    const profileDirectory =
      id === CLOUD_COMPUTER_DEFAULT_SESSION_ID
        ? join(this.boxHome, 'chrome-profile')
        : join(this.boxHome, `chrome-profile-${id}`)

    const session: DesktopSessionRuntime = {
      id,
      name,
      slot,
      display: 100 + slot,
      cdpPort: 9300 + slot,
      width,
      height,
      cwd: input.cwd ?? this.workspaceRoot,
      home: this.boxHome,
      profileDirectory,
      runtimeDirectory,
      state: 'starting',
      error: null,
      viewerCount: 0,
      browserRunning: false,
      xvfbProcess: null,
      desktopProcess: null,
      browserProcess: null,
      extraProcesses: new Set(),
    }

    this.sessions.set(id, session)
    await this.startSessionProcesses(session)
    return this.toInfo(session)
  }

  async closeSession(sessionId: string): Promise<void> {
    if (sessionId === CLOUD_COMPUTER_DEFAULT_SESSION_ID) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Cannot delete the default desktop session',
      )
    }
    const session = this.getSession(sessionId)
    await this.stopSessionProcesses(session)
    this.sessions.delete(sessionId)
    this.usedSlots.delete(session.slot)
    this.lockManager.deleteSession(sessionId)
  }

  async stopAllSessions(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => this.stopSessionProcesses(session)))
    if (!this.dryRun) {
      await terminateRemainingBoxProcesses(this.boxUid)
    }
  }

  async restartAllSessions(): Promise<void> {
    for (const session of this.sessions.values()) {
      await this.startSessionProcesses(session)
    }
  }

  async startSessionProcesses(session: DesktopSessionRuntime): Promise<void> {
    session.state = 'starting'
    session.error = null
    if (this.dryRun) {
      session.state = 'ready'
      return
    }

    try {
      await mkdir(session.runtimeDirectory, { recursive: true, mode: 0o700 })
      await mkdir(join(session.runtimeDirectory, 'cache'), { recursive: true, mode: 0o700 })
      await mkdir(join(session.runtimeDirectory, 'data'), { recursive: true, mode: 0o700 })
      await mkdir(session.profileDirectory, { recursive: true, mode: 0o755 })
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        const { chown } = await import('node:fs/promises')
        await chown(session.runtimeDirectory, this.boxUid, this.boxGid)
        await chown(join(session.runtimeDirectory, 'cache'), this.boxUid, this.boxGid)
        await chown(join(session.runtimeDirectory, 'data'), this.boxUid, this.boxGid)
        await chown(session.profileDirectory, this.boxUid, this.boxGid)
      }
      await chmod(session.runtimeDirectory, 0o700)

      const env = buildSessionEnv(session)
      const identity = getOperationalIdentity(this.boxUid, this.boxGid)

      const xvfb = spawn(
        'Xvfb',
        [
          `:${session.display}`,
          '-screen',
          '0',
          `${session.width}x${session.height}x24`,
          '-nolisten',
          'tcp',
          '-ac',
        ],
        {
          env,
          ...identity,
          detached: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      )
      session.xvfbProcess = xvfb
      xvfb.stderr?.resume()
      xvfb.once('exit', (code) => {
        if (session.state === 'ready') {
          session.state = 'failed'
          session.error = `Xvfb exited unexpectedly (${code ?? 'signal'})`
        }
      })

      const x11SocketReady = await waitForFile(`/tmp/.X11-unix/X${session.display}`, 5_000)
      if (!x11SocketReady) {
        throw new Error(`Xvfb failed to create display :${session.display}`)
      }

      const busPath = join(session.runtimeDirectory, 'bus')
      const dbus = spawn(
        'dbus-daemon',
        ['--session', `--address=unix:path=${busPath}`, '--nofork', '--nopidfile'],
        {
          env,
          cwd: session.cwd,
          ...identity,
          detached: true,
          stdio: ['ignore', 'ignore', 'ignore'],
        },
      )
      session.desktopProcess = dbus
      dbus.once('exit', () => {
        if (session.desktopProcess === dbus) {
          session.desktopProcess = null
        }
      })
      await waitForFile(busPath, 5_000)

      const xfceComponents: ReadonlyArray<readonly [string, readonly string[]]> = [
        ['xfwm4', ['--compositor=off']],
        ['xfdesktop', []],
        ['xfce4-panel', []],
      ]
      for (const [cmd, cmdArgs] of xfceComponents) {
        const component = spawn(cmd, [...cmdArgs], {
          env,
          cwd: session.cwd,
          ...identity,
          detached: true,
          stdio: ['ignore', 'ignore', 'ignore'],
        })
        session.extraProcesses.add(component)
        component.once('exit', () => {
          session.extraProcesses.delete(component)
        })
      }
      await new Promise((resolve) => setTimeout(resolve, 600))

      session.state = 'ready'
    } catch (error) {
      session.state = 'failed'
      session.error = error instanceof Error ? error.message : String(error)
    }
  }

  async stopSessionProcesses(session: DesktopSessionRuntime): Promise<void> {
    session.state = 'stopping'
    if (this.dryRun) {
      session.browserRunning = false
      return
    }

    // Stop Chromium first so its profile flushes cleanly before X11 shuts down.
    if (session.browserProcess) {
      await terminateChild(session.browserProcess, 3_000)
      session.browserProcess = null
      session.browserRunning = false
    }

    const extra = [...session.extraProcesses]
    session.extraProcesses.clear()
    await Promise.all(extra.map((child) => terminateChild(child, 1_500)))

    await terminateChild(session.desktopProcess, 2_000)
    session.desktopProcess = null

    await terminateChild(session.xvfbProcess, 1_500)
    session.xvfbProcess = null

    await rm(`/tmp/.X${session.display}-lock`, { force: true }).catch(() => undefined)
    await rm(`/tmp/.X11-unix/X${session.display}`, { force: true }).catch(() => undefined)
    await Promise.all(
      ['SingletonLock', 'SingletonCookie', 'SingletonSocket'].map((name) =>
        rm(join(session.profileDirectory, name), { force: true }).catch(() => undefined),
      ),
    )
  }

  async ensureBrowserRunning(sessionId: string, timeoutMs = 10_000): Promise<number> {
    const session = this.getSession(sessionId)
    if (this.dryRun) {
      session.browserRunning = true
      return session.cdpPort
    }

    if (await isLocalTcpPortReady(session.cdpPort, 400)) {
      session.browserRunning = true
      return session.cdpPort
    }

    if (session.state !== 'ready') {
      throw new DaemonHttpError(
        503,
        CLOUD_COMPUTER_ERROR_CODES.DESKTOP_UNAVAILABLE,
        `Desktop session ${sessionId} is not ready (${session.state})`,
      )
    }

    // Terminate any lingering non-responsive browser process before spawning a fresh one.
    if (session.browserProcess !== null) {
      const stale = session.browserProcess
      session.browserProcess = null
      session.browserRunning = false
      await terminateChild(stale, 2_000)
    }

    const env = buildSessionEnv(session)
    const identity = getOperationalIdentity(this.boxUid, this.boxGid)
    const child = spawn(this.screenLaunchPath, ['chromium', 'about:blank'], {
      env,
      cwd: session.cwd,
      ...identity,
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    session.browserProcess = child

    let exited = false
    let exitCode: number | null = null
    let exitSignal: NodeJS.Signals | null = null
    let spawnErrorMessage: string | null = null
    let stderrTail = ''
    let captureStderr = true

    const onStderrData = (chunk: Buffer | string): void => {
      if (!captureStderr) return
      stderrTail = `${stderrTail}${chunk.toString()}`.slice(-1024)
    }
    child.stderr?.on('data', onStderrData)
    child.once('error', (err) => {
      exited = true
      spawnErrorMessage = err.message
    })
    child.once('exit', (code, signal) => {
      exited = true
      exitCode = code
      exitSignal = signal
      if (session.browserProcess === child) {
        session.browserProcess = null
        session.browserRunning = false
      }
    })

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await isLocalTcpPortReady(session.cdpPort, 300)) {
        captureStderr = false
        child.stderr?.off('data', onStderrData)
        // Keep draining stderr so Chromium never blocks on a full pipe buffer.
        child.stderr?.resume()
        session.browserRunning = true
        return session.cdpPort
      }
      if (exited) break
      await new Promise((resolve) => setTimeout(resolve, 150))
    }

    captureStderr = false
    child.stderr?.off('data', onStderrData)
    child.stderr?.resume()

    const timedOut = !exited
    if (timedOut) {
      await terminateChild(child, 2_000)
    }
    if (session.browserProcess === child) {
      session.browserProcess = null
    }
    session.browserRunning = false

    const details: string[] = []
    if (spawnErrorMessage !== null) {
      details.push(`spawn error: ${spawnErrorMessage}`)
    } else if (timedOut) {
      details.push(`timed out after ${timeoutMs}ms and terminated`)
    } else {
      const reason = exitSignal !== null ? `signal ${exitSignal}` : `exit code ${String(exitCode)}`
      details.push(`process exited early (${reason})`)
    }
    const stderrSummary = summarizeStderrTail(stderrTail)
    if (stderrSummary !== '') {
      details.push(`stderr: ${stderrSummary}`)
    }

    throw new DaemonHttpError(
      503,
      CLOUD_COMPUTER_ERROR_CODES.BROWSER_UNAVAILABLE,
      `Chromium CDP on 127.0.0.1:${session.cdpPort} did not become ready (${details.join('; ')})`,
    )
  }

  spawnBoxProcess(
    session: DesktopSessionRuntime,
    command: string,
    args: readonly string[],
    options: Omit<SpawnOptions, 'uid' | 'gid'> = {},
  ): ChildProcess {
    const identity = getOperationalIdentity(this.boxUid, this.boxGid)
    const child = spawn(command, [...args], {
      ...options,
      env: { ...buildSessionEnv(session), ...options.env },
      ...identity,
    })
    session.extraProcesses.add(child)
    child.once('exit', () => {
      session.extraProcesses.delete(child)
    })
    return child
  }

  adjustViewerCount(sessionId: string, delta: number): number {
    const session = this.sessions.get(sessionId)
    if (!session) return 0
    session.viewerCount = Math.max(0, session.viewerCount + delta)
    return session.viewerCount
  }

  private allocateSlot(): number {
    for (let slot = 0; slot < MAX_SLOTS; slot += 1) {
      if (!this.usedSlots.has(slot)) {
        this.usedSlots.add(slot)
        return slot
      }
    }
    throw new DaemonHttpError(
      409,
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Maximum desktop session slot limit reached (32)',
    )
  }

  private toInfo(session: DesktopSessionRuntime): DesktopSessionInfo {
    return {
      id: session.id,
      name: session.name,
      slot: session.slot,
      state: session.state,
      width: session.width,
      height: session.height,
      browserRunning: session.browserRunning,
      viewerCount: session.viewerCount,
      lock: this.lockManager.getLock(session.id),
      ...(session.error !== null ? { error: session.error } : {}),
    }
  }
}

function validateResolutionAxis(value: number, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new DaemonHttpError(
      400,
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `${field} must be an integer between ${min} and ${max}`,
    )
  }
  return value
}

function summarizeStderrTail(raw: string): string {
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) return ''
  return lines.slice(-3).join(' | ').slice(0, 400)
}

async function listPidsOwnedByUid(targetUid: number): Promise<number[]> {
  let entries: string[]
  try {
    entries = await readdir('/proc')
  } catch {
    return []
  }
  const pids: number[] = []
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue
    const pid = Number(entry)
    if (pid <= 1 || pid === process.pid) continue
    try {
      const status = await readFile(`/proc/${pid}/status`, 'utf8')
      const match = /^Uid:\s+(\d+)\s+(\d+)/mu.exec(status)
      if (!match) continue
      const realUid = Number(match[1])
      const effectiveUid = Number(match[2])
      if (realUid === targetUid || effectiveUid === targetUid) {
        pids.push(pid)
      }
    } catch {
      // Process exited while scanning /proc.
    }
  }
  return pids
}

async function terminateRemainingBoxProcesses(boxUid: number, timeoutMs = 1_500): Promise<void> {
  if (process.platform !== 'linux') return
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return

  let remaining = await listPidsOwnedByUid(boxUid)
  if (remaining.length === 0) return

  for (const pid of remaining) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // Process may have already exited.
    }
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    remaining = await listPidsOwnedByUid(boxUid)
    if (remaining.length === 0) return
  }

  for (const pid of remaining) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Process may have already exited.
    }
  }

  const killDeadline = Date.now() + 500
  while (Date.now() < killDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    remaining = await listPidsOwnedByUid(boxUid)
    if (remaining.length === 0) return
  }
}
