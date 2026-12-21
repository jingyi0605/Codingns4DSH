import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createSubagentBridgeRuntime } from './bridge-holder.js'
import type { SubagentBridgeRuntime } from './bridge-holder.js'
import type { TeamSessionAccess } from './bridge-holder.js'
import type { TeamBridgeResult } from './team-dispatch.js'
import type { BridgeSearchResult } from './search-dispatch.js'
import type { BridgeFetchResult } from './fetch-dispatch.js'
import { getCloudComputerBridge } from './cloud-computer-bridge-holder.js'
import { getPeerWorkspaceBridge } from './peer-workspace-bridge-holder.js'
import { getAgentRoleBridge } from './agent-role-bridge-holder.js'
import { getTerminalBridge } from './terminal-bridge-holder.js'
import {
  isTerminalBridgeToolName,
  type TerminalBridgeToolName,
  type TerminalBridgeToolResult,
} from '../../shared/contracts/terminal-bridge.js'
import {
  isAgentRoleToolName,
  type AgentRoleToolName,
  type AgentRoleToolResult,
} from '../../shared/contracts/agent-role.js'
import {
  CROSS_HOST_ERROR_CODES,
  isPeerWorkspaceToolName,
  type PeerWorkspaceToolName,
  type PeerWorkspaceToolResult,
} from '../../shared/contracts/cross-host-agent.js'

/** 外部 CLI 发起的一次子代理托管请求。 */
export interface SubagentBridgeDispatchRequest {
  readonly sessionId: string
  readonly prompt: string
  readonly action?: 'start' | 'wait' | 'read' | 'send' | undefined
  readonly message?: string | undefined
  /** start 是否只创建后台子会话并立即返回；外部 CLI 桥接默认由调用方显式传 true。 */
  readonly runInBackground?: boolean | undefined
  readonly childSessionId?: string | undefined
  readonly dependsOn?: readonly string[] | undefined
  readonly assignmentId?: string | undefined
  readonly timeoutMs?: number | undefined
  readonly agent?: string | undefined
  readonly role?: string | undefined
  readonly model?: string | undefined
  readonly description?: string | undefined
  readonly subagentType?: string | undefined
  /** 外部 CLI 的工具调用 id；驱动用它把 blocked 事件投影成完成态。 */
  readonly toolCallId?: string | undefined
}

export interface SubagentBridgeDispatchResult {
  readonly ok: boolean
  readonly completed?: boolean | undefined
  readonly status?: 'creating' | 'running' | 'completed' | 'failed' | 'interrupted' | undefined
  readonly text: string
  readonly childSessionId?: string | undefined
  readonly parentSessionId?: string | undefined
  readonly messageId?: string | undefined
  readonly toolCalls?: number | undefined
  readonly failureReviewed?: boolean | undefined
  readonly failureReviewRequired?: boolean | undefined
  readonly failureGuidance?: string | undefined
  readonly error?: string | undefined
}

export interface SubagentBridgeServer {
  readonly runtime: SubagentBridgeRuntime
  close(): Promise<void>
}

const MAX_BODY_BYTES = 2 * 1024 * 1024

/**
 * 本机回环桥接服务：只监听 127.0.0.1，每次启动生成随机令牌。
 *
 * 显式 foreground 派发可能阻塞较长时间，因此关闭 HTTP 请求超时；默认的外部
 * MCP/Command Code start 走后台路径，会在创建子会话后立即返回。认证失败、
 * 路由不存在和内部错误都返回稳定的 JSON 结构。
 */
export async function startSubagentBridgeServer(options: {
  readonly dispatch: (request: SubagentBridgeDispatchRequest) => Promise<SubagentBridgeDispatchResult>
  readonly subagentEnabled?: boolean | (() => boolean)
  readonly teamAccess?: (sessionId: string) => TeamSessionAccess | undefined
  readonly teamDispatch?: (sessionId: string, input: unknown, signal: AbortSignal) => Promise<TeamBridgeResult>
  readonly search?: (input: unknown, signal: AbortSignal) => Promise<BridgeSearchResult>
  readonly fetch?: (input: unknown, signal: AbortSignal) => Promise<BridgeFetchResult>
  readonly cloudComputer?: (request: {
    readonly sessionId: string
    readonly adapterId?: string
    readonly toolName: string
    readonly args: Record<string, unknown>
    readonly includeBase64?: boolean
    readonly signal?: AbortSignal
  }) => Promise<Record<string, unknown>>
  readonly peerWorkspace?: (request: {
    readonly sessionId: string
    readonly adapterId?: string
    readonly toolName: PeerWorkspaceToolName
    readonly args: Record<string, unknown>
    readonly signal?: AbortSignal
  }) => Promise<PeerWorkspaceToolResult>
  readonly agentRoles?: (request: {
    readonly sessionId: string
    readonly adapterId?: string
    readonly toolName: AgentRoleToolName
    readonly args: Record<string, unknown>
    readonly signal?: AbortSignal
  }) => Promise<AgentRoleToolResult>
  readonly terminal?: (request: {
    readonly sessionId: string
    readonly adapterId?: string
    readonly toolName: TerminalBridgeToolName
    readonly args: Record<string, unknown>
    readonly signal?: AbortSignal
  }) => Promise<TerminalBridgeToolResult>
}): Promise<SubagentBridgeServer> {
  const token = randomBytes(24).toString('hex')
  const lifetime = new AbortController()
  let runtime: SubagentBridgeRuntime
  const server = createServer((request, response) => {
    void handleRequest(request, response, runtime, options, lifetime.signal).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      respondJson(response, 500, { ok: false, text: message || 'Internal subagent bridge error.', error: message || 'Internal subagent bridge error.' })
    })
  })
  server.requestTimeout = 0
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => { reject(error) }
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  runtime = createSubagentBridgeRuntime({
    baseUrl: `http://127.0.0.1:${String(port)}`,
    token,
    ...(options.subagentEnabled !== undefined ? { subagentEnabled: options.subagentEnabled } : {}),
    ...(options.teamAccess ? { teamAccess: options.teamAccess } : {}),
  })
  return {
    runtime,
    close: () => new Promise<void>((resolve) => {
      lifetime.abort()
      runtime.connectors?.clear()
      runtime.cua?.clear()
      runtime.revokeTeamSessions?.()
      server.close(() => resolve())
      server.closeIdleConnections()
    }),
  }
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: SubagentBridgeRuntime,
  options: {
    readonly dispatch: (input: SubagentBridgeDispatchRequest) => Promise<SubagentBridgeDispatchResult>
    readonly teamDispatch?: (sessionId: string, input: unknown, signal: AbortSignal) => Promise<TeamBridgeResult>
    readonly search?: (input: unknown, signal: AbortSignal) => Promise<BridgeSearchResult>
    readonly fetch?: (input: unknown, signal: AbortSignal) => Promise<BridgeFetchResult>
    readonly cloudComputer?: (request: {
      readonly sessionId: string
      readonly adapterId?: string
      readonly toolName: string
      readonly args: Record<string, unknown>
      readonly includeBase64?: boolean
      readonly signal?: AbortSignal
    }) => Promise<Record<string, unknown>>
    readonly peerWorkspace?: (request: {
      readonly sessionId: string
      readonly adapterId?: string
      readonly toolName: PeerWorkspaceToolName
      readonly args: Record<string, unknown>
      readonly signal?: AbortSignal
    }) => Promise<PeerWorkspaceToolResult>
    readonly agentRoles?: (request: {
      readonly sessionId: string
      readonly adapterId?: string
      readonly toolName: AgentRoleToolName
      readonly args: Record<string, unknown>
      readonly signal?: AbortSignal
    }) => Promise<AgentRoleToolResult>
    readonly terminal?: (request: {
      readonly sessionId: string
      readonly adapterId?: string
      readonly toolName: TerminalBridgeToolName
      readonly args: Record<string, unknown>
      readonly signal?: AbortSignal
    }) => Promise<TerminalBridgeToolResult>
  },
  lifetime: AbortSignal,
): Promise<void> {
  const url = request.url ?? '/'
  if (request.method === 'GET' && url === '/v1/status') {
    respondJson(response, 200, { ok: true, service: 'codingns-subagent-bridge' })
    return
  }
  const webRoute = url === '/v1/search' || url === '/v1/fetch'
  const cloudComputerRoute = url === '/v1/cloud-computer'
  const peerWorkspaceRoute = url === '/v1/peer-workspace'
  const agentRolesRoute = url === '/v1/roles'
  const terminalRoute = url === '/v1/terminal'
  const connectorRoute = url === '/v1/connectors'
  const cuaRoute = url === '/v1/cua'
  if (request.method !== 'POST' || (url !== '/v1/dispatch' && url !== '/v1/team' && !webRoute && !cloudComputerRoute && !peerWorkspaceRoute && !agentRolesRoute && !terminalRoute && !connectorRoute && !cuaRoute)) {
    respondJson(response, 404, { ok: false, error: 'not found' })
    return
  }
  const teamSession = url === '/v1/team' || webRoute || cloudComputerRoute || peerWorkspaceRoute || agentRolesRoute || terminalRoute ? runtime.authorizeTeam?.(bearerToken(request)) : undefined
  const connector = connectorRoute ? runtime.connectors?.authorize(bearerToken(request)) : undefined
  const cua = cuaRoute ? runtime.cua?.authorize(bearerToken(request)) : undefined
  if (connectorRoute) {
    if (!connector) {
      respondJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
  } else if (cuaRoute) {
    if (!cua) {
      respondJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
  } else if (webRoute || cloudComputerRoute || peerWorkspaceRoute || agentRolesRoute || terminalRoute) {
    if (!authorize(request, runtime.token) && teamSession === undefined) {
      respondJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
  } else if (url === '/v1/team' ? teamSession === undefined || !options.teamDispatch : !authorize(request, runtime.token)) {
    respondJson(response, 401, { ok: false, error: 'unauthorized' })
    return
  }
  const body = await readBody(request)
  if (body === undefined) {
    respondJson(response, 413, { ok: false, error: 'request body too large' })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    respondJson(response, 400, { ok: false, error: 'invalid JSON body' })
    return
  }
  if (connector) {
    const cancellation = new AbortController()
    response.once('close', () => cancellation.abort())
    respondJson(response, 200, await connector(parsed, AbortSignal.any([lifetime, cancellation.signal])))
    return
  }
  if (cua) {
    const cancellation = new AbortController()
    const disconnect = (): void => { if (!response.writableEnded) cancellation.abort() }
    response.once('close', disconnect)
    try {
      respondJson(response, 200, await cua(parsed, AbortSignal.any([lifetime, cancellation.signal])))
    } finally {
      response.off('close', disconnect)
    }
    return
  }
  if (agentRolesRoute) {
    const bridgeAccess = getAgentRoleBridge()
    const availableBridge = bridgeAccess !== undefined && bridgeAccess.available?.() !== false ? bridgeAccess : undefined
    const handler = options.agentRoles ?? (availableBridge === undefined ? undefined : availableBridge.execute.bind(availableBridge))
    if (handler === undefined) {
      respondJson(response, 503, {
        ok: false,
        errorCode: 'ROLE_MODULE_DISABLED',
        message: 'Custom Agent Roles module is disabled.',
      })
      return
    }
    if (teamSession !== undefined && runtime.authorizeTeam?.(bearerToken(request)) !== teamSession) {
      respondJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const payload = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
    const sessionId = teamSession ?? (typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '')
    const toolName = typeof payload.toolName === 'string' ? payload.toolName.trim() : ''
    const adapterId = typeof payload.adapterId === 'string' && payload.adapterId.trim() !== '' ? payload.adapterId.trim() : undefined
    const args = typeof payload.args === 'object' && payload.args !== null && !Array.isArray(payload.args)
      ? (payload.args as Record<string, unknown>)
      : {}
    if (!isAgentRoleToolName(toolName)) {
      respondJson(response, 400, { ok: false, errorCode: 'ROLE_TOOL_UNKNOWN', message: 'Valid agent_role_* toolName is required.' })
      return
    }
    const cancellation = new AbortController()
    const disconnect = (): void => { if (!response.writableEnded) cancellation.abort() }
    response.once('close', disconnect)
    try {
      const result = await handler({
        sessionId,
        ...(adapterId !== undefined ? { adapterId } : {}),
        toolName,
        args,
        signal: AbortSignal.any([lifetime, cancellation.signal]),
      })
      respondJson(response, 200, result)
    } finally {
      response.off('close', disconnect)
    }
    return
  }
  if (terminalRoute) {
    const bridgeAccess = getTerminalBridge()
    const handler = options.terminal ?? (bridgeAccess === undefined ? undefined : bridgeAccess.execute.bind(bridgeAccess))
    if (handler === undefined) {
      respondJson(response, 503, {
        ok: false,
        errorCode: 'TERMINAL_BRIDGE_UNAVAILABLE',
        message: 'The terminal bridge is unavailable.',
      })
      return
    }
    if (teamSession !== undefined && runtime.authorizeTeam?.(bearerToken(request)) !== teamSession) {
      respondJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const payload = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
    const sessionId = teamSession ?? (typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '')
    const toolName = typeof payload.toolName === 'string' ? payload.toolName.trim() : ''
    const adapterId = typeof payload.adapterId === 'string' && payload.adapterId.trim() !== '' ? payload.adapterId.trim() : undefined
    const args = typeof payload.args === 'object' && payload.args !== null && !Array.isArray(payload.args)
      ? (payload.args as Record<string, unknown>)
      : {}
    if (sessionId === '' || !isTerminalBridgeToolName(toolName)) {
      respondJson(response, 400, { ok: false, errorCode: 'TERMINAL_TOOL_UNKNOWN', message: 'sessionId and a valid terminal_* toolName are required.' })
      return
    }
    const cancellation = new AbortController()
    const disconnect = (): void => { if (!response.writableEnded) cancellation.abort() }
    response.once('close', disconnect)
    try {
      const result = await handler({
        sessionId,
        ...(adapterId !== undefined ? { adapterId } : {}),
        toolName,
        args,
        signal: AbortSignal.any([lifetime, cancellation.signal]),
      })
      respondJson(response, 200, result)
    } finally {
      response.off('close', disconnect)
    }
    return
  }
  if (peerWorkspaceRoute) {
    const bridgeAccess = getPeerWorkspaceBridge()
    const handler = options.peerWorkspace ?? (bridgeAccess === undefined ? undefined : bridgeAccess.execute.bind(bridgeAccess))
    if (handler === undefined) {
      respondJson(response, 503, {
        ok: false,
        errorCode: CROSS_HOST_ERROR_CODES.TOOL_BRIDGE_UNAVAILABLE,
        message: 'PeerHost remote workspace bridge is unavailable.',
      })
      return
    }
    if (teamSession !== undefined && runtime.authorizeTeam?.(bearerToken(request)) !== teamSession) {
      respondJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const payload = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
    const sessionId = teamSession ?? (typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '')
    const toolName = typeof payload.toolName === 'string' ? payload.toolName.trim() : ''
    const adapterId = typeof payload.adapterId === 'string' && payload.adapterId.trim() !== '' ? payload.adapterId.trim() : undefined
    const args = typeof payload.args === 'object' && payload.args !== null && !Array.isArray(payload.args)
      ? (payload.args as Record<string, unknown>)
      : {}
    if (sessionId === '' || !isPeerWorkspaceToolName(toolName)) {
      respondJson(response, 400, { ok: false, errorCode: 'CODINGNS_RPC_INVALID', message: 'sessionId and valid peer_workspace_* toolName are required' })
      return
    }
    const cancellation = new AbortController()
    const disconnect = (): void => { if (!response.writableEnded) cancellation.abort() }
    response.once('close', disconnect)
    try {
      const result = await handler({
        sessionId,
        ...(adapterId !== undefined ? { adapterId } : {}),
        toolName,
        args,
        signal: AbortSignal.any([lifetime, cancellation.signal]),
      })
      respondJson(response, 200, result)
    } finally {
      response.off('close', disconnect)
    }
    return
  }
  if (cloudComputerRoute) {
    const handler = options.cloudComputer ?? getCloudComputerBridge()
    if (handler === undefined) {
      respondJson(response, 503, {
        ok: false,
        error_code: 'CLOUD_COMPUTER_MODULE_DISABLED',
        error: 'Cloud Computer module is disabled',
      })
      return
    }
    if (teamSession !== undefined && runtime.authorizeTeam?.(bearerToken(request)) !== teamSession) {
      respondJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const payload = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
    const sessionId = teamSession ?? (typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '')
    const toolName = typeof payload.toolName === 'string' ? payload.toolName.trim() : ''
    const adapterId = typeof payload.adapterId === 'string' && payload.adapterId.trim() !== '' ? payload.adapterId.trim() : undefined
    const localCwd = typeof payload.localCwd === 'string' && payload.localCwd.trim() !== '' ? payload.localCwd.trim() : undefined
    const args = typeof payload.args === 'object' && payload.args !== null && !Array.isArray(payload.args)
      ? (payload.args as Record<string, unknown>)
      : {}
    if (sessionId === '' || toolName === '') {
      respondJson(response, 400, { ok: false, error: 'sessionId and toolName are required' })
      return
    }
    const cancellation = new AbortController()
    const disconnect = (): void => { if (!response.writableEnded) cancellation.abort() }
    response.once('close', disconnect)
    try {
      const result = await handler({
        sessionId,
        ...(adapterId !== undefined ? { adapterId } : {}),
        ...(localCwd !== undefined ? { localCwd } : {}),
        toolName,
        args,
        includeBase64: payload.includeBase64 === true,
        signal: AbortSignal.any([lifetime, cancellation.signal]),
      })
      respondJson(response, 200, result)
    } finally {
      response.off('close', disconnect)
    }
    return
  }
  if (webRoute) {
    const handler = url === '/v1/search' ? options.search : options.fetch
    if (handler === undefined) {
      respondJson(response, 503, { ok: false, error: url === '/v1/search' ? 'search is unavailable' : 'fetch is unavailable' })
      return
    }
    if (teamSession !== undefined && runtime.authorizeTeam?.(bearerToken(request)) !== teamSession) {
      respondJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const cancellation = new AbortController()
    const disconnect = (): void => { if (!response.writableEnded) cancellation.abort() }
    response.once('close', disconnect)
    try {
      respondJson(response, 200, await handler(parsed, AbortSignal.any([lifetime, cancellation.signal])))
    } finally { response.off('close', disconnect) }
    return
  }
  if (url === '/v1/team' && teamSession && options.teamDispatch) {
    // Body delivery can outlive the launch Agent. Recheck before admitting work.
    if (runtime.authorizeTeam?.(bearerToken(request)) !== teamSession) {
      respondJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const cancellation = new AbortController()
    const disconnect = (): void => { if (!response.writableEnded) cancellation.abort() }
    response.once('close', disconnect)
    try {
      respondJson(response, 200, await options.teamDispatch(teamSession, parsed, AbortSignal.any([lifetime, cancellation.signal])))
    } finally { response.off('close', disconnect) }
    return
  }
  const input = readDispatchRequest(parsed)
  if (input === undefined) {
    respondJson(response, 400, { ok: false, error: 'sessionId and the start prompt are required' })
    return
  }
  const result = await options.dispatch(input)
  respondJson(response, 200, result)
}

/** 恒定时间比较 Bearer 令牌；长度不同直接拒绝。 */
function authorize(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const provided = Buffer.from(header.slice('Bearer '.length), 'utf8')
  const expected = Buffer.from(token, 'utf8')
  if (provided.length !== expected.length) return false
  return timingSafeEqual(provided, expected)
}

function bearerToken(request: IncomingMessage): string {
  const header = request.headers.authorization
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : ''
}

function readBody(request: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        resolve(undefined)
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', () => resolve(undefined))
  })
}

function readDispatchRequest(value: unknown): SubagentBridgeDispatchRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
  const prompt = typeof record.prompt === 'string' ? record.prompt : ''
  const action = record.action === 'wait' || record.action === 'read' || record.action === 'send' || record.action === 'start' ? record.action : 'start'
  const message = typeof record.message === 'string' ? record.message : ''
  if (sessionId === '' || action === 'start' && prompt.trim() === '' || action === 'send' && message.trim() === '' && prompt.trim() === '') return undefined
  const optional = (key: string): string | undefined => {
    const raw = record[key]
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
  }
  return {
    sessionId,
    prompt,
    action,
    ...(message.trim() === '' ? {} : { message }),
    ...(typeof record.runInBackground === 'boolean' ? { runInBackground: record.runInBackground } : {}),
    ...(typeof record.childSessionId === 'string' && record.childSessionId.trim() !== '' ? { childSessionId: record.childSessionId.trim() } : {}),
    ...(Array.isArray(record.dependsOn) ? { dependsOn: record.dependsOn.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) } : {}),
    ...(typeof record.timeoutMs === 'number' && Number.isFinite(record.timeoutMs) ? { timeoutMs: record.timeoutMs } : {}),
    ...(optional('agent') === undefined ? {} : { agent: optional('agent') }),
    ...(optional('assignmentId') === undefined ? {} : { assignmentId: optional('assignmentId') }),
    ...(optional('role') === undefined ? {} : { role: optional('role') }),
    ...(optional('model') === undefined ? {} : { model: optional('model') }),
    ...(optional('description') === undefined ? {} : { description: optional('description') }),
    ...(optional('subagentType') === undefined ? {} : { subagentType: optional('subagentType') }),
    ...(optional('toolCallId') === undefined ? {} : { toolCallId: optional('toolCallId') }),
  }
}

function respondJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.writableEnded) return
  try {
    response.statusCode = status
    response.setHeader('content-type', 'application/json; charset=utf-8')
    response.end(JSON.stringify(body))
  } catch {
    // 客户端可能在中途断开；响应失败不影响派发结果。
  }
}
