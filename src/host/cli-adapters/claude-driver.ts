import { randomUUID } from 'node:crypto'
import type { SpawnOptions } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { CodingNsAgentEvent, CodingNsAgentImageArtifact, CodingNsAgentPermissionResponse, CodingNsAgentQuestion, CodingNsAgentQuestionResponse, CodingNsCliModelCatalog, CodingNsCliSkillDescriptor, CodingNsCliSkillListInput, CodingNsCliTurnInput } from '../../shared/contracts/cli-adapter.js'
import type { CodingNsCliCompactionInput, CodingNsCliCompactionResult, CodingNsCliSessionProbeInput, CodingNsCliSessionProbeResult, CodingNsExternalBackgroundTaskEvent } from './driver.js'
import { StandardStreamDriver, emptyCatalog, type RetainedStreamProcess, type StandardStreamDriverOptions } from './standard-stream-driver.js'
import type { CodingNsBackgroundTurn } from './background-turn.js'
import { ClaudeBackgroundSession, applyClaudeTaskEvent, parseClaudeBackgroundTaskEvent, type ClaudeBackgroundTurn } from './claude-background.js'
import { advanceCodingNsSegment, createCodingNsSegmentState, decorateCodingNsSegmentEvent } from './stream-normalizer.js'
import { CLAUDE_CATALOG, clearEfforts, isProviderDefaultModel } from './model-catalog.js'
import { discoverClaudeModelCatalog } from './claude-model-options.js'
import { spawnClaudeProcess } from './claude-process.js'
import { findJsonlRecord, probeStoredSession } from './session-probe.js'
import { firstToolText, isToolRecord, serializeToolValue } from './tool-observation.js'
import { buildClaudeUserContent } from './attachment-utils.js'
import { WINDOWS, commandEnvironment, runAsyncCommand, type CodingNsChildProcess } from './process-utils.js'
import { claudeBridgeArgs } from '../cli-bridge/injections.js'
import { readAgentQuestions } from './interaction-events.js'
import { scanCompatibleSkills } from './skill-filesystem.js'
import { usageChunk } from './rpc-driver-utils.js'
import { ClaudePerformanceTracker } from './claude-performance.js'

const CLAUDE_SESSION_PROBE_MAX_BYTES = 1024 * 1024
/** 同时保留的、仍有后台任务的 Claude 进程上限；超出时回收最早的一个。 */
const MAX_BACKGROUND_SESSIONS = 8

export interface ClaudeCodeDriverOptions extends StandardStreamDriverOptions {
  readonly now?: () => number
  /** 测试或托管环境可显式指定用户级 Skill 根目录。 */
  readonly skillRoots?: readonly string[]
  /** 企业托管配置目录；默认使用 Claude Code 对应平台的原生位置。 */
  readonly managedSettingsDir?: string
}

function defaultClaudeManagedSettingsDir(): string {
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode'
  if (process.platform === 'win32') return join(process.env.ProgramFiles ?? 'C:\\Program Files', 'ClaudeCode')
  return '/etc/claude-code'
}

/** 仅读取 Skill 可见性相关字段，避免凭据或其他设置进入目录响应。 */
function claudeSkillSettings(cwd: string, configDir: string, managedDir: string): {
  readonly skillOverrides: Record<string, unknown>
  readonly strictPluginOnlyCustomization: boolean
} {
  let projectRoot = cwd
  let current = cwd
  while (true) {
    if (existsSync(join(current, '.git'))) { projectRoot = current; break }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  const skillOverrides: Record<string, unknown> = {}
  let strictPluginOnlyCustomization = false
  // 用户 < 项目 < 本地 < 企业，和 Claude 的设置来源优先级一致。
  const paths = [join(configDir, 'settings.json'), join(projectRoot, '.claude', 'settings.json'), join(projectRoot, '.claude', 'settings.local.json'), join(managedDir, 'managed-settings.json')]
  for (const path of paths) {
    try {
      const settings: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!isToolRecord(settings)) continue
      if (isToolRecord(settings.skillOverrides)) Object.assign(skillOverrides, settings.skillOverrides)
      if (path === paths.at(-1)) strictPluginOnlyCustomization = settings.strictPluginOnlyCustomization === true
    } catch { /* 缺少或无法解析的配置交给 Claude 自身诊断，不污染 Skill 菜单。 */ }
  }
  return { skillOverrides, strictPluginOnlyCustomization }
}

interface ClaudePendingInteraction {
  readonly kind: 'permission' | 'question'
  readonly input: Record<string, unknown>
  readonly toolName: string
  readonly toolUseId?: string
  readonly questions?: readonly ClaudeQuestionBinding[]
}

interface ClaudeQuestionBinding {
  readonly id: string
  /** Claude 的公开协议按 question 文本作为 answers 的键。 */
  readonly providerKey: string
}

interface ClaudeInteractionState {
  write: ((data: string) => void) | undefined
  readonly pending: Map<string, ClaudePendingInteraction>
  readonly userContent: readonly Record<string, unknown>[]
}

export class ClaudeCodeDriver extends StandardStreamDriver {
  /** Claude 的 stream-json 可以在工具完成后暂停并由 Registry 续读同一进程。 */
  readonly supportsToolStepSplitting = true
  private readonly sessionRoots: readonly string[]
  private readonly claudeConfigDir: string | undefined
  private readonly discoveryFetch: typeof fetch | undefined
  private readonly skillRoots: readonly string[] | undefined
  private readonly managedSettingsDir: string
  /** 参数分片按会话和内容块索引隔离，避免并发会话或多个工具互相串入。 */
  private readonly toolInputStates = new Map<string, Map<number, ClaudeToolInputState>>()
  private readonly usageStates = new Map<string, ClaudeUsageState>()
  private readonly performance = new Map<string, ClaudePerformanceTracker>()
  private readonly now: () => number
  /**
   * `--effort` 探测结论，绑定到具体的 CLI 路径与版本。
   *
   * 只缓存确定结论：探测本身失败（进程无法启动、读不到帮助文本）时保持未缓存，
   * 下一轮重试。否则一次偶发失败会把强度切换永久关掉，且无法自愈。
   */
  private effortProbe: { readonly command: string; readonly version: string | null; readonly supported: boolean } | undefined
  /** 最近一次 detect 得到的版本；CLI 原地升级后据此让探测缓存失效。 */
  private detectedVersion: string | null = null

  constructor(options: ClaudeCodeDriverOptions = {}) {
    super({ id: 'claude-code', name: 'Claude Code', protocol: 'stream-json', capabilities: ['models', 'skills', 'stream', 'resume', 'interrupt', 'tool-events', 'reasoning', 'usage', 'permission', 'questions'] }, { binaries: ['claude'] }, options)
    this.sessionRoots = options.sessionRoots ?? [join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects')]
    this.claudeConfigDir = options.claudeConfigDir
    this.discoveryFetch = options.fetch
    this.skillRoots = options.skillRoots
    this.managedSettingsDir = options.managedSettingsDir ?? defaultClaudeManagedSettingsDir()
    this.now = options.now ?? Date.now
  }
  private readonly interactions = new Map<string, ClaudeInteractionState>()
  private readonly compactions = new Map<string, { compacted: boolean; message?: string }>()
  /** 回合结束后仍有后台任务、因而保持存活的进程，按 DSH 会话索引。 */
  private readonly holders = new Map<string, ClaudeBackgroundSession>()
  /** 前台回合进行中跟踪到的后台任务；进程被接管时把这个集合交给持有者。 */
  private readonly taskSets = new Map<string, Set<string>>()
  /** 已缓存的后台回合，按 DSH 会话保存；进程退出后未领取的回合仍可领取。 */
  private readonly turnStores = new Map<string, Map<string, ClaudeBackgroundTurn>>()
  private readonly backgroundListeners = new Set<(turn: CodingNsBackgroundTurn) => void>()
  private readonly backgroundTaskListeners = new Set<(event: CodingNsExternalBackgroundTaskEvent) => void>()

  subscribeBackgroundTurns(listener: (turn: CodingNsBackgroundTurn) => void): () => void {
    this.backgroundListeners.add(listener)
    return () => { this.backgroundListeners.delete(listener) }
  }

  subscribeBackgroundTasks(listener: (event: CodingNsExternalBackgroundTaskEvent) => void): () => void {
    this.backgroundTaskListeners.add(listener)
    return () => { this.backgroundTaskListeners.delete(listener) }
  }

  stopBackgroundTask(sessionId: string, taskId: string): boolean {
    const trimmed = taskId.trim()
    if (trimmed === '') return false
    const holder = this.holders.get(sessionId)
    if (holder !== undefined && !holder.isStopped) return holder.stopTask(trimmed)
    const write = this.interactions.get(sessionId)?.write
    if (write === undefined) return false
    try {
      write(`${JSON.stringify({ type: 'control_request', request_id: `stop-task:${randomUUID()}`, request: { subtype: 'stop_task', task_id: trimmed } })}\n`)
      return true
    } catch {
      return false
    }
  }

  private emitBackgroundTaskEvent(event: CodingNsExternalBackgroundTaskEvent): void {
    for (const listener of this.backgroundTaskListeners) {
      try { listener(event) } catch { /* Observer failure must not interrupt Claude streaming. */ }
    }
  }

  private emitBackgroundTurn(turn: CodingNsBackgroundTurn): void {
    for (const listener of this.backgroundListeners) {
      try { listener(turn) } catch { /* 没有消费者时输出仍留在队列里，等前台消息或唤醒领取 */ }
    }
  }

  /** 启动参数指纹（不含 --resume）。指纹相同才能复用上一轮留下的进程。 */
  private launchKey(input: CodingNsCliTurnInput): string {
    const args = [...this.buildArgs(input)]
    const resume = args.indexOf('--resume')
    if (resume >= 0) args.splice(resume, 2)
    return JSON.stringify([input.cwd ?? '', args])
  }

  private turnStore(sessionId: string): Map<string, ClaudeBackgroundTurn> {
    let store = this.turnStores.get(sessionId)
    if (store === undefined) { store = new Map(); this.turnStores.set(sessionId, store) }
    return store
  }

  private pendingBackgroundIds(sessionId: string): string[] {
    return [...(this.turnStores.get(sessionId)?.values() ?? [])].filter((turn) => !turn.claimed).map((turn) => turn.id)
  }

  private releaseBackgroundTurn(sessionId: string, turnId: string): void {
    const store = this.turnStores.get(sessionId)
    store?.delete(turnId)
    if (store?.size === 0) this.turnStores.delete(sessionId)
  }

  private dropHolder(sessionId: string): void {
    const holder = this.holders.get(sessionId)
    this.holders.delete(sessionId)
    holder?.retire()
  }

  protected override takeRetainedProcess(input: CodingNsCliTurnInput): RetainedStreamProcess | undefined {
    if (input.forkSession === true) {
      this.dropHolder(input.sessionId)
      return undefined
    }
    const holder = this.holders.get(input.sessionId)
    if (holder === undefined) return undefined
    // 模型、权限、工作目录等启动参数变了，旧进程不能带着新设置继续；放弃它重新启动。
    if (holder.isStopped || input.signal?.aborted === true || holder.launchKey !== this.launchKey(input)) {
      this.dropHolder(input.sessionId)
      return undefined
    }
    return { child: holder.child, lines: holder.attachForeground(), closeLines: () => holder.endForeground() }
  }

  protected override adoptProcess(process: RetainedStreamProcess, input: CodingNsCliTurnInput, providerSessionId: string | undefined): boolean {
    const sessionId = input.sessionId
    const existing = this.holders.get(sessionId)
    if (existing !== undefined && existing.child === process.child) {
      if (!existing.isStopped && existing.isBusy) return true
      // 后台任务都结束了：交回基类终止进程，读取器随进程退出自行收尾。
      this.holders.delete(sessionId)
      return false
    }
    const tasks = this.taskSets.get(sessionId)
    if (tasks === undefined || tasks.size === 0 || providerSessionId === undefined) return false
    if (input.signal?.aborted === true || this.compactions.has(sessionId)) return false
    this.dropHolder(sessionId)
    while (this.holders.size >= MAX_BACKGROUND_SESSIONS) {
      const oldest = [...this.holders.values()].sort((a, b) => a.createdAt - b.createdAt)[0]
      if (oldest === undefined) break
      this.dropHolder(oldest.sessionId)
    }
    const holder = new ClaudeBackgroundSession({
      sessionId, providerSessionId, child: process.child, lines: process.lines, closeLines: process.closeLines,
      tasks, turns: this.turnStore(sessionId), launchKey: this.launchKey(input),
      ready: (turn) => this.emitBackgroundTurn(turn),
      onTaskEvent: (event) => this.emitBackgroundTaskEvent(event),
      terminate: (child) => this.releaseProcess(child),
      released: (released) => { if (this.holders.get(released.sessionId) === released) this.holders.delete(released.sessionId) },
    })
    this.holders.set(sessionId, holder)
    holder.start()
    return true
  }

  async compact(input: CodingNsCliCompactionInput): Promise<CodingNsCliCompactionResult> {
    input.signal?.throwIfAborted()
    if (!input.providerSessionId) throw new Error('CLAUDE_COMPACTION_SESSION_REQUIRED')
    if (this.interactions.has(input.sessionId) || this.compactions.has(input.sessionId)) throw new Error('CLAUDE_COMPACTION_BUSY')
    const state: { compacted: boolean; message?: string } = { compacted: false }
    this.compactions.set(input.sessionId, state)
    const signal = AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(120_000)])
    try {
      let completed = false
      for await (const event of this.executeTurn({ ...input, signal, prompt: '/compact', messages: [] })) {
        if (event.type !== 'finish') continue
        signal.throwIfAborted()
        if (event.reason !== 'stop') throw new Error(event.failure?.message ?? 'CLAUDE_COMPACTION_FAILED')
        completed = true
      }
      signal.throwIfAborted()
      if (!completed) throw new Error('CLAUDE_COMPACTION_INCOMPLETE')
      return { ...state }
    } finally {
      this.compactions.delete(input.sessionId)
    }
  }

  protected override validateProviderSessionBinding(input: CodingNsCliTurnInput, providerSessionId: string): void {
    if (this.compactions.has(input.sessionId) && providerSessionId !== input.providerSessionId) {
      throw new Error('CLAUDE_COMPACTION_SESSION_MISMATCH')
    }
  }

  protected override eventTime(): number { return this.now() }

  protected override observeEvent = (value: Record<string, unknown>, input: CodingNsCliTurnInput, receivedAt: number): readonly CodingNsAgentEvent[] => {
    const sample = this.performance.get(input.sessionId)?.observe(value, receivedAt)
    return sample === undefined ? [] : [{ type: 'usage-observation', requestPerformance: {
      adapterId: 'claude-code', id: sample.id, samples: [sample],
    } }]
  }

  /** Claude 的 SDK wire 通过 stdin 接收首条 user 消息并回传 control_response。 */
  protected get usesStdin(): boolean { return true }

  protected override spawnProcess(command: string, args: readonly string[], options: SpawnOptions): CodingNsChildProcess {
    return spawnClaudeProcess(command, args, options, this.runSpawn) as CodingNsChildProcess
  }

  protected override writeStdin(child: CodingNsChildProcess, input: CodingNsCliTurnInput, reused = false): void {
    this.performance.set(input.sessionId, new ClaudePerformanceTracker(this.now()))
    const state = this.interactions.get(input.sessionId)
    if (state === undefined || child.stdin === null) return
    state.write = (data) => { child.stdin?.write(data) }
    // Claude Agent SDK 在首条 user 消息前先发公开 initialize control_request；
    // 保留这个握手，确保 CLI 开启同一条双向权限通道。复用的进程已经握过手。
    if (!reused) state.write(`${JSON.stringify({
      type: 'control_request',
      request_id: `initialize:${input.sessionId}`,
      request: { subtype: 'initialize' },
    })}\n`)
    state.write(`${JSON.stringify({
      type: 'user',
      session_id: '',
      message: { role: 'user', content: state.userContent },
      parent_tool_use_id: null,
    })}\n`)
  }

  respondPermission(sessionId: string, response: CodingNsAgentPermissionResponse): void {
    const state = this.interactions.get(sessionId)
    const pending = state?.pending.get(response.requestId)
    if (state === undefined || pending?.kind !== 'permission') throw new Error('Claude Code 权限请求已结束')
    state.pending.delete(response.requestId)
    this.writeControlResponse(state, response.requestId, response.approved
      ? {
          behavior: 'allow',
          updatedInput: pending.input,
          decisionClassification: 'user_temporary',
          ...(pending.toolUseId ? { toolUseID: pending.toolUseId } : {}),
        }
      : {
          behavior: 'deny',
          message: response.reason?.trim() || '用户拒绝了权限请求',
          decisionClassification: 'user_reject',
          ...(pending.toolUseId ? { toolUseID: pending.toolUseId } : {}),
        })
  }

  respondQuestion(sessionId: string, response: CodingNsAgentQuestionResponse): void {
    const state = this.interactions.get(sessionId)
    const pending = state?.pending.get(response.requestId)
    if (state === undefined || pending?.kind !== 'question' || pending.questions === undefined) throw new Error('Claude Code 问题请求已结束')
    state.pending.delete(response.requestId)
    const answers = Object.fromEntries(pending.questions.map((question) => {
      const answer = response.answers.find((item) => item.id === question.id)
      const values = answer === undefined ? [] : [...answer.selected, ...(answer.custom?.trim() ? [answer.custom.trim()] : [])]
      return [question.providerKey, values.join(', ')]
    }))
    this.writeControlResponse(state, response.requestId, {
      behavior: 'allow',
      updatedInput: { ...pending.input, answers },
      decisionClassification: 'user_temporary',
      ...(pending.toolUseId ? { toolUseID: pending.toolUseId } : {}),
    })
  }

  private writeControlResponse(state: ClaudeInteractionState, requestId: string, response: Record<string, unknown>): void {
    const write = state.write
    if (write === undefined) throw new Error('Claude Code 控制通道不可用，无法回传交互结果')
    write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })}\n`)
  }

  /** 每次探测都记录版本，让 `--effort` 缓存能随 CLI 原地升级失效。 */
  override async detect(): Promise<{ installed: boolean; version: string | null; command: string | null }> {
    const detected = await super.detect()
    this.detectedVersion = detected.version
    if (detected.installed) await this.probeEffortSupport()
    return detected
  }

  async listModels() {
    const detected = await this.detect()
    if (!detected.installed || detected.command === null) return emptyCatalog()
    let catalog: CodingNsCliModelCatalog
    try {
      catalog = await discoverClaudeModelCatalog({
        command: detected.command,
        spawn: this.runSpawn,
        ...(this.discoveryFetch ? { fetch: this.discoveryFetch } : {}),
        ...(this.claudeConfigDir ? { configDir: this.claudeConfigDir } : {}),
      })
    } catch {
      catalog = CLAUDE_CATALOG
    }
    // CLI 明确不支持 `--effort` 时，驱动不会下发该参数；此时目录也不能展示档位，
    // 否则用户看到的是一个切换后不生效的选项。探测不确定时保持目录原样。
    return (await this.probeEffortSupport()) === 'unsupported' ? clearEfforts(catalog) : catalog
  }

  /** Claude Code 原生按 SKILL.md 目录发现 Skill；正文仍由 Claude 自己加载。 */
  async listSkills(input: CodingNsCliSkillListInput): Promise<readonly CodingNsCliSkillDescriptor[]> {
    if (input.signal?.aborted) throw new Error('Skill 目录读取已取消')
    const cwd = resolve(input.cwd?.trim() || process.cwd())
    const configDir = this.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
    const settings = claudeSkillSettings(cwd, configDir, this.managedSettingsDir)
    if (settings.strictPluginOnlyCustomization === true) return []
    const roots = this.skillRoots ?? [join(this.managedSettingsDir, '.claude', 'skills'), join(configDir, 'skills')]
    const entries = scanCompatibleSkills(cwd, {
      projectDirectories: ['.claude/skills'],
      userDirectories: roots,
      userFirst: true,
      stopAtGitRoot: true,
    })
    return entries.map(({ path: _path, ...descriptor }) => ({
      ...descriptor,
      // 子目录限定名仍是同一个 Skill，普通名称的禁用设置也必须作用于它。
      enabled: descriptor.enabled && (settings.skillOverrides[descriptor.name] ?? settings.skillOverrides[descriptor.name.split(':').at(-1) ?? '']) !== 'off',
    }))
  }
  async probeSession(input: CodingNsCliSessionProbeInput): Promise<CodingNsCliSessionProbeResult> {
    return probeStoredSession(input, {
      roots: this.sessionRoots,
      matches: (path, entry, id) => entry.isFile() && basename(path) === `${id}.jsonl`,
      validate: async (path, id) => {
        const record = await findJsonlRecord(
          path,
          (record) => typeof record.sessionId === 'string' && record.sessionId.trim() !== '',
          CLAUDE_SESSION_PROBE_MAX_BYTES,
          input.signal,
        )
        return record === undefined ? 'inconclusive' : record.sessionId === id
      },
    })
  }

  /**
   * 图片通过原生 stdin 内容块发送，避免 @路径解析器按后缀拒绝无扩展名图片。
   * 同一通路支持 PNG/JPEG/GIF/WebP；文件附件继续开放其原始目录供工具读取。
   */
  override async *executeTurn(input: CodingNsCliTurnInput): AsyncIterable<CodingNsAgentEvent> {
    // DSH 被后台任务通知唤醒：输出早已由常驻进程产生，这里只领取并转发，不发送提示词。
    if (input.externalTurnId !== undefined) {
      yield* this.executeBackgroundTurn(input, input.externalTurnId)
      return
    }
    // 用户在后台回合还没被领取时发来新消息：先把缓存的后台回合输出消费掉，
    // 否则它们会被夹进这一轮的回复里。
    for (const id of this.pendingBackgroundIds(input.sessionId)) {
      for await (const event of this.executeBackgroundTurn(input, id)) if (event.type !== 'finish') yield event
      yield { type: 'message-boundary', channel: 'text', messageId: `after-${id}` }
    }
    const userContent = await buildClaudeUserContent(input.prompt, input.attachments ?? [], input.translationLanguage)
    this.toolInputStates.delete(input.sessionId)
    this.taskSets.delete(input.sessionId)
    const usageState: ClaudeUsageState = {}
    this.usageStates.set(input.sessionId, usageState)
    const interaction: ClaudeInteractionState = { write: undefined, pending: new Map(), userContent }
    this.interactions.set(input.sessionId, interaction)
    try {
      // 图片已内联，不能再让文本驱动生成副本或把相同图片作为 @路径发送第二遍。
      yield* this.settleSplitUsage(input, usageState, super.executeTurn({ ...input, attachments: (input.attachments ?? []).filter((attachment) => attachment.kind === 'file') }))
    } finally {
      this.toolInputStates.delete(input.sessionId)
      this.usageStates.delete(input.sessionId)
      this.performance.delete(input.sessionId)
      // 进程被接管时，持有者已经拿走这个集合的引用；这里只清掉驱动自己的登记。
      this.taskSets.delete(input.sessionId)
      if (this.interactions.get(input.sessionId) === interaction) this.interactions.delete(input.sessionId)
    }
  }

  /** Registry 在工具结果后分步时，把已结算的用量从最终累计结果里扣掉一次。 */
  private async *settleSplitUsage(input: CodingNsCliTurnInput, usageState: ClaudeUsageState, events: AsyncIterable<CodingNsAgentEvent>): AsyncIterable<CodingNsAgentEvent> {
    let pendingStepUsage: ClaudeUsageEvent | undefined
    let pendingMessageId: string | undefined
    const pendingTools = new Set<string>()
    for await (const event of events) {
      if (input.splitToolSteps) {
        if (event.type === 'usage') {
          pendingStepUsage = event
          pendingMessageId = usageState.messageId
        }
        if (event.type === 'tool-event' && event.callId !== undefined) {
          if (event.status === 'completed' || event.status === 'failed') pendingTools.delete(event.callId)
          else if (event.status === 'started' || event.status === 'running') pendingTools.add(event.callId)
        }
        if (event.type === 'tool-event' && pendingTools.size === 0
          && (event.status === 'completed' || event.status === 'failed') && pendingStepUsage !== undefined) {
          // Match Registry's actual boundary, including parallel tool batches.
          settleClaudeUsage(usageState, pendingStepUsage)
          if (pendingMessageId !== undefined) {
            const messages = usageState.settledMessages ??= new Map()
            const previous = messages.get(pendingMessageId)
            const messageState: ClaudeUsageState = previous === undefined ? {} : { settled: previous }
            messages.set(pendingMessageId, settleClaudeUsage(messageState, pendingStepUsage))
          }
          pendingStepUsage = undefined
        }
      }
      yield event
    }
  }

  /** 领取一轮由后台任务触发的回合。缓存的原始行走和前台完全相同的解析路径。 */
  private async *executeBackgroundTurn(input: CodingNsCliTurnInput, turnId: string): AsyncIterable<CodingNsAgentEvent> {
    const turn = this.turnStores.get(input.sessionId)?.get(turnId)
    // DSH 收件箱里的通知可能被重放，或这一轮已被前台消息消费过；空结束即可。
    if (turn === undefined || turn.claimed) { yield { type: 'finish', reason: 'stop' }; return }
    turn.claimed = true
    const holder = turn.owner
    this.toolInputStates.delete(input.sessionId)
    const usageState: ClaudeUsageState = {}
    this.usageStates.set(input.sessionId, usageState)
    // 后台回合里的权限询问和问题仍然走同一条 stdin 回传通道。
    const interaction: ClaudeInteractionState = { write: (data) => holder.write(data), pending: new Map(), userContent: [] }
    this.interactions.set(input.sessionId, interaction)
    this.performance.set(input.sessionId, new ClaudePerformanceTracker(this.now()))
    const abort = (): void => { holder.interrupt() }
    input.signal?.addEventListener('abort', abort, { once: true })
    if (input.signal?.aborted) abort()
    try {
      yield* this.settleSplitUsage(input, usageState, this.backgroundEvents(input, turn.queue))
    } finally {
      input.signal?.removeEventListener('abort', abort)
      this.releaseBackgroundTurn(input.sessionId, turnId)
      this.toolInputStates.delete(input.sessionId)
      this.usageStates.delete(input.sessionId)
      this.performance.delete(input.sessionId)
      if (this.interactions.get(input.sessionId) === interaction) this.interactions.delete(input.sessionId)
    }
  }

  private async *backgroundEvents(input: CodingNsCliTurnInput, lines: AsyncIterable<string>): AsyncIterable<CodingNsAgentEvent> {
    const segmentState = createCodingNsSegmentState()
    for await (const line of lines) {
      if (input.signal?.aborted) break
      let parsed: unknown
      try { parsed = JSON.parse(line) } catch { continue }
      if (!isRecord(parsed)) continue
      for (const raw of [...this.observeEvent(parsed, input, this.now()), ...this.parseEvent(parsed, input)]) {
        const chunk = decorateCodingNsSegmentEvent(raw, input, segmentState, this.descriptor.id)
        yield chunk
        if (chunk.type === 'finish') return
        advanceCodingNsSegment(chunk, segmentState)
      }
    }
    // 队列在 result 之前就结束：被中断，或进程退出。
    yield { type: 'finish', reason: input.signal?.aborted ? 'cancel' : 'stop' }
  }

  protected buildArgs(input: CodingNsCliTurnInput): readonly string[] {
    // Claude Agent SDK 在 canUseTool 回调存在时使用这个隐藏的 stdio 协议入口。
    // `--permission-prompts host` 只决定提示由谁回答，没有注册 stdio
    // 权限处理器；CLI 因而不向模型提供 AskUserQuestion。
    const args = ['--print', '--output-format', 'stream-json', '--input-format', 'stream-json', '--permission-prompt-tool', 'stdio', '--include-partial-messages', '--verbose']
    args.push(...claudePermissionArgs(input.permission))
    // 子代理托管开启时注入 MCP 替身工具并停用内建 Task/Agent 子代理。
    if (this.compactions.has(input.sessionId)) args.push('--tools', '')
    else args.push(...claudeBridgeArgs(input.sessionId, this.descriptor.id))
    for (const directory of new Set((input.attachments ?? []).map((attachment) => dirname(attachment.path)))) args.push('--add-dir', directory)
    if (input.providerSessionId) {
      args.push('--resume', input.providerSessionId)
      if (input.forkSession === true) args.push('--fork-session')
    }
    if (input.modelId && !isProviderDefaultModel(input.modelId)) args.push('--model', input.modelId)
    // `--effort` 是 CLI 的会话级参数，会写进请求的 output_config.effort；
    // 只有探测到当前 CLI 支持该参数时才下发，避免旧版本因未知参数直接失败。
    const effort = input.effortId?.trim()
    if (effort && effort !== 'default' && this.supportsEffortOption()) args.push('--effort', effort)
    return args
  }

  /**
   * 探测 `claude` 对 `--effort` 的支持状态。
   *
   * 只在拿到确定结论时缓存，并按「CLI 路径 + 版本」作键：路径相同但版本变了
   * （原地升级）会重新探测。探测失败时返回 unknown 且不缓存，让下一轮重试——
   * 既不会把偶发失败固化成「不支持」，也不会冒险给旧 CLI 传未知选项。
   */
  private async probeEffortSupport(): Promise<'supported' | 'unsupported' | 'unknown'> {
    const command = this.resolvedBinary
    if (command === null) return 'unknown'
    const cached = this.effortProbe
    if (cached !== undefined && cached.command === command && cached.version === this.detectedVersion) {
      return cached.supported ? 'supported' : 'unsupported'
    }
    try {
      const result = await runAsyncCommand(this.runSpawnSync, command, ['--help'], {
        encoding: 'utf8', timeout: 5_000, windowsHide: true, shell: WINDOWS, env: commandEnvironment(command),
      })
      const help = `${typeof result.stdout === 'string' ? result.stdout : ''}\n${typeof result.stderr === 'string' ? result.stderr : ''}`
      // 只有真正读到帮助文本才算拿到结论。退出码非零或输出为空时，既可能是
      // 旧 CLI 没有该参数，也可能是本次调用环境异常；一律按 unknown 处理，
      // 不缓存、也不据此清空目录，避免把偶发失败固化成「不支持」。
      if (result.status !== 0 || help.trim() === '') return 'unknown'
      const supported = /--effort\b/u.test(help)
      this.effortProbe = { command, version: this.detectedVersion, supported }
      return supported ? 'supported' : 'unsupported'
    } catch {
      return 'unknown'
    }
  }

  /** 只有确认支持时才下发 `--effort`；旧版本遇到未知选项会整轮失败。 */
  private supportsEffortOption(): boolean {
    return this.effortProbe?.command === this.resolvedBinary && this.effortProbe?.version === this.detectedVersion && this.effortProbe?.supported === true
  }

  override dispose(): void {
    for (const sessionId of [...this.holders.keys()]) this.dropHolder(sessionId)
    this.taskSets.clear()
    this.turnStores.clear()
    this.backgroundListeners.clear()
    this.backgroundTaskListeners.clear()
    this.effortProbe = undefined
    this.detectedVersion = null
    this.toolInputStates.clear()
    this.usageStates.clear()
    this.performance.clear()
    this.interactions.clear()
    super.dispose()
  }

  protected parseEvent(value: Record<string, unknown>, input: CodingNsCliTurnInput): readonly CodingNsAgentEvent[] {
    // 进程交给持有者后由它的读取器维护任务集合；这里只负责首个前台回合。
    if (!this.holders.has(input.sessionId) && value.type === 'system') {
      let tasks = this.taskSets.get(input.sessionId)
      if (tasks === undefined) { tasks = new Set(); this.taskSets.set(input.sessionId, tasks) }
      applyClaudeTaskEvent(tasks, value)
      const taskEvent = parseClaudeBackgroundTaskEvent(input.sessionId, value)
      if (taskEvent !== null) this.emitBackgroundTaskEvent(taskEvent)
    }
    const compaction = this.compactions.get(input.sessionId)
    if (compaction !== undefined) {
      if (value.type === 'system' && value.subtype === 'compact_boundary') compaction.compacted = true
      if (value.type !== 'result') return []
      if (typeof value.result === 'string') compaction.message = value.result
      const failure = readClaudeFailure(value, value)
      return [{ type: 'finish', reason: failure === null ? 'stop' : 'error', ...(failure === null ? {} : { failure }) }]
    }
    // Claude owns API retries. Their error field describes a pending retry,
    // not a terminal failure; keep consuming until the actual result arrives.
    if (value.type === 'system' && value.subtype === 'api_retry') return []
    // tool_progress reports liveness, including synthetic <call>-heartbeat-N IDs.
    // It is not a tool invocation and has no matching tool_result.
    if (value.type === 'tool_progress') return []
    const interaction = this.parseInteraction(value, input.sessionId)
    if (interaction !== null) return [interaction]
    if (firstToolText(value.parent_tool_use_id) !== undefined) return []
    const event = value.type === 'stream_event' && typeof value.event === 'object' && value.event !== null ? value.event as Record<string, unknown> : value
    const usageState = this.usageStates.get(input.sessionId) ?? {}
    this.usageStates.set(input.sessionId, usageState)
    const usage = readClaudeUsage(value, event, input, usageState)
    const failure = readClaudeFailure(value, event)
    if (failure !== null) {
      return [
        ...(usage === null ? [] : [usage]),
        { type: 'finish', reason: input.signal?.aborted ? 'cancel' : 'error', ...(input.signal?.aborted ? {} : { failure }) },
      ]
    }
    const delta = typeof event.delta === 'object' && event.delta !== null ? event.delta as Record<string, unknown> : null
    if (event.type === 'message_start') this.toolInputStates.delete(input.sessionId)
    if (event.type === 'content_block_delta' && delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') return [{ type: 'reasoning-delta', text: delta.thinking }]
    if (event.type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string') return [{ type: 'text-delta', text: delta.text }]
    if (event.type === 'content_block_start' && isToolRecord(event.content_block) && event.content_block.type === 'tool_use') {
      return this.startClaudeTool(input.sessionId, event)
    }
    if (event.type === 'content_block_delta' && delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
      const state = this.toolInputStates.get(input.sessionId)?.get(claudeBlockIndex(event))
      if (state !== undefined) state.partialJson += delta.partial_json
      return []
    }
    if (event.type === 'content_block_stop') return this.finishClaudeToolInput(input.sessionId, event)
    if ((value.type === 'assistant' || value.type === 'user') && typeof value.message === 'object' && value.message !== null) {
      const message = value.message as Record<string, unknown>
      const content = Array.isArray(message.content) ? message.content : []
      return [...(usage === null ? [] : [usage]), ...content.flatMap((part): readonly CodingNsAgentEvent[] => {
        if (!part || typeof part !== 'object') return []
        const item = part as Record<string, unknown>
        if (item.type === 'tool_use') {
          const tool = claudeToolUse(item)
          return tool === null ? [] : [...this.completeClaudeTool(input.sessionId, tool)]
        }
        if (item.type === 'tool_result') {
          const tool = claudeToolResult(item)
          return tool === null ? [] : [...this.flushClaudeToolBeforeResult(input.sessionId, tool.callId), tool]
        }
        // 开启 `--include-partial-messages` 后，正文和思考已经由
        // `stream_event/content_block_delta` 实时下发。这里的 assistant/user
        // 记录只是同一块内容的结算快照，不能再投影到 DSH；否则运行时若把
        // 快照和实时块同时写入同一个 assistant，会把整段正文追加第二遍。
        // 工具生命周期仍由上面的 tool_use/tool_result 分支读取。
        return []
      })]
    }
    const generic = super.parseEvent(value, input)
    return [...(usage === null ? [] : [usage]), ...generic.filter((chunk) => chunk.type !== 'usage')]
  }

  private parseInteraction(value: Record<string, unknown>, sessionId: string): CodingNsAgentEvent | null {
    if (value.type !== 'control_request' || typeof value.request_id !== 'string' || !isRecord(value.request)) return null
    const requestId = value.request_id.trim()
    const request = value.request
    if (requestId === '' || request.subtype !== 'can_use_tool' || typeof request.tool_name !== 'string' || !isRecord(request.input)) return null
    const toolName = request.tool_name.trim()
    const input = request.input
    const state = this.interactions.get(sessionId)
    if (state === undefined) return null
    const toolUseId = typeof request.tool_use_id === 'string' && request.tool_use_id.trim() !== '' ? request.tool_use_id : undefined
    if (toolName === 'AskUserQuestion') {
      const questions = readAgentQuestions(input.questions ?? input)
      if (questions.length === 0) {
        this.writeControlResponse(state, requestId, {
          behavior: 'deny',
          message: 'Claude Code 的问题请求格式无效',
          decisionClassification: 'user_reject',
          ...(toolUseId ? { toolUseID: toolUseId } : {}),
        })
        return null
      }
      state.pending.set(requestId, {
        kind: 'question', input, toolName, ...(toolUseId ? { toolUseId } : {}),
        questions: questions.map((question, index) => ({ id: question.id, providerKey: readClaudeQuestionKey(input, question, index) })),
      })
      return { type: 'question-request', requestId, questions }
    }
    state.pending.set(requestId, {
      kind: 'permission', input, toolName, ...(toolUseId ? { toolUseId } : {}),
    })
    const reason = typeof request.decision_reason === 'string' && request.decision_reason.trim() !== ''
      ? request.decision_reason.trim()
      : typeof request.blocked_path === 'string' && request.blocked_path.trim() !== ''
        ? `访问路径：${request.blocked_path.trim()}`
        : undefined
    return {
      type: 'permission-request', requestId, kind: toolName, toolName,
      ...(toolUseId ? { callId: toolUseId } : {}), ...(reason ? { detail: reason } : {}),
    }
  }

  /** 开始事件的空 input 是占位；原生调用头不可改写，必须等完整参数。 */
  private startClaudeTool(sessionId: string, event: Record<string, unknown>): readonly CodingNsAgentEvent[] {
    const tool = claudeToolUse(event.content_block as Record<string, unknown>)
    if (tool === null) return []
    if (tool.input !== undefined && tool.input.trim() !== '' && parseClaudeToolInput(tool.input) !== '{}') return [tool]
    const states = this.toolInputStates.get(sessionId) ?? new Map<number, ClaudeToolInputState>()
    states.set(claudeBlockIndex(event), { tool, partialJson: '' })
    this.toolInputStates.set(sessionId, states)
    return []
  }

  /** 参数块结束后才发完整调用；缺失或损坏的增量由 assistant 完整快照补齐。 */
  private finishClaudeToolInput(sessionId: string, event: Record<string, unknown>): readonly CodingNsAgentEvent[] {
    const states = this.toolInputStates.get(sessionId)
    const index = claudeBlockIndex(event)
    const state = states?.get(index)
    if (state === undefined) return []
    const input = parseClaudeToolInput(state.partialJson)
    if (input === undefined) return []
    states?.delete(index)
    return [{ ...state.tool, input }]
  }

  /** assistant 完整快照是调用参数的最终事实，消费掉对应的暂存块避免重复。 */
  private completeClaudeTool(sessionId: string, tool: ClaudeToolEvent): readonly CodingNsAgentEvent[] {
    const callId = tool.callId
    if (callId === undefined) return [tool]
    const states = this.toolInputStates.get(sessionId)
    if (states !== undefined) {
      for (const [index, state] of states) {
        if (state.tool.callId === callId) states.delete(index)
      }
    }
    return [tool]
  }

  /** 没有 assistant 快照时，以工具结果到达作为空参数调用的最后回退点。 */
  private flushClaudeToolBeforeResult(sessionId: string, callId: string | undefined): readonly CodingNsAgentEvent[] {
    if (callId === undefined) return []
    const states = this.toolInputStates.get(sessionId)
    if (states === undefined) return []
    for (const [index, state] of states) {
      if (state.tool.callId !== callId) continue
      states.delete(index)
      return [{ ...state.tool, input: parseClaudeToolInput(state.partialJson) ?? state.tool.input ?? '{}' }]
    }
    return []
  }
}

type ClaudeToolEvent = Extract<CodingNsAgentEvent, { type: 'tool-event' }>

interface ClaudeToolInputState {
  readonly tool: ClaudeToolEvent
  partialJson: string
}

function claudeBlockIndex(event: Record<string, unknown>): number {
  return typeof event.index === 'number' ? event.index : 0
}

function parseClaudeToolInput(value: string): string | undefined {
  if (value.trim() === '') return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return JSON.stringify(parsed)
  } catch {
    return undefined
  }
}

function claudeToolUse(item: Record<string, unknown>): ClaudeToolEvent | null {
  const toolName = firstToolText(item.name, item.toolName)
  if (toolName === undefined) return null
  const callId = firstToolText(item.id, item.tool_use_id, item.toolUseId)
  const input = serializeToolValue(item.input ?? item.arguments)
  const agentId = firstToolText(item.agentId, item.agent_id)
  const detail = serializeToolValue(item.detail)
  return {
    type: 'tool-event',
    toolName,
    status: 'running',
    ...(callId ? { callId } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(agentId ? { agentId } : {}),
    ...(detail !== undefined ? { detail } : {}),
  }
}

function claudeToolResult(item: Record<string, unknown>): ClaudeToolEvent | null {
  const callId = firstToolText(item.tool_use_id, item.toolUseId, item.callId)
  if (callId === undefined) return null
  const failed = item.is_error === true || item.isError === true
  const rawContent: unknown = item.content ?? item.output ?? item.result
  const images: CodingNsAgentImageArtifact[] = []
  const textContent = Array.isArray(rawContent) ? rawContent.filter((part: unknown) => {
    if (!isToolRecord(part) || part.type !== 'image' || !isToolRecord(part.source) || part.source.type !== 'base64' || typeof part.source.data !== 'string') return true
    const mediaType: unknown = part.source.media_type
    images.push({
      type: 'image-artifact', data: part.source.data,
      ...(mediaType === 'image/png' || mediaType === 'image/jpeg' || mediaType === 'image/webp' || mediaType === 'image/gif' ? { mediaType } : {}),
    })
    return false
  }) : rawContent
  const content = serializeToolValue(images.length > 0 && Array.isArray(textContent) && textContent.length === 0 ? '' : textContent)
  const agentId = firstToolText(item.agentId, item.agent_id)
  const detail = serializeToolValue(item.detail)
  return {
    type: 'tool-event',
    toolName: firstToolText(item.name, item.toolName) ?? 'tool',
    callId,
    status: failed ? 'failed' : 'completed',
    ...(images.length > 0 ? { outputImages: images } : {}),
    ...(failed ? (content === undefined ? {} : { error: content }) : (content === undefined ? {} : { output: content })),
    ...(!failed && content !== undefined ? { outputMode: 'snapshot' as const } : {}),
    ...(agentId ? { agentId } : {}),
    ...(detail !== undefined ? { detail } : {}),
  }
}

type ClaudeUsageEvent = Extract<CodingNsAgentEvent, { type: 'usage' }>

interface ClaudeUsageState {
  modelId?: string
  contextTokens?: number
  contextWindow?: number
  settled?: ClaudeSettledUsage
  messageId?: string
  anonymousMessage?: number
  requestUsage?: ClaudeUsageEvent
  settledMessages?: Map<string, ClaudeSettledUsage>
}

interface ClaudeSettledUsage {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly totalTokens: number
}

function settleClaudeUsage(state: ClaudeUsageState, usage: ClaudeUsageEvent): ClaudeSettledUsage {
  const previous = state.settled
  const uncachedInputTokens = usage.uncachedInputTokens ?? usage.inputTokens
  const cacheReadTokens = usage.cacheReadTokens ?? 0
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0
  state.settled = {
    uncachedInputTokens: (previous?.uncachedInputTokens ?? 0) + uncachedInputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + usage.outputTokens,
    cacheReadTokens: (previous?.cacheReadTokens ?? 0) + cacheReadTokens,
    cacheWriteTokens: (previous?.cacheWriteTokens ?? 0) + cacheWriteTokens,
    totalTokens: (previous?.totalTokens ?? 0) + (usage.totalTokens ?? uncachedInputTokens + cacheReadTokens + cacheWriteTokens + usage.outputTokens),
  }
  return state.settled
}

/** Subtract only earlier DSH settlements, using disjoint input/cache buckets. */
function remainingClaudeUsage(usage: ClaudeUsageEvent, settled: ClaudeSettledUsage, minimum?: ClaudeUsageEvent): ClaudeUsageEvent {
  const inputTokens = Math.max(minimum?.uncachedInputTokens ?? minimum?.inputTokens ?? 0, (usage.uncachedInputTokens ?? usage.inputTokens) - settled.uncachedInputTokens)
  const outputTokens = Math.max(minimum?.outputTokens ?? 0, usage.outputTokens - settled.outputTokens)
  const cacheReadTokens = Math.max(minimum?.cacheReadTokens ?? 0, (usage.cacheReadTokens ?? 0) - settled.cacheReadTokens)
  const cacheWriteTokens = Math.max(minimum?.cacheWriteTokens ?? 0, (usage.cacheWriteTokens ?? 0) - settled.cacheWriteTokens)
  const fullInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  const hasCacheBreakdown = usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined
    || minimum?.cacheReadTokens !== undefined || minimum?.cacheWriteTokens !== undefined
  const totalTokens = hasCacheBreakdown || (minimum !== undefined && usage.totalTokens !== undefined) ? fullInputTokens + outputTokens
    : usage.totalTokens === undefined ? undefined : Math.max(0, usage.totalTokens - settled.totalTokens)
  const { cacheHitRate: _aggregateHitRate, ...rest } = usage
  return {
    ...rest, inputTokens, uncachedInputTokens: inputTokens, outputTokens,
    ...(usage.cacheReadTokens === undefined && minimum?.cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(usage.cacheWriteTokens === undefined && minimum?.cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...((usage.cacheReadTokens === undefined && minimum?.cacheReadTokens === undefined) || fullInputTokens === 0 ? {} : {
      cacheHitRate: Number((cacheReadTokens / fullInputTokens * 100).toFixed(4)),
    }),
  }
}

/** Keep the current request's context separate from cumulative result billing. */
function readClaudeUsage(
  value: Record<string, unknown>,
  event: Record<string, unknown>,
  input: CodingNsCliTurnInput,
  state: ClaudeUsageState,
): ClaudeUsageEvent | null {
  const message = isRecord(event.message) ? event.message : null
  if (value.type === 'assistant' || event.type === 'message_start') {
    const messageId = typeof message?.id === 'string' ? message.id : `anonymous-${state.anonymousMessage = (state.anonymousMessage ?? 0) + 1}`
    if (messageId !== state.messageId) delete state.requestUsage
    state.messageId = messageId
  }
  const rawUsage = message !== null && isRecord(message.usage)
    ? message.usage
    : isRecord(value.usage)
      ? value.usage
      : isRecord(event.usage)
        ? event.usage
        : null
  const usageInput = value.type === 'result' ? mergeClaudeModelUsageCache(rawUsage, value.modelUsage) : rawUsage
  if (usageInput === null) return null
  const modelId = typeof message?.model === 'string'
    ? message.model
    : typeof value.model === 'string'
      ? value.model
      : state.modelId ?? input.modelId
  if (modelId !== undefined) state.modelId = modelId
  const contextWindow = readClaudeContextWindow(value, event, modelId)
    ?? positiveNumber(usageInput.contextWindow ?? usageInput.context_window)
    ?? state.contextWindow
  const parsed = usageChunk({
    ...usageInput,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(value.type === 'result' && state.contextTokens !== undefined ? { contextTokens: state.contextTokens } : {}),
  })
  if (parsed?.type !== 'usage') return null
  if (contextWindow !== undefined) state.contextWindow = contextWindow
  if (parsed.contextTokens !== undefined) state.contextTokens = parsed.contextTokens
  else if ((value.type === 'assistant' || event.type === 'message_start' || event.type === 'message_delta')
    && (typeof usageInput.input_tokens === 'number' || typeof usageInput.inputTokens === 'number'
      || parsed.cacheReadTokens !== undefined || parsed.cacheWriteTokens !== undefined)) {
    // Anthropic input tokens exclude both cache buckets. Result usage sums requests.
    const previous = state.requestUsage
    state.contextTokens = (firstNumber(usageInput.input_tokens, usageInput.inputTokens) ?? previous?.inputTokens ?? 0)
      + (parsed.cacheReadTokens ?? previous?.cacheReadTokens ?? 0) + (parsed.cacheWriteTokens ?? previous?.cacheWriteTokens ?? 0)
  }
  if (value.type !== 'result') {
    const previous = state.requestUsage
    const inputTokens = firstNumber(usageInput.input_tokens, usageInput.inputTokens) ?? previous?.inputTokens ?? parsed.inputTokens
    const merged = {
      ...previous, ...parsed,
      inputTokens,
      ...(parsed.uncachedInputTokens === undefined && previous?.uncachedInputTokens === undefined ? {} : { uncachedInputTokens: inputTokens }),
      outputTokens: firstNumber(usageInput.output_tokens, usageInput.outputTokens) ?? previous?.outputTokens ?? parsed.outputTokens,
    }
    const { totalTokens, cacheHitRate: _cacheHitRate, ...buckets } = merged
    const fullInputTokens = inputTokens + (merged.cacheReadTokens ?? 0) + (merged.cacheWriteTokens ?? 0)
    const normalized = usageChunk({
      ...buckets,
      ...(totalTokens === undefined ? {} : { totalTokens: fullInputTokens + merged.outputTokens }),
    })
    state.requestUsage = normalized?.type === 'usage' ? normalized : merged
  }
  const messageSettled = state.messageId === undefined ? undefined : state.settledMessages?.get(state.messageId)
  const requestUsage = value.type === 'result' ? parsed : state.requestUsage ?? parsed
  let usage = input.splitToolSteps && messageSettled !== undefined ? remainingClaudeUsage(requestUsage, messageSettled) : requestUsage
  if (value.type === 'result' && state.settled !== undefined) {
    usage = remainingClaudeUsage(parsed, state.settled)
    // Already-published estimates cannot be retracted. Keep the latest request's
    // uncharged buckets as a floor, without dropping aggregate subagent billing.
    if (state.requestUsage !== undefined) {
      const request = messageSettled === undefined ? state.requestUsage : remainingClaudeUsage(state.requestUsage, messageSettled)
      usage = remainingClaudeUsage(parsed, state.settled, request)
    }
  }
  return enrichClaudeUsage(usage, state)
}

const claudeCacheReadKeys = [
  'cacheReadTokens', 'cachedReadTokens', 'cache_read_tokens', 'cached_read_tokens', 'cache_read_input_tokens',
  'cachedInputTokens', 'cached_input_tokens', 'cachedContentTokenCount', 'cacheReadInputTokens',
]
const claudeCacheWriteKeys = [
  'cacheWriteTokens', 'cacheCreationTokens', 'cache_write_tokens', 'cache_creation_tokens', 'cache_write_input_tokens',
  'cache_creation_input_tokens', 'cacheCreationInputTokens',
]

/** Prefer the turn totals, filling omitted or zero cache buckets from all billed models. */
function mergeClaudeModelUsageCache(
  usage: Record<string, unknown> | null,
  modelUsage: unknown,
): Record<string, unknown> | null {
  const models = isRecord(modelUsage) ? Object.values(modelUsage).filter(isRecord) : []
  const resultCacheRead = firstNumber(...claudeCacheReadKeys.map(key => usage?.[key]))
  const resultCacheWrite = firstNumber(...claudeCacheWriteKeys.map(key => usage?.[key]))
  const cacheReadTokens = positiveNumber(resultCacheRead) ?? sumClaudeModelTokens(models, claudeCacheReadKeys) ?? resultCacheRead
  const cacheWriteTokens = positiveNumber(resultCacheWrite) ?? sumClaudeModelTokens(models, claudeCacheWriteKeys) ?? resultCacheWrite
  const inputTokens = firstNumber(
    usage?.uncachedInputTokens, usage?.uncached_input_tokens, usage?.inputTokens, usage?.input_tokens,
    usage?.prompt_tokens, usage?.promptTokenCount,
  ) ?? sumClaudeModelTokens(models, ['inputTokens', 'input_tokens'])
  const outputTokens = firstNumber(usage?.outputTokens, usage?.output_tokens, usage?.completion_tokens, usage?.candidatesTokenCount)
    ?? sumClaudeModelTokens(models, ['outputTokens', 'output_tokens'])
  const hasCacheBreakdown = cacheReadTokens !== undefined || cacheWriteTokens !== undefined
  if (!hasCacheBreakdown && inputTokens === undefined && outputTokens === undefined) return usage
  return {
    ...usage,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(hasCacheBreakdown ? { uncachedInputTokens: inputTokens ?? 0, cacheReadTokens, cacheWriteTokens } : {}),
    ...(hasCacheBreakdown || usage === null ? {
      totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
    } : {}),
  }
}

function sumClaudeModelTokens(models: readonly Record<string, unknown>[], keys: readonly string[]): number | undefined {
  let total: number | undefined
  for (const model of models) {
    const count = firstNumber(...keys.map(key => model[key]))
    if (count !== undefined) total = (total ?? 0) + count
  }
  return total
}

function firstNumber(...values: readonly unknown[]): number | undefined {
  return values.find((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

/** Only provider facts may anchor native usage; catalog hints stay in request/context. */
function readClaudeContextWindow(
  value: Record<string, unknown>,
  event: Record<string, unknown>,
  modelId: string | undefined,
): number | undefined {
  const direct = positiveNumber(value.contextWindow) ?? positiveNumber(event.contextWindow)
  if (direct !== undefined) return direct
  for (const source of [value.modelUsage, event.modelUsage]) {
    if (!isRecord(source)) continue
    const entries = Object.values(source)
    const item = (modelId === undefined ? undefined : source[modelId])
      ?? (entries.length === 1 ? entries[0] : undefined)
    if (!isRecord(item)) continue
    const contextWindow = positiveNumber(item.contextWindow ?? item.context_window)
    if (contextWindow !== undefined) return contextWindow
  }
  return undefined
}

function enrichClaudeUsage(event: ClaudeUsageEvent, { contextWindow, contextTokens }: ClaudeUsageState): ClaudeUsageEvent {
  return {
    ...event,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(event.contextUsageRatio === undefined && contextTokens !== undefined && contextWindow !== undefined
      ? { contextUsageRatio: Number(Math.min(1, contextTokens / contextWindow).toFixed(6)) }
      : {}),
  }
}

/** Claude 的错误结果使用 `is_error` + `result`，不是通用的 `error` 字段。 */
function readClaudeFailure(value: Record<string, unknown>, event: Record<string, unknown>): { message: string; code?: string } | null {
  const isError = value.is_error === true || value.isError === true || event.is_error === true || event.isError === true
  if (!isError) return null
  const errors = Array.isArray(value.errors) ? value.errors : Array.isArray(event.errors) ? event.errors : []
  const candidates = [value.result, event.result, value.error, event.error,
    errors.filter((error): error is string => typeof error === 'string' && error.trim() !== '').join('\n')]
  const message = candidates
    .map((candidate) => {
      if (typeof candidate === 'string') return candidate.trim()
      if (!isRecord(candidate)) return ''
      return [candidate.message, candidate.detail, candidate.description, candidate.error]
        .find((item): item is string => typeof item === 'string' && item.trim() !== '')?.trim() ?? ''
    })
    .find((candidate) => candidate !== '') ?? 'Claude Code returned an error result'
  const rawCode = value.api_error_status ?? event.api_error_status ?? value.code ?? event.code
  const code = typeof rawCode === 'number' && Number.isFinite(rawCode)
    ? String(rawCode)
    : typeof rawCode === 'string' && rawCode.trim() !== ''
      ? rawCode.trim()
      : undefined
  return code === undefined ? { message } : { message, code }
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** 把 DSH 的生效权限映射到 Claude Code 公开的 permission-mode。 */
function claudePermissionArgs(permission: CodingNsCliTurnInput['permission']): readonly string[] {
  if (permission?.sandboxMode === 'danger-full-access'
    && (permission.approvalPolicy === 'never' || permission.nativeApprovalMode === 'full-access-confirm')) {
    return ['--permission-mode', 'bypassPermissions']
  }
  if (permission?.sandboxMode === 'workspace-write' && permission.approvalPolicy === 'never') return ['--permission-mode', 'acceptEdits']
  if (permission?.sandboxMode === 'read-only') return ['--permission-mode', 'plan']
  if (permission?.approvalPolicy === 'ask' && permission.sandboxMode !== undefined) return ['--permission-mode', 'manual']
  // 缺省字段表示 Host 尚未读到权限事实；不猜测为 bypass，沿用 Claude 的默认审批。
  return []
}

function readClaudeQuestionKey(input: Record<string, unknown>, question: CodingNsAgentQuestion, _index: number): string {
  // Claude SDK 的 AskUserQuestion answers 以完整 question 文本为键，而不是 DSH
  // 侧生成的 question-N ID。保留 Provider 原文，避免回答被 CLI 丢弃。
  const source = Array.isArray(input.questions) ? input.questions : []
  for (const item of source) {
    if (!isRecord(item)) continue
    if (typeof item.question === 'string' && item.question.trim() === question.question) return item.question
  }
  return question.question
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 简短别名，便于按适配器名称装配。 */
export { ClaudeCodeDriver as ClaudeDriver }
