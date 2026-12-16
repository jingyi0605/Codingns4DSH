import { open, readdir, stat, type FileHandle } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { dirname, join } from 'node:path'
import { createZstdDecompress } from 'node:zlib'
import type { CodingNsCliSessionProbeInput, CodingNsCliSessionProbeResult } from './driver.js'

export interface StoredSessionProbeOptions {
  readonly roots: readonly string[]
  readonly matches: (path: string, entry: Dirent, providerSessionId: string) => boolean
  readonly validate: (path: string, providerSessionId: string) => Promise<boolean | 'inconclusive'>
  readonly maxDepth?: number
}

/**
 * 在 Provider 的权威存储中只读查找会话。只有精确引用不存在，或成功扫描过
 * 至少一个权威根目录仍未找到时，才返回 missing。
 */
export async function probeStoredSession(
  input: CodingNsCliSessionProbeInput,
  options: StoredSessionProbeOptions,
): Promise<CodingNsCliSessionProbeResult> {
  const providerSessionId = input.providerSessionId?.trim()
  if (!providerSessionId) return { state: 'unknown', reason: '缺少 Provider 会话标识' }
  throwIfAborted(input.signal)

  const rawStoreRef = input.rawStoreRef?.trim()
  let exactHintFailure: CodingNsCliSessionProbeResult | undefined
  let inconclusiveHint = false
  // rawStoreRef 只是 hint。Provider 可能移动文件，也可能复用旧路径；ENOENT、
  // 内容不匹配或损坏都必须继续扫描权威 roots，找到后再更新引用。
  if (rawStoreRef) {
    const exactResult = await validateCandidate(rawStoreRef, providerSessionId, options.validate, true, input.signal)
    if (exactResult === 'inconclusive') {
      inconclusiveHint = true
    } else {
      if (exactResult.state === 'available' || exactResult.state === 'unreachable' || exactResult.state === 'unknown') return exactResult
      exactHintFailure = exactResult
    }
  }

  let accessibleRoots = 0
  const candidates: string[] = []
  for (const root of options.roots) {
    try {
      throwIfAborted(input.signal)
      const entries = await walk(root, options.maxDepth ?? 6, input.signal, input.bypassDirectoryCache === true)
      accessibleRoots += 1
      for (const entry of entries) if (options.matches(entry.path, entry.entry, providerSessionId)) candidates.push(entry.path)
    } catch (error) {
      throwIfAborted(input.signal)
      if (errorCode(error) === 'ENOENT') continue
      if (isAccessError(error)) return { state: 'unreachable', reason: '无法读取 Provider 会话存储' }
      return { state: 'unknown', reason: 'Provider 会话存储探测失败' }
    }
  }

  let sawInconclusive = inconclusiveHint
  let sawCorrupt = false
  for (const candidate of candidates) {
    if (inconclusiveHint && candidate === rawStoreRef) continue
    const result = await validateCandidate(candidate, providerSessionId, options.validate, false, input.signal)
    if (result === 'inconclusive') {
      sawInconclusive = true
      continue
    }
    if (result.state === 'available') return result
    if (result.state === 'unreachable' || result.state === 'unknown') return result
    if (result.state === 'corrupt') sawCorrupt = true
  }
  if (sawInconclusive) return { state: 'unknown', reason: '未在探测范围内找到 Provider 会话标识' }
  if (candidates.length === 0) {
    if (exactHintFailure?.state === 'corrupt') return exactHintFailure
    return accessibleRoots > 0
      ? { state: 'missing', reason: 'Provider 会话存储中不存在该会话' }
      : exactHintFailure ?? { state: 'unknown', reason: 'Provider 会话存储不存在或尚未初始化' }
  }
  return sawCorrupt
    ? { state: 'corrupt', reason: 'Provider 会话记录无法验证' }
    : { state: 'missing', reason: 'Provider 会话记录已被删除' }
}

/** 读取 JSONL 第一条非空记录，限制读取量，避免为一次探测加载完整历史。 */
export async function readFirstJsonRecord(path: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let bytesRead = 0
    if (path.endsWith('.jsonl.zst')) {
      const decompressed = await readZstdPrefix(handle, buffer, signal)
      if (decompressed === null) return null
      bytesRead = decompressed
    } else {
      bytesRead = (await handle.read(buffer, 0, buffer.length, 0)).bytesRead
    }
    const line = new TextDecoder().decode(buffer.subarray(0, bytesRead)).split(/\r?\n/u).find((value) => value.trim() !== '')
    if (line === undefined) return null
    const value: unknown = JSON.parse(line)
    return isRecord(value) ? value : null
  } finally {
    await handle.close()
  }
}

function hasFirstJsonLine(buffer: Buffer, bytesRead: number): boolean {
  return buffer.subarray(0, bytesRead).toString('utf8').trimStart().includes('\n')
}

/**
 * 读取最多 128 KiB 的 zstd 压缩前缀并解压至 buffer（最多 64 KiB）或首个完整换行符。
 *
 * Node 24.9.0 的 createZstdDecompress 在单个帧结束后即终止流，不会自动继续解后续拼接帧；
 * 因此按 decoder.bytesWritten 推进偏移逐帧解压，同时兼容单帧和多帧拼接的 .jsonl.zst。
 */
async function readZstdPrefix(handle: FileHandle, buffer: Buffer, signal?: AbortSignal): Promise<number | null> {
  const compressed = Buffer.allocUnsafe(128 * 1024)
  let compressedLength = 0
  while (compressedLength < compressed.length) {
    throwIfAborted(signal)
    const { bytesRead } = await handle.read(compressed, compressedLength, compressed.length - compressedLength, compressedLength)
    if (bytesRead === 0) break
    compressedLength += bytesRead
  }
  const input = compressed.subarray(0, compressedLength)
  let offset = 0
  let bytesRead = 0
  while (offset < input.length && bytesRead < buffer.length && !hasFirstJsonLine(buffer, bytesRead)) {
    throwIfAborted(signal)
    const decoder = createZstdDecompress()
    const onAbort = (): void => { decoder.destroy(signal?.reason as Error) }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      decoder.end(input.subarray(offset))
      for await (const chunk of decoder) {
        bytesRead += (chunk as Buffer).copy(buffer, bytesRead)
        if (hasFirstJsonLine(buffer, bytesRead) || bytesRead === buffer.length) break
      }
      if (hasFirstJsonLine(buffer, bytesRead) || bytesRead === buffer.length) break
      const consumed = decoder.bytesWritten
      if (consumed <= 0) break
      offset += consumed
    } catch (error) {
      if (errorCode(error)?.startsWith('ZSTD_error_') || errorCode(error) === 'Z_BUF_ERROR') return null
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
      decoder.on('error', () => undefined)
      decoder.destroy()
    }
  }
  return bytesRead
}

export async function findJsonlRecord(
  path: string,
  matches: (record: Record<string, unknown>) => boolean,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  throwIfAborted(signal)
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(maxBytes)
    let offset = 0
    let lineStart = 0
    while (offset < maxBytes) {
      throwIfAborted(signal)
      const { bytesRead } = await handle.read(buffer, offset, Math.min(64 * 1024, maxBytes - offset), offset)
      throwIfAborted(signal)
      if (bytesRead === 0) break
      const end = offset + bytesRead
      const readBytes = buffer.subarray(0, end)
      for (let newline = readBytes.indexOf(0x0a, offset); newline !== -1; newline = readBytes.indexOf(0x0a, lineStart)) {
        const record = matchingJsonRecord(readBytes.toString('utf8', lineStart, newline), matches)
        if (record !== undefined) return record
        lineStart = newline + 1
      }
      offset = end
    }
    if (lineStart === offset) return undefined
    if (offset === maxBytes && (await handle.stat()).size > offset) return undefined
    throwIfAborted(signal)
    return matchingJsonRecord(buffer.toString('utf8', lineStart, offset), matches)
  } finally {
    await handle.close()
  }
}

function matchingJsonRecord(
  line: string,
  matches: (record: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  const trimmed = line.trim()
  if (trimmed === '') return undefined
  const value: unknown = JSON.parse(trimmed)
  return isRecord(value) && matches(value) ? value : undefined
}

/** 将文件或目录引用规整到会话目录，供目录型 Provider 复用。 */
export async function resolveSessionDirectory(path: string): Promise<string> {
  return (await stat(path)).isDirectory() ? path : dirname(path)
}

/** 仅验证目标是普通文件，不读取历史正文。 */
export async function isRegularFile(path: string): Promise<boolean> {
  return (await stat(path)).isFile()
}

async function validateCandidate(
  path: string,
  providerSessionId: string,
  validate: StoredSessionProbeOptions['validate'],
  exact: boolean,
  signal?: AbortSignal,
): Promise<CodingNsCliSessionProbeResult | 'inconclusive'> {
  try {
    throwIfAborted(signal)
    const valid = await validate(path, providerSessionId)
    throwIfAborted(signal)
    if (valid === 'inconclusive') return valid
    return valid
      ? { state: 'available', reason: 'Provider 原始会话可用', rawStoreRef: path }
      : { state: 'corrupt', reason: 'Provider 会话记录与绑定标识不一致', rawStoreRef: path }
  } catch (error) {
    throwIfAborted(signal)
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      return { state: 'missing', reason: exact ? '绑定的 Provider 会话记录已被删除' : 'Provider 会话记录已被删除' }
    }
    if (error instanceof SyntaxError) return { state: 'corrupt', reason: 'Provider 会话记录不是有效 JSON', rawStoreRef: path }
    if (isAccessError(error)) return { state: 'unreachable', reason: '没有权限读取 Provider 会话记录', rawStoreRef: path }
    return { state: 'unknown', reason: 'Provider 会话记录验证失败', rawStoreRef: path }
  }
}

/** 批量 listSessions 探测复用目录快照的短窗口（严格小于默认 2000ms 的 missing 二次确认延迟）。 */
const WALK_CACHE_TTL_MS = 1_500
const WALK_CACHE_MAX_ENTRIES = 32

type WalkEntry = { readonly path: string; readonly entry: Dirent }

const walkSnapshotCache = new Map<string, { readonly entries: readonly WalkEntry[]; readonly expiresAt: number }>()
const walkInFlight = new Map<string, { readonly controller: AbortController; readonly promise: Promise<readonly WalkEntry[]>; waiters: number }>()

/** 供测试清理进程内目录扫描缓存。 */
export function clearSessionProbeWalkCache(): void {
  walkSnapshotCache.clear()
}

async function walk(
  root: string,
  maxDepth: number,
  signal?: AbortSignal,
  bypassCache = false,
): Promise<readonly WalkEntry[]> {
  throwIfAborted(signal)
  if (bypassCache) return walkUncached(root, maxDepth, signal)
  const key = `${root}\0${String(maxDepth)}`
  const now = Date.now()
  const cached = walkSnapshotCache.get(key)
  if (cached !== undefined && now < cached.expiresAt) {
    return cached.entries
  }
  if (cached !== undefined) walkSnapshotCache.delete(key)

  let active = walkInFlight.get(key)
  if (active === undefined) {
    const controller = new AbortController()
    const current = {
      controller,
      waiters: 0,
      promise: walkUncached(root, maxDepth, controller.signal)
        .then((entries) => {
          walkSnapshotCache.delete(key)
          walkSnapshotCache.set(key, { entries, expiresAt: Date.now() + WALK_CACHE_TTL_MS })
          if (walkSnapshotCache.size > WALK_CACHE_MAX_ENTRIES) {
            walkSnapshotCache.delete(walkSnapshotCache.keys().next().value!)
          }
          return entries
        })
        .finally(() => {
          if (walkInFlight.get(key) === current) walkInFlight.delete(key)
        }),
    }
    void current.promise.catch(() => undefined)
    walkInFlight.set(key, current)
    active = current
  }
  const tracked = active
  tracked.waiters += 1
  return waitWithProbeSignal(tracked.promise, signal, (aborted) => {
    tracked.waiters -= 1
    if (aborted && tracked.waiters === 0) {
      if (walkInFlight.get(key) === tracked) walkInFlight.delete(key)
      tracked.controller.abort()
    }
  })
}

async function walkUncached(root: string, maxDepth: number, signal?: AbortSignal): Promise<WalkEntry[]> {
  const found: WalkEntry[] = []
  const queue: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }]
  while (queue.length > 0) {
    throwIfAborted(signal)
    const current = queue.shift()!
    const entries = await readdir(current.path, { withFileTypes: true })
    throwIfAborted(signal)
    for (const entry of entries) {
      const path = join(current.path, entry.name)
      found.push({ path, entry })
      if (entry.isDirectory() && current.depth < maxDepth) queue.push({ path, depth: current.depth + 1 })
    }
  }
  return found
}

function waitWithProbeSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onRelease: (aborted: boolean) => void,
): Promise<T> {
  if (signal === undefined) return promise.finally(() => onRelease(false))
  if (signal.aborted) {
    onRelease(true)
    const error = new Error('Provider 会话探测已取消')
    error.name = 'AbortError'
    return Promise.reject(error)
  }
  return new Promise<T>((resolve, reject) => {
    let finished = false
    const release = (aborted: boolean): void => {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', handleAbort)
      onRelease(aborted)
    }
    const handleAbort = (): void => {
      release(true)
      const error = new Error('Provider 会话探测已取消')
      error.name = 'AbortError'
      reject(error)
    }
    signal.addEventListener('abort', handleAbort, { once: true })
    promise.then(
      (value) => {
        if (finished) return
        release(false)
        resolve(value)
      },
      (error: unknown) => {
        if (finished) return
        release(false)
        reject(error)
      },
    )
  })
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  const error = new Error('Provider 会话探测已取消')
  error.name = 'AbortError'
  throw error
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

function isAccessError(error: unknown): boolean {
  return errorCode(error) === 'EACCES' || errorCode(error) === 'EPERM'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
