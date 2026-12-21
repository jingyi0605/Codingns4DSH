import {
  buildCloudComputerDockerUpgradeCommand,
  buildCloudComputerVersionedImage,
  CLOUD_COMPUTER_COMPOSE_UPGRADE_COMMAND,
  CLOUD_COMPUTER_DEFAULT_SESSION_ID,
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_IMAGE_REPOSITORY,
  CLOUD_COMPUTER_MIN_PROTOCOL_VERSION,
  CLOUD_COMPUTER_RECOMMENDED_VERSION,
  toCloudComputerClientRecord,
  type CloudComputerClientRecord,
  type CloudComputerLocalContainerAction,
  type CloudComputerLocalDockerEnv,
  type CloudComputerLocalDockerMetadata,
  type CloudComputerLocalInstallInput,
  type CloudComputerLocalInstallStatus,
  type CloudComputerLocalUpgradeStatus,
  type CloudComputerPairResponse,
  type CloudComputerRecord,
  type CloudComputerScheme,
  type CloudComputerSessionBindingSnapshot,
  type CloudComputerVersionCheckResult,
  type CloudComputerVersionStatus,
  type ComputerBrowserAction,
  type DesktopActionStep,
  type DesktopSessionInfo,
  type SessionLockActorType,
  type SessionLockState,
  type SnapshotRecord,
} from '../../../shared/contracts/cloud-computer.js'
import { compareSemverVersions, isVersionNewer } from '../../../shared/contracts/version.js'
import {
  CloudComputerClientError,
  CloudComputerHttpClient,
  type CloudComputerTarget,
  type DaemonBrowserCallInput,
  type DaemonDeleteSnapshotResult,
  type DaemonDesktopActionsResult,
  type DaemonJumpSnapshotResult,
  type DaemonListFilesResult,
  type DaemonListSnapshotsResult,
  type DaemonPtyActionResult,
  type DaemonReadFileResult,
  type DaemonReadPtyResult,
  type DaemonTerminalExecResult,
  type DaemonWriteFileResult,
} from './client.js'
import { CloudComputerLocalDockerManager } from './local-docker.js'
import {
  performHostDownload,
  performHostUpload,
  type DownloadFileResult,
  type UploadFileResult,
} from './file-transfer.js'
import {
  buildCloudComputerBaseUrl,
  CloudComputerStore,
  CloudComputerStoreError,
  type CloudComputerCredentialStore,
  type CloudComputerSessionBindingRecord,
  type CloudComputerSessionBindingStore,
} from './store.js'

export interface CloudComputerSessionBinding {
  readonly computerId: string
  readonly desktopSessionId: string
}

export interface CloudComputerActorContext {
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly expectedRevision?: number
  readonly dshSessionId?: string
}

export interface CloudComputerPairInput {
  readonly computerId?: string
  readonly displayName?: string
  readonly host: string
  readonly port?: number
  readonly scheme?: CloudComputerScheme
  readonly pairingCode: string
  readonly isDefault?: boolean
  readonly localDocker?: CloudComputerLocalDockerMetadata | null
}

export interface CloudComputerUpdateComputerInput {
  readonly computerId: string
  readonly displayName?: string
  readonly host?: string
  readonly port?: number
  readonly scheme?: CloudComputerScheme
  readonly isDefault?: boolean
  readonly screenWidth?: number
  readonly screenHeight?: number
}

export interface CloudComputerServiceOptions {
  readonly store: CloudComputerStore
  readonly credentials: CloudComputerCredentialStore
  readonly client: CloudComputerHttpClient
  readonly sessionBindingStore?: CloudComputerSessionBindingStore
  readonly localDocker?: CloudComputerLocalDockerManager
  readonly fetchImpl?: typeof fetch
  readonly recommendedVersion?: string
  readonly releasesApiUrl?: string
  readonly hostId?: string
  readonly clientName?: string
  readonly now?: () => string
}

const DEFAULT_CLOUD_COMPUTER_RELEASES_API_URL =
  'https://api.github.com/repos/jingyi0605/dsh-more-agents/releases?per_page=20'
const REMOTE_RELEASE_CACHE_TTL_MS = 5 * 60_000

interface CachedRemoteRelease {
  readonly fetchedAt: number
  readonly version: string | null
  readonly releaseUrl: string | null
}

/**
 * Host business service for Cloud Computer multi-machine management, routing,
 * DSH session binding, turn-end lock release, and container operation dispatch.
 */
export class CloudComputerService {
  private readonly store: CloudComputerStore
  private readonly credentials: CloudComputerCredentialStore
  private readonly client: CloudComputerHttpClient
  private readonly sessionBindingStore: CloudComputerSessionBindingStore | undefined
  private readonly localDocker: CloudComputerLocalDockerManager
  private readonly fetchImpl: typeof fetch
  private readonly recommendedVersion: string
  private readonly releasesApiUrl: string
  private readonly hostId: string
  private readonly clientName: string
  private readonly now: () => string
  private readonly sessionBindings = new Map<string, CloudComputerSessionBinding>()
  private readonly agentLockTargets = new Map<string, Set<string>>()
  private bindingsLoadedPromise: Promise<void> | null = null
  private persistBindingsQueue: Promise<void> = Promise.resolve()
  private installInFlight = false
  private installStatus: CloudComputerLocalInstallStatus = { stage: 'idle', message: '' }
  private upgradeInFlight = false
  private upgradeStatus: CloudComputerLocalUpgradeStatus = { stage: 'idle', message: '' }
  private remoteReleaseCache: CachedRemoteRelease | null = null
  private disposed = false

  constructor(options: CloudComputerServiceOptions) {
    this.store = options.store
    this.credentials = options.credentials
    this.client = options.client
    this.sessionBindingStore = options.sessionBindingStore
    this.localDocker = options.localDocker ?? new CloudComputerLocalDockerManager()
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.recommendedVersion = options.recommendedVersion?.trim() || CLOUD_COMPUTER_RECOMMENDED_VERSION
    this.releasesApiUrl = options.releasesApiUrl?.trim() || DEFAULT_CLOUD_COMPUTER_RELEASES_API_URL
    this.hostId = options.hostId?.trim() || 'dsh-host'
    this.clientName = options.clientName?.trim() || 'CodingNS4DSH'
    this.now = options.now ?? (() => new Date().toISOString())
    if (this.sessionBindingStore !== undefined) {
      void this.ensureBindingsLoaded()
    }
  }

  async listComputers(): Promise<readonly CloudComputerClientRecord[]> {
    return this.store.listClientRecords()
  }

  async getDefaultComputer(): Promise<CloudComputerClientRecord | null> {
    const record = await this.store.getDefault()
    return record === null ? null : toCloudComputerClientRecord(record)
  }

  async pairComputer(input: CloudComputerPairInput): Promise<CloudComputerClientRecord> {
    const pairingCode = input.pairingCode.trim()
    if (!pairingCode) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.PAIRING_FAILED,
        'Pairing code is required',
      )
    }

    const scheme: CloudComputerScheme = input.scheme ?? 'http'
    const port = input.port ?? 8790
    const host = input.host.trim()
    if (!host || /^https?:\/\//i.test(host) || /[\s/?#@]/u.test(host)) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Cloud Computer host must be an IP address or hostname without scheme or path',
      )
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Cloud Computer port must be an integer between 1 and 65535',
      )
    }

    const existing = input.computerId ? await this.store.get(input.computerId) : null
    if (input.computerId && existing === null) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `Cloud Computer not found: ${input.computerId}`,
      )
    }

    const displayName = (input.displayName ?? existing?.displayName ?? `${host}:${port}`).trim()
    const baseUrl = buildCloudComputerBaseUrl({ scheme, host, port })

    let pairRes: CloudComputerPairResponse
    try {
      pairRes = await this.client.pair(baseUrl, {
        pairingCode,
        hostId: this.hostId,
        clientName: this.clientName,
        minProtocolVersion: CLOUD_COMPUTER_MIN_PROTOCOL_VERSION,
      })
    } catch (error) {
      if (existing !== null && error instanceof CloudComputerClientError) {
        await this.store.updateStatus(existing.id, {
          status:
            error.code === CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED ||
            error.code === CLOUD_COMPUTER_ERROR_CODES.PAIRING_FAILED
              ? 'auth_required'
              : 'unreachable',
          lastErrorCode: error.code,
        }).catch(() => undefined)
      }
      throw error
    }

    const timestamp = this.now()
    let record: CloudComputerRecord
    if (existing !== null) {
      record = await this.store.update(existing.id, {
        displayName,
        host,
        port,
        scheme,
        protocolVersion: pairRes.protocolVersion,
        ...(typeof pairRes.daemonVersion === 'string' ? { daemonVersion: pairRes.daemonVersion } : {}),
        ...(typeof pairRes.buildSha === 'string' ? { buildSha: pairRes.buildSha } : {}),
        ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
        ...(input.localDocker !== undefined ? { localDocker: input.localDocker } : {}),
        status: 'ready',
        lastSeenAt: timestamp,
        lastErrorCode: null,
      })
    } else {
      record = await this.store.create({
        displayName,
        host,
        port,
        scheme,
        protocolVersion: pairRes.protocolVersion,
        ...(typeof pairRes.daemonVersion === 'string' ? { daemonVersion: pairRes.daemonVersion } : {}),
        ...(typeof pairRes.buildSha === 'string' ? { buildSha: pairRes.buildSha } : {}),
        ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
        ...(input.localDocker !== undefined ? { localDocker: input.localDocker } : {}),
        status: 'ready',
        lastSeenAt: timestamp,
        lastErrorCode: null,
      })
    }

    try {
      await this.credentials.write(record.id, {
        accessToken: pairRes.token,
        pairedAt: timestamp,
        computerId: pairRes.computerId,
      })
    } catch (error) {
      if (existing === null) {
        await this.store.remove(record.id).catch(() => undefined)
      }
      throw error
    }

    // Best-effort status fetch to populate activeSnapshotId right after pairing.
    const status = await this.client
      .getStatus({ baseUrl, accessToken: pairRes.token })
      .catch(() => null)
    if (status !== null) {
      record = await this.store.updateStatus(record.id, {
        status: 'ready',
        lastSeenAt: this.now(),
        lastErrorCode: null,
        activeSnapshotId: status.activeSnapshotId,
        ...(typeof status.screenWidth === 'number' ? { screenWidth: status.screenWidth } : {}),
        ...(typeof status.screenHeight === 'number' ? { screenHeight: status.screenHeight } : {}),
        protocolVersion: status.protocolVersion,
        ...(typeof status.version === 'string' && status.version.trim() !== '' ? { daemonVersion: status.version } : {}),
        ...(status.buildSha !== undefined ? { buildSha: status.buildSha } : {}),
      })
    }

    return toCloudComputerClientRecord(record)
  }

  async updateComputer(input: CloudComputerUpdateComputerInput): Promise<CloudComputerClientRecord> {
    const existing = await this.store.get(input.computerId)
    if (existing === null) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `Cloud Computer not found: ${input.computerId}`,
      )
    }
    const endpointChanged =
      (input.host !== undefined && input.host.trim() !== existing.host) ||
      (input.port !== undefined && input.port !== existing.port) ||
      (input.scheme !== undefined && input.scheme !== existing.scheme)

    const updated = await this.store.update(input.computerId, {
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.host !== undefined ? { host: input.host } : {}),
      ...(input.port !== undefined ? { port: input.port } : {}),
      ...(input.scheme !== undefined ? { scheme: input.scheme } : {}),
      ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
      ...(input.screenWidth !== undefined ? { screenWidth: input.screenWidth } : {}),
      ...(input.screenHeight !== undefined ? { screenHeight: input.screenHeight } : {}),
      ...(endpointChanged ? { status: 'configured', lastErrorCode: null } : {}),
    })
    return toCloudComputerClientRecord(updated)
  }

  async restartComputer(
    computerId: string,
    input: { readonly screenWidth?: number; readonly screenHeight?: number } = {},
  ): Promise<CloudComputerClientRecord> {
    let record = await this.store.get(computerId)
    if (record === null) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `Cloud Computer not found: ${computerId}`,
      )
    }

    const screenWidth = input.screenWidth ?? record.screenWidth
    const screenHeight = input.screenHeight ?? record.screenHeight
    if (input.screenWidth !== undefined || input.screenHeight !== undefined) {
      record = await this.store.update(record.id, {
        ...(input.screenWidth !== undefined ? { screenWidth: input.screenWidth } : {}),
        ...(input.screenHeight !== undefined ? { screenHeight: input.screenHeight } : {}),
      })
    }

    const cred = await this.credentials.read(record.id)
    if (cred !== null && cred.accessToken) {
      const target = {
        baseUrl: buildCloudComputerBaseUrl(record),
        accessToken: cred.accessToken,
      }
      try {
        const res = await this.client.restart(target, {
          ...(screenWidth !== undefined && screenHeight !== undefined
            ? { screenWidth, screenHeight }
            : {}),
        })
        const updated = await this.store.updateStatus(record.id, {
          status: 'ready',
          lastSeenAt: this.now(),
          lastErrorCode: null,
          screenWidth: res.screenWidth,
          screenHeight: res.screenHeight,
        })
        return toCloudComputerClientRecord(updated)
      } catch (error) {
        // Fallback to local Docker container restart when daemon is hung/unreachable or predates /v1/restart.
        if (record.localDocker) {
          return this.controlLocalComputer(record.id, 'restart')
        }
        throw error
      }
    }

    if (record.localDocker) {
      return this.controlLocalComputer(record.id, 'restart')
    }

    throw new CloudComputerClientError(
      CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED,
      `Cloud Computer "${record.displayName}" requires re-pairing before restart`,
    )
  }

  async getLocalDockerEnv(): Promise<CloudComputerLocalDockerEnv> {
    const existing = await this.store.list()
    const usedPorts = new Set<number>()
    for (const rec of existing) {
      if (rec.host === '127.0.0.1' || rec.host === 'localhost') {
        usedPorts.add(rec.port)
      }
      if (rec.localDocker?.port !== undefined) {
        usedPorts.add(rec.localDocker.port)
      }
    }
    return this.localDocker.probeEnvironment(usedPorts)
  }

  getLocalInstallStatus(): CloudComputerLocalInstallStatus {
    return { ...this.installStatus }
  }

  getLocalUpgradeStatus(): CloudComputerLocalUpgradeStatus {
    return { ...this.upgradeStatus }
  }

  async checkComputerVersion(
    computerId: string,
    options: { readonly refreshRemote?: boolean; readonly probeLive?: boolean } = {},
  ): Promise<CloudComputerVersionCheckResult> {
    let record = await this.store.get(computerId)
    if (record === null) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `Cloud Computer not found: ${computerId}`,
      )
    }

    const shouldProbe = options.probeLive === true || (options.probeLive !== false && !record.daemonVersion)
    if (shouldProbe) {
      await this.checkComputer(computerId).catch(() => undefined)
      record = (await this.store.get(computerId)) ?? record
    }

    const latest = await this.resolveLatestVersion(options.refreshRemote === true)
    const currentVersion = record.daemonVersion?.trim() || null
    const currentBuildSha = record.buildSha?.trim() || null

    let status: CloudComputerVersionStatus = 'unknown'
    if (currentVersion !== null) {
      const cmp = compareSemverVersions(currentVersion, latest.version)
      if (cmp !== undefined) {
        status = cmp < 0 ? 'update-available' : cmp === 0 ? 'up-to-date' : 'ahead'
      }
    }

    const targetImage = buildCloudComputerVersionedImage(
      latest.version,
      record.localDocker?.image ?? CLOUD_COMPUTER_IMAGE_REPOSITORY,
    )
    const upgradeCommand = buildCloudComputerDockerUpgradeCommand({
      image: targetImage,
      port: record.localDocker?.port ?? record.port,
      ...(record.localDocker !== undefined && record.localDocker !== null
        ? {
            containerName: record.localDocker.containerName,
            volumePrefix: record.localDocker.volumePrefix,
            memoryLimit: record.localDocker.memoryLimit,
            cpus: record.localDocker.cpus,
            bindHost: '127.0.0.1',
          }
        : {}),
      ...(record.screenWidth !== undefined ? { screenWidth: record.screenWidth } : {}),
      ...(record.screenHeight !== undefined ? { screenHeight: record.screenHeight } : {}),
    })

    return {
      computerId: record.id,
      currentVersion,
      currentBuildSha,
      recommendedVersion: this.recommendedVersion,
      latestVersion: latest.version,
      latestSource: latest.source,
      status,
      updateAvailable: status === 'update-available',
      isLocalManaged: Boolean(record.localDocker),
      targetImage,
      upgradeCommand,
      composeUpgradeCommand: CLOUD_COMPUTER_COMPOSE_UPGRADE_COMMAND,
      releaseUrl: latest.releaseUrl,
      checkedAt: this.now(),
    }
  }

  async upgradeLocalComputer(
    computerId: string,
    options: { readonly image?: string; readonly targetVersion?: string } = {},
    signal?: AbortSignal,
  ): Promise<CloudComputerClientRecord> {
    if (this.installInFlight || this.upgradeInFlight) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'A local Cloud Computer installation or upgrade is already in progress',
      )
    }

    const record = await this.store.get(computerId)
    if (record === null) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `Cloud Computer not found: ${computerId}`,
      )
    }
    if (!record.localDocker) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Cloud Computer "${record.displayName}" is not a Host-managed local Docker container`,
      )
    }

    this.upgradeInFlight = true
    const latest =
      options.image === undefined && options.targetVersion === undefined
        ? await this.resolveLatestVersion(true)
        : null
    const targetVersion = options.targetVersion?.trim() || latest?.version || this.recommendedVersion
    const targetImage =
      options.image?.trim() ||
      buildCloudComputerVersionedImage(targetVersion, record.localDocker.image || CLOUD_COMPUTER_IMAGE_REPOSITORY)

    this.upgradeStatus = {
      stage: 'pulling',
      message: `Preparing upgrade to ${targetImage}...`,
      computerId: record.id,
      targetVersion,
    }

    try {
      const upgraded = await this.localDocker.upgradeContainer({
        metadata: record.localDocker,
        targetImage,
        ...(record.screenWidth !== undefined ? { screenWidth: record.screenWidth } : {}),
        ...(record.screenHeight !== undefined ? { screenHeight: record.screenHeight } : {}),
        ...(signal !== undefined ? { signal } : {}),
        onProgress: (stage, message) => {
          this.upgradeStatus = {
            stage,
            message,
            computerId: record.id,
            targetVersion,
          }
        },
      })

      await this.store.update(record.id, {
        localDocker: upgraded.metadata,
      })

      this.upgradeStatus = {
        stage: 'verifying',
        message: 'Verifying upgraded container health and version...',
        computerId: record.id,
        targetVersion,
      }

      let checked: CloudComputerClientRecord | null = null
      for (let attempt = 0; attempt < 15; attempt += 1) {
        checked = await this.checkComputer(record.id)
        if (checked.status === 'ready') break
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
      const finalRecord = checked ?? (await this.checkComputer(record.id))
      this.upgradeStatus = {
        stage: 'ready',
        message: `Upgraded ${finalRecord.displayName} to ${finalRecord.daemonVersion ?? targetVersion}`,
        computerId: record.id,
        targetVersion: finalRecord.daemonVersion ?? targetVersion,
      }
      return finalRecord
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.upgradeStatus = {
        stage: 'error',
        message,
        computerId: record.id,
        targetVersion,
        error: message,
      }
      throw error
    } finally {
      this.upgradeInFlight = false
    }
  }

  private async resolveLatestVersion(forceRefresh = false): Promise<{
    readonly version: string
    readonly source: 'remote' | 'bundled'
    readonly releaseUrl: string | null
  }> {
    const nowMs = Date.now()
    const cached = this.remoteReleaseCache
    if (!forceRefresh && cached !== null && nowMs - cached.fetchedAt < REMOTE_RELEASE_CACHE_TTL_MS) {
      if (cached.version !== null && isVersionNewer(cached.version, this.recommendedVersion)) {
        return { version: cached.version, source: 'remote', releaseUrl: cached.releaseUrl }
      }
      return { version: this.recommendedVersion, source: 'bundled', releaseUrl: null }
    }

    const remote = await this.fetchLatestRemoteCloudComputerRelease()
    this.remoteReleaseCache = {
      fetchedAt: nowMs,
      version: remote?.version ?? null,
      releaseUrl: remote?.releaseUrl ?? null,
    }
    if (remote !== null && isVersionNewer(remote.version, this.recommendedVersion)) {
      return { version: remote.version, source: 'remote', releaseUrl: remote.releaseUrl }
    }
    return { version: this.recommendedVersion, source: 'bundled', releaseUrl: null }
  }

  private async fetchLatestRemoteCloudComputerRelease(): Promise<{
    readonly version: string
    readonly releaseUrl: string | null
  } | null> {
    try {
      const res = await this.fetchImpl(this.releasesApiUrl, {
        method: 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'codingns4dsh',
        },
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) return null
      const payload = (await res.json()) as unknown
      if (!Array.isArray(payload)) return null

      let bestVersion: string | null = null
      let bestUrl: string | null = null
      for (const item of payload) {
        if (typeof item !== 'object' || item === null) continue
        const release = item as {
          readonly tag_name?: unknown
          readonly draft?: unknown
          readonly html_url?: unknown
        }
        if (release.draft === true || typeof release.tag_name !== 'string') continue
        const match = /^cloud-computer-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(release.tag_name.trim())
        if (!match) continue
        const candidate = match[1]!
        if (bestVersion === null || isVersionNewer(candidate, bestVersion)) {
          bestVersion = candidate
          bestUrl = typeof release.html_url === 'string' ? release.html_url : null
        }
      }
      return bestVersion === null ? null : { version: bestVersion, releaseUrl: bestUrl }
    } catch {
      return null
    }
  }

  async installLocalComputer(
    input: CloudComputerLocalInstallInput = {},
    signal?: AbortSignal,
  ): Promise<CloudComputerClientRecord> {
    if (this.installInFlight || this.upgradeInFlight) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'A local Cloud Computer installation or upgrade is already in progress',
      )
    }
    this.installInFlight = true
    this.installStatus = { stage: 'pulling', message: 'Checking Docker environment...' }

    try {
      const existing = await this.store.list()
      const usedPorts = new Set<number>()
      for (const rec of existing) {
        if (rec.host === '127.0.0.1' || rec.host === 'localhost') usedPorts.add(rec.port)
        if (rec.localDocker?.port !== undefined) usedPorts.add(rec.localDocker.port)
      }

      const installed = await this.localDocker.installContainer({
        ...(input.port !== undefined ? { port: input.port } : {}),
        ...(input.memoryLimit !== undefined ? { memoryLimit: input.memoryLimit } : {}),
        ...(input.cpus !== undefined ? { cpus: input.cpus } : {}),
        ...(input.screenWidth !== undefined ? { screenWidth: input.screenWidth } : {}),
        ...(input.screenHeight !== undefined ? { screenHeight: input.screenHeight } : {}),
        ...(input.image !== undefined ? { image: input.image } : {}),
        excludedPorts: usedPorts,
        ...(signal !== undefined ? { signal } : {}),
        onProgress: (stage, message) => {
          this.installStatus = { stage, message }
        },
      })

      this.installStatus = { stage: 'pairing', message: 'Pairing with newly started container...' }
      const defaultName = `Local Computer ${existing.length + 1}`
      try {
        const record = await this.pairComputer({
          displayName: input.displayName?.trim() || defaultName,
          host: '127.0.0.1',
          port: installed.metadata.port,
          scheme: 'http',
          pairingCode: installed.pairingCode,
          ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
          localDocker: installed.metadata,
        })
        this.installStatus = {
          stage: 'ready',
          message: `Installed and paired ${record.displayName}`,
          computerId: record.id,
        }
        return record
      } catch (pairError) {
        await this.localDocker
          .removeContainer(installed.metadata.containerName, {
            removeVolumes: true,
            volumePrefix: installed.metadata.volumePrefix,
          })
          .catch(() => undefined)
        throw pairError
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.installStatus = { stage: 'error', message, error: message }
      throw error
    } finally {
      this.installInFlight = false
    }
  }

  async controlLocalComputer(
    computerId: string,
    action: CloudComputerLocalContainerAction,
  ): Promise<CloudComputerClientRecord> {
    const record = await this.store.get(computerId)
    if (record === null) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `Cloud Computer not found: ${computerId}`,
      )
    }
    if (!record.localDocker) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Cloud Computer "${record.displayName}" is not a Host-managed local Docker container`,
      )
    }
    await this.localDocker.controlContainer(record.localDocker.containerName, action)
    if (action === 'stop') {
      const updated = await this.store.updateStatus(record.id, {
        status: 'unreachable',
        lastErrorCode: null,
      })
      return toCloudComputerClientRecord(updated)
    }
    // Brief settle wait before health-check after start/restart.
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const checked = await this.checkComputer(record.id)
      if (checked.status === 'ready') return checked
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    return this.checkComputer(record.id)
  }

  async removeComputer(
    computerId: string,
    options: { readonly removeContainer?: boolean; readonly removeVolumes?: boolean } = {},
  ): Promise<void> {
    await this.ensureBindingsLoaded()
    const existing = await this.store.get(computerId)
    if (options.removeContainer === true && existing?.localDocker) {
      await this.localDocker.removeContainer(existing.localDocker.containerName, {
        ...(options.removeVolumes === true ? { removeVolumes: true } : {}),
        volumePrefix: existing.localDocker.volumePrefix,
      })
    }
    await this.store.remove(computerId)
    let bindingsChanged = false
    for (const [dshSessionId, binding] of this.sessionBindings.entries()) {
      if (binding.computerId === computerId) {
        this.sessionBindings.delete(dshSessionId)
        bindingsChanged = true
      }
    }
    if (bindingsChanged) {
      this.schedulePersistBindings()
    }
    for (const [dshSessionId, targets] of this.agentLockTargets.entries()) {
      for (const key of targets) {
        if (key.startsWith(`${computerId}\0`)) {
          targets.delete(key)
        }
      }
      if (targets.size === 0) {
        this.agentLockTargets.delete(dshSessionId)
      }
    }
  }

  async setDefaultComputer(computerId: string): Promise<CloudComputerClientRecord> {
    const updated = await this.store.setDefault(computerId)
    return toCloudComputerClientRecord(updated)
  }

  async checkComputer(computerId: string): Promise<CloudComputerClientRecord> {
    const record = await this.store.get(computerId)
    if (record === null) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `Cloud Computer not found: ${computerId}`,
      )
    }

    const cred = await this.credentials.read(record.id)
    if (cred === null || !cred.accessToken) {
      const updated = await this.store.updateStatus(record.id, {
        status: 'auth_required',
        lastErrorCode: CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED,
      })
      return toCloudComputerClientRecord(updated)
    }

    const baseUrl = buildCloudComputerBaseUrl(record)
    try {
      const status = await this.client.getStatus({ baseUrl, accessToken: cred.accessToken })
      if (status.protocolVersion < CLOUD_COMPUTER_MIN_PROTOCOL_VERSION) {
        const updated = await this.store.updateStatus(record.id, {
          status: 'unreachable',
          lastErrorCode: CLOUD_COMPUTER_ERROR_CODES.PROTOCOL_MISMATCH,
        })
        return toCloudComputerClientRecord(updated)
      }
      const shouldBackfillResolution =
        record.screenWidth === undefined || record.screenHeight === undefined
      const updated = await this.store.updateStatus(record.id, {
        status: 'ready',
        lastSeenAt: this.now(),
        lastErrorCode: null,
        activeSnapshotId: status.activeSnapshotId,
        ...(shouldBackfillResolution && typeof status.screenWidth === 'number'
          ? { screenWidth: status.screenWidth }
          : {}),
        ...(shouldBackfillResolution && typeof status.screenHeight === 'number'
          ? { screenHeight: status.screenHeight }
          : {}),
        protocolVersion: status.protocolVersion,
        ...(typeof status.version === 'string' && status.version.trim() !== '' ? { daemonVersion: status.version } : {}),
        ...(status.buildSha !== undefined ? { buildSha: status.buildSha } : {}),
      })
      return toCloudComputerClientRecord(updated)
    } catch (error) {
      const code =
        error instanceof CloudComputerClientError
          ? error.code
          : CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE
      const nextStatus =
        code === CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED ? 'auth_required' : 'unreachable'
      const updated = await this.store.updateStatus(record.id, {
        status: nextStatus,
        lastErrorCode: code,
      })
      return toCloudComputerClientRecord(updated)
    }
  }

  async resolveTarget(computerId?: string): Promise<{
    readonly record: CloudComputerRecord
    readonly target: CloudComputerTarget
  }> {
    const record = computerId
      ? await this.store.get(computerId)
      : await this.store.getDefault()
    if (record === null) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        computerId
          ? `Cloud Computer not found: ${computerId}`
          : 'No Cloud Computer is configured. Pair one in the Cloud Computer panel first.',
      )
    }
    const cred = await this.credentials.read(record.id)
    if (cred === null || !cred.accessToken) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED,
        `Cloud Computer "${record.displayName}" requires re-pairing`,
      )
    }
    return {
      record,
      target: {
        baseUrl: buildCloudComputerBaseUrl(record),
        accessToken: cred.accessToken,
      },
    }
  }

  async resolveRouting(options: {
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly dshSessionId?: string
  }): Promise<{
    readonly computerId: string
    readonly desktopSessionId: string
    readonly record: CloudComputerRecord
    readonly target: CloudComputerTarget
  }> {
    await this.ensureBindingsLoaded()
    const binding = options.dshSessionId
      ? this.sessionBindings.get(options.dshSessionId)
      : undefined
    let preferredComputerId = options.computerId?.trim() || undefined
    if (preferredComputerId === undefined && binding !== undefined) {
      const boundRecord = await this.store.get(binding.computerId)
      if (boundRecord !== null) {
        preferredComputerId = boundRecord.id
      }
    }

    const { record, target } = await this.resolveTarget(preferredComputerId)
    const explicitSession = options.desktopSessionId?.trim() || undefined
    const desktopSessionId =
      explicitSession ??
      (binding !== undefined && binding.computerId === record.id
        ? binding.desktopSessionId
        : CLOUD_COMPUTER_DEFAULT_SESSION_ID)

    return {
      computerId: record.id,
      desktopSessionId,
      record,
      target,
    }
  }

  getSessionBinding(dshSessionId: string): CloudComputerSessionBinding | undefined {
    return this.sessionBindings.get(dshSessionId)
  }

  async getSessionBindingSnapshot(
    dshSessionId: string,
  ): Promise<CloudComputerSessionBindingSnapshot | null> {
    const trimmed = dshSessionId.trim()
    if (trimmed === '') return null
    await this.ensureBindingsLoaded()
    let binding = this.sessionBindings.get(trimmed)

    if (binding === undefined) {
      const discovered = await this.discoverBindingFromActiveLocks(trimmed)
      if (discovered !== null) {
        this.setBinding(trimmed, discovered.computerId, discovered.desktopSessionId)
        return discovered
      }
      return null
    }

    const record = await this.store.get(binding.computerId)
    if (record === null) {
      this.deleteBinding(trimmed)
      return null
    }

    const sessions = await this.listSessions(record.id).catch(() => null)
    if (sessions !== null) {
      const desktopSession = sessions.find((item) => item.id === binding.desktopSessionId)
      if (desktopSession === undefined) {
        if (binding.desktopSessionId !== CLOUD_COMPUTER_DEFAULT_SESSION_ID) {
          this.deleteBinding(trimmed)
          return null
        }
        return {
          dshSessionId: trimmed,
          computerId: record.id,
          computerName: record.displayName,
          computerStatus: record.status,
          desktopSessionId: binding.desktopSessionId,
          desktopSessionName: binding.desktopSessionId,
          lock: null,
          isAgentActive: this.hasAgentLock(trimmed),
        }
      }
      return {
        dshSessionId: trimmed,
        computerId: record.id,
        computerName: record.displayName,
        computerStatus: 'ready',
        desktopSessionId: desktopSession.id,
        desktopSessionName: desktopSession.name,
        lock: desktopSession.lock,
        isAgentActive:
          this.hasAgentLock(trimmed) ||
          (desktopSession.lock.mode === 'agent' && desktopSession.lock.holderId === `agent:${trimmed}`),
      }
    }

    return {
      dshSessionId: trimmed,
      computerId: record.id,
      computerName: record.displayName,
      computerStatus: record.status,
      desktopSessionId: binding.desktopSessionId,
      desktopSessionName: binding.desktopSessionId,
      lock: null,
      isAgentActive: this.hasAgentLock(trimmed),
    }
  }

  bindDshSession(dshSessionId: string, computerId: string, desktopSessionId: string): void {
    this.setBinding(dshSessionId, computerId, desktopSessionId)
  }

  async flushSessionBindings(): Promise<void> {
    await this.ensureBindingsLoaded()
    await this.persistBindingsQueue
  }

  hasAgentLock(dshSessionId: string): boolean {
    const set = this.agentLockTargets.get(dshSessionId)
    return set !== undefined && set.size > 0
  }

  async releaseSessionLocksForDshSession(dshSessionId: string): Promise<void> {
    if (this.disposed) return
    const trimmed = dshSessionId.trim()
    if (!trimmed) return

    const targets = new Map<string, { computerId: string; desktopSessionId: string }>()
    const recorded = this.agentLockTargets.get(trimmed)
    if (recorded) {
      for (const key of recorded) {
        const sep = key.indexOf('\0')
        if (sep > 0) {
          targets.set(key, {
            computerId: key.slice(0, sep),
            desktopSessionId: key.slice(sep + 1),
          })
        }
      }
      this.agentLockTargets.delete(trimmed)
    }

    const binding = this.sessionBindings.get(trimmed)
    if (binding !== undefined) {
      targets.set(`${binding.computerId}\0${binding.desktopSessionId}`, binding)
    }

    if (targets.size === 0) return

    const actorId = `agent:${trimmed}`
    await Promise.allSettled(
      [...targets.values()].map(async ({ computerId, desktopSessionId }) => {
        const resolved = await this.resolveTarget(computerId).catch(() => null)
        if (resolved === null) return
        await this.client
          .releaseLock(resolved.target, desktopSessionId, {
            actorType: 'agent',
            actorId,
          })
          .catch(() => undefined)
      }),
    )
  }

  async cleanupDshSession(dshSessionId: string): Promise<void> {
    const trimmed = dshSessionId.trim()
    if (!trimmed) return
    await this.ensureBindingsLoaded()
    await this.releaseSessionLocksForDshSession(trimmed)
    this.deleteBinding(trimmed)
  }

  async listSessions(computerId?: string): Promise<readonly DesktopSessionInfo[]> {
    const { target } = await this.resolveTarget(computerId)
    return this.client.listSessions(target)
  }

  async createSession(
    computerId: string | undefined,
    input: { readonly id?: string; readonly name?: string; readonly width?: number; readonly height?: number; readonly cwd?: string },
  ): Promise<DesktopSessionInfo> {
    const { target } = await this.resolveTarget(computerId)
    return this.client.createSession(target, input)
  }

  async closeSession(computerId: string | undefined, sessionId: string): Promise<{ readonly deletedSessionId: string }> {
    await this.ensureBindingsLoaded()
    const { record, target } = await this.resolveTarget(computerId)
    const res = await this.client.closeSession(target, sessionId)
    let bindingsChanged = false
    for (const [dshSessionId, binding] of this.sessionBindings.entries()) {
      if (binding.computerId === record.id && binding.desktopSessionId === sessionId) {
        this.sessionBindings.delete(dshSessionId)
        bindingsChanged = true
      }
    }
    if (bindingsChanged) {
      this.schedulePersistBindings()
    }
    return res
  }

  async getLock(computerId: string | undefined, sessionId: string): Promise<SessionLockState> {
    const { target } = await this.resolveTarget(computerId)
    return this.client.getLock(target, sessionId)
  }

  async acquireLock(
    input: CloudComputerActorContext & { readonly computerId?: string; readonly desktopSessionId?: string },
  ): Promise<{ readonly computerId: string; readonly desktopSessionId: string; readonly lock: SessionLockState }> {
    const route = await this.resolveRouting({
      ...(input.computerId !== undefined ? { computerId: input.computerId } : {}),
      ...(input.desktopSessionId !== undefined ? { desktopSessionId: input.desktopSessionId } : {}),
      ...(input.dshSessionId !== undefined ? { dshSessionId: input.dshSessionId } : {}),
    })
    const lock = await this.client.mutateLock(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      mode: 'acquire',
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      activity: true,
    })
    this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    return {
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
      lock,
    }
  }

  async takeoverLock(
    input: CloudComputerActorContext & { readonly computerId?: string; readonly desktopSessionId?: string },
  ): Promise<{ readonly computerId: string; readonly desktopSessionId: string; readonly lock: SessionLockState }> {
    const route = await this.resolveRouting({
      ...(input.computerId !== undefined ? { computerId: input.computerId } : {}),
      ...(input.desktopSessionId !== undefined ? { desktopSessionId: input.desktopSessionId } : {}),
      ...(input.dshSessionId !== undefined ? { dshSessionId: input.dshSessionId } : {}),
    })
    const lock = await this.client.mutateLock(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      mode: 'takeover',
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      activity: true,
    })
    return {
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
      lock,
    }
  }

  async releaseLock(input: {
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly actorType?: SessionLockActorType
    readonly actorId: string
    readonly expectedRevision?: number
    readonly dshSessionId?: string
  }): Promise<{ readonly computerId: string; readonly desktopSessionId: string; readonly lock: SessionLockState }> {
    const route = await this.resolveRouting({
      ...(input.computerId !== undefined ? { computerId: input.computerId } : {}),
      ...(input.desktopSessionId !== undefined ? { desktopSessionId: input.desktopSessionId } : {}),
      ...(input.dshSessionId !== undefined ? { dshSessionId: input.dshSessionId } : {}),
    })
    const lock = await this.client.releaseLock(route.target, route.desktopSessionId, {
      ...(input.actorType !== undefined ? { actorType: input.actorType } : {}),
      actorId: input.actorId,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    })
    if (input.dshSessionId) {
      this.unrecordAgentLock(input.dshSessionId, route.computerId, route.desktopSessionId)
    }
    return {
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
      lock,
    }
  }

  async heartbeatLock(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly activity?: boolean
    },
  ): Promise<SessionLockState> {
    const route = await this.resolveRouting({
      ...(input.computerId !== undefined ? { computerId: input.computerId } : {}),
      ...(input.desktopSessionId !== undefined ? { desktopSessionId: input.desktopSessionId } : {}),
      ...(input.dshSessionId !== undefined ? { dshSessionId: input.dshSessionId } : {}),
    })
    return this.client.mutateLock(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      mode: 'renew',
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      ...(input.activity !== undefined ? { activity: input.activity } : {}),
    })
  }

  async performDesktopActions(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly steps: readonly DesktopActionStep[]
    },
  ): Promise<DaemonDesktopActionsResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting({
      ...(input.computerId !== undefined ? { computerId: input.computerId } : {}),
      ...(input.desktopSessionId !== undefined ? { desktopSessionId: input.desktopSessionId } : {}),
      ...(input.dshSessionId !== undefined ? { dshSessionId: input.dshSessionId } : {}),
    })
    const res = await this.client.performDesktopActions(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      steps: input.steps,
    })
    this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async captureScreenshot(options: {
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly dshSessionId?: string
    readonly signal?: AbortSignal
  }): Promise<{ readonly computerId: string; readonly desktopSessionId: string; readonly png: Uint8Array }> {
    const route = await this.resolveRouting({
      ...(options.computerId !== undefined ? { computerId: options.computerId } : {}),
      ...(options.desktopSessionId !== undefined ? { desktopSessionId: options.desktopSessionId } : {}),
      ...(options.dshSessionId !== undefined ? { dshSessionId: options.dshSessionId } : {}),
    })
    const png = await this.client.captureScreenshot(
      route.target,
      route.desktopSessionId,
      options.signal ? { signal: options.signal } : undefined,
    )
    return {
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
      png,
    }
  }

  async readClipboard(options: {
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly dshSessionId?: string
  }): Promise<{ readonly computerId: string; readonly desktopSessionId: string; readonly text: string }> {
    const route = await this.resolveRouting(options)
    const text = await this.client.readClipboard(route.target, route.desktopSessionId)
    return {
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
      text,
    }
  }

  async writeClipboard(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly text: string
    },
  ): Promise<{ readonly computerId: string; readonly desktopSessionId: string; readonly lock: SessionLockState }> {
    const route = await this.resolveRouting(input)
    const lock = await this.client.writeClipboard(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      text: input.text,
    })
    this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    return {
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
      lock,
    }
  }

  async callBrowser(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly action: ComputerBrowserAction
      readonly args?: Record<string, unknown>
    },
  ): Promise<Record<string, unknown> & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(input)
    const payload: DaemonBrowserCallInput = {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      action: input.action,
      ...(input.args !== undefined ? { args: input.args } : {}),
    }
    const res = await this.client.callBrowser(route.target, route.desktopSessionId, payload)
    if (!isReadOnlyBrowserCall(input.action, input.args)) {
      this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    }
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async execTerminal(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly command: string
      readonly cwd?: string
      readonly timeoutMs?: number
    },
  ): Promise<DaemonTerminalExecResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(input)
    const res = await this.client.execTerminal(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      command: input.command,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
    this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async startPty(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly cwd?: string
      readonly cols?: number
      readonly rows?: number
    },
  ): Promise<DaemonPtyActionResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(input)
    const res = await this.client.startPty(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.cols !== undefined ? { cols: input.cols } : {}),
      ...(input.rows !== undefined ? { rows: input.rows } : {}),
    })
    this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async writePty(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly ptyId: string
      readonly input?: string
      readonly cols?: number
      readonly rows?: number
    },
  ): Promise<DaemonPtyActionResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(input)
    const res = await this.client.writePty(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      ptyId: input.ptyId,
      ...(input.input !== undefined ? { input: input.input } : {}),
      ...(input.cols !== undefined ? { cols: input.cols } : {}),
      ...(input.rows !== undefined ? { rows: input.rows } : {}),
    })
    this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async readPty(options: {
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly dshSessionId?: string
    readonly ptyId: string
    readonly offset?: number
  }): Promise<DaemonReadPtyResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(options)
    const res = await this.client.readPty(
      route.target,
      route.desktopSessionId,
      options.ptyId,
      options.offset ?? 0,
    )
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async killPty(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly ptyId: string
    },
  ): Promise<DaemonPtyActionResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(input)
    const res = await this.client.killPty(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      ptyId: input.ptyId,
    })
    this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async listFiles(options: {
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly dshSessionId?: string
    readonly path?: string
  }): Promise<DaemonListFilesResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(options)
    const res = await this.client.listFiles(
      route.target,
      route.desktopSessionId,
      options.path ?? '.',
    )
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async readFile(options: {
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly dshSessionId?: string
    readonly path: string
  }): Promise<DaemonReadFileResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(options)
    const res = await this.client.readFile(route.target, route.desktopSessionId, options.path)
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async writeFile(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly path: string
      readonly content: string
    },
  ): Promise<DaemonWriteFileResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(input)
    const res = await this.client.writeFile(route.target, route.desktopSessionId, {
      actorType: input.actorType,
      actorId: input.actorId,
      actorLabel: input.actorLabel,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      path: input.path,
      content: input.content,
    })
    this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async uploadFile(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly localPath: string
      readonly path?: string
      readonly workspaceDir?: string
      readonly exclude?: readonly string[]
      readonly signal?: AbortSignal
    },
  ): Promise<UploadFileResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(input)
    const res = await performHostUpload({
      client: this.client,
      target: route.target,
      desktopSessionId: route.desktopSessionId,
      actor: {
        actorType: input.actorType,
        actorId: input.actorId,
        actorLabel: input.actorLabel,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      },
      localPath: input.localPath,
      ...(input.path !== undefined ? { remotePath: input.path } : {}),
      ...(input.workspaceDir !== undefined ? { workspaceDir: input.workspaceDir } : {}),
      ...(input.exclude !== undefined ? { exclude: input.exclude } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })
    this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async downloadFile(
    input: CloudComputerActorContext & {
      readonly computerId?: string
      readonly desktopSessionId?: string
      readonly path: string
      readonly localPath: string
      readonly workspaceDir?: string
      readonly exclude?: readonly string[]
      readonly overwrite?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<DownloadFileResult & { readonly computerId: string; readonly desktopSessionId: string }> {
    const route = await this.resolveRouting(input)
    const res = await performHostDownload({
      client: this.client,
      target: route.target,
      desktopSessionId: route.desktopSessionId,
      actor: {
        actorType: input.actorType,
        actorId: input.actorId,
        actorLabel: input.actorLabel,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      },
      remotePath: input.path,
      localPath: input.localPath,
      ...(input.workspaceDir !== undefined ? { workspaceDir: input.workspaceDir } : {}),
      ...(input.exclude !== undefined ? { exclude: input.exclude } : {}),
      ...(input.overwrite !== undefined ? { overwrite: input.overwrite } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })
    if (res.transferMode === 'legacy-fallback') {
      this.recordAgentLock(input, route.computerId, route.desktopSessionId)
    }
    return {
      ...res,
      computerId: route.computerId,
      desktopSessionId: route.desktopSessionId,
    }
  }

  async listSnapshots(computerId?: string): Promise<DaemonListSnapshotsResult> {
    const { record, target } = await this.resolveTarget(computerId)
    const res = await this.client.listSnapshots(target)
    await this.store
      .updateStatus(record.id, {
        status: 'ready',
        lastSeenAt: this.now(),
        lastErrorCode: null,
        activeSnapshotId: res.activeSnapshotId,
      })
      .catch(() => undefined)
    return res
  }

  async createSnapshot(
    computerId: string | undefined,
    input: { readonly name: string; readonly description?: string },
  ): Promise<SnapshotRecord> {
    const { target } = await this.resolveTarget(computerId)
    return this.client.createSnapshot(target, input)
  }

  async jumpToSnapshot(
    computerId: string | undefined,
    snapId: string,
  ): Promise<DaemonJumpSnapshotResult> {
    const { record, target } = await this.resolveTarget(computerId)
    const res = await this.client.jumpToSnapshot(target, snapId)
    await this.store
      .updateStatus(record.id, {
        status: 'ready',
        lastSeenAt: this.now(),
        lastErrorCode: null,
        activeSnapshotId: res.activeSnapshotId,
      })
      .catch(() => undefined)
    return res
  }

  async deleteSnapshot(
    computerId: string | undefined,
    snapId: string,
  ): Promise<DaemonDeleteSnapshotResult> {
    const { target } = await this.resolveTarget(computerId)
    return this.client.deleteSnapshot(target, snapId)
  }

  dispose(): void {
    this.disposed = true
    this.sessionBindings.clear()
    this.agentLockTargets.clear()
  }

  private recordAgentLock(
    actor: CloudComputerActorContext,
    computerId: string,
    desktopSessionId: string,
  ): void {
    if (actor.actorType !== 'agent' || !actor.dshSessionId) return
    const dshSessionId = actor.dshSessionId.trim()
    if (!dshSessionId) return
    this.setBinding(dshSessionId, computerId, desktopSessionId)
    let set = this.agentLockTargets.get(dshSessionId)
    if (!set) {
      set = new Set()
      this.agentLockTargets.set(dshSessionId, set)
    }
    set.add(`${computerId}\0${desktopSessionId}`)
  }

  private setBinding(dshSessionId: string, computerId: string, desktopSessionId: string): void {
    const trimmed = dshSessionId.trim()
    if (!trimmed) return
    const existing = this.sessionBindings.get(trimmed)
    if (
      existing !== undefined &&
      existing.computerId === computerId &&
      existing.desktopSessionId === desktopSessionId
    ) {
      return
    }
    this.sessionBindings.set(trimmed, { computerId, desktopSessionId })
    this.schedulePersistBindings()
  }

  private deleteBinding(dshSessionId: string): void {
    if (this.sessionBindings.delete(dshSessionId)) {
      this.schedulePersistBindings()
    }
  }

  private async ensureBindingsLoaded(): Promise<void> {
    if (this.sessionBindingStore === undefined) return
    if (this.bindingsLoadedPromise === null) {
      this.bindingsLoadedPromise = this.sessionBindingStore
        .read()
        .then((loaded) => {
          for (const [dshSessionId, entry] of Object.entries(loaded)) {
            if (!this.sessionBindings.has(dshSessionId)) {
              this.sessionBindings.set(dshSessionId, {
                computerId: entry.computerId,
                desktopSessionId: entry.desktopSessionId,
              })
            }
          }
        })
        .catch(() => undefined)
    }
    await this.bindingsLoadedPromise
  }

  private schedulePersistBindings(): void {
    if (this.sessionBindingStore === undefined || this.disposed) return
    const store = this.sessionBindingStore
    this.persistBindingsQueue = this.persistBindingsQueue
      .then(async () => {
        if (this.disposed) return
        await this.ensureBindingsLoaded()
        const snapshot: Record<string, CloudComputerSessionBindingRecord> = {}
        const updatedAt = this.now()
        for (const [dshSessionId, binding] of this.sessionBindings.entries()) {
          snapshot[dshSessionId] = {
            computerId: binding.computerId,
            desktopSessionId: binding.desktopSessionId,
            updatedAt,
          }
        }
        await store.write(snapshot)
      })
      .catch(() => undefined)
  }

  private async discoverBindingFromActiveLocks(
    dshSessionId: string,
  ): Promise<CloudComputerSessionBindingSnapshot | null> {
    const computers = await this.store.list().catch(() => [])
    const targetHolderId = `agent:${dshSessionId}`
    for (const record of computers) {
      if (record.status === 'auth_required') continue
      const sessions = await this.listSessions(record.id).catch(() => null)
      if (sessions === null) continue
      const matched = sessions.find(
        (session) => session.lock.mode === 'agent' && session.lock.holderId === targetHolderId,
      )
      if (matched !== undefined) {
        return {
          dshSessionId,
          computerId: record.id,
          computerName: record.displayName,
          computerStatus: 'ready',
          desktopSessionId: matched.id,
          desktopSessionName: matched.name,
          lock: matched.lock,
          isAgentActive: true,
        }
      }
    }
    return null
  }

  private unrecordAgentLock(
    dshSessionId: string,
    computerId: string,
    desktopSessionId: string,
  ): void {
    const trimmed = dshSessionId.trim()
    if (!trimmed) return
    const set = this.agentLockTargets.get(trimmed)
    if (!set) return
    set.delete(`${computerId}\0${desktopSessionId}`)
    if (set.size === 0) {
      this.agentLockTargets.delete(trimmed)
    }
  }
}

function isReadOnlyBrowserCall(
  action: ComputerBrowserAction,
  args?: Record<string, unknown>,
): boolean {
  if (action === 'snapshot' || action === 'find' || action === 'screenshot' || action === 'console_messages') {
    return true
  }
  if (action === 'tabs') {
    const tabAction = typeof args?.tabAction === 'string' ? args.tabAction : 'list'
    return tabAction === 'list'
  }
  return false
}
