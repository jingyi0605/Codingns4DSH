import type { Context } from '@deepseek-ai/cordis'
// 仅启用 DSH Connection 的 Cordis Context 增强；RPC 结果契约仍使用本文件的内部类型。
import type {} from '@deepseek-ai/dsh-client-connection'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { admitCodingNsPeer, isCodingNsOwnerPeer } from '../dsh-capabilities/host/connection-peer-adapter.js'
import { CODINGNS_SETTINGS_NAMESPACE, pickCodingNsSettingsEntry, type CodingNsSettings } from '../shared/contracts/config.js'
import { getActiveLegacyMigration } from './legacy-package-migration.js'
import { MagpieInstallDetectionService } from './cli-adapters/magpie-detection.js'
import type { MagpieInstallDetection } from '../shared/contracts/magpie-management.js'
import { debugInfo, debugWarn } from '../shared/debug.js'
import { CodingNsRpcError, type CodingNsRpcHandler, type CodingNsRpcTable } from './rpc-table.js'
import type { DshHostSettingsProvider } from '../dsh-capabilities/host/config-forms-adapter.js'
import type { CodingNsSettingsOperation } from '../dsh-capabilities/settings-store.js'
import { supportsSessionTranslation } from '../shared/contracts/session-translation.js'
import { isPeerHostRequestCancellation, PeerHostNativeStreamError } from './modules/peer-host/peer-host-request-errors.js'
import { FileWorkspaceMcpApiKeyStore } from './workspace-mcp/api-key-store.js'

/** 0.2 Connection handler 的 Peer 参数；旧版 handler 仍可通过可选参数调用。 */
/** CodingNS 自有的 Connection RPC 结果契约，避免绑定 DSH 具体导出名称。 */
type CodingNsConnectionRpcResult<T = unknown> =
  | { readonly ok: true; readonly value: T; readonly attachments?: readonly CodingNsConnectionRpcAttachment[] }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details: object } }

interface CodingNsConnectionRpcAttachment {
  readonly path: readonly (string | number)[]
  readonly bytes: Uint8Array
}

type CodingNsConnectionRpcHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  peer?: unknown,
  localRequest?: boolean,
) => Promise<CodingNsConnectionRpcResult<unknown>>

function invokeConnectionRpcHandler(
  handler: CodingNsConnectionRpcHandler,
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  peer: unknown,
  localRequest = false,
): Promise<CodingNsConnectionRpcResult<unknown>> {
  return handler(endpoint, payload, signal, peer, localRequest)
}

/**
 * 创建 Codingns4DSH Host RPC 主处理器。
 *
 * 它只做一次 `namespace/action` 前缀解析，具体动作由各功能模块在启动时登记的
 * 命名空间处理器实现；新增模块不需要修改这个文件。这是浏览器表单与 Host 能力
 * 之间的唯一边界：密码只在一次 RPC 请求中经过 Host，refresh token 只进入 Host
 * 凭据存储。
 */
export function createCodingNsRpcHandler(
  table: CodingNsRpcTable,
  options: { readonly connection?: unknown; readonly featuresReady?: Promise<void> } = {},
): CodingNsConnectionRpcHandler {
  // `peer` 是 DSH 0.2 Connection 注入的调用方作用域；0.1 carrier 没有该参数，
  // 因此保留可选形态，让同一处理器可被旧版 HTTP 回退入口复用。
  return async (endpoint, payload, signal, peer?: unknown, localRequest = false) => {
    debugInfo('codingns4dsh: host rpc request', { endpoint })
    // 探测会运行本机 CLI，属于只读但可感知的服务端操作，因此只对 Host 所有者开放；
    // 中继/子会话等受限 Peer 既不读取安装位置，也不能借此拉起进程；
    // 旧的 HTTP 回退入口没有 Connection 注入，由接线层统一拒绝（见 handleFetchRpc）。
    if (endpoint === 'magpie/management/detection' && options.connection !== undefined
      && !isCodingNsOwnerPeer(options.connection, peer)) {
      return failure('CODINGNS_RPC_FORBIDDEN', 'Magpie 安装探测只允许 Host 所有者调用')
    }
    if (endpoint.startsWith('cli/management/zcode-directory/')
      && (options.connection === undefined || !isCodingNsOwnerPeer(options.connection, peer))) {
      return failure('CODINGNS_RPC_FORBIDDEN', 'Only the Host owner can manage the ZCode installation folder.')
    }
    try {
      let target = table.resolve(endpoint)
      // The transport can accept requests before the initial feature reconciliation registers RPCs.
      if (target === null && options.featuresReady !== undefined) {
        await waitForFeatureStartup(options.featuresReady, signal)
        target = table.resolve(endpoint)
      }
      if (target === null) {
        debugWarn('codingns4dsh: host rpc endpoint not found', { endpoint })
        return failure('CODINGNS_RPC_NOT_FOUND', `未知 Codingns4DSH RPC: ${endpoint}`)
      }
      const value = await target.handler(target.action, payload, { signal, peer, localRequest })
      debugInfo('codingns4dsh: host rpc success', { endpoint })
      return success(value)
    } catch (error) {
      if (isPeerHostRequestCancellation(error, signal)) {
        // 客户端退出、关闭或切换订阅是正常生命周期，不打印故障日志。
        debugInfo('codingns4dsh: host rpc request cancelled', { endpoint })
        return failure('AbortError', '请求已取消')
      }
      const code = errorCode(error)
      const details = error instanceof PeerHostNativeStreamError
        ? { endpoint, code, ...error.diagnostics }
        : { endpoint, code, error }
      if (code === 'CODINGNS_RPC_UNAUTHENTICATED') {
        // 未登录是正常的业务状态，不能把它伪装成 Host 故障；RPC 仍返回失败，
        // 让客户端根据稳定错误码决定是否等待登录。
        console.warn('codingns4dsh: host rpc request rejected', details)
      } else if (code === 'CODINGNS_CLI_UNSUPPORTED') {
        // 适配器能力按声明路由；旧 Client 或尚未接入的 Provider 误请求属于
        // 预期能力缺失，不应按 Host 故障刷 console.error。
        debugInfo('codingns4dsh: host rpc capability unavailable', details)
      } else {
        console.error('codingns4dsh: host rpc handler failed', details)
      }
      return failure(code, error instanceof Error ? error.message : String(error))
    }
  }
}

async function waitForFeatureStartup(ready: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  let onAbort = (): void => undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([ready, aborted])
    signal.throwIfAborted()
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** 在当前 Connection 上挂载 Codingns4DSH RPC 主处理器；注销由调用方的 effect 负责。 */
export function registerCodingNsRpc(ctx: Context, table: CodingNsRpcTable, settingsProvider?: DshHostSettingsProvider, featuresReady?: Promise<void>): void {
  // 连接服务的 rpc.handle 内部会把路由注册延迟到另一个 effect；该 effect 的 owner
  // 不携带本插件的 webServer 注入，在部分 DSH 版本中会直接失败。因此这里捕获已经
  // 注入的服务实例，挂载同协议的前缀路由，避免把 RPC 请求落到 SPA fallback。
  const webServer = (ctx as Context & { webServer: WebServerLike }).webServer
  const connection = ctx.connection
  debugInfo('codingns4dsh: host rpc registration begin', {
    hasConnectionRpc: typeof (connection as typeof connection & { rpc?: { handle?: unknown } }).rpc?.handle === 'function',
    endpointCount: CODINGNS_RPC_ENDPOINTS.length,
  })
  ctx.effect(
    () => {
      const unregisterSettings = settingsProvider === undefined
        ? undefined
        : table.register('settings', createCodingNsSettingsRpcHandler(settingsProvider, {
          detectMagpie: async () => {
            const target = table.resolve('magpie/management/detection')
            if (target === null) throw new CodingNsRpcError('CODINGNS_MAGPIE_NOT_INSTALLED', 'Magpie detection is unavailable')
            return await target.handler(target.action, { force: true }) as MagpieInstallDetection
          },
        }))
      const handler = createCodingNsRpcHandler(table, { connection, ...(featuresReady === undefined ? {} : { featuresReady }) })
      // DSH 0.1.7 的 connection.rpc.handle() 会在当前插件 Fiber 中再次读取
      // webServer；该 Fiber 没有 webServer 注入时会直接抛错。这里使用当前
      // Host 已明确注入的 webServer 注册插件自有前缀，避免 Host RPC 装配中断。
      const desktopHost = isDesktopHostContext(ctx, connection)
      const unregisterChannel = webServer.register({
        kind: 'prefix',
        path: '/codingns',
        handler: (request: IncomingMessage, response: ServerResponse) => handleChannelRequest(request, response, connection, handler, webServer, desktopHost),
      })
      debugInfo('codingns4dsh: host rpc channel registered', {
        transport: 'webServer.prefix',
        channel: '/codingns',
      })
      // 保留旧的精确 Fetch 路由，兼容早期 H5/桌面载体直接访问 `/api/codingns/*`
      // 的调用方。两条入口共享同一个 handler，不复制任何业务逻辑。
      const disposeFetch = CODINGNS_RPC_ENDPOINTS.map((endpoint) => ctx.connection.fetch.register({
        path: `/api/codingns/${endpoint}`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => handleFetchRpc(request, endpoint, connection, handler),
      }))
      debugInfo('codingns4dsh: host rpc fetch routes registered', {
        prefix: '/api/codingns/',
        count: disposeFetch.length,
        endpoints: CODINGNS_RPC_ENDPOINTS,
      })
      return async (): Promise<void> => {
        for (const dispose of disposeFetch.reverse()) await dispose()
        await unregisterChannel()
        unregisterSettings?.()
        debugInfo('codingns4dsh: host rpc channel disposed')
      }
    },
    'codingns4dsh: Host RPC',
  )
}

async function handleChannelRequest(
  request: IncomingMessage,
  response: ServerResponse,
  connection: Context['connection'],
  handler: CodingNsConnectionRpcHandler,
  webServer: WebServerLike,
  desktopHost: boolean,
): Promise<void> {
  const abortController = new AbortController()
  // IncomingMessage 的 close 也会在请求体正常读完时触发，不能据此取消下载。
  // 只在请求体未收全，或响应尚未完成便断开连接时传播取消。
  request.once('close', () => { if (!request.complete) abortController.abort() })
  response.once('close', () => { if (!response.writableFinished) abortController.abort() })
  const admission = admitCodingNsPeer(connection, request.headers)
  if ('rejection' in admission) {
    response.statusCode = admission.rejection
    response.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
    return
  }
  const endpoint = endpointFromChannelUrl(request.url)
  if (request.method !== 'POST' || endpoint === undefined) {
    response.statusCode = 404
    response.end('not found')
    return
  }
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') {
    response.statusCode = 415
    response.end('content type must be application/json')
    return
  }
  let body: unknown
  try {
    body = JSON.parse(await readRequestBody(request)) as unknown
  } catch {
    response.statusCode = 400
    response.end('body is not JSON')
    return
  }
  if (!isRecord(body) || body.type !== 'client-request' || typeof body.rpcId !== 'string' || typeof body.method !== 'string') {
    writeRpcResponse(response, typeof (body as { rpcId?: unknown } | null)?.rpcId === 'string' ? (body as { rpcId: string }).rpcId : 'invalid-request', {
      ok: false,
      error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: {} },
    })
    return
  }
  if (body.method !== endpoint) {
    writeRpcResponse(response, body.rpcId, {
      ok: false,
      error: { code: 'gateway/bad-request', message: `method ${JSON.stringify(body.method)} does not match endpoint ${JSON.stringify(endpoint)}`, details: {} },
    })
    return
  }
  try {
    const localRequest = isLocalUpdateRequest(request, {
      desktopHost,
      ...(typeof webServer.port === 'number' ? { expectedPort: webServer.port } : {}),
      protocol: webServer.protocol === 'https:' ? 'https:' : 'http:',
    })
    writeRpcResponse(response, body.rpcId, await invokeConnectionRpcHandler(handler, endpoint, body.payload, abortController.signal, admission.peer, localRequest))
  } catch (error) {
    response.statusCode = 500
    response.end(`handler failure: ${String(error)}`)
  }
}

interface WebServerLike {
  readonly port?: number
  readonly protocol?: string
  register(route: { kind: 'prefix'; path: string; handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void> }): () => void
}

export interface LocalUpdateRequestOptions {
  /** Whether the active Host is running in the DSH Desktop profile with Connection `admit` verification. */
  readonly desktopHost?: boolean
  /** Expected local HTTP(S) listening port (`webServer.port` or `request.socket.localPort`). */
  readonly expectedPort?: number
  /** Listener protocol used when normalizing default Host ports (`http:` -> 80, `https:` -> 443). */
  readonly protocol?: 'http:' | 'https:'
}

function isDesktopHostContext(ctx: Context, connection: Context['connection']): boolean {
  const service = connection as { admit?: unknown } | undefined
  if (typeof service?.admit !== 'function') return false
  try {
    const getter = Reflect.get(ctx as object, 'get')
    const profile = typeof getter === 'function'
      ? getter.call(ctx, 'profileContext') as { name?: unknown } | undefined
      : Reflect.get(ctx as object, 'profileContext') as { name?: unknown } | undefined
    return profile?.name === 'desktop'
  } catch {
    return false
  }
}

/**
 * Network provenance comes from the socket and same-origin browser headers, never RPC payloads or forwarded headers.
 *
 * DSH Desktop (`@deepseek-ai/dsh-desktop` `forwardWebRequest`) validates the renderer's `dsh-app://app` origin in
 * the Electron main process, strips `host`/`origin`/`cookie`/`sec-fetch-site`, attaches the Desktop-private
 * `dsh-desktop-session` cookie (which never enters any browser cookie jar), and forwards over loopback. On a
 * Desktop Host (`profileContext.name === 'desktop'` with `connection.admit`), after `admitCodingNsPeer` verifies
 * that exclusive Desktop session cookie with no `authorization` header, accept the loopback request on the exact
 * local listening port as local.
 */
export function isLocalUpdateRequest(
  request: Pick<IncomingMessage, 'headers' | 'socket'>,
  options: LocalUpdateRequestOptions = {},
): boolean {
  const address = request.socket.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  if (request.headers['x-codingns-relayed'] !== undefined) return false
  const origin = request.headers.origin
  if (typeof origin === 'string') {
    try {
      const url = new URL(origin)
      return ['http:', 'https:'].includes(url.protocol)
        && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        && url.host === request.headers.host
    } catch { return false }
  }
  const expectedPort = options.expectedPort ?? request.socket.localPort
  return origin === undefined
    && options.desktopHost === true
    && request.headers.authorization === undefined
    && typeof expectedPort === 'number'
    && isLoopbackHostHeader(request.headers.host, expectedPort, options.protocol ?? 'http:')
    && hasExclusiveDesktopSessionCookie(request.headers.cookie)
}

function isLoopbackHostHeader(host: string | undefined, expectedPort: number, protocol: 'http:' | 'https:'): boolean {
  if (typeof host !== 'string' || host === '' || /\s/u.test(host)) return false
  if (!Number.isInteger(expectedPort) || expectedPort <= 0 || expectedPort > 65535) return false
  try {
    const url = new URL(`${protocol}//${host}`)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return false
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return false
    const effectivePort = url.port === '' ? (protocol === 'https:' ? 443 : 80) : Number(url.port)
    return effectivePort === expectedPort
  } catch { return false }
}

function hasExclusiveDesktopSessionCookie(cookie: string | undefined): boolean {
  if (typeof cookie !== 'string') return false
  const parts = cookie.split(';').map((part) => part.trim()).filter((part) => part !== '')
  if (parts.length !== 1) return false
  const entry = parts[0]!
  const equals = entry.indexOf('=')
  if (equals <= 0) return false
  const name = entry.slice(0, equals).trim()
  const value = entry.slice(equals + 1).trim()
  return name === 'dsh-desktop-session' && /^[A-Za-z0-9_-]{32,128}$/u.test(value)
}

function endpointFromChannelUrl(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined) return undefined
  const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname
  if (!pathname.startsWith('/codingns/')) return undefined
  const endpoint = pathname.slice('/codingns/'.length)
  if (endpoint === '' || endpoint.split('/').some((segment) => segment === '' || segment === '.' || segment === '..' || !/^[A-Za-z0-9_$.-]+$/u.test(segment))) return undefined
  return endpoint
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > 4 * 1024 * 1024) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function writeRpcResponse(response: ServerResponse, rpcId: string, result: CodingNsConnectionRpcResult<unknown>): void {
  const body = JSON.stringify({ type: 'server-response', rpcId, result })
  response.statusCode = 200
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.end(body)
}

const CODINGNS_RPC_ENDPOINTS = [
  'auth/snapshot', 'auth/login', 'auth/logout', 'auth/devices', 'auth/bind', 'auth/unbind', 'auth/signalingTicket', 'auth/dsh/device/list', 'auth/dsh/device/start', 'auth/dsh/device/stop', 'auth/dsh/device/status', 'auth/dsh/relayTicket',
  'host/status',
  'update/runtime', 'update/check', 'update/status',
  'settings/get', 'settings/set',
  'terminal/status',
  'terminalProcess/profile/list', 'terminalProcess/profile/create', 'terminalProcess/profile/delete',
  'terminalProcess/launch', 'terminalProcess/runtime/list', 'terminalProcess/runtime/get', 'terminalProcess/runtime/stop',
  'debug/config/get', 'debug/config/save', 'debug/config/update', 'debug/config/delete', 'debug/profile/list', 'debug/profile/launch',
  'debug/runtime/get', 'debug/runtime/list', 'debug/runtime/stop',
  'debug/port/check', 'debug/port/terminate', 'debug/port/kill', 'debug/proxy/get', 'debug/proxy/enable', 'debug/proxy/disable',
  'git/status', 'git/models', 'git/generate-message', 'git/init', 'git/diff', 'git/stage', 'git/unstage', 'git/discard', 'git/commit', 'git/commit-diff', 'git/history', 'git/branches', 'git/worktrees', 'git/session-worktree', 'git/switch', 'git/fetch', 'git/pull', 'git/push', 'git/undo',
  'fileManagement/session-changes', 'fileManagement/read', 'fileManagement/download', 'fileManagement/write', 'fileManagement/create-file', 'fileManagement/create-directory', 'fileManagement/rename', 'fileManagement/copy', 'fileManagement/move', 'fileManagement/delete', 'fileManagement/git-ignore',
  'workspaceMcp/status', 'workspaceMcp/generate-key', 'workspaceMcp/pair-outcomego', 'workspaceMcp/message-origin', 'workspaceMcp/webhook-list', 'workspaceMcp/webhook-create',
  'workspaceMcp/webhook-update', 'workspaceMcp/webhook-rotate-secret', 'workspaceMcp/webhook-delete', 'workspaceMcp/webhook-test',
  'credentials/list', 'credentials/save', 'credentials/delete', 'credentials/issue', 'credentials/capability', 'credentials/master-password/status', 'credentials/master-password/set',
  'lanAccessDsh/addresses', 'lanAccessDsh/detect', 'lanAccessDsh/get', 'lanAccessDsh/settings/get', 'lanAccessDsh/settings/set', 'lanAccessDsh/login/get', 'lanAccessDsh/login/set', 'lanAccessDsh/login/session/open', 'lanAccessDsh/login/session/refresh', 'lanAccessDsh/start', 'lanAccessDsh/stop',
  'peerHost/list', 'peerHost/diagnostics', 'peerHost/create', 'peerHost/update', 'peerHost/remove', 'peerHost/enable', 'peerHost/disable', 'peerHost/check', 'peerHost/reconnect', 'peerHost/login', 'peerHost/logout', 'peerHost/status', 'peerHost/request', 'peerHost/wsEndpoint', 'peerHost/aggregate', 'peerHost/workspaceOrder', 'peerHost/credentialStatus', 'peerHost/workspaceCandidates', 'peerHost/setWorkspaceVisibility', 'peerHost/replaceVisibleWorkspaces', 'peerHost/dismissDisconnectedWorkspace', 'peerHost/native', 'peerHost/nativeLocal', 'peerHost/nativeStream', 'peerHost/nativeStreamOpen', 'peerHost/nativeStreamNext', 'peerHost/nativeStreamClose',
  'peerHost/listCrossHostBindings', 'peerHost/createCrossHostSession', 'peerHost/createWorkspaceSession', 'peerHost/deleteCrossHostBinding', 'peerHost/agentHosts', 'peerHost/ensureWorkspaceAnchor', 'peerHost/workspaceTool', 'peerHost/registerCrossHostSession', 'peerHost/unregisterCrossHostSession', 'peerHost/toolRelayPull', 'peerHost/toolRelayReply',
  'cli/catalog', 'cli/catalog/refresh', 'cli/models', 'cli/roles', 'cli/translation/models', 'cli/skills', 'cli/adapter/set', 'cli/session/get', 'cli/session/set', 'cli/session/list', 'cli/session/adapter-map', 'cli/session/archive', 'cli/session/steer', 'cli/session/follow-up', 'cli/session/interrupt', 'cli/subscription', 'cli/subscription/overview', 'cli/subscription/reset', 'cli/team/status', 'cli/team/mode', 'cli/team/members', 'cli/team/tasks', 'cli/team/task', 'cli/team/spawn', 'cli/team/message', 'cli/team/task/create', 'cli/team/task/update', 'cli/team/wait', 'cli/team/interrupt',
  'cli/session/progress',
  'cli/translation/pending', 'cli/translation/resolve', 'cli/translation/retry-output',
  'cli/session/antigravity-context',
  'cli/terminal-jobs/list', 'cli/terminal-jobs/output', 'cli/terminal-jobs/stop',
  'cli/management/plan', 'cli/management/start', 'cli/management/status', 'cli/management/cancel',
  'cli/management/zcode-directory/get', 'cli/management/zcode-directory/set',
  'magpie/context', 'magpie/usage/dashboard', 'magpie/usage/dashboard/stream', 'magpie/usage/requests', 'magpie/usage/account/update', 'magpie/usage/reset',
  'magpie/management/snapshot', 'magpie/management/provider/update', 'magpie/management/group/update', 'magpie/management/account/update', 'magpie/management/detection',
  'sessionDeletion/prepare', 'sessionDeletion/commit', 'sessionDeletion/status', 'sessionDeletion/cancel', 'sessionDeletion/list',
  'archiveTimestamps/list',
  'sessionCleanup/list', 'sessionCleanup/previewTrash', 'sessionCleanup/trash', 'sessionCleanup/listTrash', 'sessionCleanup/restore', 'sessionCleanup/purge', 'sessionCleanup/evictMemory',
  'cloudComputer/list', 'cloudComputer/pair', 'cloudComputer/update', 'cloudComputer/remove', 'cloudComputer/setDefault', 'cloudComputer/check', 'cloudComputer/restart',
  'cloudComputer/sessions/list', 'cloudComputer/sessions/create', 'cloudComputer/sessions/close', 'cloudComputer/session/binding',
  'cloudComputer/lock/acquire', 'cloudComputer/lock/takeover', 'cloudComputer/lock/release', 'cloudComputer/lock/heartbeat',
  'cloudComputer/desktop/act', 'cloudComputer/desktop/clipboard', 'cloudComputer/desktop/openApp',
  'cloudComputer/snapshots/list', 'cloudComputer/snapshots/create', 'cloudComputer/snapshots/jump', 'cloudComputer/snapshots/delete',
  'cloudComputer/local/env', 'cloudComputer/local/install', 'cloudComputer/local/installStatus', 'cloudComputer/local/action',
  'roles/list', 'roles/get', 'roles/save', 'roles/delete', 'roles/avatar/upload', 'roles/avatar/generate', 'roles/instructions/generate',
  'roles/approval/pending', 'roles/approval/watch', 'roles/approval/resolve',
] as const

/**
 * 设置写入前置校验。
 *
 * 默认拒绝没有安装 Magpie 的本机启用「Magpie 管理与用量」模块。设置页已经按探测结果
 * 禁用开关，这里再校验一次：旧页面缓存、直接调用 RPC 或探测结果过期时都不能绕过。
 */
export interface CodingNsSettingsRpcOptions {
  /** 返回当前本机 Magpie 探测结果；缺省时由内部探测服务给出。 */
  readonly detectMagpie?: () => Promise<MagpieInstallDetection>
  /** Workspace MCP secrets remain outside client-readable settings. */
  readonly workspaceMcpApiKeyConfigured?: () => Promise<boolean>
}

/** 创建远程设置处理器；只允许 Codingns4DSH 自己的 namespace 和路径编辑。 */
export function createCodingNsSettingsRpcHandler(
  provider: DshHostSettingsProvider,
  options: CodingNsSettingsRpcOptions = {},
): CodingNsRpcHandler {
  const detectMagpie = options.detectMagpie ?? (() => new MagpieInstallDetectionService().detect())
  return async (action, payload) => {
    if (action === 'get') return readCodingNsSettings(provider)
    if (action === 'set') {
      if (!provider.writable) throw new CodingNsRpcError('CODINGNS_SETTINGS_READ_ONLY', 'Host 设置提供器当前只读')
      const input = parseSettingsMutation(payload)
      await assertMagpieInstalled(input.ops, detectMagpie)
      await assertWorkspaceMcpKeyConfigured(input.ops, options.workspaceMcpApiKeyConfigured)
      // 旧配置还在往新条目迁移时先排队；迁移会推进条目版本号，之前读到的版本号随之作废。
      const waitedForMigration = await getActiveLegacyMigration()?.settled() === true
      const expectedRevision = waitedForMigration ? undefined : input.expectedRevision
      if (typeof provider.mutate === 'function') {
        await provider.mutate(resolveCodingNsSettingsNamespace(provider), input.ops, expectedRevision)
      } else if (typeof provider.update === 'function') {
        await provider.update(resolveCodingNsSettingsNamespace(provider), operationsToPatch(input.ops), expectedRevision)
      } else {
        throw new CodingNsRpcError('CODINGNS_SETTINGS_UNAVAILABLE', 'DSH More Agents 设置提供器不支持写入')
      }
      return readCodingNsSettings(provider)
    }
    throw new CodingNsRpcError('CODINGNS_RPC_NOT_FOUND', `未知 Codingns4DSH RPC: settings/${action}`)
  }
}

function readCodingNsSettings(provider: DshHostSettingsProvider): { value: CodingNsSettings; revision: number } {
  const descriptor = findCodingNsSettingsDescriptor(provider)
  const legacyFallback = getActiveLegacyMigration()?.fallbackSettings()
  if (legacyFallback !== undefined) {
    // 迁移进行中：浏览器看到的也是旧配置，和 Host 实际生效的保持一致。
    const { cliSessions: _sessions, zcodeInstallDirectory: _zcode, ...clientValue } = legacyFallback
    return { value: clientValue, revision: descriptor?.revision ?? 0 }
  }
  if (descriptor === undefined) throw new CodingNsRpcError('CODINGNS_SETTINGS_UNAVAILABLE', 'DSH More Agents 设置尚未注册')
  // 0.1.7 的 ConfigForm namespace 由 Bundle entry id 决定。包名改为 scoped 后，
  // descriptor.ns 可能是 `@jingyi0605/codingns4dsh`，不能继续固定读取旧的 `codingns`。
  const providerValue = typeof provider.get === 'function'
    ? provider.get(descriptor.ns) as CodingNsSettings | undefined
    : undefined
  const value = providerValue ?? descriptor.value as CodingNsSettings
  // cliSessions 是 Host-only 索引，包含 providerSessionId/rawStoreRef，不能通过设置 RPC
  // 暴露给浏览器。外部会话列表必须走 cli/session/list，由 Host 按需返回摘要。
  const { cliSessions: _cliSessions, zcodeInstallDirectory: _zcodeInstallDirectory, ...clientValue } = value
  return { value: clientValue, revision: descriptor.revision }
}

function findCodingNsSettingsDescriptor(provider: Pick<DshHostSettingsProvider, 'describe'>) {
  return pickCodingNsSettingsEntry(provider.describe({ redactSecrets: true }))
}

function resolveCodingNsSettingsNamespace(provider: Pick<DshHostSettingsProvider, 'describe'>): string {
  return findCodingNsSettingsDescriptor(provider)?.ns ?? CODINGNS_SETTINGS_NAMESPACE
}

function parseSettingsMutation(value: unknown): { ops: CodingNsSettingsOperation[]; expectedRevision?: number } {
  if (!isRecord(value) || !Array.isArray(value.ops) || value.ops.length === 0 || value.ops.length > 8) {
    throw new TypeError('settings/set 参数必须包含 1 到 8 个 ops')
  }
  const expectedRevisionValue = value.expectedRevision
  if (expectedRevisionValue !== undefined && (typeof expectedRevisionValue !== 'number' || !Number.isInteger(expectedRevisionValue) || expectedRevisionValue < 0)) {
    throw new TypeError('expectedRevision 必须是非负整数')
  }
  const ops = value.ops.map(parseSettingsOp)
  return expectedRevisionValue === undefined ? { ops } : { ops, expectedRevision: expectedRevisionValue }
}

function parseSettingsOp(value: unknown): CodingNsSettingsOperation {
  if (!isRecord(value) || (value.op !== 'set' && value.op !== 'unset') || !Array.isArray(value.path)) {
    throw new TypeError('设置操作必须是 { op, path, value? }')
  }
  const path = value.path
  if (path.length === 0 || path.length > 4 || path.some((part) => typeof part !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/u.test(part))) {
    throw new TypeError('设置路径非法')
  }
  if (!isAllowedSettingsPath(path)) throw new CodingNsRpcError('CODINGNS_SETTINGS_FIELD_FORBIDDEN', `禁止修改设置字段: ${path.join('.')}`)
  if (value.op === 'unset') return { op: 'unset', path }
  if (!('value' in value)) throw new TypeError('set 操作缺少 value')
  return { op: 'set', path, value: value.value }
}

async function assertWorkspaceMcpKeyConfigured(
  operations: readonly CodingNsSettingsOperation[],
  configured: (() => Promise<boolean>) | undefined,
): Promise<void> {
  const enabling = operations.some((operation) => operation.op === 'set'
    && operation.value === true
    && operation.path.length === 2
    && operation.path[0] === 'modules'
    && operation.path[1] === 'workspaceMcp')
    || operations.some((operation) => operation.op === 'set'
      && operation.path.length === 1
      && operation.path[0] === 'modules'
      && isRecord(operation.value)
      && operation.value.workspaceMcp === true)
  if (!enabling) return
  let hasKey: boolean
  try {
    hasKey = configured === undefined
      ? (await new FileWorkspaceMcpApiKeyStore().read()) !== null || (process.env.CODINGNS_WORKSPACE_MCP_API_KEY?.trim() ?? '') !== ''
      : await configured()
  } catch {
    throw new CodingNsRpcError('WORKSPACE_MCP_KEY_STORE_UNAVAILABLE', 'Workspace MCP key storage could not be read.')
  }
  if (!hasKey) throw new CodingNsRpcError('WORKSPACE_MCP_API_KEY_REQUIRED', 'Generate an API key in the Workspace MCP settings before enabling the module.')
}

/** Magpie 管理模块的稳定启用键；设置页与 Host 共用这一个名字。 */
const MAGPIE_MANAGEMENT_FEATURE = 'magpieManagement'

/**
 * 启用 Magpie 管理前必须在本机安装 Magpie。
 *
 * 只有 `installed && version` 同时成立才算可启用：入口存在但无法运行或版本不识别时，
 * 启用后所有 Magpie 面板都会失败，因此同样拒绝，并返回稳定错误码交给设置页提示。
 */
async function assertMagpieInstalled(
  operations: readonly CodingNsSettingsOperation[],
  detect: () => Promise<MagpieInstallDetection>,
): Promise<void> {
  const enabling = operations.some((operation) => operation.op === 'set'
    && operation.value === true
    && operation.path.length === 2
    && operation.path[0] === 'modules'
    && operation.path[1] === MAGPIE_MANAGEMENT_FEATURE)
  if (!enabling) return
  const detection = await detect()
  if (MagpieInstallDetectionService.isUsable(detection)) return
  throw new CodingNsRpcError(
    'CODINGNS_MAGPIE_NOT_INSTALLED',
    '本机未找到可用的 Magpie CLI，启用「Magpie 管理与用量」前请先安装 Magpie',
  )
}

/** 兼容仅暴露 update 的旧设置提供器；0.2 SettingsForms 优先走 mutate。 */
function operationsToPatch(operations: readonly CodingNsSettingsOperation[]): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const operation of operations) {
    if (operation.path.length !== 1) throw new TypeError('设置提供器 update 回退只支持一级字段')
    if (operation.op === 'set') patch[operation.path[0]!] = operation.value
  }
  return patch
}

function isAllowedSettingsPath(path: readonly string[]): boolean {
  if (path.length === 1) return ['controlBaseUrl', 'controlBaseUrls', 'terminalEnhancement', 'workspaceSessionEnhancement', 'fileManagement', 'mobileAccess', 'subscriptionUsage', 'subscriptionReports', 'sessionTranslation', 'gitManagement'].includes(path[0] ?? '')
  if (path[0] === 'modules') return path.length === 2 && ['lanAccess', 'reverseProxy', 'cliAdapters', 'magpieManagement', 'agentRoles', 'terminalEnhancement', 'workspaceSessionEnhancement', 'debug', 'gitManagement', 'fileManagement', 'mobileAccess', 'peerHost', 'sessionTranslation', 'workspaceMcp', 'workspaceMcpLanAccess', 'credentials', 'cloudComputer'].includes(path[1] ?? '')
  if (path[0] === 'workspaceSessionEnhancement') {
    return path.length === 2 && [
      'showAdapterLogo', 'showArchivedSessions', 'showWorkspaceHiding', 'hiddenWorkspaceIds',
      'showSubscriptionUsage', 'showQuickPhrases', 'showSkillQuickReference', 'optimizeSessionTitles', 'rememberConversationRightbarRatio',
      'enableSessionDeletion', 'showDesktopRefreshButton', 'unifySidebarScroll', 'quickPhrases', 'quickPhrasesSeeded',
    ].includes(path[1] ?? '')
  }
  if (path[0] === 'mobileAccess') {
    return path.length === 2 && [
      'hideSidebarOnMobile', 'mobileViewportMaxPx',
      'sidebarGestures', 'sidebarGestureMapping', 'sidebarGestureEdge', 'sidebarGestureDistancePercent',
      // 旧像素门槛继续放行：已安装的 PWA 可能仍在运行缓存里的旧 bundle，
      // 直接拒绝会让用户的设置保存报错。写入后由 normalizer 换算成比例。
      'sidebarGestureThresholdPx',
    ].includes(path[1] ?? '')
  }
  if (path[0] === 'subscriptionUsage') {
    return path.length === 2 && ['timeoutSecs', 'refreshIntervalMins'].includes(path[1] ?? '')
  }
  // 订阅用量页面的显示口径同样是 Host 级设置：放行单个字段，避免整个对象被覆盖。
  if (path[0] === 'subscriptionReports') {
    return path.length === 2 && path[1] === 'quotaView'
  }
  if (path[0] === 'sessionTranslation') {
    const fields = ['inputEnabled', 'reasoningEnabled', 'assistantEnabled']
    return (path.length === 2 && fields.includes(path[1] ?? ''))
      || (path.length === 4 && path[1] === 'adapterOptions' && supportsSessionTranslation(path[2] ?? '') && fields.includes(path[3] ?? ''))
  }
  if (path[0] === 'subagentBridge') {
    return path.length === 2 && ['enabled', 'maxConcurrentSubagents'].includes(path[1] ?? '')
  }
  if (path[0] === 'fileManagement') {
    return path.length === 2 && ['menuEnhancement', 'fileEditor', 'sessionChangedFiles'].includes(path[1] ?? '')
  }
  // 局域网入口的 PWA 资产设置由「移动端访问增强」卡片写入：非回环页面没有本地设置镜像，
  // 必须在这里放行 `lanAccessDsh.pwa`，否则手机上的开关会被直接拒绝。
  return path[0] === 'lanAccessDsh' && path.length === 2 && ['autoStart', 'listenHost', 'listenPort', 'dshPort', 'pwa'].includes(path[1] ?? '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function handleFetchRpc(
  request: Request,
  endpoint: string,
  connection: Context['connection'],
  handler: CodingNsConnectionRpcHandler,
): Promise<Response> {
  debugInfo('codingns4dsh: host fetch rpc request', {
    endpoint,
    method: request.method,
    path: new URL(request.url).pathname,
  })
  // 旧的精确路由没有 Connection Peer；探测会执行本机命令，只在 Connection 通道开放，
  // 否则任何能访问该路由的调用方都能触发进程启动。
  if (endpoint === 'magpie/management/detection' || endpoint.startsWith('sessionDeletion/') || endpoint.startsWith('sessionCleanup/')) return new Response('not found', { status: 404 })
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return new Response('body is not JSON', { status: 400 })
  }
  if (!body || typeof body !== 'object') return new Response('invalid RPC envelope', { status: 400 })
  const envelope = body as { rpcId?: unknown; method?: unknown; payload?: unknown }
  const method = envelope.method
  if (typeof envelope.rpcId !== 'string' || (method !== endpoint && method !== `codingns/${endpoint}`)) {
    return new Response('invalid RPC envelope', { status: 400 })
  }
  const admission = admitCodingNsPeer(connection, request.headers)
  if ('rejection' in admission) return new Response('forbidden', { status: admission.rejection })
  const result = await invokeConnectionRpcHandler(handler, endpoint, envelope.payload, request.signal, admission.peer)
  debugInfo('codingns4dsh: host fetch rpc response', { endpoint, ok: result.ok })
  return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result })
}

function success(value: unknown): CodingNsConnectionRpcResult<unknown> {
  return { ok: true, value }
}

function failure(code: string, message: string): CodingNsConnectionRpcResult<unknown> {
  return { ok: false, error: { code, message, details: {} } }
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'errorCode' in error && typeof error.errorCode === 'string') return error.errorCode
  // DSH 原生设置冲突通过 code 暴露稳定标识，不能降级成异常类名。
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code
  if (error instanceof Error && error.name) return error.name
  return 'CODINGNS_RPC_FAILED'
}
