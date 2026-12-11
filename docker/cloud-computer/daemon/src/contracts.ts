export const CLOUD_COMPUTER_PROTOCOL_VERSION = 1 as const
export const CLOUD_COMPUTER_DAEMON_VERSION = '0.1.0' as const

/** Resolve runtime container/daemon version injected at image build time, falling back to the compiled constant. */
export function resolveCloudComputerDaemonVersion(): string {
  const envVersion = process.env.CLOUD_COMPUTER_VERSION?.trim()
  return envVersion || CLOUD_COMPUTER_DAEMON_VERSION
}

/** Resolve optional Git commit SHA injected at image build time. */
export function resolveCloudComputerBuildSha(): string | null {
  const envSha = process.env.CLOUD_COMPUTER_BUILD_SHA?.trim()
  return envSha || null
}
export const CLOUD_COMPUTER_DEFAULT_PORT = 8790 as const
export const CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH = 1280 as const
export const CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT = 800 as const
export const CLOUD_COMPUTER_DEFAULT_SESSION_ID = 'default' as const
export const CLOUD_COMPUTER_LOCK_TTL_MS = 5 * 60_000
export const CLOUD_COMPUTER_USER_HEARTBEAT_TIMEOUT_MS = 45_000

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
} as const

export type CloudComputerErrorCode =
  typeof CLOUD_COMPUTER_ERROR_CODES[keyof typeof CLOUD_COMPUTER_ERROR_CODES]

export type DesktopSessionState = 'starting' | 'ready' | 'stopping' | 'failed'
export type SessionLockMode = 'idle' | 'agent' | 'user'
export type SessionLockActorType = 'agent' | 'user'

export interface SessionLockState {
  readonly mode: SessionLockMode
  readonly holderId: string | null
  readonly holderLabel: string | null
  readonly revision: number
  readonly acquiredAt: string | null
  readonly lastActivityAt: string | null
  readonly expiresAt: string | null
}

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

export interface CloudComputerErrorResponse {
  readonly ok: false
  readonly error_code: CloudComputerErrorCode | string
  readonly detail: string
  readonly lock?: SessionLockState
  readonly timestamp: string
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

export class DaemonHttpError extends Error {
  readonly statusCode: number
  readonly errorCode: CloudComputerErrorCode | string
  readonly lock?: SessionLockState

  constructor(
    statusCode: number,
    errorCode: CloudComputerErrorCode | string,
    message: string,
    lock?: SessionLockState,
  ) {
    super(message)
    this.name = 'DaemonHttpError'
    this.statusCode = statusCode
    this.errorCode = errorCode
    if (lock !== undefined) this.lock = lock
  }
}

export function formatErrorResponse(
  errorCode: string,
  detail: string,
  lock?: SessionLockState,
): CloudComputerErrorResponse {
  return {
    ok: false,
    error_code: errorCode,
    detail,
    ...(lock !== undefined ? { lock } : {}),
    timestamp: new Date().toISOString(),
  }
}
