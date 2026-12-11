import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_PROTOCOL_VERSION,
  DaemonHttpError,
  resolveCloudComputerBuildSha,
  resolveCloudComputerDaemonVersion,
} from './contracts.js'

export interface StoredTokenEntry {
  readonly id: string
  readonly tokenHash: string
  readonly hostId: string
  readonly clientName: string
  readonly createdAt: string
  readonly lastUsedAt?: string
}

export interface AuthStoreData {
  readonly version: 1
  readonly computerId: string
  readonly pairingCodeHash: string
  readonly tokens: StoredTokenEntry[]
}

export interface PairInput {
  readonly pairingCode: string
  readonly hostId: string
  readonly clientName: string
  readonly minProtocolVersion?: number
  readonly clientKey?: string
}

export interface PairResult {
  readonly ok: true
  readonly token: string
  readonly computerId: string
  readonly daemonVersion: string
  readonly buildSha?: string
  readonly protocolVersion: number
  readonly capabilities: readonly string[]
}

export interface AuthManagerOptions {
  readonly storeRoot: string
  readonly initialPairingCode?: string
  readonly maxFailuresPerWindow?: number
  readonly failureWindowMs?: number
  readonly lockoutDurationMs?: number
  readonly now?: () => number
  readonly logPairingCode?: (code: string) => void
}

const DEFAULT_MAX_FAILURES = 5
const DEFAULT_FAILURE_WINDOW_MS = 60_000
const DEFAULT_LOCKOUT_MS = 60_000

export const DAEMON_CAPABILITIES = [
  'desktop',
  'browser',
  'terminal',
  'files',
  'snapshots',
  'apt-replay',
] as const

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

function generatePairingCode(): string {
  const raw = randomBytes(9).toString('hex').toUpperCase()
  return `CC-${raw.slice(0, 6)}-${raw.slice(6, 12)}-${raw.slice(12, 18)}`
}

async function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tempPath = join(dirname(filePath), `.auth-tmp-${randomUUID()}`)
  const handle = await open(tempPath, 'wx', mode)
  try {
    await handle.writeFile(JSON.stringify(data, null, 2) + '\n', 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(tempPath, filePath)
    await chmod(filePath, mode)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

interface FailureWindow {
  count: number
  windowStart: number
  lockedUntil: number
}

export class AuthManager {
  private readonly authFilePath: string
  private readonly maxFailures: number
  private readonly failureWindowMs: number
  private readonly lockoutDurationMs: number
  private readonly now: () => number
  private readonly logPairingCode: (code: string) => void
  private readonly initialPairingCode?: string
  private readonly failureWindows = new Map<string, FailureWindow>()
  private data: AuthStoreData | null = null

  constructor(options: AuthManagerOptions) {
    this.authFilePath = join(options.storeRoot, 'auth.json')
    if (options.initialPairingCode !== undefined) {
      this.initialPairingCode = options.initialPairingCode
    }
    this.maxFailures = options.maxFailuresPerWindow ?? DEFAULT_MAX_FAILURES
    this.failureWindowMs = options.failureWindowMs ?? DEFAULT_FAILURE_WINDOW_MS
    this.lockoutDurationMs = options.lockoutDurationMs ?? DEFAULT_LOCKOUT_MS
    this.now = options.now ?? (() => Date.now())
    this.logPairingCode =
      options.logPairingCode ??
      ((code) => {
        console.info(`[cloud-computer] Pairing code: ${code}`)
      })
  }

  async init(): Promise<void> {
    const existing = await this.readStore()
    const envCode = this.initialPairingCode?.trim() || process.env.CLOUD_COMPUTER_PAIRING_CODE?.trim()

    if (existing !== null) {
      if (envCode) {
        const nextHash = sha256Hex(envCode)
        if (!safeEqualHex(existing.pairingCodeHash, nextHash)) {
          this.data = { ...existing, pairingCodeHash: nextHash }
          await atomicWriteJson(this.authFilePath, this.data, 0o600)
          return
        }
      }
      this.data = existing
      return
    }

    const pairingCode = envCode || generatePairingCode()
    this.data = {
      version: 1,
      computerId: `cc_${randomUUID()}`,
      pairingCodeHash: sha256Hex(pairingCode),
      tokens: [],
    }
    await atomicWriteJson(this.authFilePath, this.data, 0o600)
    if (!envCode) {
      this.logPairingCode(pairingCode)
    }
  }

  getComputerId(): string {
    if (!this.data) throw new Error('AuthManager not initialized')
    return this.data.computerId
  }

  async pair(input: PairInput): Promise<PairResult> {
    if (!this.data) throw new Error('AuthManager not initialized')

    const clientKey = input.clientKey?.trim() || 'default'
    const nowMs = this.now()
    const tracker = this.failureWindows.get(clientKey)
    if (tracker && tracker.lockedUntil > nowMs) {
      throw new DaemonHttpError(
        429,
        CLOUD_COMPUTER_ERROR_CODES.PAIRING_FAILED,
        'Too many failed pairing attempts; please retry later',
      )
    }

    if (
      input.minProtocolVersion !== undefined &&
      (!Number.isInteger(input.minProtocolVersion) || input.minProtocolVersion > CLOUD_COMPUTER_PROTOCOL_VERSION)
    ) {
      throw new DaemonHttpError(
        426,
        CLOUD_COMPUTER_ERROR_CODES.PROTOCOL_MISMATCH,
        `Container protocol version ${CLOUD_COMPUTER_PROTOCOL_VERSION} is below required minimum ${input.minProtocolVersion}`,
      )
    }

    const pairingCode = typeof input.pairingCode === 'string' ? input.pairingCode.trim() : ''
    const hostId = typeof input.hostId === 'string' ? input.hostId.trim() : ''
    const clientName = typeof input.clientName === 'string' ? input.clientName.trim() : ''
    if (!hostId || !clientName) {
      throw new DaemonHttpError(
        400,
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'hostId and clientName are required',
      )
    }

    const candidateHash = sha256Hex(pairingCode)
    if (!pairingCode || !safeEqualHex(candidateHash, this.data.pairingCodeHash)) {
      this.recordFailure(clientKey, nowMs)
      throw new DaemonHttpError(
        401,
        CLOUD_COMPUTER_ERROR_CODES.PAIRING_FAILED,
        'Invalid pairing code',
      )
    }

    this.failureWindows.delete(clientKey)

    const token = `cc_tok_${randomBytes(32).toString('hex')}`
    const tokenEntry: StoredTokenEntry = {
      id: `tok_${randomUUID()}`,
      tokenHash: sha256Hex(token),
      hostId,
      clientName,
      createdAt: new Date(nowMs).toISOString(),
    }

    const nextTokens = [...this.data.tokens, tokenEntry]
    this.data = {
      ...this.data,
      tokens: nextTokens,
    }
    await atomicWriteJson(this.authFilePath, this.data, 0o600)

    const buildSha = resolveCloudComputerBuildSha()
    return {
      ok: true,
      token,
      computerId: this.data.computerId,
      daemonVersion: resolveCloudComputerDaemonVersion(),
      ...(buildSha !== null ? { buildSha } : {}),
      protocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION,
      capabilities: DAEMON_CAPABILITIES,
    }
  }

  verifyBearerHeader(headerValue: string | undefined): StoredTokenEntry {
    if (!this.data) throw new Error('AuthManager not initialized')
    if (!headerValue || !headerValue.startsWith('Bearer ')) {
      throw new DaemonHttpError(
        401,
        CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED,
        'Missing or malformed Bearer token',
      )
    }
    const token = headerValue.slice('Bearer '.length).trim()
    if (!token) {
      throw new DaemonHttpError(
        401,
        CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED,
        'Empty Bearer token',
      )
    }
    const candidateHash = sha256Hex(token)
    for (const entry of this.data.tokens) {
      if (safeEqualHex(candidateHash, entry.tokenHash)) {
        return entry
      }
    }
    throw new DaemonHttpError(
      401,
      CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED,
      'Invalid or revoked Bearer token',
    )
  }

  private recordFailure(clientKey: string, nowMs: number): void {
    const existing = this.failureWindows.get(clientKey)
    if (!existing || nowMs - existing.windowStart >= this.failureWindowMs) {
      const nextCount = 1
      this.failureWindows.set(clientKey, {
        count: nextCount,
        windowStart: nowMs,
        lockedUntil: nextCount >= this.maxFailures ? nowMs + this.lockoutDurationMs : 0,
      })
      return
    }
    existing.count += 1
    if (existing.count >= this.maxFailures) {
      existing.lockedUntil = nowMs + this.lockoutDurationMs
    }
  }

  private async readStore(): Promise<AuthStoreData | null> {
    try {
      const raw = await readFile(this.authFilePath, 'utf8')
      const parsed = JSON.parse(raw) as AuthStoreData
      if (
        parsed.version !== 1 ||
        typeof parsed.computerId !== 'string' ||
        typeof parsed.pairingCodeHash !== 'string' ||
        !Array.isArray(parsed.tokens)
      ) {
        return null
      }
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
}
