import { runAsyncCommand } from './process-utils.js'
import { detectBinary } from './binary-detection.js'
import type { CodingNsCliDetection } from '../../shared/contracts/cli-adapter.js'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  CodingNsCliModelCatalog,
  CodingNsCliModelListInput,
  CodingNsAgentEvent,
  CodingNsAgentQuestionResponse,
  CodingNsAgentPermissionResponse,
  CodingNsCliSkillDescriptor,
  CodingNsCliSkillListInput,
  CodingNsCliTurnInput,
} from '../../shared/contracts/cli-adapter.js'
import type { CodingNsCliDriver, CodingNsCliSessionProbeInput, CodingNsCliSessionProbeResult } from './driver.js'
import { HttpSseClient, type SseEvent } from './http-sse-client.js'
import { isProviderDefaultModel, knownOpenCodeContextWindow } from './model-catalog.js'
import { firstToolText, normalizeToolStatus, serializeToolValue } from './tool-observation.js'
import { isQuestionEvent, questionAnswersList, readAgentQuestions } from './interaction-events.js'
import { usageChunk } from './rpc-driver-utils.js'
import { commandEnvironment, terminateChildProcess, type CodingNsChildProcess } from './process-utils.js'
import { buildOpenCodeAttachmentParts } from './attachment-utils.js'
import { OpenCodeV2Protocol } from './opencode-v2-protocol.js'
import { debugWarn } from '../../shared/debug.js'

const WINDOWS = process.platform === 'win32'
const DEFAULT_BINARIES = WINDOWS ? ['opencode.exe', 'opencode', 'opencode2.exe', 'opencode2'] : ['opencode', 'opencode2']
const DEFAULT_URLS = ['http://127.0.0.1:4096']
/** OpenCode 首次加载 Provider 目录可能需要数秒，不能用半秒的固定窗口判定启动失败。 */
const SERVER_START_TIMEOUT_MS = 10_000
const SERVER_START_POLL_INTERVAL_MS = 100
/** 仅当子进程在监听前退出（端口竞态）才换端口重试；避免配置错误时无限拉起进程。 */
const SERVER_START_MAX_ATTEMPTS = 3
/**
 * OpenCode 的自定义 Provider 可能不返回模型 variants，但 DSH 仍需展示模型的真实思考强度。
 * DeepSeek V4.1 Flash 的有效档位由上游模型目录定义为 low、high、max。
 */
const KNOWN_OPENCODE_EFFORTS: ReadonlyMap<string, readonly string[]> = new Map([
  ['deepseek-v4.1-flash', ['low', 'high', 'max']],
])

export interface OpenCodeDriverOptions {
  readonly binaries?: readonly string[]
  readonly serverUrls?: readonly string[]
  readonly spawnSync?: typeof spawnSync
  readonly spawn?: typeof spawn
  readonly fetch?: typeof fetch
  readonly serverArgs?: readonly string[]
  /** V2 原生后台服务登记文件；显式 serverUrls 默认不读取本机登记。 */
  readonly serviceFile?: string
}

/** OpenCode 的 server/SSE 适配器，向上只暴露 Codingns4DSH 标准流。 */
export class OpenCodeDriver implements CodingNsCliDriver {
  readonly descriptor = { id: 'opencode', name: 'OpenCode', protocol: 'http-sse', capabilities: ['models', 'skills', 'stream', 'resume', 'interrupt', 'tool-events', 'reasoning', 'usage', 'permission', 'questions'] as const } as const
  /**
   * V2 的事件流会在同一轮中连续产生多个工具调用和 assistant 消息。
   * Registry 可以在工具完成后挂起并续读同一个 SSE 迭代器，避免所有内容
   * 被压到一个 DSH step 的结算阶段。
   */
  readonly supportsToolStepSplitting = true
  private readonly binaries: readonly string[]
  private binaryDetection: CodingNsCliDetection | undefined
  private readonly serverUrls: readonly string[]
  private readonly runSpawnSync: typeof spawnSync
  private readonly runSpawn: typeof spawn
  private readonly serverArgs: readonly string[]
  private readonly serviceFile: string | undefined
  private readonly http: HttpSseClient
  private readonly v2: OpenCodeV2Protocol
  /** 以实际端点识别协议，不能用本机 CLI 版本猜测远端服务。 */
  private readonly serverProtocols = new Map<string, 1 | 2>()
  private readonly serverPasswords = new Map<string, string>()
  private cachedBinary: { command: string; version: string | null } | null = null
  private cachedServer: string | null = null
  private readonly managedServers = new Map<string, { url: string; child: CodingNsChildProcess }>()
  private readonly sessions = new Map<string, string>()
  /** Provider 会话的实际工作目录；目录变化时禁止复用旧会话。 */
  private readonly sessionCwds = new Map<string, string>()
  /** 已投影到 Provider 会话的权限规则签名；避免每轮重复追加同一条规则。 */
  private readonly sessionPermissions = new Map<string, string>()
  /** 交互请求属于启动该轮次的 OpenCode 目录实例，回传时必须复用同一目录。 */
  private readonly interactionTargets = new Map<string, { server: string; cwd: string | undefined }>()
  private readonly modelContextWindows = new Map<string, number>()

  constructor(options: OpenCodeDriverOptions = {}) {
    this.binaries = options.binaries ?? DEFAULT_BINARIES
    this.serverUrls = options.serverUrls ?? (process.env.OPENCODE_SERVER_URL ? [process.env.OPENCODE_SERVER_URL] : DEFAULT_URLS)
    this.runSpawnSync = options.spawnSync ?? spawnSync
    this.runSpawn = options.spawn ?? spawn
    this.serverArgs = options.serverArgs ?? ['serve']
    this.serviceFile = options.serviceFile ?? (options.serverUrls === undefined && !process.env.OPENCODE_SERVER_URL
      ? join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'opencode', 'service.json') : undefined)
    const fetchImpl = options.fetch ?? fetch
    this.http = new HttpSseClient({ fetch: async (url, init = {}) => {
      const password = this.serverPasswords.get(new URL(String(url)).origin)
        ?? process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD
      const headers = new Headers(init.headers)
      if (password) headers.set('authorization', `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`)
      return fetchImpl(url, { ...init, headers })
    } })
    this.v2 = new OpenCodeV2Protocol(this.http)
  }

  async detect(): Promise<{ installed: boolean; version: string | null; command: string | null }> {
    // 周期访问由注册表缓存，真正进入 detect 表示首次检测或用户主动刷新。
    this.cachedBinary = null
    const server = await this.findServer()
    this.cachedServer = server?.url ?? null
    const binary = await this.findBinary()
    if (server !== null) return { installed: true, version: server.version ?? binary?.version ?? null, command: server.url }
    if (binary !== null) return { installed: true, version: binary.version, command: binary.command }
    return this.binaryDetection ?? { installed: false, version: null, command: null }
  }

  async listModels(input: CodingNsCliModelListInput = {}): Promise<CodingNsCliModelCatalog> {
    // 会话目录既决定 V2 的 location，也决定托管服务的工作区归属：带目录查询
    // 必须复用该目录已有的托管服务，否则会为同一工作区重复启动服务。
    const server = await this.ensureServer(false, input.cwd)
    if (server === null) return emptyCatalog()
    const protocol = this.serverProtocols.get(server)
    // OpenCode V2 按 location[directory] 装载 Provider。设置页没有会话 ID 时，
    // 使用 Host 当前目录，避免无目录请求被服务端当成空项目而返回空模型表。
    const cwd = input.cwd?.trim() || (protocol === 2 ? process.cwd() : undefined)
    if (protocol === 2) return this.v2.listModels(server, cwd)
    const paths = ['/config/providers', '/provider', '/models']
    for (const path of paths) {
      try {
        const response = await this.http.json<unknown>(withOpenCodeDirectory(server, path, cwd))
        if (!response.data || response.status < 200 || response.status >= 300) continue
        rememberModelContextWindows(this.modelContextWindows, response.data)
        const catalog = parseModelCatalog(response.data)
        if (catalog.groups.length > 0) return catalog
      } catch { /* OpenCode 版本间接口不同，继续尝试其他路径。 */ }
    }
    return emptyCatalog()
  }

  /** 只读取 OpenCode 原生目录，保留额外路径、插件和 Provider 配置的发现语义。 */
  async listSkills(input: CodingNsCliSkillListInput): Promise<readonly CodingNsCliSkillDescriptor[]> {
    if (input.signal?.aborted) throw new Error('Skill 目录读取已取消')
    const cwd = input.cwd?.trim() || process.cwd()
    const server = await this.ensureServer(true, cwd)
    if (server !== null && this.serverProtocols.get(server) === 2) return this.v2.listSkills(server, input)
    if (server !== null) {
      try {
        const options = input.signal === undefined ? {} : { signal: input.signal }
        const response = await this.http.json<unknown>(withOpenCodeDirectory(server, '/skill', cwd), options)
        const native = parseOpenCodeSkillCatalog(response.status, response.data)
        if (native !== null) {
          // 原生 command 优先于同名 Skill；不能让用户选择 Skill 后执行另一个模板。
          const commands = await this.http.json<unknown>(withOpenCodeDirectory(server, '/command', cwd), options).catch(() => null)
          if (input.signal?.aborted) throw new Error('Skill 目录读取已取消')
          if (commands === null || commands.status < 200 || commands.status >= 300 || !Array.isArray(commands.data)) return native
          const conflicts = new Set(commands.data.flatMap((raw) => {
            const command = asRecord(raw)
            return typeof command?.name === 'string' && typeof command.source === 'string' && command.source !== 'skill' ? [command.name] : []
          }))
          return native.map((skill) => ({ ...skill, enabled: skill.enabled && !conflicts.has(skill.name) }))
        }
      } catch { /* 原生接口不可用时使用 CLI，不猜测其他版本的路由参数。 */ }
    }
    if (input.signal?.aborted) throw new Error('Skill 目录读取已取消')
    // V1 可用 debug skill 读取目录；V2 移除了该命令，改用同一托管 API 服务。
    const binary = await this.findBinary()
    if (binary === null) return []
    if (binary.version?.startsWith('2.')) {
      const server = await this.ensureServer(false, cwd)
      return server !== null && this.serverProtocols.get(server) === 2 ? this.v2.listSkills(server, input) : []
    }
    try {
      const result = await runAsyncCommand(this.runSpawnSync, binary.command, ['debug', 'skill'], {
        cwd, encoding: 'utf8', timeout: 5_000, maxBuffer: 8 * 1024 * 1024,
        windowsHide: true, shell: WINDOWS, env: commandEnvironment(binary.command),
      })
      if (result.status !== 0) return []
      return parseOpenCodeSkillCatalog(200, JSON.parse(String(result.stdout))) ?? []
    } catch { return [] }
  }

  /**
   * OpenCode 的 Provider 配置在进程外修改，不能依赖 CLI 版本判断目录是否变化。
   * 只对配置文件内容做摘要，不把 API key 等原文带入指纹。
   */
  catalogFingerprint(): string | undefined {
    const paths = [...openCodeConfigPaths(), ...(this.serviceFile === undefined ? [] : [this.serviceFile])]
    const parts: string[] = []
    for (const path of paths) {
      try {
        const value = readFileSync(path, 'utf8')
        parts.push(`${path}:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`)
      } catch { /* 配置文件不存在时继续检查其他候选路径。 */ }
    }
    if (parts.length === 0) return undefined
    return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
  }

  async probeSession(input: CodingNsCliSessionProbeInput): Promise<CodingNsCliSessionProbeResult> {
    const providerSessionId = input.providerSessionId?.trim()
    if (!providerSessionId) return { state: 'unknown', reason: '缺少 Provider 会话标识' }
    const server = await this.ensureServer(true, input.cwd)
    if (server === null) return { state: 'unreachable', reason: 'OpenCode server 当前不可达' }
    if (this.serverProtocols.get(server) === 2) return this.v2.probeSession(server, input)
    const rawStoreRef = `${server}/session/${encodeURIComponent(providerSessionId)}`
    try {
      const response = await this.http.json<unknown>(rawStoreRef, input.signal === undefined ? {} : { signal: input.signal })
      if (response.status === 404) return { state: 'missing', reason: 'OpenCode server 确认该会话不存在' }
      if (response.status >= 200 && response.status < 300) {
        const record = asRecord(response.data)
        const id = typeof record?.id === 'string' ? record.id : typeof record?.sessionID === 'string' ? record.sessionID : null
        const directory = readProviderDirectory(record)
        if (input.cwd !== undefined && directory !== undefined && directory !== input.cwd.trim()) {
          return { state: 'corrupt', reason: 'OpenCode 会话工作目录与当前 DSH 会话不一致', rawStoreRef }
        }
        return id === null || id === providerSessionId
          ? { state: 'available', reason: 'OpenCode 原始会话可用', rawStoreRef }
          : { state: 'corrupt', reason: 'OpenCode 会话响应与绑定标识不一致', rawStoreRef }
      }
      if (response.status === 401 || response.status === 403 || response.status === 408 || response.status === 429 || response.status >= 500) {
        return { state: 'unreachable', reason: `OpenCode server 暂时无法验证会话（HTTP ${response.status}）` }
      }
      return { state: 'unknown', reason: `OpenCode server 无法确认会话状态（HTTP ${response.status}）` }
    } catch {
      return { state: 'unreachable', reason: 'OpenCode server 会话探测请求失败' }
    }
  }

  async *executeTurn(input: CodingNsCliTurnInput): AsyncIterable<CodingNsAgentEvent> {
    const server = await this.ensureServer(false, input.cwd, input.runtimeEnv)
    if (server === null) throw new Error('OpenCode server 未运行，请先启动 `opencode serve`')
    if (this.serverProtocols.get(server) === 2) { yield* this.v2.executeTurn(server, input); return }
    const modelId = await this.resolveModelId(server, input.modelId)
    const effectiveInput = modelId === input.modelId ? input : { ...input, ...(modelId === undefined ? {} : { modelId }) }
    let sessionId = input.providerSessionId ?? this.sessions.get(input.sessionId)
    if (sessionId !== undefined && !(await this.providerSessionMatchesDirectory(server, sessionId, input.cwd, input.signal))) {
      sessionId = undefined
    }
    if (sessionId !== undefined) this.sessions.set(input.sessionId, sessionId)
    const createdSession = sessionId === undefined
    if (sessionId === undefined) {
      sessionId = await this.createSession(server, input)
      this.sessions.set(input.sessionId, sessionId)
    }
    // 复用旧会话时同样要投影：会话是在策略变化前创建的，不补写就会继续触发无意义审批。
    await this.applySessionPermissionProjection(server, sessionId, input)
    const contextWindow = await this.resolveModelContextWindow(server, modelId)
    if (input.cwd?.trim()) this.sessionCwds.set(sessionId, input.cwd.trim())
    const interactionTarget = { server, cwd: input.cwd }
    this.interactionTargets.set(input.sessionId, interactionTarget)

    const streamController = new AbortController()
    let aborted = false
    const abort = (): void => {
      aborted = true
      streamController.abort()
      void this.abortSession(server, sessionId!)
      if (input.cwd !== undefined) this.stopManagedServer(input.cwd)
    }
    input.signal?.addEventListener('abort', abort, { once: true })
    const eventStream = this.http.sse(withOpenCodeDirectory(server, '/event', input.cwd), { signal: streamController.signal })
    const eventIterator = eventStream[Symbol.asyncIterator]()
    // 先调用 next() 让 SSE 请求真正建立，再发送 prompt，避免首个事件竞态丢失。
    let pendingEvent = eventIterator.next()
    let sendError: unknown = null
    const send = this.sendPrompt(server, sessionId, effectiveInput).catch((error: unknown) => {
      sendError = error
      // message 请求失败时，OpenCode 的全局 SSE 通常不会自行结束；主动中止，
      // 否则调用方会一直等不到错误，只看到没有任何输出。
      streamController.abort()
      return null
    })
    let emitted = false
    let finished = false
    const cumulative = new Map<string, number>()
    const partTypes = new Map<string, string>()
    const assistantMessageIds = new Set<string>()
    const knownMessageIds = new Set<string>()
    const pendingMessageParts = new Map<string, Record<string, unknown>[]>()
    try {
      if (createdSession || input.providerSessionId !== undefined) yield { type: 'session-binding', providerSessionId: sessionId }
      // sendPrompt 的返回体可能包含完整消息；SSE 仍然是首选，返回体作为兜底。
      try {
        while (true) {
          const result = await pendingEvent
          if (result.done) break
          pendingEvent = eventIterator.next()
          const parsed = parseEvent(result.value)
          if (parsed === null) continue
          const eventSession = eventSessionId(parsed)
          // /event 是全局 SSE；没有会话字段的旧版事件仍允许通过，
          // 但明确属于其他会话的事件绝不能结束或污染当前轮次。
          if (eventSession !== undefined && eventSession !== sessionId) continue
          const messageRole = readMessageRole(parsed)
          if (messageRole !== null) {
            knownMessageIds.add(messageRole.id)
            if (messageRole.role === 'assistant') {
              assistantMessageIds.add(messageRole.id)
              const pending = pendingMessageParts.get(messageRole.id) ?? []
              pendingMessageParts.delete(messageRole.id)
              for (const pendingPart of pending) {
                const chunk = eventToChunk(pendingPart, cumulative, assistantMessageIds, partTypes, contextWindow)
                if (chunk !== null) { emitted = true; yield chunk }
              }
            } else {
              pendingMessageParts.delete(messageRole.id)
            }
            // message.updated 同时承载 assistant 的最终 tokens。角色识别后
            // 不能直接跳过，否则 OpenCode 的 token/context 统计会被吞掉。
            if (messageRole.role === 'assistant') {
              const chunk = eventToChunk(parsed, cumulative, assistantMessageIds, partTypes, contextWindow)
              if (chunk !== null) { emitted = true; yield chunk }
            }
            continue
          }
          const messageId = eventMessageId(parsed)
          if (messageId !== undefined && !knownMessageIds.has(messageId)) {
            // OpenCode 的 message.part.updated 经常早于 message.updated 到达。
            // 工具调用是当前轮次最重要的实时事件，不能像正文一样等到
            // assistant 消息结算后才投影，否则原生工具节点会被追加到正文底部。
            // 但如果同一消息已经有待确认的正文，必须保持原始事件顺序，不能让
            // 后到的工具越过前面的正文；等 message.updated 确认 assistant 后再按
            // 入站顺序冲刷这组 part。用户消息没有 tool 字段，因此仍然暂存并等待
            // role 校验。
            if (isOpenCodeToolEvent(parsed)) {
              const pending = pendingMessageParts.get(messageId)
              if (pending !== undefined && pending.length > 0) {
                pending.push(parsed)
                continue
              }
              const chunk = eventToChunk(parsed, cumulative, undefined, partTypes, contextWindow)
              if (chunk !== null) {
                emitted = true
                yield chunk
              }
              continue
            }
            const pending = pendingMessageParts.get(messageId) ?? []
            pending.push(parsed)
            pendingMessageParts.set(messageId, pending)
            continue
          }
          if (messageId !== undefined && !assistantMessageIds.has(messageId)) continue
          const chunk = eventToChunk(parsed, cumulative, assistantMessageIds, partTypes, contextWindow)
          if (chunk !== null) {
            emitted = true
            yield chunk
          }
          if (isFinishedEvent(parsed, emitted)) { finished = true; break }
        }
      } catch (error) {
        if (sendError !== null && !aborted) throw sendError
        if (!aborted) throw error
      }
      // 全局 SSE 可能先出现 idle，command 请求还在展开模板；必须等发送结果，
      // 否则原生 Skill 错误会被提前发出的 finish 吞掉。
      if (!aborted) {
        const response = await send
        if (sendError !== null) throw sendError
        if (!finished) {
          for (const chunk of responseChunks(response, cumulative, partTypes, contextWindow)) { emitted = true; yield chunk }
        }
      }
      if (aborted || input.signal?.aborted) yield { type: 'finish', reason: 'cancel' }
      else if (finished || emitted) yield { type: 'finish', reason: 'stop' }
      else throw new Error('OpenCode 未返回可识别的事件')
    } finally {
      if (this.interactionTargets.get(input.sessionId) === interactionTarget) this.interactionTargets.delete(input.sessionId)
      input.signal?.removeEventListener('abort', abort)
      streamController.abort()
      if (!finished && !aborted) void this.abortSession(server, sessionId)
    }
  }

  async interrupt(sessionId: string): Promise<void> {
    if (this.v2.hasTurn(sessionId)) {
      await this.v2.interrupt(sessionId)
      return
    }
    const target = this.interactionTargets.get(sessionId)
    const providerSessionId = this.sessions.get(sessionId)
    if (target !== undefined && providerSessionId !== undefined) {
      if (this.serverProtocols.get(target.server) === 2) {
        await this.v2.interrupt(sessionId)
        return
      }
      await this.abortSession(target.server, providerSessionId)
      return
    }
    await this.v2.interrupt(sessionId)
  }

  async respondPermission(sessionId: string, response: CodingNsAgentPermissionResponse): Promise<void> {
    if (this.v2.hasTurn(sessionId)) return this.v2.respondPermission(sessionId, response)
    const target = this.interactionTargets.get(sessionId)
    if (target === undefined) throw new Error('OpenCode 权限请求已结束')
    const requestId = encodeURIComponent(response.requestId)
    await this.replyInteraction(
      target,
      this.sessions.get(sessionId),
      `/permission/${requestId}/reply`,
      (providerSessionId) => `/api/session/${encodeURIComponent(providerSessionId)}/permission/${requestId}/reply`,
      { reply: response.approved ? 'once' : 'reject' },
      'OpenCode 权限回复失败',
    )
  }

  async respondQuestion(sessionId: string, response: CodingNsAgentQuestionResponse): Promise<void> {
    if (this.v2.hasTurn(sessionId)) return this.v2.respondQuestion(sessionId, response)
    const target = this.interactionTargets.get(sessionId)
    if (target === undefined) throw new Error('OpenCode 问题请求已结束')
    const requestId = encodeURIComponent(response.requestId)
    await this.replyInteraction(
      target,
      this.sessions.get(sessionId),
      `/question/${requestId}/reply`,
      (providerSessionId) => `/api/session/${encodeURIComponent(providerSessionId)}/question/${requestId}/reply`,
      { answers: questionAnswersList(response) },
      'OpenCode 问题回复失败',
    )
  }

  /**
   * 交互回传的幂等收敛。
   *
   * 旧版路由（`/permission/:id/reply`、`/question/:id/reply`）只查 V1 交互注册表，
   * 已结算或属于 V2 注册表的 requestID 一律返回 404 PermissionNotFoundError /
   * QuestionNotFoundError。重复回传是正常竞态（服务端可能已经自行结算，或事件流
   * 把已结算事件当成新请求重放），因此：先按同一 requestID 尝试 V2 路由补发一次，
   * 再按幂等成功收敛，绝不能把「请求已结束」升级为致命回合错误。
   */
  private async replyInteraction(
    target: { server: string; cwd: string | undefined },
    providerSessionId: string | undefined,
    legacyPath: string,
    fallbackPath: (providerSessionId: string) => string,
    body: Record<string, unknown>,
    failureLabel: string,
  ): Promise<void> {
    const options: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }
    const legacy = await this.http.json(withOpenCodeDirectory(target.server, legacyPath, target.cwd), options)
    if (isHttpSuccess(legacy.status)) return
    if (!isInteractionNotFound(legacy.data, legacy.text)) throw new Error(`${failureLabel}（HTTP ${legacy.status}）`)
    if (providerSessionId === undefined) return
    try {
      const fallback = await this.http.json(withOpenCodeDirectory(target.server, fallbackPath(providerSessionId), target.cwd), options)
      if (isHttpSuccess(fallback.status)) return
      debugWarn('codingns4dsh: OpenCode 交互回传按已结算收敛', {
        path: legacyPath,
        status: fallback.status,
        detail: openCodeErrorDetail(fallback.data),
      })
    } catch { /* 旧版本没有 V2 交互路由：同样按已结算收敛。 */ }
  }

  dispose(): void {
    this.v2.dispose()
    this.sessions.clear()
    this.sessionCwds.clear()
    this.sessionPermissions.clear()
    this.interactionTargets.clear()
    this.modelContextWindows.clear()
    for (const managed of this.managedServers.values()) terminateChildProcess(managed.child)
    this.managedServers.clear()
    this.cachedBinary = null
    this.cachedServer = null
    this.serverProtocols.clear()
    this.serverPasswords.clear()
  }

  private async sendPrompt(server: string, sessionId: string, input: CodingNsCliTurnInput): Promise<unknown> {
    const attachments = await buildOpenCodeAttachmentParts(input.attachments ?? [])
    // `/name` 必须进入 command API 才会展开 Skill 模板、参数和基准目录。
    // 先用原生目录确认名称，普通路径/未知命令继续沿用 message API。
    const mention = input.prompt.match(/^\s*[/$]([A-Za-z0-9][A-Za-z0-9._:-]*)(?:\s+([\s\S]*))?$/u)
    if (mention !== null) {
      const catalog = await this.listSkills({ sessionId: input.sessionId, ...(input.cwd === undefined ? {} : { cwd: input.cwd }), ...(input.signal === undefined ? {} : { signal: input.signal }) })
      if (catalog.some((skill) => skill.name === mention[1] && skill.enabled)) {
        const body = {
          command: mention[1], arguments: mention[2] ?? '',
          ...(attachments.length === 0 ? {} : { parts: attachments }),
          ...(!isProviderDefaultModel(input.modelId) ? { model: input.modelId } : {}),
          ...(input.effortId ? { variant: input.effortId } : {}),
        }
        const response = await this.http.json<unknown>(withOpenCodeDirectory(server, `/session/${encodeURIComponent(sessionId)}/command`, input.cwd), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (response.status < 200 || response.status >= 300) throw new Error(`OpenCode Skill 命令执行失败（HTTP ${response.status}）：${openCodeErrorDetail(response.data)}`)
        return response.data
      }
    }
    const parts: Record<string, unknown>[] = []
    if (input.prompt.trim() !== '' || attachments.length === 0) parts.push({ type: 'text', text: input.prompt })
    parts.push(...attachments)
    const body: Record<string, unknown> = { parts }
    const model = parseOpenCodeModel(input.modelId)
    if (model !== null) body.model = model
    if (input.effortId) body.variant = input.effortId
    const response = await this.http.json<unknown>(withOpenCodeDirectory(server, `/session/${encodeURIComponent(sessionId)}/message`, input.cwd), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (response.status < 200 || response.status >= 300) throw new Error(`OpenCode message 请求失败（HTTP ${response.status}）：${openCodeErrorDetail(response.data)}`)
    return response.data
  }

  private async createSession(server: string, input: CodingNsCliTurnInput): Promise<string> {
    const body = { title: input.sessionId, ...(input.cwd === undefined ? {} : { directory: input.cwd }) }
    const response = await this.http.json<unknown>(withOpenCodeDirectory(server, '/session', input.cwd), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    const record = asRecord(response.data)
    const id = typeof record?.id === 'string' ? record.id : typeof record?.sessionID === 'string' ? record.sessionID : null
    if (response.status < 200 || response.status >= 300 || id === null) throw new Error(`OpenCode 创建会话失败（HTTP ${response.status}）：${openCodeErrorDetail(response.data)}`)
    return id
  }

  /**
   * 把 DSH 的沙箱与审批策略投影到 OpenCode 1.x 会话权限。
   *
   * OpenCode 默认对工作目录之外的路径触发 external_directory 询问。DSH 的
   * danger-full-access + never 已经表示允许无提示执行，必须在 Provider 会话层
   * 放行这条边界；否则每次读取设备目录都会绕回 DSH 审批并被 never 自动拒绝，
   * 既做不了事，又制造出会被结算的权限事件。判定条件与 V2 路径的
   * openCodePermissions 保持一致；策略变化时用 ask 规则把它还原回去。
   */
  private async applySessionPermissionProjection(server: string, sessionId: string, input: CodingNsCliTurnInput): Promise<void> {
    if (input.permission === undefined) return
    const allow = input.permission.sandboxMode === 'danger-full-access' && input.permission.approvalPolicy === 'never'
    const action = allow ? 'allow' : 'ask'
    const signature = `${server}|${action}`
    if (this.sessionPermissions.get(sessionId) === signature) return
    try {
      const response = await this.http.json<unknown>(withOpenCodeDirectory(server, `/session/${encodeURIComponent(sessionId)}`, input.cwd), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ permission: [{ permission: 'external_directory', pattern: '*', action }] }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      if (isHttpSuccess(response.status)) this.sessionPermissions.set(sessionId, signature)
    } catch { /* 旧版本没有会话权限接口时保持原生审批行为。 */ }
  }

  private async providerSessionMatchesDirectory(
    server: string,
    sessionId: string,
    cwd: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    if (cwd === undefined || cwd.trim() === '') return true
    const normalizedCwd = cwd.trim()
    const knownCwd = this.sessionCwds.get(sessionId)
    if (knownCwd !== undefined) return knownCwd === normalizedCwd
    try {
      const response = await this.http.json<unknown>(`${server}/session/${encodeURIComponent(sessionId)}`, signal === undefined ? {} : { signal })
      if (response.status === 404) return false
      if (response.status < 200 || response.status >= 300) return true
      const directory = readProviderDirectory(asRecord(response.data))
      if (directory === undefined) return true
      return directory === normalizedCwd
    } catch {
      // 目录校验失败时保留旧兼容行为，避免临时网络故障导致会话被无故重建。
      return true
    }
  }

  private async abortSession(server: string, sessionId: string): Promise<void> {
    try { await this.http.json(`${server}/session/${encodeURIComponent(sessionId)}/abort`, { method: 'POST' }) } catch { /* 取消请求尽力而为 */ }
  }

  private async resolveModelContextWindow(server: string, modelId: string | undefined): Promise<number | undefined> {
    if (modelId === undefined) return undefined
    const known = this.modelContextWindows.get(modelId)
    if (known !== undefined) return known
    try {
      const response = await this.http.json<unknown>(`${server}/config/providers`)
      if (response.status < 200 || response.status >= 300) return undefined
      rememberModelContextWindows(this.modelContextWindows, response.data)
      return this.modelContextWindows.get(modelId)
    } catch {
      return undefined
    }
  }

  /**
   * 页面或 Host 可能暂存旧的 Provider 模型 ID。OpenCode 对失效 ID 有时只发
   * `stop`/usage 空事件，必须在发消息前把它和实时目录对齐；同一 Provider 只有
   * 一个模型时可安全迁移，否则保留原值让服务端返回明确错误。
   */
  private async resolveModelId(server: string, modelId: string | undefined): Promise<string | undefined> {
    const parsed = parseOpenCodeModel(modelId)
    if (parsed === null) return modelId
    try {
      const response = await this.http.json<unknown>(`${server}/config/providers`)
      if (response.status < 200 || response.status >= 300) return modelId
      const catalog = parseModelCatalog(response.data)
      const group = catalog.groups.find((item) => item.id === parsed.providerID)
      if (group === undefined || group.models.some((item) => item.id === modelId)) return modelId
      if (group.models.length === 1) return group.models[0]!.id
      const available = group.models.map((item) => item.id).join('、')
      throw new Error(`OpenCode 模型不可用：${modelId}；Provider ${parsed.providerID} 当前可用模型：${available}`)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('OpenCode 模型不可用：')) throw error
      return modelId
    }
  }

  private async ensureServer(
    probeOnly: boolean,
    cwd: string | undefined,
    runtimeEnv?: Readonly<Record<string, string>>,
  ): Promise<string | null> {
    const workspace = cwd ?? process.cwd()
    const managed = this.managedServers.get(workspace)
    if (managed !== undefined) return managed.url
    if (this.cachedServer !== null) return this.cachedServer
    const server = await this.findServer()
    if (server !== null) { this.cachedServer = server.url; return server.url }
    if (!probeOnly) return this.startServer(workspace, runtimeEnv)
    return null
  }

  private async startServer(cwd: string, runtimeEnv?: Readonly<Record<string, string>>): Promise<string | null> {
    const command = this.cachedBinary?.command ?? (await this.findBinary())?.command
    if (command === null || command === undefined) return null
    // 端口不能按固定 4096 递增分配：它会被其他 DSH Profile（Desktop、Web）
    // 或用户自己启动的 opencode 服务占用，导致子进程绑定失败立即退出。
    // 每次尝试都取一个操作系统分配的空闲端口；若子进程在监听前退出（端口
    // 抢占等待极小概率竞态），换一个端口再试。
    const deadline = Date.now() + SERVER_START_TIMEOUT_MS
    for (let attempt = 0; attempt < SERVER_START_MAX_ATTEMPTS; attempt += 1) {
      if (Date.now() >= deadline) break
      const port = await findAvailablePort()
      const url = `http://127.0.0.1:${port}`
      // V2 默认生成随机服务密码；托管时明确传入只属于该进程的密码，供 HTTP/SSE 共用。
      const password = randomBytes(32).toString('base64url')
      this.serverPasswords.set(url, password)
      let child: CodingNsChildProcess
      try {
        child = this.runSpawn(command, [...this.serverArgs, '--port', String(port)], {
          cwd,
          env: { ...commandEnvironment(command), ...(runtimeEnv ?? {}), OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          shell: WINDOWS,
        }) as CodingNsChildProcess
      } catch { this.serverPasswords.delete(url); return null }
      child.stdout.on('data', () => undefined)
      child.stderr.on('data', () => undefined)
      this.managedServers.set(cwd, { url, child })
      const ready = await this.waitForManagedServer(url, child, deadline)
      if (ready) return url
      const childExitCode = (child as unknown as { readonly exitCode?: number | null }).exitCode
      this.stopManagedServer(cwd)
      // 已经退出说明这次绑定失败，可以安全地换个端口重试；仍在运行却始终
      // 未就绪时（首次加载配置超时）继续重试没有意义。
      if (childExitCode === null || childExitCode === undefined) break
    }
    return null
  }

  /** 等待托管服务通过健康探测；子进程提前退出或超出启动窗口都视为失败。 */
  private async waitForManagedServer(url: string, child: CodingNsChildProcess, deadline: number): Promise<boolean> {
    while (Date.now() < deadline) {
      try {
        const server = await this.probeServer(url)
        if (server !== null) return true
      } catch { /* 服务尚未监听 */ }
      // 子进程已经退出时无需把整个启动超时耗尽；正常运行的 OpenCode
      // 进程在首次加载配置和 Provider 时允许有完整的启动窗口。
      const childExitCode = (child as unknown as { readonly exitCode?: number | null }).exitCode
      if (childExitCode !== null && childExitCode !== undefined) return false
      await new Promise<void>((resolve) => setTimeout(resolve, SERVER_START_POLL_INTERVAL_MS))
    }
    return false
  }

  private stopManagedServer(cwd: string): void {
    const managed = this.managedServers.get(cwd)
    if (managed === undefined) return
    this.managedServers.delete(cwd)
    this.serverPasswords.delete(managed.url)
    this.serverProtocols.delete(managed.url)
    terminateChildProcess(managed.child)
  }

  private async findServer(): Promise<{ url: string; version: string | null } | null> {
    const registered = await this.findRegisteredServer()
    if (registered !== null) return registered
    for (const raw of this.serverUrls) {
      const url = raw.replace(/\/$/u, '')
      const server = await this.probeServer(url)
      if (server !== null) return server
    }
    return null
  }

  /** 复用 V2 CLI 的本地后台服务和认证；只读取登记，不重启或改写用户服务。 */
  private async findRegisteredServer(): Promise<{ url: string; version: string | null } | null> {
    if (this.serviceFile === undefined) return null
    let registration: Record<string, any> | null
    try { registration = asRecord(JSON.parse(readFileSync(this.serviceFile, 'utf8'))) } catch { return null }
    if (typeof registration?.url !== 'string' || typeof registration.pid !== 'number') return null
    let url: URL
    try { url = new URL(registration.url) } catch { return null }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null
    const server = url.origin
    const previousPassword = this.serverPasswords.get(server)
    if (typeof registration.password === 'string') this.serverPasswords.set(server, registration.password)
    const found = await this.probeServer(server, registration.pid)
    if (found !== null) return found
    if (previousPassword === undefined) this.serverPasswords.delete(server)
    else this.serverPasswords.set(server, previousPassword)
    return null
  }

  private async probeServer(url: string, expectedPid?: number): Promise<{ url: string; version: string | null } | null> {
    for (const path of ['/api/info', '/global/health', '/health']) {
      if (expectedPid !== undefined && path !== '/api/info') continue
      try {
        const response = await this.http.json<unknown>(`${url}${path}`, { signal: AbortSignal.timeout(2_000) })
        if (response.status < 200 || response.status >= 300) continue
        const record = asRecord(response.data)
        // V2 的 Web 路由可能给未知路径返回 200 HTML，不能把它误识别为 V1。
        if (record === null || (path === '/api/info' && typeof record.version !== 'string')) continue
        if (expectedPid !== undefined && record.pid !== expectedPid) continue
        this.serverProtocols.set(url, path === '/api/info' ? 2 : 1)
        return { url, version: typeof record.version === 'string' ? record.version : null }
      } catch { /* 服务未监听或端口不可达。 */ }
    }
    return null
  }

  private async findBinary(): Promise<{ command: string; version: string | null } | null> {
    if (this.cachedBinary !== null) return this.cachedBinary
    this.binaryDetection = await detectBinary({ adapterId: this.descriptor.id, binaries: this.binaries, spawnSync: this.runSpawnSync, allowUnknownVersion: true,
      parseVersion: (output) => output.match(/\d+\.\d+\.\d+/u)?.[0] ?? null })
    this.cachedBinary = this.binaryDetection.installed && this.binaryDetection.command !== null
      ? { command: this.binaryDetection.command, version: this.binaryDetection.version } : null
    return this.cachedBinary
  }
}

function parseOpenCodeModel(modelId: string | undefined): { providerID: string; modelID: string } | null {
  if (isProviderDefaultModel(modelId)) return null
  const separator = modelId!.indexOf('/')
  if (separator <= 0 || separator === modelId!.length - 1) return null
  return { providerID: modelId!.slice(0, separator), modelID: modelId!.slice(separator + 1) }
}

/** OpenCode `/skill` 在不同版本返回数组或 `{ skills: [...] }`，统一成公开摘要。 */
function parseOpenCodeSkillCatalog(status: number, value: unknown): readonly CodingNsCliSkillDescriptor[] | null {
  if (status < 200 || status >= 300) return null
  const root = asRecord(value)
  const rawSkills = Array.isArray(value) ? value : Array.isArray(root?.skills) ? root.skills : null
  if (rawSkills === null) return null
  return rawSkills.flatMap((raw): CodingNsCliSkillDescriptor[] => {
    const skill = asRecord(raw)
    if (skill === null || typeof skill.name !== 'string' || skill.name.trim() === '') return []
    const name = skill.name.trim()
    const description = typeof skill.description === 'string' ? skill.description.trim() : ''
    if (description === '') return []
    const enabled = skill.enabled !== false && skill.userInvocable !== false && skill.user_invocable !== false
    return [{
      id: name,
      name,
      description,
      enabled,
      ...(typeof skill.displayName === 'string' && skill.displayName.trim() !== '' ? { displayName: skill.displayName.trim() } : {}),
    }]
  })
}

function openCodeConfigPaths(): readonly string[] {
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  const dataHome = process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share')
  const configured = process.env.OPENCODE_CONFIG?.trim()
  const directory = process.env.OPENCODE_CONFIG_DIR?.trim() || join(configHome, 'opencode')
  return [...new Set([
    ...(configured ? [configured] : []),
    join(directory, 'opencode.json'),
    join(directory, 'opencode.jsonc'),
    join(configHome, 'opencode', 'opencode.json'),
    join(configHome, 'opencode', 'opencode.jsonc'),
    ...(process.platform === 'darwin' ? [join(homedir(), 'Library', 'Application Support', 'opencode', 'opencode.json')] : []),
    join(dataHome, 'opencode', 'auth.json'),
  ])]
}

/** 从 OpenCode provider 配置缓存每个模型的上下文窗口。 */
function rememberModelContextWindows(target: Map<string, number>, value: unknown): void {
  const root = asRecord(value)
  const rawProviders = root?.providers
  const providers: Array<[string, Record<string, any>]> = []
  if (Array.isArray(rawProviders)) {
    for (const raw of rawProviders) {
      const provider = asRecord(raw)
      if (provider !== null && typeof provider.id === 'string') providers.push([provider.id, provider])
    }
  } else {
    const providerMap = asRecord(rawProviders) ?? root
    if (providerMap !== null) {
      for (const [id, raw] of Object.entries(providerMap)) {
        const provider = asRecord(raw)
        if (provider !== null) providers.push([id, provider])
      }
    }
  }
  for (const [providerId, provider] of providers) {
    const models = asRecord(provider.models)
    if (models === null) continue
    for (const [modelId, rawModel] of Object.entries(models)) {
      const model = asRecord(rawModel)
      const limit = asRecord(model?.limit)
      const context = knownOpenCodeContextWindow(`${providerId}/${modelId}`)
        ?? limit?.context ?? model?.contextWindow ?? model?.context_window
      if (typeof context !== 'number' || !Number.isFinite(context) || context <= 0) continue
      target.set(`${providerId}/${modelId}`, context)
      target.set(modelId, context)
    }
  }
}

function readProviderDirectory(record: Record<string, any> | null): string | undefined {
  const value = record?.directory ?? record?.cwd
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function isReasoningField(value: string | undefined): boolean {
  if (value === undefined) return false
  const normalized = value.trim().toLowerCase()
  return normalized === 'reasoning'
    || normalized === 'thinking'
    || normalized === 'reasoning_content'
    || normalized === 'reasoning_details'
}

/**
 * 取一个操作系统分配的空闲端口。只做监听探测后立即释放，存在极小的被抢占
 * 窗口；调用方在子进程未监听就退出时会换端口重试。
 */
async function findAvailablePort(): Promise<number> {
  const probe = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(0, '127.0.0.1', () => resolve())
    })
    const address = probe.address()
    return typeof address === 'object' && address !== null ? address.port : 0
  } finally {
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  }
}

function withOpenCodeDirectory(server: string, pathname: string, cwd: string | undefined): string {
  const url = new URL(pathname, `${server.replace(/\/$/u, '')}/`)
  if (cwd?.trim()) url.searchParams.set('directory', cwd.trim())
  return url.toString()
}

function parseEvent(event: SseEvent): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(event.data)
    const record = asRecord(value)
    if (record === null) return null
    return event.event === null || typeof record.type === 'string' ? record : { ...record, type: event.event }
  } catch { return null }
}

function eventToChunk(
  event: Record<string, unknown>,
  cumulative: Map<string, number>,
  assistantMessageIds?: ReadonlySet<string>,
  partTypes?: Map<string, string>,
  contextWindow?: number,
): CodingNsAgentEvent | null {
  const type = typeof event.type === 'string' ? event.type : ''
  const properties = asRecord(event.properties)
  const part = asRecord(event.part) ?? asRecord(properties?.part) ?? properties ?? event
  const messageId = firstToolText(part.messageID, part.messageId, properties?.messageID, properties?.messageId)
  if (messageId !== undefined && assistantMessageIds !== undefined && !assistantMessageIds.has(messageId)) return null
  if (isQuestionEvent(type) && !isSettledInteractionEvent(type)) {
    const requestId = firstToolText(part.id, part.requestID, part.requestId, properties?.id)
    const questions = readAgentQuestions(part.questions ?? properties?.questions ?? part)
    const tool = asRecord(part.tool) ?? asRecord(properties?.tool)
    const callId = firstToolText(
      part.callID,
      part.callId,
      part.toolCallId,
      tool?.callID,
      tool?.callId,
      tool?.toolCallId,
      properties?.callID,
      properties?.callId,
    )
    if (requestId !== undefined && questions.length > 0) return {
      type: 'question-request',
      requestId,
      questions,
      ...(callId === undefined ? {} : { callId }),
    }
  }
  // 旧版事件流把 V2 注册表的权限也推给客户端，字段名随版本在 permission/patterns
  // 与 action/resources 之间变化；只有 ask 才是新请求，结算事件必须显式忽略。
  if (type.toLowerCase().includes('permission') && !isSettledInteractionEvent(type) && part.type !== 'reply') {
    const requestId = firstToolText(part.id, part.requestID, part.requestId, properties?.id)
    if (requestId !== undefined) {
      const kind = firstToolText(part.permission, part.kind, part.action, part.type) ?? 'unknown'
      const detail = serializeToolValue(part.patterns ?? part.resources ?? part.metadata ?? part.detail)
      return {
        type: 'permission-request',
        requestId,
        kind,
        toolName: firstToolText(part.tool, part.toolName, part.action) ?? kind,
        ...(detail === undefined ? {} : { detail }),
      }
    }
  }
  const partId = firstToolText(part.id, part.partID, properties?.partID, properties?.partId)
  const rawPartType = typeof part.type === 'string' ? part.type : ''
  if (partId !== undefined && rawPartType !== '') partTypes?.set(partId, rawPartType.trim().toLowerCase())
  const partType = rawPartType.trim().toLowerCase() || (partId === undefined ? '' : partTypes?.get(partId) ?? '')
  const key = partId ?? `${type}:${partType}`
  // OpenCode 1.18 的 delta 把 field 放在 properties 顶层；兼容旧版的顶层 field。
  // field 是最具体的通道声明，必须优先于 part.type，避免 reasoning 被投影成正文。
  const field = firstToolText(part.field, properties?.field, event.field)
  const reasoning = isReasoningField(field) || partType === 'reasoning'
  const text = typeof part.text === 'string' ? part.text : typeof part.content === 'string' ? part.content : typeof part.delta === 'string' ? part.delta : null
  if (text !== null && (partType === 'text' || partType === 'reasoning' || type.includes('part'))) {
    const eventDelta = typeof properties?.delta === 'string'
      ? properties.delta
      : typeof event.delta === 'string' ? event.delta : undefined
    if (eventDelta !== undefined) {
      if (!eventDelta) return null
      cumulative.set(key, (cumulative.get(key) ?? 0) + eventDelta.length)
      return reasoning
        ? { type: 'reasoning-delta', text: eventDelta, ...(messageId === undefined ? {} : { messageId }) }
        : { type: 'text-delta', text: eventDelta, ...(messageId === undefined ? {} : { messageId }) }
    }
    const previous = cumulative.get(key) ?? 0
    const snapshotDelta = text.slice(previous)
    cumulative.set(key, text.length)
    if (!snapshotDelta) return null
    return reasoning
      ? { type: 'reasoning-delta', text: snapshotDelta, ...(messageId === undefined ? {} : { messageId }) }
      : { type: 'text-delta', text: snapshotDelta, ...(messageId === undefined ? {} : { messageId }) }
  }
  const toolName = firstToolText(part.tool, part.name)
  if (partType === 'tool' && toolName !== undefined) {
    const state = parseToolRecord(part.state) ?? part
    const callId = firstToolText(part.callID, part.callId, part.toolCallId, part.id)
    const input = serializeToolValue(readOpenCodeToolInput(event, properties, part, state))
    const output = serializeToolValue(state.output ?? state.result)
    const error = serializeToolValue(state.error)
    const fallback = error !== undefined
      ? 'failed'
      : output !== undefined
        ? 'completed'
        : 'running'
    const agentId = firstToolText(state.agentId, state.agent_id, part.agentId, part.agent_id)
    const detail = serializeToolValue(state.detail ?? part.detail)
    return {
      type: 'tool-event',
      toolName,
      status: normalizeToolStatus(state.status, fallback),
      ...(callId ? { callId } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(output !== undefined ? { outputMode: 'snapshot' as const } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(agentId ? { agentId } : {}),
      ...(detail !== undefined ? { detail } : {}),
    }
  }
  const usage = asRecord(event.usage) ?? asRecord(part.usage) ?? readOpenCodeTokenUsage(properties, contextWindow)
  if (usage !== null) return usageChunk(contextWindow === undefined ? usage : { ...usage, context_window: contextWindow })
  return null
}

/** OpenCode 将最终用量放在 message.updated.properties.info.tokens。 */
function readOpenCodeTokenUsage(properties: Record<string, unknown> | null, contextWindow?: number): Record<string, unknown> | null {
  const info = asRecord(properties?.info)
  const tokens = asRecord(info?.tokens)
  if (tokens === null) return null
  const cache = asRecord(tokens.cache)
  const model = asRecord(info?.model)
  const modelLimit = asRecord(model?.limit)
  const input = tokens.input ?? tokens.input_tokens
  const cacheRead = cache?.read ?? tokens.cache_read_tokens ?? tokens.cacheReadTokens
  const cacheWrite = cache?.write ?? tokens.cache_write_tokens ?? tokens.cacheWriteTokens
  const embeddedContextWindow = modelLimit?.context
    ?? model?.contextWindow
    ?? info?.contextWindow
    ?? tokens.contextWindow
    ?? tokens.context_window
  const contextTokens = tokens.contextTokens
    ?? tokens.context_tokens
    ?? (typeof input === 'number'
      ? input + (typeof cacheRead === 'number' ? cacheRead : 0) + (typeof cacheWrite === 'number' ? cacheWrite : 0)
      : undefined)
  return {
    input_tokens: input,
    output_tokens: tokens.output ?? tokens.output_tokens,
    cache_read_tokens: cacheRead,
    cache_creation_tokens: cacheWrite,
    total_tokens: tokens.total ?? tokens.total_tokens ?? tokens.totalTokens,
    ...(embeddedContextWindow === undefined && contextWindow === undefined ? {} : { context_window: embeddedContextWindow ?? contextWindow }),
    ...(contextTokens === undefined ? {} : { context_tokens: contextTokens }),
    ...(typeof tokens.contextUsageRatio === 'number' ? { context_usage_ratio: tokens.contextUsageRatio } : {}),
  }
}

function isFinishedEvent(event: Record<string, unknown>, emitted: boolean): boolean {
  const type = typeof event.type === 'string' ? event.type.toLowerCase() : ''
  if (type.includes('error') || type.includes('completed') || type.includes('done')) return true
  const properties = asRecord(event.properties)
  const rawStatus = event.status ?? properties?.status
  const statusRecord = asRecord(rawStatus)
  const status = typeof rawStatus === 'string' ? rawStatus.toLowerCase() : typeof statusRecord?.type === 'string' ? statusRecord.type.toLowerCase() : ''
  return status === 'idle' || status === 'completed' || status === 'success'
}

function responseChunks(value: unknown, cumulative: Map<string, number>, partTypes?: Map<string, string>, contextWindow?: number): CodingNsAgentEvent[] {
  const record = asRecord(value)
  if (record === null) return []
  const chunk = eventToChunk(record, cumulative, undefined, partTypes, contextWindow)
  return chunk === null ? [] : [chunk]
}

function readMessageRole(event: Record<string, unknown>): { id: string; role: 'assistant' | 'user' } | null {
  if (event.type !== 'message.updated') return null
  const properties = asRecord(event.properties)
  const info = asRecord(properties?.info) ?? properties
  if (info === null) return null
  const messageId = firstToolText(info.id, info.messageID, info.messageId)
  if (messageId === undefined || (info?.role !== 'assistant' && info?.role !== 'user')) return null
  return { id: messageId, role: info.role }
}

function eventMessageId(event: Record<string, unknown>): string | undefined {
  const properties = asRecord(event.properties)
  const part = asRecord(event.part) ?? asRecord(properties?.part)
  return firstToolText(part?.messageID, part?.messageId, properties?.messageID, properties?.messageId)
}

/** 判断尚未关联到 role 的 SSE 是否已经明确是工具 part。 */
function isOpenCodeToolEvent(event: Record<string, unknown>): boolean {
  const properties = asRecord(event.properties)
  const part = asRecord(event.part) ?? asRecord(properties?.part) ?? properties
  if (part === null) return false
  const type = typeof part.type === 'string' ? part.type.trim().toLowerCase() : ''
  return type === 'tool' || typeof part.tool === 'string' || part.callID !== undefined || part.toolCallId !== undefined
}

/**
 * OpenCode 不同版本把工具参数放在不同层级：稳定格式是 state.input，
 * 旧版/代理层还会放到 part.input、arguments 或 metadata.input。优先取
 * 非空值，避免先到达的空快照把真正参数覆盖成 `{}`。
 */
function readOpenCodeToolInput(
  event: Record<string, unknown>,
  properties: Record<string, any> | null,
  part: Record<string, any>,
  state: Record<string, any>,
): unknown {
  const stateMetadata = asRecord(state.metadata)
  const stateData = asRecord(state.data)
  const partMetadata = asRecord(part.metadata)
  const partData = asRecord(part.data)
  const toolCall = asRecord(part.toolCall) ?? asRecord(part.tool_call) ?? asRecord(part.call)
  const values = [
    state.input, state.arguments, state.args, state.parameters,
    state.raw,
    stateMetadata?.input, stateMetadata?.arguments, stateMetadata?.args,
    stateData?.input, stateData?.arguments, stateData?.args,
    part.input, part.arguments, part.args, part.parameters,
    part.raw,
    partMetadata?.input, partMetadata?.arguments, partMetadata?.args,
    partData?.input, partData?.arguments, partData?.args,
    toolCall?.input, toolCall?.arguments, toolCall?.args, toolCall?.parameters, toolCall?.raw,
    properties?.input, properties?.arguments, properties?.args,
    event.input, event.arguments, event.args,
  ]
  let fallback: unknown
  for (const value of values) {
    if (value === undefined || value === null) continue
    if (fallback === undefined) fallback = value
    if (!isEmptyToolValue(value)) return value
  }
  return fallback
}

function isEmptyToolValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() === '' || value.trim() === '{}'
  return isRecord(value) && Object.keys(value).length === 0
}

function eventSessionId(event: Record<string, unknown>): string | undefined {
  const properties = asRecord(event.properties)
  const info = asRecord(properties?.info)
  const part = asRecord(event.part) ?? asRecord(properties?.part)
  return firstToolText(
    event.sessionID,
    event.sessionId,
    properties?.sessionID,
    properties?.sessionId,
    info?.sessionID,
    info?.sessionId,
    part?.sessionID,
    part?.sessionId,
  )
}

function openCodeErrorDetail(value: unknown): string {
  const record = asRecord(value)
  const detail = record === null ? undefined : [record.message, record.error, record.detail, record.reason]
    .find((item): item is string => typeof item === 'string' && item.trim() !== '')
  if (detail !== undefined) return detail.trim().slice(0, 16_384)
  if (typeof value === 'string' && value.trim() !== '') return value.trim().slice(0, 16_384)
  return 'Provider 未返回具体错误信息'
}

/** 交互事件的结算态。ask 之外的状态都不是新请求，绝不能再回复一次。 */
const SETTLED_INTERACTION_PHASES: ReadonlySet<string> = new Set([
  'replied', 'rejected', 'resolved', 'cancelled', 'canceled', 'deleted', 'removed', 'expired',
])

/**
 * 识别 `permission.replied`、`permission.v2.replied`、`question.rejected` 之类的结算事件。
 * OpenCode 1.x 的权限事件在结算后会补发 `permission.replied`（properties 只有
 * sessionID/requestID/reply），把它当成新请求会导致对已结算的 requestID 重复回复。
 */
function isSettledInteractionEvent(type: string): boolean {
  const normalized = type
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .toLowerCase()
    .replace(/[./-]+/gu, '_')
    .replace(/_\d+$/u, '')
  const phase = /^(?:permission|question)(?:_v\d+)?_([a-z]+)$/u.exec(normalized)?.[1]
  return phase !== undefined && SETTLED_INTERACTION_PHASES.has(phase)
}

function isHttpSuccess(status: number): boolean {
  return status >= 200 && status < 300
}

/** 旧版路由对「不在自己注册表里」的 requestID 返回 PermissionNotFoundError/QuestionNotFoundError。 */
function isInteractionNotFound(data: unknown, text = ''): boolean {
  const serialized = typeof data === 'string' ? data : openCodeErrorDetail(data)
  return /PermissionNotFoundError|QuestionNotFoundError|Permission request not found|Question request not found/iu
    .test(`${serialized}\n${text}`)
}

function parseModelCatalog(value: unknown): CodingNsCliModelCatalog {
  const root = asRecord(value)
  if (Array.isArray(root?.providers)) {
    const groups = root.providers.flatMap((rawProvider) => {
      const provider = asRecord(rawProvider)
      if (provider === null) return []
      const providerId = typeof provider.id === 'string' ? provider.id : null
      if (!providerId) return []
      const models = asRecord(provider.models)
      if (models === null) return []
      const items = Object.entries(models).map(([id, model]) => {
        const info = asRecord(model)
        return {
          id: `${providerId}/${id}`,
          name: typeof info?.name === 'string' ? info.name : id,
          ...(typeof info?.description === 'string' ? { description: info.description } : {}),
          efforts: parseOpenCodeEfforts(info, `${providerId}/${id}`),
        }
      })
      return items.length > 0 ? [{ id: providerId, name: typeof provider.name === 'string' ? provider.name : providerId, models: items }] : []
    })
    return { groups, currentModel: null, currentEffort: null }
  }
  const providers = asRecord(root?.providers) ?? root
  const groups: Array<{ id: string; name: string; models: Array<{ id: string; name: string; description?: string; efforts: readonly string[] }> }> = []
  if (providers !== null) for (const [providerId, raw] of Object.entries(providers)) {
    const provider = asRecord(raw)
    const models = asRecord(provider?.models) ?? (Array.isArray(raw) ? Object.fromEntries(raw.map((item) => [String(item), {}])) : null)
    if (models === null) continue
    const items = Object.entries(models).map(([id, model]) => {
      const info = asRecord(model)
      return {
        id: `${providerId}/${id}`,
        name: typeof info?.name === 'string' ? info.name : id,
        ...(typeof info?.description === 'string' ? { description: info.description } : {}),
        efforts: parseOpenCodeEfforts(info, `${providerId}/${id}`),
      }
    })
    if (items.length > 0) groups.push({ id: providerId, name: providerId, models: items })
  }
  return { groups, currentModel: null, currentEffort: null }
}

function parseOpenCodeEfforts(value: Record<string, any> | null, modelId?: string): readonly string[] {
  if (value === null) return []
  const variants = Array.isArray(value.variants)
    ? value.variants
    : asRecord(value.variants) !== null ? Object.keys(value.variants as Record<string, unknown>) : []
  const allowed = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  const parsed = [...new Set(variants.flatMap((variant) => {
    const variantRecord = asRecord(variant)
    const raw = typeof variant === 'string' ? variant : variantRecord !== null ? variantRecord.id ?? variantRecord.value ?? variantRecord.name : null
    if (typeof raw !== 'string') return []
    const normalized = raw.trim().toLowerCase()
    return allowed.has(normalized) ? [normalized === 'none' ? 'off' : normalized] : []
  }))]
  if (parsed.length > 0 || modelId === undefined) return parsed
  const modelName = modelId.trim().toLowerCase().split('/').pop() ?? ''
  return KNOWN_OPENCODE_EFFORTS.get(modelName) ?? []
}

function asRecord(value: unknown): Record<string, any> | null { return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, any> : null }
function isRecord(value: unknown): value is Record<string, any> { return asRecord(value) !== null }
function parseToolRecord(value: unknown): Record<string, any> | null {
  const record = asRecord(value)
  if (record !== null) return record
  if (typeof value !== 'string' || value.trim() === '') return null
  try { return asRecord(JSON.parse(value)) } catch { return null }
}
function emptyCatalog(): CodingNsCliModelCatalog { return { groups: [], currentModel: null, currentEffort: null } }
