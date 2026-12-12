import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, normalize, relative, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { readService } from '../dsh-capabilities/host/session-deletion-adapter.js'
import type { SessionChangedFiles } from '../shared/contracts/file-management.js'
import type { CodingNsHostServices } from './features/types.js'

const ZSTD_FRAME_MAGIC = 0xFD2FB528
const ZSTD_SKIPPABLE_MAGIC_MASK = 0xFFFFFFF0
const ZSTD_SKIPPABLE_MAGIC_PREFIX = 0x184D2A50

const PATH_KEYS = new Set([
  'path', 'paths', 'filepath', 'file_path', 'target_file', 'targetfile',
  'srcpath', 'src_path', 'dstpath', 'dst_path', 'oldpath', 'old_path', 'newpath', 'new_path',
  'sourcepath', 'source_path', 'targetpath', 'target_path',
  'source', 'destination', 'from', 'to',
])

const MUTATING_TOOL_NAMES = new Set([
  'write', 'write_file', 'file_write', 'create', 'create_file', 'new_file',
  'edit', 'edit_file', 'file_edit', 'search_replace', 'str_replace', 'string_replace',
  'apply_patch', 'apply_patch_file', 'patch',
  'delete', 'delete_file', 'file_delete', 'remove', 'remove_file',
  'rename', 'rename_file', 'file_rename', 'move', 'move_file', 'file_move',
  'copy', 'copy_file', 'file_copy', 'mkdir', 'make_directory', 'create_directory',
  'peer_workspace_write', 'peer_workspace_edit',
])

interface ToolCallRecord {
  name: string
  input?: unknown
}

/** 优先从 DSH 原生 Session 事件读取，原生事件不可用时回退到 JSONL。 */
export async function readSessionChangedFiles(
  services: CodingNsHostServices,
  sessionId: string,
  workspaceRoot: string,
): Promise<SessionChangedFiles> {
  return { paths: [...await collectSessionPaths(services, sessionId, workspaceRoot)].sort() }
}

/**
 * 会话成功写入过的文件的绝对路径，按最近一次写入的先后排列（最后一项最新），不限于某个工作区。
 *
 * 外部 Agent 常把 worktree 建在仓库目录之外，会话的工作目录记录不会变化，
 * 写入路径是判断它实际在哪个检出里工作的唯一线索。只收录绝对路径；
 * 相对路径需要会话当时的目录才能还原，这里不猜。
 */
export async function readSessionWrittenPaths(services: CodingNsHostServices, sessionId: string): Promise<readonly string[]> {
  return [...await collectSessionPaths(services, sessionId, null)]
}

const MAX_PERSISTED_LOG_CACHE_ENTRIES = 64

interface LivePathCacheEntry {
  readonly eventCount: number
  readonly lastEvent: unknown
  readonly paths: readonly string[]
}

interface PersistedLogCacheEntry {
  readonly mtimeMs: number
  readonly size: number
  readonly paths: readonly string[]
}

const liveSessionPathCache = new WeakMap<object, Map<string, LivePathCacheEntry>>()
const persistedLogPathCache = new Map<string, PersistedLogCacheEntry>()

function extractLiveToolPaths(session: unknown, root: string | null): Set<string> {
  const events = snapshotEvents(session)
  if (!isRecord(session)) return extractToolPaths(events, root)
  const rootKey = root ?? ''
  let perRoot = liveSessionPathCache.get(session)
  const cached = perRoot?.get(rootKey)
  const lastEvent = events.length > 0 ? events[events.length - 1] : undefined
  if (cached !== undefined && cached.eventCount === events.length && cached.lastEvent === lastEvent) {
    return new Set(cached.paths)
  }
  const paths = extractToolPaths(events, root)
  if (perRoot === undefined) {
    perRoot = new Map()
    liveSessionPathCache.set(session, perRoot)
  }
  perRoot.set(rootKey, { eventCount: events.length, lastEvent, paths: [...paths] })
  return paths
}

async function readPersistedLogToolPaths(jsonlPath: string, root: string | null): Promise<Set<string>> {
  const cacheKey = `${jsonlPath}\0${root ?? ''}`
  try {
    const info = await stat(jsonlPath)
    const cached = persistedLogPathCache.get(cacheKey)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return new Set(cached.paths)
    }
    const bytes = await readFile(jsonlPath)
    const content = /\.zstd$/iu.test(jsonlPath) ? decodeZstdLog(bytes) : bytes.toString('utf8')
    const events = content.split(/\r?\n/u).flatMap((line) => {
      if (line.trim() === '') return []
      try {
        const parsed: unknown = JSON.parse(line)
        return [parsed]
      } catch {
        return []
      }
    })
    const paths = extractToolPaths(events, root)
    persistedLogPathCache.delete(cacheKey)
    persistedLogPathCache.set(cacheKey, { mtimeMs: info.mtimeMs, size: info.size, paths: [...paths] })
    if (persistedLogPathCache.size > MAX_PERSISTED_LOG_CACHE_ENTRIES) {
      persistedLogPathCache.delete(persistedLogPathCache.keys().next().value!)
    }
    return paths
  } catch {
    persistedLogPathCache.delete(cacheKey)
    // JSONL/Zstd 是降级数据源；文件不存在、损坏或不可读时保持可解释的空结果。
    return new Set()
  }
}

async function collectSessionPaths(
  services: CodingNsHostServices,
  sessionId: string,
  workspaceRoot: string | null,
): Promise<Set<string>> {
  const root = workspaceRoot === null ? null : resolve(workspaceRoot)
  let session = services.nativeSessions?.get(sessionId)
  const livePaths = extractLiveToolPaths(session, root)
  if (livePaths.size > 0) return livePaths

  // DSH 重启后尚未激活的会话不在内存 SessionStore 中；优先通过原生只读查询读取完整日志。
  // 已在内存中的活跃会话跳过 sessionQuery.observeSession，避免触发上游对全量事件的 structuredClone。
  if (session === undefined) {
    const queriedEvents = await readPassiveSessionEvents(services.dshContext, sessionId)
    if (queriedEvents !== undefined) {
      const queriedPaths = extractToolPaths(queriedEvents, root)
      if (queriedPaths.size > 0) return queriedPaths
    }
  }

  if (session === undefined && services.nativeSessions?.listRemote !== undefined) {
    try {
      const candidates = await services.nativeSessions.listRemote()
      session = candidates.find((candidate) => sessionIdentity(candidate) === sessionId)
    } catch {
      // 原生列表接口不可用时继续走持久化文件降级。
    }
    const remotePaths = extractLiveToolPaths(session, root)
    if (remotePaths.size > 0) return remotePaths
  }

  const jsonlPath = findJsonlReference(session) ?? await findPersistedLogPath(services.dshContext, sessionId)
  if (jsonlPath === undefined) return new Set()
  return readPersistedLogToolPaths(jsonlPath, root)
}

/** 经 DSH 原生 sessionQuery 被动读取未激活会话事件，不触发会话激活或写租约。 */
async function readPassiveSessionEvents(dshContext: unknown, sessionId: string): Promise<readonly unknown[] | undefined> {
  const sessionQuery = readService(dshContext, 'sessionQuery')
  if (!isRecord(sessionQuery)) return undefined
  if (typeof sessionQuery.observeSession === 'function') {
    try {
      const observation: unknown = await (sessionQuery.observeSession as (
        id: string,
        options?: { readonly projectionMode?: 'none' | 'all' },
      ) => Promise<unknown>)(sessionId, { projectionMode: 'none' })
      try {
        if (isRecord(observation) && Array.isArray(observation.events)) return observation.events
      } finally {
        disposeObservation(observation)
      }
    } catch {
      // 查询失败时继续尝试其他被动读取路径。
    }
  }
  if (typeof sessionQuery.readSession === 'function') {
    try {
      const loaded: unknown = await (sessionQuery.readSession as (id: string) => Promise<unknown>)(sessionId)
      if (isRecord(loaded) && Array.isArray(loaded.events)) return loaded.events
    } catch {
      // 读取失败时回退到持久化文件定位。
    }
  }
  return undefined
}

function disposeObservation(observation: unknown): void {
  if (!isRecord(observation)) return
  try {
    const symbolDispose = Reflect.get(observation, Symbol.dispose)
    if (typeof symbolDispose === 'function') {
      (symbolDispose as () => void).call(observation)
      return
    }
    if (typeof observation.dispose === 'function') (observation.dispose as () => void)()
  } catch {
    // 租约释放异常不覆盖已读取结果。
  }
}

async function findPersistedLogPath(dshContext: unknown, sessionId: string): Promise<string | undefined> {
  const persistence = readService(dshContext, 'sessionPersistence')
  if (!isRecord(persistence) || typeof persistence.stat !== 'function') return undefined
  try {
    const snapshot: unknown = await (persistence.stat as (id: string) => Promise<unknown>)(sessionId)
    if (!isRecord(snapshot)) return undefined
    const location = isRecord(snapshot.location) ? snapshot.location : undefined
    if (typeof location?.path === 'string' && /\.jsonl(?:\.zstd)?$/iu.test(location.path.trim())) {
      return location.path.trim()
    }
    return findJsonlReference(snapshot)
  } catch {
    return undefined
  }
}

/**
 * 按 RFC 8878 边界解包 DSH 多帧拼接的 `.jsonl.zstd` 会话日志。
 * 若末尾存在未写完的截断帧，保留前面所有完整帧而不整份失败。
 */
function decodeZstdLog(bytes: Buffer): string {
  const chunks: Buffer[] = []
  let offset = 0
  while (offset + 4 <= bytes.length) {
    const magic = bytes.readUInt32LE(offset)
    if (((magic & ZSTD_SKIPPABLE_MAGIC_MASK) >>> 0) === ZSTD_SKIPPABLE_MAGIC_PREFIX) {
      if (offset + 8 > bytes.length) break
      const frameSize = bytes.readUInt32LE(offset + 4)
      const end = offset + 8 + frameSize
      if (end > bytes.length) break
      offset = end
      continue
    }
    if (magic !== ZSTD_FRAME_MAGIC) break
    const end = scanZstdFrameEnd(bytes, offset)
    if (end === null) break
    chunks.push(zstdDecompressSync(bytes.subarray(offset, end)))
    offset = end
  }
  return Buffer.concat(chunks).toString('utf8')
}

function scanZstdFrameEnd(bytes: Buffer, start: number): number | null {
  let offset = start + 4
  if (offset >= bytes.length) return null
  const descriptor = bytes[offset++]!
  if ((descriptor & 0x18) !== 0) return null
  const fcsFlag = descriptor >>> 6
  const singleSegment = (descriptor & 0x20) !== 0
  const contentChecksum = (descriptor & 0x04) !== 0
  const dictIdFlag = descriptor & 0x03
  const windowBytes = singleSegment ? 0 : 1
  const dictIdBytes = dictIdFlag === 3 ? 4 : dictIdFlag
  const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag)
  offset += windowBytes + dictIdBytes + fcsBytes
  if (offset > bytes.length) return null
  for (;;) {
    if (offset + 3 > bytes.length) return null
    const header = bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)
    offset += 3
    const lastBlock = (header & 1) !== 0
    const blockType = (header >>> 1) & 3
    if (blockType === 3) return null
    const blockSize = header >>> 3
    const payloadSize = blockType === 1 ? 1 : blockSize
    offset += payloadSize
    if (offset > bytes.length) return null
    if (lastBlock) break
  }
  if (contentChecksum) {
    offset += 4
    if (offset > bytes.length) return null
  }
  return offset
}

function snapshotEvents(value: unknown): readonly unknown[] {
  if (!isRecord(value)) return []
  if (typeof value.snapshotEvents === 'function') {
    try {
      const events: unknown = value.snapshotEvents()
      if (Array.isArray(events)) return events
    } catch {
      // 单个会话损坏时继续尝试其内嵌事件数组。
    }
  }
  return Array.isArray(value.events) ? value.events : []
}

function extractToolPaths(events: readonly unknown[], workspaceRoot: string | null): Set<string> {
  const paths = new Set<string>()
  const calls = new Map<string, ToolCallRecord>()
  const callsWithoutId: ToolCallRecord[] = []
  for (const candidate of events) {
    const event = isRecord(candidate) ? candidate : undefined
    if (event === undefined) continue
    const data = isRecord(event.data) ? event.data : event
    if (event.type === 'assistant/message') {
      registerAssistantToolCalls(data, calls, callsWithoutId)
      continue
    }
    if (event.type === 'tool/call') {
      registerToolCall(data, calls, callsWithoutId)
      continue
    }
    if (event.type !== 'tool/result') continue

    const message = isRecord(data.message) ? data.message : undefined
    const callId = toolCallId(data) ?? toolCallId(message)
    const call = callId === undefined
      ? callsWithoutId.shift()
      : calls.get(callId)
    if (!isSuccessfulToolResult(data, message)) continue

    // DSH 原生 edit/write 结果会把真实变更放在 meta.diffs。Diff 本身已经
    // 是“成功写入”的事实，即使历史里缺少对应的 tool/call 也可以安全使用。
    collectResultDiffPaths(data, message, workspaceRoot, paths)
    collectNestedMutationPaths(call?.input, workspaceRoot, paths)
    collectNestedMutationPaths(data, workspaceRoot, paths)

    const toolName = call?.name ?? toolNameFrom(data, message)
    if (toolName !== undefined && isMutatingTool(toolName)) {
      collectInputPaths(call?.input, workspaceRoot, paths)
    }
  }
  return paths
}

function registerAssistantToolCalls(
  data: Record<string, unknown>,
  calls: Map<string, ToolCallRecord>,
  callsWithoutId: ToolCallRecord[],
): void {
  const message = isRecord(data.message) ? data.message : undefined
  const content = message?.content
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'tool-call') continue
    registerToolCall(block, calls, callsWithoutId)
  }
}

function registerToolCall(
  value: Record<string, unknown>,
  calls: Map<string, ToolCallRecord>,
  callsWithoutId: ToolCallRecord[],
): void {
  const name = toolNameFrom(value)
  if (name === undefined) return
  const input = value.arguments ?? value.input ?? value.params ?? value.parameters
  const callId = toolCallId(value)
  if (callId === undefined) {
    callsWithoutId.push({ name, ...(input === undefined ? {} : { input }) })
    return
  }
  const previous = calls.get(callId)
  calls.set(callId, {
    name,
    ...(input === undefined ? previous?.input === undefined ? {} : { input: previous.input } : { input }),
  })
}

function toolCallId(value: Record<string, unknown> | undefined): string | undefined {
  if (value === undefined) return undefined
  for (const key of ['callId', 'callID', 'toolCallId', 'tool_call_id', 'id']) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  const source = isRecord(value.source) ? value.source : undefined
  const sourceId = source?.callId
  return typeof sourceId === 'string' && sourceId.trim() !== '' ? sourceId.trim() : undefined
}

function toolNameFrom(...values: readonly (Record<string, unknown> | undefined)[]): string | undefined {
  for (const value of values) {
    if (value === undefined) continue
    for (const key of ['name', 'tool', 'toolName', 'tool_name']) {
      const candidate = value[key]
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
    }
  }
  return undefined
}

function isSuccessfulToolResult(data: Record<string, unknown>, message: Record<string, unknown> | undefined): boolean {
  if (data.isError === true || message?.isError === true) return false
  if (hasError(data.error) || hasError(message?.error)) return false
  for (const value of [data.status, message?.status]) {
    if (typeof value !== 'string') continue
    const status = value.trim().toLowerCase()
    if (['failed', 'failure', 'error', 'cancelled', 'canceled', 'aborted'].includes(status)) return false
  }
  return true
}

function hasError(value: unknown): boolean {
  if (value === undefined || value === null) return false
  return typeof value !== 'string' || value.trim() !== ''
}

function isMutatingTool(value: string): boolean {
  // Older Grok projections persisted display titles as tool names. Recover
  // their arguments without treating the title itself as evidence of a path.
  const normalized = value.trim()
    .replace(/^(Edit|Write) `[^`]+`$/u, '$1')
    .replace(/([a-z])([A-Z])/gu, '$1_$2')
    .toLowerCase()
    .replace(/[\s-]+/gu, '_')
  return MUTATING_TOOL_NAMES.has(normalized)
}

function collectResultDiffPaths(
  data: Record<string, unknown>,
  message: Record<string, unknown> | undefined,
  workspaceRoot: string | null,
  paths: Set<string>,
): void {
  for (const value of [data.meta, data.metadata, message?.meta, message?.metadata]) {
    collectDiffPaths(value, workspaceRoot, paths)
  }
}

function collectDiffPaths(value: unknown, workspaceRoot: string | null, paths: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectDiffPaths(item, workspaceRoot, paths)
    return
  }
  if (!isRecord(value)) return
  const diffs = value.diffs
  if (Array.isArray(diffs)) {
    for (const diff of diffs) collectDiffEntryPaths(diff, workspaceRoot, paths)
  }
}

function collectDiffEntryPaths(value: unknown, workspaceRoot: string | null, paths: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectDiffEntryPaths(item, workspaceRoot, paths)
    return
  }
  if (!isRecord(value)) return
  for (const key of ['path', 'oldPath', 'old_path', 'newPath', 'new_path']) {
    const candidate = value[key]
    if (typeof candidate === 'string') addPath(candidate, workspaceRoot, paths)
  }
}

function collectNestedMutationPaths(value: unknown, workspaceRoot: string | null, paths: Set<string>): void {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return
    try { collectNestedMutationPaths(JSON.parse(trimmed) as unknown, workspaceRoot, paths) } catch {
      // 工具参数不是 JSON 时没有可安全判断的嵌套调用。
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNestedMutationPaths(item, workspaceRoot, paths)
    return
  }
  if (!isRecord(value)) return
  for (const key of ['toolCalls', 'tool_calls']) {
    const nested = value[key]
    if (!Array.isArray(nested)) continue
    for (const item of nested) {
      if (!isRecord(item)) continue
      const name = toolNameFrom(item)
      if (name === undefined || !isMutatingTool(name) || !isSuccessfulNestedTool(item)) continue
      collectInputPaths(item.input ?? item.arguments ?? item.params, workspaceRoot, paths)
      collectResultDiffPaths(item, undefined, workspaceRoot, paths)
    }
  }
}

function isSuccessfulNestedTool(value: Record<string, unknown>): boolean {
  if (value.isError === true || hasError(value.error)) return false
  const status = typeof value.status === 'string' ? value.status.trim().toLowerCase() : ''
  return !['failed', 'failure', 'error', 'cancelled', 'canceled', 'aborted'].includes(status)
}

function collectInputPaths(value: unknown, workspaceRoot: string | null, paths: Set<string>): void {
  if (typeof value !== 'string') {
    if (Array.isArray(value)) {
      for (const item of value) collectInputPaths(item, workspaceRoot, paths)
      return
    }
    if (isRecord(value)) {
      for (const [key, nested] of Object.entries(value)) {
        if (PATH_KEYS.has(key.toLowerCase())) collectPathValues(nested, workspaceRoot, paths)
        else collectInputPaths(nested, workspaceRoot, paths)
      }
    }
    return
  }
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    for (const line of trimmed.split(/\r?\n/u)) {
      const match = /^\*\*\* (?:Update|Add|Delete) File:\s+(.+)$/u.exec(line)
        ?? /^\*\*\* Move to:\s+(.+)$/u.exec(line)
      if (match?.[1] !== undefined) addPath(match[1], workspaceRoot, paths)
    }
    return
  }
  try { collectInputPaths(JSON.parse(trimmed) as unknown, workspaceRoot, paths) } catch {
    // 工具参数不是 JSON 时只使用 apply_patch 文本格式。
  }
}

function collectPathValues(value: unknown, workspaceRoot: string | null, paths: Set<string>): void {
  if (typeof value === 'string') {
    addPath(value, workspaceRoot, paths)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPathValues(item, workspaceRoot, paths)
    return
  }
  if (isRecord(value)) {
    for (const nested of Object.values(value)) collectPathValues(nested, workspaceRoot, paths)
  }
}

function addPath(value: string, workspaceRoot: string | null, paths: Set<string>): void {
  const trimmed = value.trim().replace(/^['"]+|['"]+$/gu, '')
  if (trimmed === '' || trimmed === '.' || trimmed === './') return
  if (workspaceRoot === null) {
    // 不属于任何工作区的查询：只有绝对路径能还原，相对路径需要会话当时的目录，这里不猜。
    if (!isAbsolute(trimmed)) return
    const absolute = normalize(trimmed)
    paths.delete(absolute)
    paths.add(absolute)
    return
  }
  const candidate = isAbsolute(trimmed) ? normalize(trimmed) : resolve(workspaceRoot, trimmed)
  const relativePath = relative(workspaceRoot, candidate).replaceAll('\\', '/')
  if (relativePath === '' || relativePath.startsWith('../') || isAbsolute(relativePath)) return
  const normalized = relativePath.replace(/^\.\//u, '')
  paths.delete(normalized)
  paths.add(normalized)
}

/**
 * 在会话对象里找 JSONL 日志路径。
 *
 * 顶层可能是 DSH 的 Session 类实例，只读它自己的几个字段；往下递归只进普通数据对象。
 * Session 内部挂着 cordis Context 代理，读取未注入的属性会直接抛
 * `cannot get property "x" without inject`，所以类实例、代理一律不往里翻。
 */
function findJsonlReference(value: unknown, depth = 0): string | undefined {
  if (depth > 5 || !isRecord(value)) return undefined
  if (depth > 0 && !isPlainObject(value)) return undefined
  for (const key of ['rawStoreRef', 'jsonlPath', 'sessionPath', 'filePath']) {
    const candidate = safeRead(value, key)
    if (typeof candidate === 'string' && /\.jsonl(?:\.zstd)?$/u.test(candidate.trim())) return candidate.trim()
  }
  let nestedValues: unknown[]
  try {
    nestedValues = Object.values(value)
  } catch {
    return undefined
  }
  for (const nested of nestedValues) {
    const result = findJsonlReference(nested, depth + 1)
    if (result !== undefined) return result
  }
  return undefined
}

function isPlainObject(value: Record<string, unknown>): boolean {
  try {
    const prototype: unknown = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
  } catch {
    return false
  }
}

function safeRead(value: Record<string, unknown>, key: string): unknown {
  try {
    return value[key]
  } catch {
    return undefined
  }
}

function sessionIdentity(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  for (const key of ['sessionId', 'id']) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  const header = value.header
  return isRecord(header) && typeof header.id === 'string' ? header.id.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
