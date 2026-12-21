import type { FeatureModule } from '../../shared/contracts/feature.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { HostBindRequest, LoginByEmailRequest } from '../../shared/contracts/auth.js'
import { CodingNsAuthSession } from '../auth-session.js'
import { HttpCodingNsControlApiClient } from '../control-api-client.js'
import { FileCodingNsCredentialStore, FileDshDeviceCredentialStore } from '../credential-store.js'
import { startDshHostDeviceRuntime, type DshHostDeviceRuntime } from '../dsh-device-runtime.js'
import { FileHostDtlsIdentityStore } from '../relay-tunnel-runtime.js'
import type { DshRelayTicketRequest } from '../../shared/contracts/dsh-device.js'
import { CodingNsRpcError } from '../rpc-table.js'
import type { CodingNsHostServices } from './types.js'
import { createDshRpcGatewayFeature } from '../dsh-gateway-feature.js'
import { createLocalDshWebRuntimeProvider, createRemoteWebRuntimeFeature } from '../remote-web-runtime.js'
import { DSH_VERSION } from '../../shared/contracts/version.js'
import { FileLanAccessDshLoginStore, verifyLoginProtectionSession } from '../lan-access-dsh.js'

/** 未登录时的稳定快照；Client 首次读取 `auth/snapshot` 会拿到它。 */
const LOGGED_OUT_SNAPSHOT = {
  status: 'logged_out',
  account: null,
  currentDevice: null,
  binding: null,
  expiresAt: null,
  errorCode: null,
}

type AuthAction = (payload: unknown) => unknown | Promise<unknown>

/**
 * 认证模块：登录、凭据、设备查询和 Host 绑定。
 *
 * 它是唯一持有 CodingNsAuthSession 和凭据存储的地方，并以 `auth/*` 命名空间
 * 暴露 RPC。refresh token 只存在于这里，所有响应都不包含它。模块没有界面：
 * 这些设置由「中转访问服务」卡片承载。
 */
export function createAuthFeature(): FeatureModule<CodingNsHostServices> {
  return {
    descriptor: {
      name: 'auth',
      version: '0.1.1',
      enabledByDefault: true,
      dependencies: [],
      runtime: 'host',
    },
    start(context) {
      const stateDirectory = process.env.CODINGNS4DSH_STATE_DIR?.trim() || join(homedir(), '.config', 'codingns4dsh')
      const credentials = new FileCodingNsCredentialStore(join(stateDirectory, 'codingns-credentials.json'))
      const dshCredentials = new FileDshDeviceCredentialStore(join(stateDirectory, 'device-credential.json'))
      const dtlsIdentity = new FileHostDtlsIdentityStore(join(stateDirectory, 'dtls-identity.json'))
      const loginProtectionStore = new FileLanAccessDshLoginStore(join(stateDirectory, 'lan-access-login.json'))
      let session: CodingNsAuthSession | null = null
      let sessionBaseUrl: string | null = null
      let dshRuntime: DshHostDeviceRuntime | null = null
      let dshStartPromise: Promise<void> | null = null
      let keepAliveTimer: ReturnType<typeof setInterval> | undefined
      let keepAlivePromise: Promise<void> | null = null
      let disposed = false

      const ensureSession = async (controlBaseUrl: string): Promise<CodingNsAuthSession> => {
        if (session && sessionBaseUrl === controlBaseUrl) return session
        if (session) await session.logout()
        session = new CodingNsAuthSession(
          new HttpCodingNsControlApiClient({ controlBaseUrl }),
          credentials,
          controlBaseUrl,
        )
        sessionBaseUrl = controlBaseUrl
        return session
      }

      const requireSession = (): CodingNsAuthSession => {
        if (!session) throw new CodingNsRpcError('CODINGNS_RPC_UNAUTHENTICATED', 'DSH More Agents 尚未登录')
        return session
      }

      const startDsh = async (target: CodingNsAuthSession): Promise<void> => {
        if (disposed || context.resources.disposed) return
        if (dshRuntime !== null) return
        if (dshStartPromise !== null) return dshStartPromise
        const accessToken = target.getAccessToken()
        if (!accessToken) return
        dshStartPromise = (async () => {
          try {
            const gatewayFeatures = [createDshRpcGatewayFeature(context.services.rpc)]
            if (context.services.dshWebPort !== undefined) {
              gatewayFeatures.push(createRemoteWebRuntimeFeature({
                provider: createLocalDshWebRuntimeProvider({
                  port: context.services.dshWebPort,
                  dshVersion: context.services.dshVersion ?? DSH_VERSION,
                  ...(context.services.dshWebAuthenticatedUrl === undefined ? {} : { authenticatedUrl: context.services.dshWebAuthenticatedUrl }),
                }),
              }))
            }
            if (disposed || context.resources.disposed) return
            const runtime = await startDshHostDeviceRuntime({
              controlClient: target.getControlClient(),
              accessToken,
              credentialStore: dshCredentials,
              dtlsStore: dtlsIdentity,
              accessTokenProvider: () => target.getAccessToken(),
              withAccessToken: <T>(operation: (accessToken: string) => Promise<T>) => target.withAccessToken(operation),
              ...(context.services.dshVersion === undefined ? {} : { dshVersion: context.services.dshVersion }),
              resources: context.resources,
              gatewayFeatures,
            })
            if (disposed || context.resources.disposed) {
              await runtime.stop()
              return
            }
            dshRuntime = runtime
          } catch (error) {
            // DSH 设备服务不可用时不应破坏已有 Codingns4DSH 登录；下次登录/显式 start 会重试。
            console.error('codingns4dsh: DSH Host runtime 启动失败', error)
          } finally {
            dshStartPromise = null
          }
        })()
        return dshStartPromise
      }

      const actions: Record<string, AuthAction> = {
        snapshot: () => session?.snapshot() ?? LOGGED_OUT_SNAPSHOT,
        login: async (payload) => {
          const input = parseLogin(payload)
          const target = await ensureSession(input.controlBaseUrl)
          await target.login({ email: input.email, password: input.password })
          await startDsh(target)
          return target.snapshot()
        },
        logout: async () => {
          // DSH 设备注册凭据独立保存在 device-credential.json；注销中继站
          // 登录只停止当前运行时并清理 Codingns4DSH refresh token，不得清除设备注册。
          await dshRuntime?.stop()
          dshRuntime = null
          if (session) await session.logout()
          return { status: 'logged_out' }
        },
        devices: () => requireSession().getDevices(),
        bind: (payload) => requireSession().bindHost(parseHostBind(payload)),
        unbind: (payload) => requireSession().unbindHost(parseStringField(payload, 'bindingId')),
        signalingTicket: (payload) => requireSession().createClientSignalingTicket(parseOptionalStringField(payload, 'tunnelDomain')),
        'dsh/device/list': async () => {
          const target = requireSession()
          return target.withAccessToken(async (accessToken) => {
            const listed = await target.getControlClient().listDshDevices(accessToken)
            // 即使 Host 当前未启动，也用本地凭据标识当前设备，避免列表回退到账号下另一台 Host。
            const currentDeviceId = dshRuntime?.credential.deviceId ?? (await dshCredentials.read())?.deviceId
            return currentDeviceId === undefined ? listed : { ...listed, currentDeviceId }
          })
        },
        'dsh/device/start': async () => {
          const target = requireSession()
          // 运行时已存在但信令断开时，用户点“重新连接”应立即重连，而不是等后台退避。
          if (dshRuntime) await dshRuntime.runtime.reconnectNow()
          else await startDsh(target)
          return dshRuntime?.device ?? null
        },
        'dsh/device/stop': async () => { await dshRuntime?.stop(); dshRuntime = null; return { stopped: true } },
        // 运行时对象还在不代表本机在线：信令断开到重连成功之间必须如实报离线。
        'dsh/device/status': () => dshRuntime ? { device: dshRuntime.device, online: dshRuntime.runtime.online } : { device: null, online: false },
        'dsh/relayTicket': async (payload) => {
          const loginProtectionToken = isRecord(payload) && typeof payload.loginProtectionToken === 'string' ? payload.loginProtectionToken : undefined
          if (!await verifyLoginProtectionSession(loginProtectionStore, loginProtectionToken, 'relay')) {
            throw new CodingNsRpcError('CODINGNS_RPC_UNAUTHENTICATED', '需要先完成登录保护验证')
          }
          const target = requireSession()
          if (!dshRuntime) await startDsh(target)
          if (!dshRuntime) throw new CodingNsRpcError('DSH_DEVICE_OFFLINE', 'DSH Host 尚未上线')
          const input = isRecord(payload) && typeof payload.dshDeviceId === 'string' ? payload.dshDeviceId.trim() : ''
          if (!input || input !== dshRuntime.credential.deviceId) throw new CodingNsRpcError('DSH_DEVICE_NOT_FOUND', '请求的 DSH 设备不是当前 Host')
          if (!target.getAccessToken()) throw new CodingNsRpcError('CODINGNS_RPC_UNAUTHENTICATED', 'DSH More Agents 尚未登录')
          // 信令已断开时发出的票据找不到本机，客户端只会干等到超时。先跳过退避立刻
          // 重连一次，仍失败就明确告诉客户端稍后重试。
          const current = dshRuntime
          if (!await current.runtime.reconnectNow() || dshRuntime !== current) {
            throw new CodingNsRpcError('DSH_DEVICE_OFFLINE', '本机与中转服务的连接正在恢复，请稍后重试')
          }
          const request: DshRelayTicketRequest = {
            dshDeviceId: current.credential.deviceId,
            deviceCredential: current.credential.deviceCredential,
            hostDtlsFingerprint: current.runtime.identity.fingerprint,
            credentialVersion: current.credential.credentialVersion,
            role: 'client',
          }
          return target.withAccessToken((accessToken) => target.getControlClient().createDshRelayTicket(accessToken, request))
        },
      }

      context.resources.add(context.services.rpc.register('auth', (action, payload) => {
        const handler = actions[action]
        if (handler === undefined) {
          throw new CodingNsRpcError('CODINGNS_RPC_NOT_FOUND', `未知 Codingns4DSH RPC: auth/${action}`)
        }
        return handler(payload)
      }))

      // 设备心跳维持在线状态；认证 token 临近过期时提前续期，运行时通过
      // accessTokenProvider 自动使用新 token，不需要重建隧道。
      const keepAlive = async (): Promise<void> => {
        if (disposed || keepAlivePromise !== null || session === null) return
        const target = session
        if (target.getAccessToken() === null) return
        keepAlivePromise = (async () => {
          const expiresAt = Date.parse(target.snapshot().expiresAt ?? '')
          if (!Number.isFinite(expiresAt) || expiresAt - Date.now() <= 120_000) {
            try {
              await target.refresh()
            } catch (error) {
              console.error('codingns4dsh: 后台刷新 Codingns4DSH 会话失败', error)
            }
          }
          if (dshRuntime === null) await startDsh(target)
        })().finally(() => { keepAlivePromise = null })
        await keepAlivePromise
      }
      keepAliveTimer = setInterval(() => { void keepAlive() }, 30_000)
      context.resources.add(() => {
        if (keepAliveTimer !== undefined) clearInterval(keepAliveTimer)
        keepAliveTimer = undefined
      })

      // Host 重启后优先恢复 refresh token，并尝试把已注册的 DSH 设备重新上线。
      void (async () => {
        try {
          const saved = await credentials.read()
          if (!saved) return
          const target = await ensureSession(saved.controlBaseUrl)
          await target.restore()
          await startDsh(target)
        } catch (error) {
          console.error('codingns4dsh: 恢复 DSH Host 会话失败', error)
        }
      })()

      context.resources.add(async () => {
        disposed = true
        await dshRuntime?.stop()
        dshRuntime = null
        await session?.logout()
        session = null
        sessionBaseUrl = null
      })
    },
  }
}

function parseLogin(value: unknown): LoginByEmailRequest & { controlBaseUrl: string } {
  if (!isRecord(value)) throw new TypeError('登录参数必须是对象')
  return {
    controlBaseUrl: requireUrl(value.controlBaseUrl),
    email: requireString(value.email, 'email'),
    password: requireString(value.password, 'password'),
  }
}

function parseHostBind(value: unknown): HostBindRequest {
  if (!isRecord(value)) throw new TypeError('Host 绑定参数必须是对象')
  return {
    hostLabel: requireString(value.hostLabel, 'hostLabel'),
    hostPublicKey: requireString(value.hostPublicKey, 'hostPublicKey'),
    hostFingerprint: requireString(value.hostFingerprint, 'hostFingerprint'),
  }
}

function parseStringField(value: unknown, field: string): string {
  if (!isRecord(value)) throw new TypeError(`${field} 参数必须是对象`)
  return requireString(value[field], field)
}

function parseOptionalStringField(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError(`${field} 参数必须是对象`)
  const raw = value[field]
  if (raw === undefined || raw === null || raw === '') return undefined
  return requireString(raw, field)
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${field} 不能为空`)
  return value.trim()
}

function requireUrl(value: unknown): string {
  const raw = requireString(value, 'controlBaseUrl')
  const parsed = new URL(raw)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new TypeError('controlBaseUrl 必须使用 HTTP(S)')
  return parsed.toString().replace(/\/$/u, '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
