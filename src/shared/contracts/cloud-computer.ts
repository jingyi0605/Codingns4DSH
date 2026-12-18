/**
 * Shared contracts for the Cloud Computer module (Host, Client, CLI Bridge, and Container Daemon).
 *
 * Security boundary: accessToken and pairingCode are never part of CloudComputerRecord
 * or CloudComputerClientRecord. They remain in encrypted Host storage or daemon auth.json.
 */

import { CLOUD_COMPUTER_VERSION } from './version.js'

export const CLOUD_COMPUTER_PROTOCOL_VERSION = 1 as const
export const CLOUD_COMPUTER_MIN_PROTOCOL_VERSION = 1 as const
export const CLOUD_COMPUTER_RECOMMENDED_VERSION = CLOUD_COMPUTER_VERSION
export const CLOUD_COMPUTER_DEFAULT_PORT = 8790 as const
export const CLOUD_COMPUTER_IMAGE_REPOSITORY = 'ghcr.io/jingyi0605/codingns4dsh-cloud-computer' as const
export const CLOUD_COMPUTER_DEFAULT_IMAGE = `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:latest` as const
export const CLOUD_COMPUTER_COMPOSE_UPGRADE_COMMAND = 'docker compose pull && docker compose up -d' as const
export const CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT = '3g' as const
export const CLOUD_COMPUTER_DEFAULT_CPUS = '2' as const
export const CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH = 1280 as const
export const CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT = 800 as const
export const CLOUD_COMPUTER_RESOLUTION_PRESETS = [
  { width: 1280, height: 800, label: '1280 × 800' },
  { width: 1366, height: 768, label: '1366 × 768' },
  { width: 1440, height: 900, label: '1440 × 900' },
  { width: 1600, height: 900, label: '1600 × 900' },
  { width: 1920, height: 1080, label: '1920 × 1080' },
  { width: 2560, height: 1440, label: '2560 × 1440' },
] as const
export const CLOUD_COMPUTER_LOCK_TTL_MS = 5 * 60_000
export const CLOUD_COMPUTER_USER_HEARTBEAT_TIMEOUT_MS = 45_000
export const CLOUD_COMPUTER_FRAME_STREAM_PATH = '/api/codingns/cloud-computer/frame' as const
export const CLOUD_COMPUTER_DEFAULT_SESSION_ID = 'default' as const

export type CloudComputerScheme = 'http' | 'https'

export type CloudComputerStatus =
  | 'configured'
  | 'checking'
  | 'ready'
  | 'auth_required'
  | 'unreachable'
  | 'disabled'

export const CLOUD_COMPUTER_ERROR_CODES = {
  PAIRING_FAILED: 'CLOUD_COMPUTER_PAIRING_FAILED',
  PROTOCOL_MISMATCH: 'CLOUD_COMPUTER_PROTOCOL_MISMATCH',
  AUTH_REQUIRED: 'CLOUD_COMPUTER_AUTH_REQUIRED',
  UNREACHABLE: 'CLOUD_COMPUTER_UNREACHABLE',
  SESSION_LOCKED: 'SESSION_LOCKED',
  LOCK_REVISION_MISMATCH: 'LOCK_REVISION_MISMATCH',
  SNAPSHOT_BUSY: 'SNAPSHOT_BUSY',
  SNAPSHOT_NOT_FOUND: 'SNAPSHOT_NOT_FOUND',
  SNAPSHOT_DISK_LOW: 'SNAPSHOT_DISK_LOW',
  SNAPSHOT_INTEGRITY_ERROR: 'SNAPSHOT_INTEGRITY_ERROR',
  DESKTOP_UNAVAILABLE: 'DESKTOP_UNAVAILABLE',
  BROWSER_UNAVAILABLE: 'BROWSER_UNAVAILABLE',
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  PATH_OUT_OF_BOUNDS: 'PATH_OUT_OF_BOUNDS',
  INVALID_REQUEST: 'CLOUD_COMPUTER_INVALID_REQUEST',
  NOT_FOUND: 'CLOUD_COMPUTER_NOT_FOUND',
  MODULE_DISABLED: 'CLOUD_COMPUTER_MODULE_DISABLED',
} as const

export type CloudComputerErrorCode =
  typeof CLOUD_COMPUTER_ERROR_CODES[keyof typeof CLOUD_COMPUTER_ERROR_CODES]

/** Metadata for a local Docker container installed and managed directly by the Host. */
export interface CloudComputerLocalDockerMetadata {
  readonly containerName: string
  readonly image: string
  readonly volumePrefix: string
  readonly memoryLimit: string
  readonly cpus: string
  readonly port: number
}

export interface CloudComputerLocalDockerEnv {
  readonly available: boolean
  readonly daemonRunning: boolean
  readonly dockerVersion?: string
  readonly defaultImage: string
  readonly suggestedPort: number
  readonly error?: string
}

export type CloudComputerLocalInstallStage =
  | 'idle'
  | 'pulling'
  | 'creating'
  | 'waiting'
  | 'pairing'
  | 'ready'
  | 'error'

export interface CloudComputerLocalInstallStatus {
  readonly stage: CloudComputerLocalInstallStage
  readonly message: string
  readonly computerId?: string
  readonly error?: string
}

export type CloudComputerLocalUpgradeStage =
  | 'idle'
  | 'pulling'
  | 'stopping'
  | 'recreating'
  | 'waiting'
  | 'verifying'
  | 'rolling_back'
  | 'ready'
  | 'error'

export interface CloudComputerLocalUpgradeStatus {
  readonly stage: CloudComputerLocalUpgradeStage
  readonly message: string
  readonly computerId?: string
  readonly targetVersion?: string
  readonly error?: string
}

export type CloudComputerVersionStatus = 'up-to-date' | 'update-available' | 'ahead' | 'unknown'

export interface CloudComputerVersionCheckResult {
  readonly computerId: string
  readonly currentVersion: string | null
  readonly currentBuildSha: string | null
  readonly recommendedVersion: string
  readonly latestVersion: string
  readonly latestSource: 'remote' | 'bundled'
  readonly status: CloudComputerVersionStatus
  readonly updateAvailable: boolean
  readonly isLocalManaged: boolean
  readonly targetImage: string
  readonly upgradeCommand: string
  readonly composeUpgradeCommand: string
  readonly releaseUrl?: string | null
  readonly checkedAt: string
}

export interface CloudComputerLocalInstallInput {
  readonly displayName?: string
  readonly port?: number
  readonly memoryLimit?: string
  readonly cpus?: string
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly image?: string
  readonly isDefault?: boolean
}

export type CloudComputerLocalContainerAction = 'start' | 'stop' | 'restart'

export interface CloudComputerRemoveInput {
  readonly computerId: string
  readonly removeContainer?: boolean
  readonly removeVolumes?: boolean
}

/** Derives a safe Docker volume prefix from a container name to avoid collisions across instances. */
export function deriveCloudComputerVolumePrefix(containerName: string): string {
  const trimmed = containerName.trim()
  if (!trimmed || trimmed === 'dsh-cloud-computer') return 'dsh_cc'
  const normalized = trimmed.toLowerCase().replace(/[^a-z0-9]+/gu, '_').replace(/^_+|_+$/gu, '')
  return normalized || 'dsh_cc'
}

/** Strips tag or digest from an image reference (preserving registry port) and applies a version tag. */
export function buildCloudComputerVersionedImage(
  version: string,
  baseImageOrRepository: string = CLOUD_COMPUTER_IMAGE_REPOSITORY,
): string {
  const trimmedVersion = version.trim()
  const rawBase = baseImageOrRepository.trim() || CLOUD_COMPUTER_IMAGE_REPOSITORY
  const withoutDigest = rawBase.split('@')[0] ?? rawBase
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  const repository = lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest
  const tag = trimmedVersion || 'latest'
  return `${repository}:${tag}`
}

/** Builds a copy-pasteable single-line docker run command for remote or manual deployment. */
export function buildCloudComputerDockerRunCommand(options: {
  readonly image?: string
  readonly containerName?: string
  readonly port?: number
  readonly pairingCode?: string
  readonly memoryLimit?: string
  readonly cpus?: string
  readonly shmSize?: string
  readonly pidsLimit?: number
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly volumePrefix?: string
  readonly bindHost?: string
}): string {
  const image = options.image?.trim() || CLOUD_COMPUTER_DEFAULT_IMAGE
  const containerName = options.containerName?.trim() || 'dsh-cloud-computer'
  const port = options.port ?? CLOUD_COMPUTER_DEFAULT_PORT
  const memoryLimit = options.memoryLimit?.trim() || CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT
  const cpus = options.cpus?.trim() || CLOUD_COMPUTER_DEFAULT_CPUS
  const shmSize = options.shmSize?.trim() || '512m'
  const pidsLimit =
    typeof options.pidsLimit === 'number' && Number.isInteger(options.pidsLimit) && options.pidsLimit >= 256
      ? options.pidsLimit
      : 1024
  const volumePrefix = options.volumePrefix?.trim() || deriveCloudComputerVolumePrefix(containerName)
  const portMapping = options.bindHost?.trim()
    ? `${options.bindHost.trim()}:${port}:8790`
    : `${port}:8790`
  const parts = [
    'docker run -d',
    `--name ${containerName}`,
    '--restart unless-stopped',
    `--memory=${memoryLimit}`,
    `--memory-swap=${memoryLimit}`,
    `--cpus=${cpus}`,
    `--pids-limit=${pidsLimit}`,
    `--shm-size=${shmSize}`,
    `-p ${portMapping}`,
  ]
  const pairingCode = options.pairingCode?.trim()
  if (pairingCode) {
    parts.push(`-e CLOUD_COMPUTER_PAIRING_CODE=${pairingCode}`)
  }
  if (
    typeof options.screenWidth === 'number' &&
    Number.isInteger(options.screenWidth) &&
    typeof options.screenHeight === 'number' &&
    Number.isInteger(options.screenHeight) &&
    (options.screenWidth !== CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH ||
      options.screenHeight !== CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT)
  ) {
    parts.push(`-e CLOUD_COMPUTER_SCREEN_WIDTH=${options.screenWidth}`)
    parts.push(`-e CLOUD_COMPUTER_SCREEN_HEIGHT=${options.screenHeight}`)
  }
  parts.push(
    `-v ${volumePrefix}_workspace:/workspace`,
    `-v ${volumePrefix}_home:/home/box`,
    `-v ${volumePrefix}_usr_local:/usr/local`,
    `-v ${volumePrefix}_store:/computer-store`,
    image,
  )
  return parts.join(' ')
}

/**
 * Builds a copy-pasteable in-place upgrade command for remote or manual Docker deployments.
 * Reuses the four persistent volumes so workspace files, snapshots, and paired auth.json survive intact.
 */
export function buildCloudComputerDockerUpgradeCommand(options: {
  readonly image?: string
  readonly containerName?: string
  readonly port?: number
  readonly memoryLimit?: string
  readonly cpus?: string
  readonly shmSize?: string
  readonly pidsLimit?: number
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly volumePrefix?: string
  readonly bindHost?: string
} = {}): string {
  const image = options.image?.trim() || CLOUD_COMPUTER_DEFAULT_IMAGE
  const containerName = options.containerName?.trim() || 'dsh-cloud-computer'
  const runCommand = buildCloudComputerDockerRunCommand({
    ...options,
    image,
    containerName,
  })
  return `docker pull ${image} && docker rm -f ${containerName} && ${runCommand}`
}

/** Host-persisted Cloud Computer metadata (never stores accessToken or pairingCode). */
export interface CloudComputerRecord {
  readonly id: string
  readonly displayName: string
  readonly host: string
  readonly port: number
  readonly scheme: CloudComputerScheme
  readonly protocolVersion: number
  readonly daemonVersion?: string | null
  readonly buildSha?: string | null
  readonly isDefault: boolean
  readonly status: CloudComputerStatus
  readonly lastSeenAt?: string | null
  readonly lastErrorCode?: string | null
  readonly activeSnapshotId?: string | null
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly localDocker?: CloudComputerLocalDockerMetadata | null
  readonly createdAt: string
  readonly updatedAt?: string
}

/**
 * Redacted Cloud Computer projection sent to Client/UI and Agent tools.
 * Explicitly excludes accessToken and pairingCode.
 */
export interface CloudComputerClientRecord {
  readonly id: string
  readonly displayName: string
  readonly host: string
  readonly port: number
  readonly scheme: CloudComputerScheme
  readonly protocolVersion: number
  readonly daemonVersion?: string | null
  readonly buildSha?: string | null
  readonly isDefault: boolean
  readonly status: CloudComputerStatus
  readonly lastSeenAt?: string | null
  readonly lastErrorCode?: string | null
  readonly activeSnapshotId?: string | null
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly localDocker?: CloudComputerLocalDockerMetadata | null
  readonly createdAt: string
  readonly updatedAt?: string
}

/** Projects a Host record into a safe Client record, stripping any secret fields. */
export function toCloudComputerClientRecord(record: CloudComputerRecord): CloudComputerClientRecord {
  return {
    id: record.id,
    displayName: record.displayName,
    host: record.host,
    port: record.port,
    scheme: record.scheme,
    protocolVersion: record.protocolVersion,
    ...(record.daemonVersion !== undefined ? { daemonVersion: record.daemonVersion } : {}),
    ...(record.buildSha !== undefined ? { buildSha: record.buildSha } : {}),
    isDefault: record.isDefault,
    status: record.status,
    ...(record.lastSeenAt !== undefined ? { lastSeenAt: record.lastSeenAt } : {}),
    ...(record.lastErrorCode !== undefined ? { lastErrorCode: record.lastErrorCode } : {}),
    ...(record.activeSnapshotId !== undefined ? { activeSnapshotId: record.activeSnapshotId } : {}),
    ...(record.screenWidth !== undefined ? { screenWidth: record.screenWidth } : {}),
    ...(record.screenHeight !== undefined ? { screenHeight: record.screenHeight } : {}),
    ...(record.localDocker !== undefined ? { localDocker: record.localDocker ? { ...record.localDocker } : null } : {}),
    createdAt: record.createdAt,
    ...(record.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}),
  }
}

export type DesktopSessionState = 'starting' | 'ready' | 'stopping' | 'failed'
export type SessionLockMode = 'idle' | 'agent' | 'user'
export type SessionLockActorType = 'agent' | 'user'

/** Pure in-memory exclusive write lock state for a single desktop session. */
export interface SessionLockState {
  readonly mode: SessionLockMode
  readonly holderId: string | null
  readonly holderLabel: string | null
  readonly revision: number
  readonly acquiredAt: string | null
  readonly lastActivityAt: string | null
  readonly expiresAt: string | null
}

/** Desktop session descriptor exposed by the container daemon and Host RPCs. */
export interface DesktopSessionInfo {
  readonly id: string
  readonly name: string
  readonly slot: number
  readonly state: DesktopSessionState
  readonly width: number
  readonly height: number
  readonly browserRunning: boolean
  readonly viewerCount: number
  readonly lock: SessionLockState
  readonly error?: string | null
}

/** Structured error payload returned by the container daemon. */
export interface CloudComputerErrorResponse {
  readonly ok: false
  readonly error_code: CloudComputerErrorCode | string
  readonly detail: string
  readonly lock?: SessionLockState
  readonly timestamp: string
}

/** Pairing request sent by Host to container POST /v1/pair. */
export interface CloudComputerPairRequest {
  readonly pairingCode: string
  readonly hostId: string
  readonly clientName: string
  readonly minProtocolVersion: number
}

/** Pairing response returned by container POST /v1/pair. */
export interface CloudComputerPairResponse {
  readonly ok: true
  readonly token: string
  readonly computerId: string
  readonly daemonVersion?: string
  readonly buildSha?: string
  readonly protocolVersion: number
  readonly capabilities: readonly string[]
}

export interface CloudComputerDaemonStatus {
  readonly ok: true
  readonly computerId: string
  readonly version: string
  readonly buildSha?: string | null
  readonly protocolVersion: number
  readonly activeSnapshotId: string | null
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly disk: {
    readonly freeBytes: number
    readonly totalBytes: number
  }
  readonly sessions: readonly DesktopSessionInfo[]
  readonly snapshotState: 'ready' | 'creating' | 'jumping' | 'deleting'
}

/** Summary record of a content-addressed snapshot. */
export interface CloudComputerSessionBindingSnapshot {
  readonly dshSessionId: string
  readonly computerId: string
  readonly computerName: string
  readonly computerStatus: CloudComputerStatus
  readonly desktopSessionId: string
  readonly desktopSessionName: string
  readonly lock: SessionLockState | null
  readonly isAgentActive: boolean
}

export interface SnapshotRecord {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly autoPreJump?: boolean
  readonly parentSnapshotId?: string | null
  readonly createdAt: string
  readonly fileCount: number
  readonly aptPackageCount: number
  readonly logicalBytes: number
  readonly addedBlobBytes: number
  readonly isActive: boolean
}

export interface SnapshotManagedFileEntry {
  readonly path: string
  readonly kind: 'file' | 'symlink'
  readonly sha256?: string
  readonly size: number
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly mtimeMs?: number
  readonly target?: string
}

export interface SnapshotManagedDirectoryEntry {
  readonly path: string
  readonly mode: number
  readonly uid: number
  readonly gid: number
}

export interface SnapshotAptPackageEntry {
  readonly name: string
  readonly version: string
  readonly arch?: string
  readonly debFilename?: string
  readonly origin?: string
  readonly local?: boolean
}

export interface SnapshotManifest {
  readonly version: 1
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly autoPreJump: boolean
  readonly parentSnapshotId: string | null
  readonly createdAt: string
  readonly roots: readonly string[]
  readonly files: readonly SnapshotManagedFileEntry[]
  readonly directories?: readonly SnapshotManagedDirectoryEntry[]
  readonly aptPackages: readonly SnapshotAptPackageEntry[]
  readonly fileCount: number
  readonly aptPackageCount: number
  readonly logicalBytes: number
  readonly addedBlobBytes: number
  readonly etag: string
}

export const CLOUD_COMPUTER_RPC_ACTIONS = {
  LIST: 'list',
  PAIR: 'pair',
  UPDATE: 'update',
  REMOVE: 'remove',
  SET_DEFAULT: 'setDefault',
  CHECK: 'check',
  RESTART: 'restart',
  SESSIONS_LIST: 'sessions/list',
  SESSIONS_CREATE: 'sessions/create',
  SESSIONS_CLOSE: 'sessions/close',
  SESSION_BINDING: 'session/binding',
  LOCK_ACQUIRE: 'lock/acquire',
  LOCK_TAKEOVER: 'lock/takeover',
  LOCK_RELEASE: 'lock/release',
  LOCK_HEARTBEAT: 'lock/heartbeat',
  DESKTOP_ACT: 'desktop/act',
  DESKTOP_CLIPBOARD: 'desktop/clipboard',
  DESKTOP_OPEN_APP: 'desktop/openApp',
  SNAPSHOTS_LIST: 'snapshots/list',
  SNAPSHOTS_CREATE: 'snapshots/create',
  SNAPSHOTS_JUMP: 'snapshots/jump',
  SNAPSHOTS_DELETE: 'snapshots/delete',
  LOCAL_ENV: 'local/env',
  LOCAL_INSTALL: 'local/install',
  LOCAL_INSTALL_STATUS: 'local/installStatus',
  LOCAL_ACTION: 'local/action',
  VERSION_CHECK: 'version/check',
  LOCAL_UPGRADE: 'local/upgrade',
  LOCAL_UPGRADE_STATUS: 'local/upgradeStatus',
} as const

export type CloudComputerRpcAction =
  typeof CLOUD_COMPUTER_RPC_ACTIONS[keyof typeof CLOUD_COMPUTER_RPC_ACTIONS]

export const CLOUD_COMPUTER_RPC_ENDPOINTS = [
  'cloudComputer/list',
  'cloudComputer/pair',
  'cloudComputer/update',
  'cloudComputer/remove',
  'cloudComputer/setDefault',
  'cloudComputer/check',
  'cloudComputer/restart',
  'cloudComputer/sessions/list',
  'cloudComputer/sessions/create',
  'cloudComputer/sessions/close',
  'cloudComputer/session/binding',
  'cloudComputer/lock/acquire',
  'cloudComputer/lock/takeover',
  'cloudComputer/lock/release',
  'cloudComputer/lock/heartbeat',
  'cloudComputer/desktop/act',
  'cloudComputer/desktop/clipboard',
  'cloudComputer/desktop/openApp',
  'cloudComputer/snapshots/list',
  'cloudComputer/snapshots/create',
  'cloudComputer/snapshots/jump',
  'cloudComputer/snapshots/delete',
  'cloudComputer/local/env',
  'cloudComputer/local/install',
  'cloudComputer/local/installStatus',
  'cloudComputer/local/action',
  'cloudComputer/version/check',
  'cloudComputer/local/upgrade',
  'cloudComputer/local/upgradeStatus',
] as const

export type CloudComputerRpcEndpoint = typeof CLOUD_COMPUTER_RPC_ENDPOINTS[number]

export const CLOUD_COMPUTER_TOOL_NAMES = {
  MANAGE: 'computer_manage',
  DESKTOP: 'computer_desktop',
  BROWSER: 'computer_browser',
  TERMINAL: 'computer_terminal',
} as const

export type CloudComputerToolName =
  typeof CLOUD_COMPUTER_TOOL_NAMES[keyof typeof CLOUD_COMPUTER_TOOL_NAMES]

export const COMPUTER_MANAGE_ACTIONS = [
  'list_computers',
  'list_sessions',
  'create_session',
  'lock_status',
  'acquire_lock',
  'release_lock',
  'list_files',
  'read_file',
  'write_file',
  'upload_file',
  'download_file',
] as const

export type ComputerManageAction = typeof COMPUTER_MANAGE_ACTIONS[number]

export interface ComputerManageToolInput {
  readonly action: ComputerManageAction
  readonly computerId?: string
  readonly desktopSessionId?: string
  readonly name?: string
  readonly width?: number
  readonly height?: number
  readonly cwd?: string
  readonly path?: string
  readonly localPath?: string
  readonly content?: string
  readonly exclude?: readonly string[]
  readonly overwrite?: boolean
  readonly expectedRevision?: number
}

export interface ComputerManageFileEntry {
  readonly name: string
  readonly path: string
  readonly kind: 'file' | 'directory' | 'symlink' | 'other'
  readonly size: number
  readonly mtimeMs: number
}

export interface ComputerManageToolOutput {
  readonly ok: boolean
  readonly action: ComputerManageAction
  readonly computerId?: string
  readonly desktopSessionId?: string
  readonly computers?: readonly CloudComputerClientRecord[]
  readonly sessions?: readonly DesktopSessionInfo[]
  readonly session?: DesktopSessionInfo
  readonly lock?: SessionLockState
  readonly entries?: readonly ComputerManageFileEntry[]
  readonly path?: string
  readonly localPath?: string
  readonly kind?: 'file' | 'directory'
  readonly content?: string
  readonly bytesWritten?: number
  readonly bytesTransferred?: number
  readonly filesTransferred?: number
  readonly archiveBytes?: number
  readonly sha256?: string
  readonly transferMode?: 'stream' | 'legacy-fallback'
  readonly message?: string
}

export const COMPUTER_DESKTOP_ACTIONS = [
  'screenshot',
  'click',
  'double_click',
  'right_click',
  'move',
  'drag',
  'type',
  'key',
  'scroll',
  'wait',
  'open_app',
  'clipboard_read',
  'clipboard_write',
] as const

export type ComputerDesktopAction = typeof COMPUTER_DESKTOP_ACTIONS[number]

export type ComputerDesktopAppName =
  | 'chromium'
  | 'thunar'
  | 'terminal'
  | 'editor'

export interface DesktopActionStep {
  readonly action: ComputerDesktopAction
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
  readonly app?: ComputerDesktopAppName
  readonly args?: readonly string[]
}

export interface ComputerDesktopToolInput {
  readonly action: ComputerDesktopAction
  readonly computerId?: string
  readonly desktopSessionId?: string
  readonly expectedRevision?: number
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
  readonly app?: ComputerDesktopAppName
  readonly args?: readonly string[]
  readonly steps?: readonly DesktopActionStep[]
}

export interface ComputerDesktopToolOutput {
  readonly ok: boolean
  readonly action: ComputerDesktopAction
  readonly computerId?: string
  readonly desktopSessionId?: string
  readonly lock?: SessionLockState
  readonly width?: number
  readonly height?: number
  readonly screenshotPath?: string
  readonly screenshotBase64?: string
  readonly clipboardText?: string
  readonly message?: string
}

export const COMPUTER_BROWSER_ACTIONS = [
  'navigate',
  'navigate_back',
  'snapshot',
  'find',
  'click',
  'type',
  'fill_form',
  'select_option',
  'hover',
  'drag',
  'press_key',
  'screenshot',
  'tabs',
  'console_messages',
  'handle_dialog',
  'file_upload',
  'wait_for',
  'run_code',
] as const

export type ComputerBrowserAction = typeof COMPUTER_BROWSER_ACTIONS[number]

export interface ComputerBrowserToolInput {
  readonly action: ComputerBrowserAction
  readonly computerId?: string
  readonly desktopSessionId?: string
  readonly expectedRevision?: number
  readonly url?: string
  readonly viewId?: string
  readonly target?: string
  readonly ref?: string
  readonly startTarget?: string
  readonly endTarget?: string
  readonly text?: string
  readonly query?: string
  readonly depth?: number
  readonly clear?: boolean
  readonly submit?: boolean
  readonly values?: readonly string[]
  readonly fields?: readonly { readonly target: string; readonly value: string; readonly type?: string }[]
  readonly key?: string
  readonly button?: 'left' | 'middle' | 'right'
  readonly doubleClick?: boolean
  readonly fullPage?: boolean
  readonly tabAction?: 'list' | 'new' | 'select' | 'close'
  readonly tabIndex?: number
  readonly accept?: boolean
  readonly promptText?: string
  readonly paths?: readonly string[]
  readonly waitMs?: number
  readonly waitText?: string
  readonly waitTextGone?: string
  readonly code?: string
}

export interface ComputerBrowserToolOutput {
  readonly ok: boolean
  readonly action: ComputerBrowserAction
  readonly computerId?: string
  readonly desktopSessionId?: string
  readonly lock?: SessionLockState
  readonly viewId?: string
  readonly url?: string
  readonly title?: string
  readonly snapshot?: string
  readonly matches?: readonly string[]
  readonly tabs?: readonly { readonly index: number; readonly viewId: string; readonly url: string; readonly title: string; readonly active: boolean }[]
  readonly consoleMessages?: readonly { readonly type: string; readonly text: string; readonly timestamp: string }[]
  readonly result?: unknown
  readonly screenshotPath?: string
  readonly screenshotBase64?: string
  readonly message?: string
}

export const COMPUTER_TERMINAL_ACTIONS = [
  'exec',
  'pty_start',
  'pty_write',
  'pty_read',
  'pty_kill',
] as const

export type ComputerTerminalAction = typeof COMPUTER_TERMINAL_ACTIONS[number]

export interface ComputerTerminalToolInput {
  readonly action: ComputerTerminalAction
  readonly computerId?: string
  readonly desktopSessionId?: string
  readonly expectedRevision?: number
  readonly command?: string
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly ptyId?: string
  readonly input?: string
  readonly cols?: number
  readonly rows?: number
  readonly offset?: number
}

export interface ComputerTerminalToolOutput {
  readonly ok: boolean
  readonly action: ComputerTerminalAction
  readonly computerId?: string
  readonly desktopSessionId?: string
  readonly lock?: SessionLockState
  readonly exitCode?: number | null
  readonly signal?: string | null
  readonly stdout?: string
  readonly stderr?: string
  readonly ptyId?: string
  readonly running?: boolean
  readonly output?: string
  readonly nextOffset?: number
  readonly message?: string
}
