import { hostname } from 'node:os'
import { join } from 'node:path'
import type { FeatureResourceScope } from '../shared/contracts/feature.js'
import type {
  DshDeviceCredentialRecord,
  DshDeviceHeartbeatRequest,
  DshDeviceRegistrationRequest,
  DshDeviceSummary,
  DshRelayTicketResponse,
} from '../shared/contracts/dsh-device.js'
import { DSH_VERSION } from '../shared/contracts/version.js'
import type { RelaySignalingTicketResponse } from '../shared/contracts/signaling.js'
import type { CodingNsControlApiClient } from './control-api-client.js'
import {
  FileDshDeviceCredentialStore,
  type DshDeviceCredentialStore,
} from './credential-store.js'
import {
  ensureHostDtlsIdentity,
  FileHostDtlsIdentityStore,
  startHostRelayRuntime,
  type HostDtlsIdentityStore,
  type HostRelayRuntime,
} from './relay-tunnel-runtime.js'
import type { DshGatewayFeature } from '../transport/dsh-gateway.js'
import type { DshTransportDebugLogger } from '../transport/debug.js'
import { resolveStateDirectory } from './state-directory.js'

export interface DshHostDeviceRuntimeOptions {
  readonly controlClient: Pick<CodingNsControlApiClient, 'registerDshDevice' | 'listDshDevices' | 'heartbeatDshDevice' | 'createDshRelayTicket'>
  readonly accessToken: string
  /** 认证续期后动态读取最新 access token；未提供时沿用 accessToken。 */
  readonly accessTokenProvider?: () => string | null
  /** 对控制面请求统一处理 401 续期；未提供时直接使用当前 token。 */
  readonly withAccessToken?: <T>(operation: (accessToken: string) => Promise<T>) => Promise<T>
  readonly credentialStore?: DshDeviceCredentialStore
  readonly dtlsStore?: HostDtlsIdentityStore
  readonly displayName?: string
  readonly protocolVersion?: string
  /** 当前 DSH 宿主的真实版本，用于 Relay Transport 握手。 */
  readonly dshVersion?: string
  /** 覆盖自动获取的计算机名，主要用于测试和受控运行环境。 */
  readonly computerName?: string
  /** 当前 DSH 配置文件名称，用于在远端 Host 列表中区分同机实例。 */
  readonly profileName?: string
  readonly capabilities?: readonly string[]
  readonly resources?: Pick<FeatureResourceScope, 'add'>
  readonly signalingSocketFactory?: Parameters<typeof startHostRelayRuntime>[0]['signalingSocketFactory']
  readonly peerConnectionFactory?: Parameters<typeof startHostRelayRuntime>[0]['peerConnectionFactory']
  readonly gatewayFeatures?: readonly DshGatewayFeature[]
  readonly heartbeatIntervalMs?: number
  readonly onRuntime?: (runtime: HostRelayRuntime) => void | Promise<void>
  readonly debug?: DshTransportDebugLogger
}

export interface DshHostDeviceRuntime {
  readonly credential: DshDeviceCredentialRecord
  readonly device: DshDeviceSummary
  readonly runtime: HostRelayRuntime
  stop(): Promise<void>
}

/**
 * 注册一个独立的 DSH 设备并启动 Host Relay runtime。
 * 这里不读取或写入 Codingns4DSH binding，设备凭据也与 refresh token 分文件保存。
 */
export async function startDshHostDeviceRuntime(options: DshHostDeviceRuntimeOptions): Promise<DshHostDeviceRuntime> {
  if (!options.accessToken.trim()) throw new TypeError('DSH Host accessToken 不能为空')
  const getAccessToken = (): string => {
    const token = options.accessTokenProvider === undefined ? options.accessToken : options.accessTokenProvider()
    if (typeof token !== 'string' || !token.trim()) throw new Error('DSH Host accessToken 已失效')
    return token
  }
  const withAccessToken = <T>(operation: (accessToken: string) => Promise<T>): Promise<T> =>
    options.withAccessToken === undefined ? operation(getAccessToken()) : options.withAccessToken(operation)
  const credentialStore = options.credentialStore ?? new FileDshDeviceCredentialStore(defaultDshCredentialPath())
  const dtlsStore = options.dtlsStore ?? new FileHostDtlsIdentityStore(defaultDtlsPath())
  const identity = await ensureHostDtlsIdentity(dtlsStore)
  const dshVersion = options.dshVersion?.trim() || DSH_VERSION
  const reportedDshVersion = formatDshVersion(dshVersion, options.profileName ?? process.env.CODINGNS4DSH_PROFILE_NAME)
  const computerName = options.computerName?.trim() || hostname().trim() || 'unknown'
  const heartbeatDetails: DshDeviceHeartbeatRequest = { dshVersion: reportedDshVersion, computerName, dtlsFingerprint: identity.fingerprint }
  const registerDevice = async (previous: DshDeviceCredentialRecord | null): Promise<{ credential: DshDeviceCredentialRecord; device: DshDeviceSummary }> => {
    const request: DshDeviceRegistrationRequest = {
      displayName: options.displayName?.trim() || previous?.displayName || 'DSH Host',
      dshVersion: reportedDshVersion,
      computerName,
      devicePublicKey: identity.certPem,
      dtlsFingerprint: identity.fingerprint,
      protocolVersion: options.protocolVersion ?? 'dsh-envelope-v1',
      capabilities: [...(options.capabilities ?? ['rpc', 'pty', 'file', 'web'])],
    }
    const registered = await withAccessToken((accessToken) => options.controlClient.registerDshDevice(accessToken, request))
    const nextCredential: DshDeviceCredentialRecord = {
      deviceId: registered.device.dshDeviceId ?? registered.device.deviceId ?? (() => { throw new Error('DSH 注册响应缺少设备标识') })(),
      deviceCredential: registered.deviceCredential,
      credentialVersion: registered.credentialVersion,
      dtlsFingerprint: identity.fingerprint,
      tunnelDomain: registered.device.tunnelDomain ?? null,
      displayName: registered.device.displayName,
      dshVersion: registered.device.dshVersion ?? reportedDshVersion,
      computerName: registered.device.computerName ?? computerName,
      savedAt: new Date().toISOString(),
    }
    await credentialStore.write(nextCredential)
    return { credential: nextCredential, device: registered.device }
  }
  let credential = await credentialStore.read()
  let device: DshDeviceSummary
  if (credential === null || credential.dtlsFingerprint !== identity.fingerprint) {
    const registered = await registerDevice(credential)
    credential = registered.credential
    device = registered.device
  } else {
    const listed = await withAccessToken((accessToken) => options.controlClient.listDshDevices(accessToken))
    const listedDevice = listed.devices.find((candidate) => (candidate.dshDeviceId ?? candidate.deviceId) === credential!.deviceId)
    if (listedDevice) {
      device = listedDevice
    } else {
      // 控制台删除了服务端记录时，旧凭据已经失去归属，必须重新注册当前 DTLS 身份。
      const registered = await registerDevice(credential)
      credential = registered.credential
      device = registered.device
    }
  }

  if (credential === null) throw new Error('DSH 设备凭据初始化失败')
  let savedCredential = credential
  try {
    await withAccessToken((accessToken) => options.controlClient.heartbeatDshDevice(accessToken, savedCredential.deviceId, savedCredential.deviceCredential, heartbeatDetails))
  } catch (error) {
    if (!isRecoverableDshDeviceCredentialError(error)) throw error
    // 设备记录可能在列表检查后、心跳前被删除，此时换发当前 Host 的新凭据。
    await credentialStore.clear()
    const registered = await registerDevice(savedCredential)
    savedCredential = registered.credential
    device = registered.device
    await withAccessToken((accessToken) => options.controlClient.heartbeatDshDevice(accessToken, savedCredential.deviceId, savedCredential.deviceCredential, heartbeatDetails))
  }
  const runtimeOptions = {
    controlClient: { createSignalingTicket: async () => { throw new Error('DSH runtime 必须使用 DSH ticket') } },
    createTicket: ({ identity: material, credentialVersion }: { accessToken: string; identity: typeof identity; credentialVersion?: number }) => requestDshTicket(withAccessToken, options.controlClient, savedCredential, material.fingerprint, credentialVersion),
    accessToken: options.accessToken,
    bindingId: savedCredential.deviceId,
    credentialVersion: savedCredential.credentialVersion,
    dtlsStore,
    hostId: savedCredential.deviceId,
    ...(options.resources === undefined ? {} : { resources: options.resources }),
    ...(options.signalingSocketFactory === undefined ? {} : { signalingSocketFactory: options.signalingSocketFactory }),
    ...(options.peerConnectionFactory === undefined ? {} : { peerConnectionFactory: options.peerConnectionFactory }),
    ...(options.gatewayFeatures === undefined ? {} : { gatewayFeatures: options.gatewayFeatures }),
    ...(options.dshVersion === undefined ? {} : { dshVersion: options.dshVersion }),
    ...(options.debug === undefined ? {} : { debug: options.debug }),
  } satisfies Parameters<typeof startHostRelayRuntime>[0]
  const runtime = await startHostRelayRuntime(runtimeOptions)

  let stopped = false
  const interval = options.heartbeatIntervalMs === 0 ? null : setInterval(() => {
    if (stopped) return
    void Promise.resolve()
      .then(() => withAccessToken((accessToken) => options.controlClient.heartbeatDshDevice(accessToken, savedCredential.deviceId, savedCredential.deviceCredential, heartbeatDetails)))
      .catch(() => undefined)
  }, options.heartbeatIntervalMs ?? 30_000)
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    if (interval !== null) clearInterval(interval)
    await runtime.close()
  }
  options.resources?.add(stop)
  await options.onRuntime?.(runtime)
  return { credential: savedCredential, device, runtime, stop }
}

async function requestDshTicket(
  withAccessToken: <T>(operation: (accessToken: string) => Promise<T>) => Promise<T>,
  client: Pick<CodingNsControlApiClient, 'createDshRelayTicket'>,
  credential: DshDeviceCredentialRecord,
  fingerprint: string,
  credentialVersion: number | undefined,
): Promise<RelaySignalingTicketResponse> {
  const response: DshRelayTicketResponse = await withAccessToken((accessToken) => client.createDshRelayTicket(accessToken, {
    dshDeviceId: credential.deviceId,
    deviceCredential: credential.deviceCredential,
    hostDtlsFingerprint: fingerprint,
    credentialVersion: credentialVersion ?? credential.credentialVersion,
    role: 'host',
  }))
  return {
    ...response,
    bindingId: response.dshDeviceId,
    tunnelDomain: response.tunnelDomain ?? response.dshDeviceId,
    credentialVersion: response.credentialVersion,
  }
}

function defaultDshCredentialPath(): string { return join(defaultStateDirectory(), 'device-credential.json') }
function defaultDtlsPath(): string { return join(defaultStateDirectory(), 'dtls-identity.json') }

function defaultStateDirectory(): string {
  return resolveStateDirectory()
}

/** 只装饰远端列表展示值；Transport 握手仍使用原始 DSH 版本。 */
function formatDshVersion(version: string, profileName: string | undefined): string {
  const profile = profileName?.trim()
  return profile ? `${version} (配置: ${profile})` : version
}

function isRecoverableDshDeviceCredentialError(error: unknown): boolean {
  return isRecord(error) && error.status === 404 && error.errorCode === 'DSH_DEVICE_NOT_FOUND'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
