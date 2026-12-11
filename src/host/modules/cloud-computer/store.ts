import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  CLOUD_COMPUTER_DEFAULT_PORT,
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_PROTOCOL_VERSION,
  toCloudComputerClientRecord,
  type CloudComputerClientRecord,
  type CloudComputerErrorCode,
  type CloudComputerLocalDockerMetadata,
  type CloudComputerRecord,
  type CloudComputerScheme,
  type CloudComputerStatus,
} from '../../../shared/contracts/cloud-computer.js'

export { toCloudComputerClientRecord }

export interface CloudComputerTokenRecord {
  readonly accessToken: string
  readonly pairedAt: string
  readonly computerId?: string
}

export interface CloudComputerRecordStore {
  read(): Promise<readonly CloudComputerRecord[]>
  write(records: readonly CloudComputerRecord[]): Promise<void>
}

export interface CloudComputerCredentialStore {
  read(computerId: string): Promise<CloudComputerTokenRecord | null>
  write(computerId: string, credential: CloudComputerTokenRecord): Promise<void>
  clear(computerId: string): Promise<void>
}

export interface CloudComputerSessionBindingRecord {
  readonly computerId: string
  readonly desktopSessionId: string
  readonly updatedAt?: string
}

export interface CloudComputerSessionBindingStore {
  read(): Promise<Record<string, CloudComputerSessionBindingRecord>>
  write(bindings: Record<string, CloudComputerSessionBindingRecord>): Promise<void>
}

export interface CloudComputerCreateInput {
  readonly id?: string
  readonly displayName: string
  readonly host: string
  readonly port?: number
  readonly scheme?: CloudComputerScheme
  readonly protocolVersion?: number
  readonly daemonVersion?: string | null
  readonly buildSha?: string | null
  readonly isDefault?: boolean
  readonly status?: CloudComputerStatus
  readonly lastSeenAt?: string | null
  readonly lastErrorCode?: string | null
  readonly activeSnapshotId?: string | null
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly localDocker?: CloudComputerLocalDockerMetadata | null
}

export interface CloudComputerUpdateInput {
  readonly displayName?: string
  readonly host?: string
  readonly port?: number
  readonly scheme?: CloudComputerScheme
  readonly protocolVersion?: number
  readonly daemonVersion?: string | null
  readonly buildSha?: string | null
  readonly isDefault?: boolean
  readonly status?: CloudComputerStatus
  readonly lastSeenAt?: string | null
  readonly lastErrorCode?: string | null
  readonly activeSnapshotId?: string | null
  readonly screenWidth?: number
  readonly screenHeight?: number
  readonly localDocker?: CloudComputerLocalDockerMetadata | null
}

export class CloudComputerStoreError extends Error {
  readonly code: CloudComputerErrorCode

  constructor(code: CloudComputerErrorCode, message: string) {
    super(message)
    this.name = 'CloudComputerStoreError'
    this.code = code
  }
}

/**
 * Multi-machine metadata store for Cloud Computer instances.
 *
 * Access tokens and pairing codes are never persisted here; secrets live exclusively
 * in the encrypted credential store.
 */
export class CloudComputerStore {
  private records: CloudComputerRecord[] | null = null
  private operation: Promise<void> = Promise.resolve()

  constructor(
    private readonly recordStore: CloudComputerRecordStore,
    private readonly credentials: CloudComputerCredentialStore,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly createId: () => string = () => `cc_${randomUUID()}`,
  ) {}

  async list(): Promise<readonly CloudComputerRecord[]> {
    await this.load()
    return this.records!.map(cloneRecord)
  }

  async listClientRecords(): Promise<readonly CloudComputerClientRecord[]> {
    return (await this.list()).map(toCloudComputerClientRecord)
  }

  async get(computerId: string): Promise<CloudComputerRecord | null> {
    const record = (await this.list()).find((item) => item.id === computerId)
    return record ?? null
  }

  async getDefault(): Promise<CloudComputerRecord | null> {
    const list = await this.list()
    return list.find((item) => item.isDefault) ?? list[0] ?? null
  }

  async create(input: CloudComputerCreateInput): Promise<CloudComputerRecord> {
    return this.enqueue(async () => {
      await this.load()
      const displayName = normalizeDisplayName(input.displayName)
      const host = normalizeHost(input.host)
      const port = normalizePort(input.port ?? CLOUD_COMPUTER_DEFAULT_PORT)
      const scheme = normalizeScheme(input.scheme ?? 'http')
      this.assertUniqueEndpoint(scheme, host, port)

      const id = input.id?.trim() || this.createId()
      if (this.records!.some((item) => item.id === id)) {
        throw new CloudComputerStoreError(
          CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          `Cloud Computer already exists: ${id}`,
        )
      }

      const makeDefault =
        input.isDefault === true ||
        this.records!.length === 0 ||
        !this.records!.some((item) => item.isDefault)
      if (makeDefault) {
        this.clearDefaults()
      }

      const timestamp = this.now()
      const record: CloudComputerRecord = {
        id,
        displayName,
        host,
        port,
        scheme,
        protocolVersion: normalizeProtocolVersion(input.protocolVersion ?? CLOUD_COMPUTER_PROTOCOL_VERSION),
        ...(input.daemonVersion !== undefined ? { daemonVersion: normalizeOptionalVersion(input.daemonVersion) } : {}),
        ...(input.buildSha !== undefined ? { buildSha: normalizeOptionalVersion(input.buildSha) } : {}),
        isDefault: makeDefault,
        status: input.status ?? 'configured',
        ...(input.lastSeenAt !== undefined ? { lastSeenAt: input.lastSeenAt } : { lastSeenAt: null }),
        ...(input.lastErrorCode !== undefined ? { lastErrorCode: input.lastErrorCode } : { lastErrorCode: null }),
        ...(input.activeSnapshotId !== undefined ? { activeSnapshotId: input.activeSnapshotId } : { activeSnapshotId: null }),
        ...(input.screenWidth !== undefined ? { screenWidth: normalizeResolution(input.screenWidth, 640, 3840, 'screenWidth') } : {}),
        ...(input.screenHeight !== undefined ? { screenHeight: normalizeResolution(input.screenHeight, 480, 2160, 'screenHeight') } : {}),
        ...(input.localDocker !== undefined ? { localDocker: input.localDocker ? { ...input.localDocker } : null } : {}),
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      this.records!.push(record)
      await this.persist()
      return cloneRecord(record)
    })
  }

  async update(computerId: string, input: CloudComputerUpdateInput): Promise<CloudComputerRecord> {
    return this.enqueue(async () => {
      await this.load()
      const index = this.findIndex(computerId)
      const previous = this.records![index]!
      const displayName = input.displayName === undefined ? previous.displayName : normalizeDisplayName(input.displayName)
      const host = input.host === undefined ? previous.host : normalizeHost(input.host)
      const port = input.port === undefined ? previous.port : normalizePort(input.port)
      const scheme = input.scheme === undefined ? previous.scheme : normalizeScheme(input.scheme)
      const endpointChanged =
        endpointKey(previous.scheme, previous.host, previous.port) !== endpointKey(scheme, host, port)
      if (endpointChanged) {
        this.assertUniqueEndpoint(scheme, host, port, computerId)
      }

      if (input.isDefault === true) {
        this.clearDefaults()
      }

      const next: CloudComputerRecord = {
        ...previous,
        displayName,
        host,
        port,
        scheme,
        protocolVersion:
          input.protocolVersion === undefined
            ? previous.protocolVersion
            : normalizeProtocolVersion(input.protocolVersion),
        ...(input.daemonVersion !== undefined ? { daemonVersion: normalizeOptionalVersion(input.daemonVersion) } : {}),
        ...(input.buildSha !== undefined ? { buildSha: normalizeOptionalVersion(input.buildSha) } : {}),
        isDefault: input.isDefault === undefined ? previous.isDefault : input.isDefault,
        status: input.status ?? previous.status,
        ...(input.lastSeenAt !== undefined ? { lastSeenAt: input.lastSeenAt } : {}),
        ...(input.lastErrorCode !== undefined ? { lastErrorCode: input.lastErrorCode } : {}),
        ...(input.activeSnapshotId !== undefined ? { activeSnapshotId: input.activeSnapshotId } : {}),
        ...(input.screenWidth !== undefined ? { screenWidth: normalizeResolution(input.screenWidth, 640, 3840, 'screenWidth') } : {}),
        ...(input.screenHeight !== undefined ? { screenHeight: normalizeResolution(input.screenHeight, 480, 2160, 'screenHeight') } : {}),
        ...(input.localDocker !== undefined ? { localDocker: input.localDocker ? { ...input.localDocker } : null } : {}),
        updatedAt: this.now(),
      }
      this.records![index] = next
      if (!this.records!.some((item) => item.isDefault) && this.records!.length > 0) {
        this.records![index] = { ...next, isDefault: true }
      }
      await this.persist()
      return cloneRecord(this.records![index]!)
    })
  }

  async setDefault(computerId: string): Promise<CloudComputerRecord> {
    return this.enqueue(async () => {
      await this.load()
      const index = this.findIndex(computerId)
      const timestamp = this.now()
      this.records = this.records!.map((item, idx) => ({
        ...item,
        isDefault: idx === index,
        updatedAt: idx === index || item.isDefault ? timestamp : item.updatedAt ?? item.createdAt,
      }))
      await this.persist()
      return cloneRecord(this.records![index]!)
    })
  }

  async updateStatus(
    computerId: string,
    patch: {
      readonly status: CloudComputerStatus
      readonly lastSeenAt?: string | null
      readonly lastErrorCode?: string | null
      readonly activeSnapshotId?: string | null
      readonly screenWidth?: number
      readonly screenHeight?: number
      readonly protocolVersion?: number
      readonly daemonVersion?: string | null
      readonly buildSha?: string | null
    },
  ): Promise<CloudComputerRecord> {
    return this.enqueue(async () => {
      await this.load()
      const index = this.findIndex(computerId)
      const previous = this.records![index]!
      const next: CloudComputerRecord = {
        ...previous,
        status: patch.status,
        ...(patch.lastSeenAt !== undefined ? { lastSeenAt: patch.lastSeenAt } : {}),
        ...(patch.lastErrorCode !== undefined ? { lastErrorCode: patch.lastErrorCode } : {}),
        ...(patch.activeSnapshotId !== undefined ? { activeSnapshotId: patch.activeSnapshotId } : {}),
        ...(patch.screenWidth !== undefined ? { screenWidth: normalizeResolution(patch.screenWidth, 640, 3840, 'screenWidth') } : {}),
        ...(patch.screenHeight !== undefined ? { screenHeight: normalizeResolution(patch.screenHeight, 480, 2160, 'screenHeight') } : {}),
        ...(patch.protocolVersion !== undefined ? { protocolVersion: normalizeProtocolVersion(patch.protocolVersion) } : {}),
        ...(patch.daemonVersion !== undefined ? { daemonVersion: normalizeOptionalVersion(patch.daemonVersion) } : {}),
        ...(patch.buildSha !== undefined ? { buildSha: normalizeOptionalVersion(patch.buildSha) } : {}),
        updatedAt: this.now(),
      }
      this.records![index] = next
      await this.persist()
      return cloneRecord(next)
    })
  }

  async remove(computerId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const index = this.findIndex(computerId)
      const removed = this.records![index]!
      this.records!.splice(index, 1)
      await this.credentials.clear(computerId)
      if (removed.isDefault && this.records!.length > 0 && !this.records!.some((item) => item.isDefault)) {
        this.records![0] = {
          ...this.records![0]!,
          isDefault: true,
          updatedAt: this.now(),
        }
      }
      await this.persist()
    })
  }

  private clearDefaults(): void {
    this.records = this.records!.map((item) => (item.isDefault ? { ...item, isDefault: false } : item))
  }

  private async load(): Promise<void> {
    if (this.records !== null) return
    const raw = await this.recordStore.read()
    const normalized = raw.map(sanitizeStoredRecord)
    // Guarantee at most one default record when reading from disk.
    let seenDefault = false
    this.records = normalized.map((item) => {
      if (item.isDefault && !seenDefault) {
        seenDefault = true
        return item
      }
      return item.isDefault ? { ...item, isDefault: false } : item
    })
    if (!seenDefault && this.records.length > 0) {
      this.records[0] = { ...this.records[0]!, isDefault: true }
    }
  }

  private async persist(): Promise<void> {
    await this.recordStore.write(this.records!.map(cloneRecord))
  }

  private findIndex(computerId: string): number {
    const index = this.records!.findIndex((item) => item.id === computerId)
    if (index < 0) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.NOT_FOUND,
        `Cloud Computer not found: ${computerId}`,
      )
    }
    return index
  }

  private assertUniqueEndpoint(
    scheme: CloudComputerScheme,
    host: string,
    port: number,
    exceptId?: string,
  ): void {
    const target = endpointKey(scheme, host, port)
    if (this.records!.some((item) => item.id !== exceptId && endpointKey(item.scheme, item.host, item.port) === target)) {
      throw new CloudComputerStoreError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        `Cloud Computer endpoint already exists: ${scheme}://${host}:${port}`,
      )
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operation.then(operation, operation)
    this.operation = next.then(() => undefined, () => undefined)
    return next
  }
}

export class InMemoryCloudComputerRecordStore implements CloudComputerRecordStore {
  constructor(private records: readonly CloudComputerRecord[] = []) {}

  async read(): Promise<readonly CloudComputerRecord[]> {
    return this.records.map(cloneRecord)
  }

  async write(records: readonly CloudComputerRecord[]): Promise<void> {
    this.records = records.map(cloneRecord)
  }
}

export class InMemoryCloudComputerCredentialStore implements CloudComputerCredentialStore {
  private readonly records = new Map<string, CloudComputerTokenRecord>()

  async read(computerId: string): Promise<CloudComputerTokenRecord | null> {
    const value = this.records.get(computerId)
    return value === undefined ? null : { ...value }
  }

  async write(computerId: string, credential: CloudComputerTokenRecord): Promise<void> {
    this.records.set(computerId, { ...credential })
  }

  async clear(computerId: string): Promise<void> {
    this.records.delete(computerId)
  }
}

/** Atomic JSON store for non-secret Cloud Computer metadata. */
export class FileCloudComputerRecordStore implements CloudComputerRecordStore {
  constructor(private readonly filePath: string) {
    if (!filePath.trim()) throw new TypeError('Cloud Computer record file path cannot be empty')
  }

  async read(): Promise<readonly CloudComputerRecord[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, 'utf8'))
      if (!Array.isArray(parsed)) throw new Error('Invalid Cloud Computer record file format')
      return parsed as CloudComputerRecord[]
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return []
      throw error
    }
  }

  async write(records: readonly CloudComputerRecord[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const temporary = `${this.filePath}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(records, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.filePath)
  }
}

/** Atomic JSON store for DSH conversation -> Cloud Computer session bindings. */
export class FileCloudComputerSessionBindingStore implements CloudComputerSessionBindingStore {
  constructor(private readonly filePath: string) {
    if (!filePath.trim()) throw new TypeError('Cloud Computer session binding file path cannot be empty')
  }

  async read(): Promise<Record<string, CloudComputerSessionBindingRecord>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return {}
      }
      const result: Record<string, CloudComputerSessionBindingRecord> = {}
      for (const [dshSessionId, raw] of Object.entries(parsed as Record<string, unknown>)) {
        if (!dshSessionId.trim() || typeof raw !== 'object' || raw === null) continue
        const rec = raw as Record<string, unknown>
        if (typeof rec.computerId !== 'string' || !rec.computerId.trim()) continue
        if (typeof rec.desktopSessionId !== 'string' || !rec.desktopSessionId.trim()) continue
        result[dshSessionId.trim()] = {
          computerId: rec.computerId.trim(),
          desktopSessionId: rec.desktopSessionId.trim(),
          ...(typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? { updatedAt: rec.updatedAt.trim() } : {}),
        }
      }
      return result
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return {}
      return {}
    }
  }

  async write(bindings: Record<string, CloudComputerSessionBindingRecord>): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const temporary = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(temporary, `${JSON.stringify(bindings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.filePath)
  }
}

/** AES-256-GCM encrypted file store for Cloud Computer access tokens. */
export class EncryptedFileCloudComputerCredentialStore implements CloudComputerCredentialStore {
  private readonly key: Buffer

  constructor(private readonly filePath: string, key: Uint8Array) {
    if (!filePath.trim()) throw new TypeError('Cloud Computer credential file path cannot be empty')
    if (key.byteLength !== 32) throw new TypeError('Cloud Computer encryption key must be 32 bytes')
    this.key = Buffer.from(key)
  }

  async read(computerId: string): Promise<CloudComputerTokenRecord | null> {
    const all = await this.readAll()
    const entry = all[computerId]
    return entry === undefined ? null : { ...entry }
  }

  async write(computerId: string, credential: CloudComputerTokenRecord): Promise<void> {
    const all = await this.readAll()
    all[computerId] = { ...credential }
    await this.writeAll(all)
  }

  async clear(computerId: string): Promise<void> {
    const all = await this.readAll()
    if (!(computerId in all)) return
    delete all[computerId]
    await this.writeAll(all)
  }

  private async readAll(): Promise<Record<string, CloudComputerTokenRecord>> {
    try {
      const envelope = JSON.parse(await readFile(this.filePath, 'utf8')) as {
        iv?: string
        tag?: string
        data?: string
      }
      if (!envelope.iv || !envelope.tag || !envelope.data) {
        throw new Error('Invalid Cloud Computer credential envelope')
      }
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(envelope.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(envelope.data, 'base64')),
        decipher.final(),
      ]).toString('utf8')
      const parsed: unknown = JSON.parse(plaintext)
      if (!isCredentialMap(parsed)) throw new Error('Invalid Cloud Computer credential payload')
      return parsed
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return {}
      throw error
    }
  }

  private async writeAll(records: Record<string, CloudComputerTokenRecord>): Promise<void> {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(records), 'utf8'), cipher.final()])
    const envelope = {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: encrypted.toString('base64'),
    }
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const temporary = `${this.filePath}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(envelope)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.filePath)
  }
}

/** Loads or atomically initializes the 32-byte key used to encrypt Cloud Computer credentials. */
export async function loadCloudComputerKey(filePath: string): Promise<Uint8Array> {
  try {
    const key = await readFile(filePath)
    if (key.byteLength !== 32) throw new Error('Invalid Cloud Computer key file length')
    return key
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) throw error
    const key = randomBytes(32)
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    try {
      await writeFile(filePath, key, { mode: 0o600, flag: 'wx' })
      return key
    } catch (writeError) {
      if (!isNodeError(writeError, 'EEXIST')) throw writeError
      const existing = await readFile(filePath)
      if (existing.byteLength !== 32) throw new Error('Invalid Cloud Computer key file length')
      return existing
    }
  }
}

export function buildCloudComputerBaseUrl(
  target: Pick<CloudComputerRecord, 'scheme' | 'host' | 'port'>,
): string {
  const host = target.host.includes(':') && !target.host.startsWith('[') ? `[${target.host}]` : target.host
  return `${target.scheme}://${host}:${target.port}`
}

function normalizeDisplayName(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CloudComputerStoreError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Cloud Computer displayName cannot be empty',
    )
  }
  const trimmed = value.trim()
  if (trimmed.length > 80) {
    throw new CloudComputerStoreError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Cloud Computer displayName cannot exceed 80 characters',
    )
  }
  return trimmed
}

function normalizeHost(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CloudComputerStoreError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Cloud Computer host cannot be empty',
    )
  }
  let host = value.trim()
  if (/^https?:\/\//i.test(host) || /[\s/?#@]/u.test(host)) {
    throw new CloudComputerStoreError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Cloud Computer host must be an IP address or hostname without scheme or path',
    )
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  if (!host) {
    throw new CloudComputerStoreError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Cloud Computer host cannot be empty',
    )
  }
  try {
    const parsed = new URL(`http://${host.includes(':') ? `[${host}]` : host}:8790`)
    if (!parsed.hostname) throw new Error('empty hostname')
  } catch {
    throw new CloudComputerStoreError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `Invalid Cloud Computer host: ${value}`,
    )
  }
  return host
}

function normalizePort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new CloudComputerStoreError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      'Cloud Computer port must be an integer between 1 and 65535',
    )
  }
  return value
}

function normalizeScheme(value: unknown): CloudComputerScheme {
  if (value === 'http' || value === 'https') return value
  throw new CloudComputerStoreError(
    CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
    'Cloud Computer scheme must be http or https',
  )
}

function normalizeProtocolVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return CLOUD_COMPUTER_PROTOCOL_VERSION
  }
  return value
}

function normalizeOptionalVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, 128) : null
}

function normalizeResolution(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new CloudComputerStoreError(
      CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      `Cloud Computer ${field} must be an integer between ${min} and ${max}`,
    )
  }
  return value
}

function endpointKey(scheme: CloudComputerScheme, host: string, port: number): string {
  return `${scheme}://${host.toLowerCase()}:${port}`
}

function sanitizeStoredRecord(raw: CloudComputerRecord): CloudComputerRecord {
  // Strip any secret fields defensively if a record file was ever edited manually.
  const clean = toCloudComputerClientRecord(raw)
  return {
    ...clean,
    host: normalizeHost(clean.host),
    port: normalizePort(clean.port),
    scheme: clean.scheme === 'https' ? 'https' : 'http',
    protocolVersion: normalizeProtocolVersion(clean.protocolVersion),
    isDefault: clean.isDefault === true,
  }
}

function cloneRecord(record: CloudComputerRecord): CloudComputerRecord {
  return {
    ...record,
    ...(record.localDocker !== undefined
      ? { localDocker: record.localDocker ? { ...record.localDocker } : null }
      : {}),
  }
}

function isCredentialMap(value: unknown): value is Record<string, CloudComputerTokenRecord> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value).every(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as CloudComputerTokenRecord).accessToken === 'string' &&
      (entry as CloudComputerTokenRecord).accessToken.length > 0,
  )
}

function isNodeError(error: unknown, code: string): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && (error as { code?: unknown }).code === code
}
