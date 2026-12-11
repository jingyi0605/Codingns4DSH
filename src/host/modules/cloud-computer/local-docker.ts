import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import {
  CLOUD_COMPUTER_DEFAULT_CPUS,
  CLOUD_COMPUTER_DEFAULT_IMAGE,
  CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT,
  CLOUD_COMPUTER_DEFAULT_PORT,
  CLOUD_COMPUTER_ERROR_CODES,
  type CloudComputerLocalContainerAction,
  type CloudComputerLocalDockerEnv,
  type CloudComputerLocalDockerMetadata,
  type CloudComputerLocalInstallStage,
  type CloudComputerLocalUpgradeStage,
} from '../../../shared/contracts/cloud-computer.js'
import { CloudComputerClientError } from './client.js'

export interface DockerCommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly notFound?: boolean
}

export type DockerCommandRunner = (
  args: readonly string[],
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
) => Promise<DockerCommandResult>

export type LoopbackPortProbe = (port: number) => Promise<boolean>

export interface CloudComputerLocalDockerManagerOptions {
  readonly runDocker?: DockerCommandRunner
  readonly probePort?: LoopbackPortProbe
  readonly fetchImpl?: typeof fetch
  readonly defaultImage?: string
  readonly waitReadyTimeoutMs?: number
  readonly waitPollIntervalMs?: number
}

export interface LocalDockerInstallRequest {
  readonly port?: number
  readonly memoryLimit?: string
  readonly cpus?: string
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly image?: string
  readonly pullPolicy?: 'if-missing' | 'always'
  readonly excludedPorts?: ReadonlySet<number>
  readonly signal?: AbortSignal
  readonly onProgress?: (stage: CloudComputerLocalInstallStage, message: string) => void
}

export interface LocalDockerInstallResult {
  readonly metadata: CloudComputerLocalDockerMetadata
  readonly pairingCode: string
}

export interface LocalDockerUpgradeRequest {
  readonly metadata: CloudComputerLocalDockerMetadata
  readonly targetImage: string
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly signal?: AbortSignal
  readonly onProgress?: (stage: CloudComputerLocalUpgradeStage, message: string) => void
}

export interface LocalDockerUpgradeResult {
  readonly metadata: CloudComputerLocalDockerMetadata
  readonly previousImage: string
}

const VOLUME_SUFFIXES = ['workspace', 'home', 'usr_local', 'store'] as const

/**
 * Host-side manager for installing, starting, stopping, restarting, and removing
 * local Cloud Computer Docker containers using direct argv execution (no shell).
 */
export class CloudComputerLocalDockerManager {
  private readonly runDocker: DockerCommandRunner
  private readonly probePort: LoopbackPortProbe
  private readonly fetchImpl: typeof fetch
  private readonly defaultImage: string
  private readonly waitReadyTimeoutMs: number
  private readonly waitPollIntervalMs: number

  constructor(options: CloudComputerLocalDockerManagerOptions = {}) {
    this.runDocker = options.runDocker ?? defaultDockerRunner
    this.probePort = options.probePort ?? isLoopbackPortFree
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.defaultImage = options.defaultImage?.trim() || CLOUD_COMPUTER_DEFAULT_IMAGE
    this.waitReadyTimeoutMs = options.waitReadyTimeoutMs ?? 60_000
    this.waitPollIntervalMs = options.waitPollIntervalMs ?? 500
  }

  async probeEnvironment(excludedPorts: ReadonlySet<number> = new Set()): Promise<CloudComputerLocalDockerEnv> {
    const suggestedPort = await this.findAvailablePort(CLOUD_COMPUTER_DEFAULT_PORT, excludedPorts)
    const res = await this.runDocker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 5_000 })
    if (res.notFound) {
      return {
        available: false,
        daemonRunning: false,
        defaultImage: this.defaultImage,
        suggestedPort,
        error: 'Docker CLI not found in PATH',
      }
    }
    const version = res.stdout.trim()
    if (res.code !== 0 || version === '') {
      return {
        available: true,
        daemonRunning: false,
        defaultImage: this.defaultImage,
        suggestedPort,
        error: summarizeDockerError(res.stderr || res.stdout || 'Docker daemon is not running'),
      }
    }
    return {
      available: true,
      daemonRunning: true,
      dockerVersion: version,
      defaultImage: this.defaultImage,
      suggestedPort,
    }
  }

  async installContainer(request: LocalDockerInstallRequest = {}): Promise<LocalDockerInstallResult> {
    const env = await this.probeEnvironment(request.excludedPorts)
    if (!env.available || !env.daemonRunning) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
        env.error || 'Docker daemon is unavailable',
      )
    }

    const image = normalizeImageRef(request.image ?? this.defaultImage)
    const memoryLimit = normalizeMemoryLimit(request.memoryLimit ?? CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT)
    const cpus = normalizeCpus(request.cpus ?? CLOUD_COMPUTER_DEFAULT_CPUS)
    const port =
      request.port !== undefined
        ? normalizeLocalPort(request.port)
        : env.suggestedPort

    if (request.port !== undefined) {
      const free = await this.probePort(port)
      if (!free) {
        throw new CloudComputerClientError(
          CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          `Local port ${port} is already in use`,
        )
      }
    }

    const suffix = randomBytes(3).toString('hex')
    const containerName = `dsh-cc-${suffix}`
    const volumePrefix = `dsh_cc_${suffix}`
    const pairingCode = generatePairingCode()

    const shouldPull =
      request.pullPolicy === 'always' ||
      (await this.runDocker(['image', 'inspect', image], {
        timeoutMs: 10_000,
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      })).code !== 0

    if (shouldPull) {
      request.onProgress?.('pulling', `Pulling image ${image}...`)
      const pullRes = await this.runDocker(['pull', image], {
        timeoutMs: 10 * 60_000,
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      })
      if (pullRes.code !== 0) {
        throw new CloudComputerClientError(
          CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
          `Failed to pull image ${image}: ${summarizeDockerError(pullRes.stderr || pullRes.stdout)}`,
        )
      }
    }

    request.onProgress?.('creating', `Starting container ${containerName} on 127.0.0.1:${port}...`)
    const runArgs = buildLocalDockerRunArgs({
      containerName,
      image,
      volumePrefix,
      memoryLimit,
      cpus,
      port,
      pairingCode,
      ...(request.screenWidth !== undefined ? { screenWidth: request.screenWidth } : {}),
      ...(request.screenHeight !== undefined ? { screenHeight: request.screenHeight } : {}),
    })
    const runRes = await this.runDocker(runArgs, {
      timeoutMs: 30_000,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    })
    if (runRes.code !== 0) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
        `Failed to start container ${containerName}: ${summarizeDockerError(runRes.stderr || runRes.stdout)}`,
      )
    }

    try {
      request.onProgress?.('waiting', `Waiting for Cloud Computer daemon on 127.0.0.1:${port}...`)
      await this.waitForDaemonReady(containerName, port, request.signal)
    } catch (error) {
      await this.removeContainer(containerName, { removeVolumes: true, volumePrefix }).catch(() => undefined)
      throw error
    }

    return {
      metadata: {
        containerName,
        image,
        volumePrefix,
        memoryLimit,
        cpus,
        port,
      },
      pairingCode,
    }
  }

  /**
   * Upgrades a Host-managed local Cloud Computer container in place:
   * pulls targetImage, recreates the container reusing all four persistent volumes
   * (preserving /workspace, /home/box, /usr/local, snapshots, and paired auth.json),
   * and rolls back to the previous image automatically if the new container fails health checks.
   */
  async upgradeContainer(request: LocalDockerUpgradeRequest): Promise<LocalDockerUpgradeResult> {
    const env = await this.probeEnvironment()
    if (!env.available || !env.daemonRunning) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
        env.error || 'Docker daemon is unavailable',
      )
    }

    const containerName = normalizeContainerName(request.metadata.containerName)
    const volumePrefix = normalizeVolumePrefix(request.metadata.volumePrefix)
    const memoryLimit = normalizeMemoryLimit(request.metadata.memoryLimit)
    const cpus = normalizeCpus(request.metadata.cpus)
    const port = normalizeLocalPort(request.metadata.port)
    const targetImage = normalizeImageRef(request.targetImage)

    const inspectPrev = await this.runDocker(['inspect', '-f', '{{.Image}}', containerName], {
      timeoutMs: 10_000,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    })
    const rollbackImage =
      inspectPrev.code === 0 && inspectPrev.stdout.trim() !== ''
        ? inspectPrev.stdout.trim()
        : request.metadata.image

    request.onProgress?.('pulling', `Pulling image ${targetImage}...`)
    const pullRes = await this.runDocker(['pull', targetImage], {
      timeoutMs: 10 * 60_000,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    })
    if (pullRes.code !== 0) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
        `Failed to pull image ${targetImage}: ${summarizeDockerError(pullRes.stderr || pullRes.stdout)}`,
      )
    }

    request.onProgress?.('stopping', `Stopping previous container ${containerName}...`)
    const rmRes = await this.runDocker(['rm', '-f', containerName], {
      timeoutMs: 30_000,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
    })
    if (rmRes.code !== 0 && !/no such container/iu.test(rmRes.stderr)) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
        `Failed to stop/remove container ${containerName}: ${summarizeDockerError(rmRes.stderr || rmRes.stdout)}`,
      )
    }

    const runWithImage = async (imageRef: string, signal?: AbortSignal): Promise<void> => {
      const runArgs = buildLocalDockerRunArgs({
        containerName,
        image: imageRef,
        volumePrefix,
        memoryLimit,
        cpus,
        port,
        ...(request.screenWidth !== undefined ? { screenWidth: request.screenWidth } : {}),
        ...(request.screenHeight !== undefined ? { screenHeight: request.screenHeight } : {}),
      })
      const runRes = await this.runDocker(runArgs, {
        timeoutMs: 30_000,
        ...(signal !== undefined ? { signal } : {}),
      })
      if (runRes.code !== 0) {
        throw new CloudComputerClientError(
          CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
          `Failed to start container ${containerName}: ${summarizeDockerError(runRes.stderr || runRes.stdout)}`,
        )
      }
      await this.waitForDaemonReady(containerName, port, signal)
    }

    try {
      request.onProgress?.('recreating', `Starting upgraded container ${containerName} with ${targetImage}...`)
      const runArgs = buildLocalDockerRunArgs({
        containerName,
        image: targetImage,
        volumePrefix,
        memoryLimit,
        cpus,
        port,
        ...(request.screenWidth !== undefined ? { screenWidth: request.screenWidth } : {}),
        ...(request.screenHeight !== undefined ? { screenHeight: request.screenHeight } : {}),
      })
      const runRes = await this.runDocker(runArgs, {
        timeoutMs: 30_000,
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      })
      if (runRes.code !== 0) {
        throw new CloudComputerClientError(
          CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
          `Failed to start upgraded container ${containerName}: ${summarizeDockerError(runRes.stderr || runRes.stdout)}`,
        )
      }
      request.onProgress?.('waiting', `Waiting for upgraded Cloud Computer daemon on 127.0.0.1:${port}...`)
      await this.waitForDaemonReady(containerName, port, request.signal)
    } catch (upgradeError) {
      if (rollbackImage) {
        request.onProgress?.('rolling_back', `Upgrade failed; rolling back ${containerName} to previous image...`)
        await this.runDocker(['rm', '-f', containerName], { timeoutMs: 30_000 }).catch(() => undefined)
        try {
          await runWithImage(rollbackImage)
        } catch (rollbackError) {
          const origMsg = upgradeError instanceof Error ? upgradeError.message : String(upgradeError)
          const rbMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
          throw new CloudComputerClientError(
            CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
            `Upgrade failed (${origMsg}) and rollback also failed (${rbMsg})`,
          )
        }
      }
      throw upgradeError
    }

    return {
      metadata: {
        containerName,
        image: targetImage,
        volumePrefix,
        memoryLimit,
        cpus,
        port,
      },
      previousImage: request.metadata.image,
    }
  }

  async controlContainer(containerName: string, action: CloudComputerLocalContainerAction): Promise<void> {
    const safeName = normalizeContainerName(containerName)
    const res = await this.runDocker([action, safeName], { timeoutMs: 30_000 })
    if (res.code !== 0) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
        `Failed to ${action} container ${safeName}: ${summarizeDockerError(res.stderr || res.stdout)}`,
      )
    }
  }

  async removeContainer(
    containerName: string,
    options: { readonly removeVolumes?: boolean; readonly volumePrefix?: string } = {},
  ): Promise<void> {
    const safeName = normalizeContainerName(containerName)
    const rmRes = await this.runDocker(['rm', '-f', safeName], { timeoutMs: 30_000 })
    if (rmRes.code !== 0 && !/no such container/iu.test(rmRes.stderr)) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
        `Failed to remove container ${safeName}: ${summarizeDockerError(rmRes.stderr || rmRes.stdout)}`,
      )
    }

    if (options.removeVolumes === true && options.volumePrefix) {
      const safePrefix = normalizeVolumePrefix(options.volumePrefix)
      const volumeNames = VOLUME_SUFFIXES.map((suffix) => `${safePrefix}_${suffix}`)
      const volRes = await this.runDocker(['volume', 'rm', '-f', ...volumeNames], { timeoutMs: 30_000 })
      if (volRes.code !== 0 && !/no such volume/iu.test(volRes.stderr)) {
        throw new CloudComputerClientError(
          CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
          `Container removed, but failed to delete volumes: ${summarizeDockerError(volRes.stderr || volRes.stdout)}`,
        )
      }
    }
  }

  private async findAvailablePort(startPort: number, excludedPorts: ReadonlySet<number>): Promise<number> {
    for (let port = startPort; port < startPort + 100 && port <= 65535; port += 1) {
      if (excludedPorts.has(port)) continue
      if (await this.probePort(port)) return port
    }
    return startPort
  }

  private async waitForDaemonReady(
    containerName: string,
    port: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + this.waitReadyTimeoutMs
    const url = `http://127.0.0.1:${port}/health/live`
    let attempts = 0
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new CloudComputerClientError(CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE, 'Installation cancelled')
      }
      attempts += 1
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          signal: AbortSignal.timeout(2_000),
        })
        if (res.ok) {
          const payload = (await res.json().catch(() => null)) as { ok?: unknown } | null
          if (payload?.ok === true) return
        }
      } catch {
        // Container is still booting; retry below.
      }

      if (attempts % 4 === 0) {
        const inspect = await this.runDocker(['inspect', '-f', '{{.State.Running}}', containerName], {
          timeoutMs: 5_000,
        })
        if (inspect.code === 0 && inspect.stdout.trim() === 'false') {
          const logs = await this.runDocker(['logs', '--tail', '20', containerName], { timeoutMs: 5_000 })
          const detail = summarizeDockerError(logs.stderr || logs.stdout || 'Container exited unexpectedly')
          throw new CloudComputerClientError(
            CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
            `Container ${containerName} exited during startup: ${detail}`,
          )
        }
      }

      await delay(this.waitPollIntervalMs, signal)
    }

    const logs = await this.runDocker(['logs', '--tail', '20', containerName], { timeoutMs: 5_000 })
    const detail = summarizeDockerError(logs.stderr || logs.stdout || 'Timed out waiting for /health/live')
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
      `Timed out waiting for container ${containerName} on port ${port}: ${detail}`,
    )
  }
}

export function generatePairingCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = randomBytes(8)
  let raw = ''
  for (const byte of bytes) {
    raw += alphabet[byte % alphabet.length]!
  }
  return `CC-${raw.slice(0, 4)}-${raw.slice(4, 8)}`
}

function buildLocalDockerRunArgs(options: {
  readonly containerName: string
  readonly image: string
  readonly volumePrefix: string
  readonly memoryLimit: string
  readonly cpus: string
  readonly port: number
  readonly pairingCode?: string
  readonly screenWidth?: number
  readonly screenHeight?: number
}): string[] {
  const memoryMb = parseMemoryLimitMb(options.memoryLimit)
  const shmSize = memoryMb >= 6 * 1024 ? '1g' : memoryMb <= 2 * 1024 ? '256m' : '512m'
  const pidsLimit = memoryMb >= 6 * 1024 ? '2048' : '1024'
  return [
    'run', '-d',
    '--name', options.containerName,
    '--restart', 'unless-stopped',
    '--memory', options.memoryLimit,
    '--memory-swap', options.memoryLimit,
    '--cpus', options.cpus,
    '--pids-limit', pidsLimit,
    '--shm-size', shmSize,
    '-p', `127.0.0.1:${options.port}:8790`,
    '-e', 'CLOUD_COMPUTER_PORT=8790',
    ...(options.pairingCode ? ['-e', `CLOUD_COMPUTER_PAIRING_CODE=${options.pairingCode}`] : []),
    ...(options.screenWidth !== undefined && options.screenHeight !== undefined
      ? [
          '-e', `CLOUD_COMPUTER_SCREEN_WIDTH=${options.screenWidth}`,
          '-e', `CLOUD_COMPUTER_SCREEN_HEIGHT=${options.screenHeight}`,
        ]
      : []),
    '--label', 'codingns.cloud-computer=true',
    '--label', 'codingns.cloud-computer.managed=true',
    '-v', `${options.volumePrefix}_workspace:/workspace`,
    '-v', `${options.volumePrefix}_home:/home/box`,
    '-v', `${options.volumePrefix}_usr_local:/usr/local`,
    '-v', `${options.volumePrefix}_store:/computer-store`,
    options.image,
  ]
}

function defaultDockerRunner(
  args: readonly string[],
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<DockerCommandResult> {
  return new Promise((resolve) => {
    execFile(
      'docker',
      [...args],
      {
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 4 * 1024 * 1024,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
          return
        }
        const err = error as NodeJS.ErrnoException & { code?: string | number }
        if (err.code === 'ENOENT') {
          resolve({ code: -1, stdout: '', stderr: err.message, notFound: true })
          return
        }
        const exitCode = typeof err.code === 'number' ? err.code : 1
        resolve({
          code: exitCode,
          stdout: stdout ?? '',
          stderr: stderr || err.message,
        })
      },
    )
  })
}

function isLoopbackPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.unref()
    server.once('error', () => resolve(false))
    server.listen({ host: '127.0.0.1', port }, () => {
      server.close(() => resolve(true))
    })
  })
}

function normalizeImageRef(value: string): string {
  const trimmed = value.trim()
  if (!trimmed || /\s/u.test(trimmed) || trimmed.startsWith('-')) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Invalid Docker image reference',
    )
  }
  return trimmed
}

function normalizeMemoryLimit(value: string): string {
  const trimmed = value.trim().toLowerCase()
  if (!/^\d+(?:m|g)$/u.test(trimmed)) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Memory limit must look like 2g, 3g, 4g, or 2048m',
    )
  }
  return trimmed
}

function parseMemoryLimitMb(normalized: string): number {
  const value = Number.parseInt(normalized.slice(0, -1), 10)
  return normalized.endsWith('g') ? value * 1024 : value
}

function normalizeCpus(value: string): string {
  const trimmed = value.trim()
  if (!/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'CPU limit must be a positive number (e.g. 2)',
    )
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num <= 0 || num > 64) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'CPU limit must be between 0.5 and 64',
    )
  }
  return trimmed
}

function normalizeLocalPort(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Local Cloud Computer port must be an integer between 1024 and 65535',
    )
  }
  return port
}

function normalizeContainerName(name: string): string {
  const trimmed = name.trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(trimmed)) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `Invalid Docker container name: ${name}`,
    )
  }
  return trimmed
}

function normalizeVolumePrefix(prefix: string): string {
  const trimmed = prefix.trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u.test(trimmed)) {
    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `Invalid Docker volume prefix: ${prefix}`,
    )
  }
  return trimmed
}

function summarizeDockerError(text: string): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) return 'Unknown Docker error'
  return lines.slice(-3).join(' | ').slice(0, 280)
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CloudComputerClientError(CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE, 'Cancelled'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new CloudComputerClientError(CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE, 'Cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
