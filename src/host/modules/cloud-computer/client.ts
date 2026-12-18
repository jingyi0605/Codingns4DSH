import {
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_MIN_PROTOCOL_VERSION,
  type CloudComputerDaemonStatus,
  type CloudComputerErrorCode,
  type CloudComputerErrorResponse,
  type CloudComputerPairRequest,
  type CloudComputerPairResponse,
  type ComputerBrowserAction,
  type ComputerManageFileEntry,
  type DesktopActionStep,
  type DesktopSessionInfo,
  type SessionLockActorType,
  type SessionLockState,
  type SnapshotRecord,
} from '../../../shared/contracts/cloud-computer.js'

export interface CloudComputerTarget {
  readonly baseUrl: string
  readonly accessToken: string
}

export interface CloudComputerRequestOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface DaemonHealthLiveResponse {
  readonly ok: true
  readonly version: string
  readonly buildSha?: string
  readonly protocolVersion: number
}

export interface DaemonMutateLockInput {
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly mode: 'acquire' | 'renew' | 'takeover'
  readonly expectedRevision?: number
  readonly activity?: boolean
}

export interface DaemonReleaseLockInput {
  readonly actorType?: SessionLockActorType
  readonly actorId: string
  readonly actorLabel?: string
  readonly expectedRevision?: number
}

export interface DaemonActorPayload {
  readonly actorType: SessionLockActorType
  readonly actorId: string
  readonly actorLabel: string
  readonly expectedRevision?: number
}

export interface DaemonDesktopActionsInput extends DaemonActorPayload {
  readonly steps: readonly DesktopActionStep[]
}

export interface DaemonDesktopActionsResult {
  readonly ok: true
  readonly lock: SessionLockState
  readonly screenshotBase64?: string
}

export interface DaemonBrowserCallInput extends DaemonActorPayload {
  readonly action: ComputerBrowserAction
  readonly args?: Record<string, unknown>
}

export interface DaemonTerminalExecInput extends DaemonActorPayload {
  readonly command: string
  readonly cwd?: string
  readonly timeoutMs?: number
}

export interface DaemonTerminalExecResult {
  readonly ok: true
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly lock: SessionLockState
}

export interface DaemonStartPtyInput extends DaemonActorPayload {
  readonly cwd?: string
  readonly cols?: number
  readonly rows?: number
}

export interface DaemonWritePtyInput extends DaemonActorPayload {
  readonly ptyId: string
  readonly input?: string
  readonly cols?: number
  readonly rows?: number
}

export interface DaemonKillPtyInput extends DaemonActorPayload {
  readonly ptyId: string
}

export interface DaemonPtyActionResult {
  readonly ok: true
  readonly ptyId: string
  readonly running?: boolean
  readonly killed?: boolean
  readonly lock: SessionLockState
}

export interface DaemonReadPtyResult {
  readonly ok: true
  readonly ptyId: string
  readonly running: boolean
  readonly exitCode: number | null
  readonly output: string
  readonly nextOffset: number
  readonly writeRevoked: boolean
}

export interface DaemonListFilesResult {
  readonly ok: true
  readonly path: string
  readonly entries: readonly ComputerManageFileEntry[]
}

export interface DaemonReadFileResult {
  readonly ok: true
  readonly path: string
  readonly content: string
  readonly size: number
}

export interface DaemonWriteFileInput extends DaemonActorPayload {
  readonly path: string
  readonly content: string
}

export interface DaemonWriteFileResult {
  readonly ok: true
  readonly path: string
  readonly bytesWritten: number
  readonly lock: SessionLockState
}

export interface DaemonUploadFileRawInput extends DaemonActorPayload {
  readonly path: string
  readonly body: Uint8Array
  readonly mode?: number
}

export interface DaemonUploadFileRawResult {
  readonly ok: true
  readonly kind: 'file'
  readonly path: string
  readonly bytesWritten: number
  readonly sha256: string
  readonly mode: number
  readonly lock: SessionLockState
}

export interface DaemonUploadArchiveInput extends DaemonActorPayload {
  readonly path: string
  readonly archive: Uint8Array
}

export interface DaemonUploadArchiveResult {
  readonly ok: true
  readonly kind: 'directory'
  readonly path: string
  readonly filesExtracted: number
  readonly bytesExtracted: number
  readonly lock: SessionLockState
}

export type DaemonDownloadRawResult =
  | {
      readonly kind: 'file'
      readonly path: string
      readonly data: Buffer
      readonly size: number
      readonly mode: number
    }
  | {
      readonly kind: 'directory'
      readonly path: string
      readonly archive: Buffer
      readonly filesPacked: number
      readonly totalBytes: number
    }

export interface DaemonListSnapshotsResult {
  readonly ok: true
  readonly activeSnapshotId: string | null
  readonly snapshots: readonly SnapshotRecord[]
}

export interface DaemonJumpSnapshotResult {
  readonly ok: true
  readonly activeSnapshotId: string
  readonly preJumpSnapshotId: string
  readonly restoredFiles: number
  readonly aptReplay: {
    readonly removed: readonly string[]
    readonly installedOffline: readonly string[]
    readonly installedOnline: readonly string[]
  }
}

export interface DaemonDeleteSnapshotResult {
  readonly ok: true
  readonly deletedSnapshotId: string
  readonly deletedBlobs: number
  readonly deletedBlobBytes: number
  readonly deletedDebs: readonly string[]
}

export class CloudComputerClientError extends Error {
  readonly code: CloudComputerErrorCode | string
  readonly statusCode?: number
  readonly lock?: SessionLockState

  constructor(
    code: CloudComputerErrorCode | string,
    message: string,
    options: { readonly statusCode?: number; readonly lock?: SessionLockState } = {},
  ) {
    super(message)
    this.name = 'CloudComputerClientError'
    this.code = code
    if (options.statusCode !== undefined) this.statusCode = options.statusCode
    if (options.lock !== undefined) this.lock = options.lock
  }
}

export interface CloudComputerHttpClientOptions {
  readonly fetchImpl?: typeof fetch
  readonly defaultTimeoutMs?: number
  readonly snapshotTimeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 120_000

/** Type-safe HTTP client for the Cloud Computer container daemon. */
export class CloudComputerHttpClient {
  private readonly fetchImpl: typeof fetch
  private readonly defaultTimeoutMs: number
  private readonly snapshotTimeoutMs: number

  constructor(options: CloudComputerHttpClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    this.snapshotTimeoutMs = options.snapshotTimeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS
  }

  async healthLive(baseUrl: string, options?: CloudComputerRequestOptions): Promise<DaemonHealthLiveResponse> {
    const data = await this.requestJson<DaemonHealthLiveResponse>(baseUrl, '/health/live', {
      method: 'GET',
      ...options,
    })
    return data
  }

  async pair(
    baseUrl: string,
    input: CloudComputerPairRequest,
    options?: CloudComputerRequestOptions,
  ): Promise<CloudComputerPairResponse> {
    const requiredMin = Math.max(CLOUD_COMPUTER_MIN_PROTOCOL_VERSION, input.minProtocolVersion)
    const response = await this.requestJson<CloudComputerPairResponse>(
      baseUrl,
      '/v1/pair',
      {
        method: 'POST',
        body: { ...input, minProtocolVersion: requiredMin },
        isPair: true,
        ...options,
      },
    )
    if (
      typeof response.protocolVersion !== 'number' ||
      response.protocolVersion < requiredMin
    ) {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.PROTOCOL_MISMATCH,
        `Cloud Computer protocol version ${String(response.protocolVersion)} is below minimum required ${requiredMin}`,
      )
    }
    return response
  }

  async getStatus(target: CloudComputerTarget, options?: CloudComputerRequestOptions): Promise<CloudComputerDaemonStatus> {
    return this.requestJson<CloudComputerDaemonStatus>(target.baseUrl, '/v1/status', {
      method: 'GET',
      accessToken: target.accessToken,
      ...options,
    })
  }

  async restart(
    target: CloudComputerTarget,
    input: { readonly screenWidth?: number; readonly screenHeight?: number } = {},
    options?: CloudComputerRequestOptions,
  ): Promise<{
    readonly ok: true
    readonly restarted: true
    readonly screenWidth: number
    readonly screenHeight: number
    readonly sessions: readonly DesktopSessionInfo[]
  }> {
    return this.requestJson(target.baseUrl, '/v1/restart', {
      method: 'POST',
      accessToken: target.accessToken,
      body: {
        ...(input.screenWidth !== undefined ? { screenWidth: input.screenWidth } : {}),
        ...(input.screenHeight !== undefined ? { screenHeight: input.screenHeight } : {}),
      },
      timeoutMs: options?.timeoutMs ?? 60_000,
      ...options,
    })
  }

  async listSessions(target: CloudComputerTarget, options?: CloudComputerRequestOptions): Promise<readonly DesktopSessionInfo[]> {
    const res = await this.requestJson<{ ok: true; sessions: DesktopSessionInfo[] }>(target.baseUrl, '/v1/sessions', {
      method: 'GET',
      accessToken: target.accessToken,
      ...options,
    })
    return res.sessions
  }

  async createSession(
    target: CloudComputerTarget,
    input: { readonly id?: string; readonly name?: string; readonly width?: number; readonly height?: number; readonly cwd?: string },
    options?: CloudComputerRequestOptions,
  ): Promise<DesktopSessionInfo> {
    const res = await this.requestJson<{ ok: true; session: DesktopSessionInfo }>(target.baseUrl, '/v1/sessions', {
      method: 'POST',
      accessToken: target.accessToken,
      body: input,
      ...options,
    })
    return res.session
  }

  async closeSession(
    target: CloudComputerTarget,
    sessionId: string,
    options?: CloudComputerRequestOptions,
  ): Promise<{ readonly deletedSessionId: string }> {
    return this.requestJson<{ ok: true; deletedSessionId: string }>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'DELETE',
        accessToken: target.accessToken,
        ...options,
      },
    )
  }

  async getLock(
    target: CloudComputerTarget,
    sessionId: string,
    options?: CloudComputerRequestOptions,
  ): Promise<SessionLockState> {
    const res = await this.requestJson<{ ok: true; lock: SessionLockState }>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/lock`,
      {
        method: 'GET',
        accessToken: target.accessToken,
        ...options,
      },
    )
    return res.lock
  }

  async mutateLock(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonMutateLockInput,
    options?: CloudComputerRequestOptions,
  ): Promise<SessionLockState> {
    const res = await this.requestJson<{ ok: true; lock: SessionLockState }>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/lock`,
      {
        method: 'POST',
        accessToken: target.accessToken,
        body: input,
        ...options,
      },
    )
    return res.lock
  }

  async releaseLock(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonReleaseLockInput,
    options?: CloudComputerRequestOptions,
  ): Promise<SessionLockState> {
    const res = await this.requestJson<{ ok: true; lock: SessionLockState }>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/lock`,
      {
        method: 'DELETE',
        accessToken: target.accessToken,
        body: input,
        ...options,
      },
    )
    return res.lock
  }

  async openDesktopStream(
    target: CloudComputerTarget,
    sessionId: string,
    options: { readonly fps?: number; readonly signal?: AbortSignal } = {},
  ): Promise<Response> {
    const fps = options.fps === undefined ? 4 : Math.max(1, Math.min(10, Math.round(options.fps)))
    const url = joinDaemonUrl(target.baseUrl, `/v1/sessions/${encodeURIComponent(sessionId)}/desktop/stream?fps=${fps}`)
    const response = await this.performFetch(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${target.accessToken}`,
        accept: 'multipart/x-mixed-replace, */*',
      },
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (!response.ok) {
      throw await this.parseErrorResponse(response, false)
    }
    return response
  }

  async captureScreenshot(
    target: CloudComputerTarget,
    sessionId: string,
    options?: CloudComputerRequestOptions,
  ): Promise<Uint8Array> {
    const url = joinDaemonUrl(target.baseUrl, `/v1/sessions/${encodeURIComponent(sessionId)}/desktop/screenshot`)
    const response = await this.fetchWithTimeout(
      url,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${target.accessToken}`,
          accept: 'image/png',
        },
      },
      options,
    )
    if (!response.ok) {
      throw await this.parseErrorResponse(response, false)
    }
    return new Uint8Array(await response.arrayBuffer())
  }

  async performDesktopActions(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonDesktopActionsInput,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonDesktopActionsResult> {
    return this.requestJson<DaemonDesktopActionsResult>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/desktop/actions`,
      {
        method: 'POST',
        accessToken: target.accessToken,
        body: input,
        ...options,
      },
    )
  }

  async readClipboard(
    target: CloudComputerTarget,
    sessionId: string,
    options?: CloudComputerRequestOptions,
  ): Promise<string> {
    const res = await this.requestJson<{ ok: true; text: string }>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/desktop/clipboard`,
      {
        method: 'GET',
        accessToken: target.accessToken,
        ...options,
      },
    )
    return res.text
  }

  async writeClipboard(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonActorPayload & { readonly text: string },
    options?: CloudComputerRequestOptions,
  ): Promise<SessionLockState> {
    const res = await this.requestJson<{ ok: true; lock: SessionLockState }>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/desktop/clipboard`,
      {
        method: 'POST',
        accessToken: target.accessToken,
        body: input,
        ...options,
      },
    )
    return res.lock
  }

  async callBrowser(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonBrowserCallInput,
    options?: CloudComputerRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/browser/call`,
      {
        method: 'POST',
        accessToken: target.accessToken,
        body: input,
        timeoutMs: options?.timeoutMs ?? 45_000,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
  }

  async execTerminal(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonTerminalExecInput,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonTerminalExecResult> {
    const timeoutMs = options?.timeoutMs ?? Math.max(this.defaultTimeoutMs, (input.timeoutMs ?? 30_000) + 5_000)
    return this.requestJson<DaemonTerminalExecResult>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/terminal/exec`,
      {
        method: 'POST',
        accessToken: target.accessToken,
        body: input,
        timeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
  }

  async startPty(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonStartPtyInput,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonPtyActionResult> {
    return this.requestJson<DaemonPtyActionResult>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/terminal/pty`,
      {
        method: 'POST',
        accessToken: target.accessToken,
        body: input,
        ...options,
      },
    )
  }

  async writePty(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonWritePtyInput,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonPtyActionResult> {
    return this.requestJson<DaemonPtyActionResult>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/terminal/pty`,
      {
        method: 'POST',
        accessToken: target.accessToken,
        body: input,
        ...options,
      },
    )
  }

  async readPty(
    target: CloudComputerTarget,
    sessionId: string,
    ptyId: string,
    offset = 0,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonReadPtyResult> {
    const query = `ptyId=${encodeURIComponent(ptyId)}&offset=${encodeURIComponent(String(offset))}`
    return this.requestJson<DaemonReadPtyResult>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/terminal/pty?${query}`,
      {
        method: 'GET',
        accessToken: target.accessToken,
        ...options,
      },
    )
  }

  async killPty(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonKillPtyInput,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonPtyActionResult> {
    return this.requestJson<DaemonPtyActionResult>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/terminal/pty`,
      {
        method: 'DELETE',
        accessToken: target.accessToken,
        body: input,
        ...options,
      },
    )
  }

  async listFiles(
    target: CloudComputerTarget,
    sessionId: string,
    path = '.',
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonListFilesResult> {
    const query = `mode=list&path=${encodeURIComponent(path)}`
    return this.requestJson<DaemonListFilesResult>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/files?${query}`,
      {
        method: 'GET',
        accessToken: target.accessToken,
        ...options,
      },
    )
  }

  async readFile(
    target: CloudComputerTarget,
    sessionId: string,
    path: string,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonReadFileResult> {
    const query = `mode=read&path=${encodeURIComponent(path)}`
    return this.requestJson<DaemonReadFileResult>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/files?${query}`,
      {
        method: 'GET',
        accessToken: target.accessToken,
        ...options,
      },
    )
  }

  async writeFile(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonWriteFileInput,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonWriteFileResult> {
    return this.requestJson<DaemonWriteFileResult>(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/files`,
      {
        method: 'PUT',
        accessToken: target.accessToken,
        body: input,
        ...options,
      },
    )
  }

  async uploadFileRaw(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonUploadFileRawInput,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonUploadFileRawResult> {
    const query = `path=${encodeURIComponent(input.path)}`
    const url = joinDaemonUrl(target.baseUrl, `/v1/sessions/${encodeURIComponent(sessionId)}/files/raw?${query}`)
    const headers: Record<string, string> = {
      authorization: `Bearer ${target.accessToken}`,
      accept: 'application/json',
      'content-type': 'application/octet-stream',
      ...buildActorHeaders(input),
      ...(input.mode !== undefined ? { 'x-cc-file-mode': (input.mode & 0o777).toString(8) } : {}),
    }
    const response = await this.fetchWithTimeout(
      url,
      {
        method: 'PUT',
        headers,
        body: Buffer.from(input.body),
      },
      {
        timeoutMs: options?.timeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
    if (!response.ok) {
      throw await this.parseErrorResponse(response, false)
    }
    return (await response.json()) as DaemonUploadFileRawResult
  }

  async uploadArchive(
    target: CloudComputerTarget,
    sessionId: string,
    input: DaemonUploadArchiveInput,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonUploadArchiveResult> {
    const query = `path=${encodeURIComponent(input.path)}`
    const url = joinDaemonUrl(target.baseUrl, `/v1/sessions/${encodeURIComponent(sessionId)}/files/archive?${query}`)
    const headers: Record<string, string> = {
      authorization: `Bearer ${target.accessToken}`,
      accept: 'application/json',
      'content-type': 'application/gzip',
      ...buildActorHeaders(input),
    }
    const response = await this.fetchWithTimeout(
      url,
      {
        method: 'PUT',
        headers,
        body: Buffer.from(input.archive),
      },
      {
        timeoutMs: options?.timeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
    if (!response.ok) {
      throw await this.parseErrorResponse(response, false)
    }
    return (await response.json()) as DaemonUploadArchiveResult
  }

  async downloadRaw(
    target: CloudComputerTarget,
    sessionId: string,
    path: string,
    options: CloudComputerRequestOptions & {
      readonly autoArchive?: boolean
      readonly exclude?: readonly string[]
    } = {},
  ): Promise<DaemonDownloadRawResult> {
    const params = new URLSearchParams()
    params.set('path', path)
    if (options.autoArchive !== false) {
      params.set('autoArchive', '1')
    }
    if (options.exclude) {
      for (const item of options.exclude) {
        if (item.trim() !== '') params.append('exclude', item)
      }
    }
    const url = joinDaemonUrl(
      target.baseUrl,
      `/v1/sessions/${encodeURIComponent(sessionId)}/files/raw?${params.toString()}`,
    )
    const response = await this.fetchWithTimeout(
      url,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${target.accessToken}`,
          accept: 'application/octet-stream, application/gzip, */*',
        },
      },
      {
        timeoutMs: options.timeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
    if (!response.ok) {
      throw await this.parseErrorResponse(response, false)
    }
    const data = Buffer.from(await response.arrayBuffer())
    const kind = response.headers.get('x-cc-entry-kind')
    const rawResolvedPath = response.headers.get('x-cc-resolved-path')
    const resolvedPath = rawResolvedPath ? safeDecodeHeader(rawResolvedPath) : path
    if (kind === 'directory' || response.headers.get('content-type')?.includes('application/gzip')) {
      const filesPacked = Number.parseInt(response.headers.get('x-cc-files-packed') ?? '0', 10)
      const totalBytes = Number.parseInt(response.headers.get('x-cc-total-bytes') ?? String(data.byteLength), 10)
      return {
        kind: 'directory',
        path: resolvedPath,
        archive: data,
        filesPacked: Number.isFinite(filesPacked) ? filesPacked : 0,
        totalBytes: Number.isFinite(totalBytes) ? totalBytes : data.byteLength,
      }
    }
    const modeHeader = response.headers.get('x-cc-file-mode')
    const parsedMode = modeHeader && /^[0-7]{3,4}$/u.test(modeHeader.trim())
      ? Number.parseInt(modeHeader.trim(), 8)
      : 0o644
    return {
      kind: 'file',
      path: resolvedPath,
      data,
      size: data.byteLength,
      mode: parsedMode,
    }
  }

  async listSnapshots(
    target: CloudComputerTarget,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonListSnapshotsResult> {
    return this.requestJson<DaemonListSnapshotsResult>(target.baseUrl, '/v1/snapshots', {
      method: 'GET',
      accessToken: target.accessToken,
      ...options,
    })
  }

  async createSnapshot(
    target: CloudComputerTarget,
    input: { readonly name: string; readonly description?: string },
    options?: CloudComputerRequestOptions,
  ): Promise<SnapshotRecord> {
    const res = await this.requestJson<{ ok: true; snapshot: SnapshotRecord }>(
      target.baseUrl,
      '/v1/snapshots',
      {
        method: 'POST',
        accessToken: target.accessToken,
        body: input,
        timeoutMs: options?.timeoutMs ?? this.snapshotTimeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
    return res.snapshot
  }

  async jumpToSnapshot(
    target: CloudComputerTarget,
    snapId: string,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonJumpSnapshotResult> {
    return this.requestJson<DaemonJumpSnapshotResult>(
      target.baseUrl,
      `/v1/snapshots/${encodeURIComponent(snapId)}/jump`,
      {
        method: 'POST',
        accessToken: target.accessToken,
        body: {},
        timeoutMs: options?.timeoutMs ?? this.snapshotTimeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
  }

  async deleteSnapshot(
    target: CloudComputerTarget,
    snapId: string,
    options?: CloudComputerRequestOptions,
  ): Promise<DaemonDeleteSnapshotResult> {
    return this.requestJson<DaemonDeleteSnapshotResult>(
      target.baseUrl,
      `/v1/snapshots/${encodeURIComponent(snapId)}`,
      {
        method: 'DELETE',
        accessToken: target.accessToken,
        timeoutMs: options?.timeoutMs ?? this.snapshotTimeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      },
    )
  }

  private async requestJson<T>(
    baseUrl: string,
    path: string,
    options: {
      readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
      readonly accessToken?: string
      readonly body?: unknown
      readonly isPair?: boolean
      readonly timeoutMs?: number
      readonly signal?: AbortSignal
    },
  ): Promise<T> {
    const url = joinDaemonUrl(baseUrl, path)
    const headers: Record<string, string> = {
      accept: 'application/json',
    }
    if (options.accessToken !== undefined) {
      headers.authorization = `Bearer ${options.accessToken}`
    }
    let bodyText: string | undefined
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      bodyText = JSON.stringify(options.body)
    }

    const response = await this.fetchWithTimeout(
      url,
      {
        method: options.method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      },
      options,
    )

    if (!response.ok) {
      throw await this.parseErrorResponse(response, options.isPair === true)
    }

    try {
      return (await response.json()) as T
    } catch {
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        'Cloud Computer daemon returned invalid JSON',
        { statusCode: response.status },
      )
    }
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    options?: CloudComputerRequestOptions,
  ): Promise<Response> {
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combinedSignal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
    return this.performFetch(url, { ...init, signal: combinedSignal }, options?.signal)
  }

  private async performFetch(
    url: string,
    init: RequestInit,
    callerSignal?: AbortSignal,
  ): Promise<Response> {
    try {
      return await this.fetchImpl(url, init)
    } catch (error) {
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error
          ? callerSignal.reason
          : new Error('Request aborted')
      }
      throw new CloudComputerClientError(
        CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
        `Cloud Computer daemon unreachable: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private async parseErrorResponse(response: Response, isPair: boolean): Promise<CloudComputerClientError> {
    let payload: Partial<CloudComputerErrorResponse> | null = null
    try {
      const parsed = (await response.json()) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Partial<CloudComputerErrorResponse>
      }
    } catch {
      // Non-JSON error body
    }

    const rawCode = typeof payload?.error_code === 'string' && payload.error_code ? payload.error_code : undefined
    const detail =
      typeof payload?.detail === 'string' && payload.detail
        ? payload.detail
        : `Cloud Computer daemon returned HTTP ${response.status}`

    let mappedCode: string
    if (rawCode === CLOUD_COMPUTER_ERROR_CODES.PROTOCOL_MISMATCH || response.status === 426) {
      mappedCode = CLOUD_COMPUTER_ERROR_CODES.PROTOCOL_MISMATCH
    } else if (isPair && (response.status === 401 || response.status === 403 || response.status === 429)) {
      mappedCode = rawCode ?? CLOUD_COMPUTER_ERROR_CODES.PAIRING_FAILED
    } else if (!isPair && response.status === 401) {
      mappedCode = CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED
    } else if (rawCode) {
      mappedCode = rawCode
    } else {
      mappedCode = CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST
    }

    return new CloudComputerClientError(mappedCode, detail, {
      statusCode: response.status,
      ...(payload?.lock !== undefined ? { lock: payload.lock } : {}),
    })
  }
}

function joinDaemonUrl(baseUrl: string, path: string): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${normalizedBase}${normalizedPath}`
}

function buildActorHeaders(actor: DaemonActorPayload): Record<string, string> {
  return {
    'x-cc-actor-type': actor.actorType,
    'x-cc-actor-id': encodeURIComponent(actor.actorId),
    'x-cc-actor-label': encodeURIComponent(actor.actorLabel),
    ...(actor.expectedRevision !== undefined
      ? { 'x-cc-expected-revision': String(actor.expectedRevision) }
      : {}),
  }
}

function safeDecodeHeader(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
