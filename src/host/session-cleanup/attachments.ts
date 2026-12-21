import { lstat, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { join, relative, isAbsolute } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import { zstdDecompress, zstdDecompressSync } from 'node:zlib'
import {
  extractAttachmentSha256,
  type DshAttachmentCleanupAdapter,
} from '../../dsh-capabilities/host/attachment-cleanup-adapter.js'
import type {
  SessionCleanupAttachmentGcReport,
  SessionTrashAttachmentRef,
} from '../../shared/contracts/session-cleanup.js'
import { isEnoent, isGenerationLogFilename } from '../session-deletion/target-locator.js'

const zstdDecompressAsync = promisify(zstdDecompress)

const ZSTD_FRAME_MAGIC = 0xFD2FB528
const ZSTD_SKIPPABLE_MAGIC_MASK = 0xFFFFFFF0
const ZSTD_SKIPPABLE_MAGIC_PREFIX = 0x184D2A50
const EVENT_LOOP_SLICE_MS = 8

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

async function maybeYield(lastYieldAt: { value: number }, signal?: AbortSignal): Promise<void> {
  if (performance.now() - lastYieldAt.value >= EVENT_LOOP_SLICE_MS) {
    await yieldToEventLoop()
    signal?.throwIfAborted()
    lastYieldAt.value = performance.now()
  }
}

/**
 * Decode a DSH JSONL session log, supporting both plain `.jsonl` and multi-frame
 * RFC 8878 `.jsonl.zstd` files without blocking the Node.js event loop.
 */
export async function readDshSessionLogText(filePath: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const bytes = await readFile(filePath, signal === undefined ? undefined : { signal })
  if (filePath.endsWith('.zstd') || filePath.endsWith('.zst')) {
    return decodeMultiFrameZstdAsync(bytes, signal)
  }
  return bytes.toString('utf8')
}

export async function decodeMultiFrameZstdAsync(bytes: Buffer, signal?: AbortSignal): Promise<string> {
  const chunks: Buffer[] = []
  await forEachZstdFrameAsync(bytes, (decoded) => {
    chunks.push(decoded)
    return true
  }, signal)
  return Buffer.concat(chunks).toString('utf8')
}

async function forEachZstdFrameAsync(
  bytes: Buffer,
  onFrame: (decoded: Buffer) => boolean | Promise<boolean>,
  signal?: AbortSignal,
): Promise<void> {
  const lastYieldAt = { value: performance.now() }
  let offset = 0
  while (offset + 4 <= bytes.length) {
    signal?.throwIfAborted()
    const magic = bytes.readUInt32LE(offset)
    if (((magic & ZSTD_SKIPPABLE_MAGIC_MASK) >>> 0) === ZSTD_SKIPPABLE_MAGIC_PREFIX) {
      if (offset + 8 > bytes.length) break
      const frameSize = bytes.readUInt32LE(offset + 4)
      const end = offset + 8 + frameSize
      if (end > bytes.length) break
      offset = end
      continue
    }
    if (magic !== ZSTD_FRAME_MAGIC) {
      throw new Error(`Invalid zstd frame magic at offset ${offset}`)
    }
    const end = scanZstdFrameEnd(bytes, offset)
    if (end === null) {
      throw new Error(`Truncated or malformed zstd frame at offset ${offset}`)
    }
    const decoded = await zstdDecompressAsync(bytes.subarray(offset, end))
    signal?.throwIfAborted()
    const keepGoing = await onFrame(decoded)
    if (!keepGoing) return
    offset = end
    await maybeYield(lastYieldAt, signal)
  }
}

export function decodeMultiFrameZstd(bytes: Buffer): string {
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
    if (magic !== ZSTD_FRAME_MAGIC) {
      throw new Error(`Invalid zstd frame magic at offset ${offset}`)
    }
    const end = scanZstdFrameEnd(bytes, offset)
    if (end === null) {
      throw new Error(`Truncated or malformed zstd frame at offset ${offset}`)
    }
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

/**
 * Extract only user-sent attachments (`type === 'user/message'` with user source)
 * from a single DSH session log file. Never extracts workspace paths or tool call files.
 */
export async function extractUserAttachmentsFromLog(
  filePath: string,
  signal?: AbortSignal,
): Promise<readonly SessionTrashAttachmentRef[]> {
  signal?.throwIfAborted()
  const bytes = await readFile(filePath, signal === undefined ? undefined : { signal })
  const byId = new Map<string, SessionTrashAttachmentRef>()
  const lastYieldAt = { value: performance.now() }

  if (filePath.endsWith('.zstd') || filePath.endsWith('.zst')) {
    const decoder = new StringDecoder('utf8')
    let pending = ''
    await forEachZstdFrameAsync(bytes, async (decoded) => {
      const chunk = pending + decoder.write(decoded)
      const lines = chunk.split(/\r?\n/u)
      pending = lines.pop() ?? ''
      await extractUserAttachmentsFromLinesAsync(lines, byId, lastYieldAt, signal)
      return true
    }, signal)
    const tail = pending + decoder.end()
    if (tail.trim() !== '') {
      extractUserAttachmentsFromLine(tail, byId)
    }
    return [...byId.values()]
  }

  const text = bytes.toString('utf8')
  if (!text.includes('sha256:')) return []
  await extractUserAttachmentsFromLinesAsync(text.split(/\r?\n/u), byId, lastYieldAt, signal)
  return [...byId.values()]
}

export function extractUserAttachmentsFromText(text: string): readonly SessionTrashAttachmentRef[] {
  if (!text.includes('sha256:')) return []
  const byId = new Map<string, SessionTrashAttachmentRef>()
  for (const rawLine of text.split(/\r?\n/u)) {
    extractUserAttachmentsFromLine(rawLine, byId)
  }
  return [...byId.values()]
}

async function extractUserAttachmentsFromLinesAsync(
  lines: readonly string[],
  byId: Map<string, SessionTrashAttachmentRef>,
  lastYieldAt: { value: number },
  signal?: AbortSignal,
): Promise<void> {
  for (let i = 0; i < lines.length; i += 1) {
    extractUserAttachmentsFromLine(lines[i]!, byId)
    if ((i & 63) === 63) {
      await maybeYield(lastYieldAt, signal)
    }
  }
}

function extractUserAttachmentsFromLine(
  rawLine: string,
  byId: Map<string, SessionTrashAttachmentRef>,
): void {
  const line = rawLine.trim()
  if (line === '' || !line.includes('sha256:')) return
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return
  }
  if (!isRecord(parsed) || parsed.type !== 'user/message') return
  const data = isRecord(parsed.data) ? parsed.data : undefined
  if (data === undefined) return
  // Only user-authored messages qualify; exclude plugin, subagent, skill, or system injections.
  const source = isRecord(data.source) ? data.source : undefined
  if (source !== undefined && typeof source.kind === 'string' && source.kind !== 'user') return
  const content = data.content
  if (!Array.isArray(content)) return
  for (const part of content) {
    if (!isRecord(part)) continue
    const kind = part.type
    if (kind !== 'image' && kind !== 'file') continue
    const attachment = isRecord(part.attachment) ? part.attachment : undefined
    if (attachment === undefined || typeof attachment.attachmentId !== 'string') continue
    if (extractAttachmentSha256(attachment.attachmentId) === undefined) continue
    if (byId.has(attachment.attachmentId)) continue
    const name = typeof attachment.name === 'string' && attachment.name.trim() !== ''
      ? attachment.name.trim()
      : undefined
    const bytes = typeof attachment.bytes === 'number' && Number.isSafeInteger(attachment.bytes) && attachment.bytes >= 0
      ? attachment.bytes
      : undefined
    byId.set(attachment.attachmentId, {
      attachmentId: attachment.attachmentId,
      kind,
      ...(name === undefined ? {} : { name }),
      ...(bytes === undefined ? {} : { bytes }),
    })
  }
}

/**
 * Stream-scan a session log file for any candidate `sha256:...` attachment IDs.
 * Matches are removed from `uniqueCandidates` in place and return early once empty.
 */
async function scanLogForCandidateAttachments(
  logPath: string,
  uniqueCandidates: Set<string>,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted()
  if (uniqueCandidates.size === 0) return 0
  const bytes = await readFile(logPath, signal === undefined ? undefined : { signal })
  let matched = 0
  let maxCandidateLen = 0
  for (const id of uniqueCandidates) {
    if (id.length > maxCandidateLen) maxCandidateLen = id.length
  }

  const checkChunk = (chunk: string): void => {
    if (!chunk.includes('sha256:')) return
    for (const candidateId of [...uniqueCandidates]) {
      if (chunk.includes(candidateId)) {
        uniqueCandidates.delete(candidateId)
        matched += 1
      }
    }
  }

  if (logPath.endsWith('.zstd') || logPath.endsWith('.zst')) {
    const decoder = new StringDecoder('utf8')
    let overlap = ''
    await forEachZstdFrameAsync(bytes, (decoded) => {
      const piece = overlap + decoder.write(decoded)
      checkChunk(piece)
      overlap = maxCandidateLen > 1 && piece.length >= maxCandidateLen
        ? piece.slice(-(maxCandidateLen - 1))
        : piece
      return uniqueCandidates.size > 0
    }, signal)
    if (uniqueCandidates.size > 0) {
      const tail = overlap + decoder.end()
      if (tail !== '') checkChunk(tail)
    }
    return matched
  }

  checkChunk(bytes.toString('utf8'))
  return matched
}

/** Extract deduplicated user-sent attachments across all generation log files in a session directory. */
export async function extractUserAttachmentsFromSessionDir(
  sessionDir: string,
  signal?: AbortSignal,
): Promise<readonly SessionTrashAttachmentRef[]> {
  signal?.throwIfAborted()
  const entries = await readdir(sessionDir, { withFileTypes: true })
  const byId = new Map<string, SessionTrashAttachmentRef>()
  for (const entry of entries) {
    if (!entry.isFile() || !isGenerationLogFilename(entry.name)) continue
    const refs = await extractUserAttachmentsFromLog(join(sessionDir, entry.name), signal)
    for (const ref of refs) {
      if (!byId.has(ref.attachmentId)) byId.set(ref.attachmentId, ref)
    }
  }
  return [...byId.values()]
}

export interface AttachmentGcInput {
  readonly adapter: DshAttachmentCleanupAdapter
  readonly persistenceRoot: string
  readonly candidateAttachmentIds: readonly string[]
  readonly remainingTrashAttachmentIds?: ReadonlySet<string>
  readonly signal?: AbortSignal
}

/**
 * Perform conservative global zero-reference GC for content-addressed DSH attachments.
 * Only deletes objects under `DSH_HOME/attachments/v1` when a complete scan proves that
 * no surviving session and no remaining trash entry references the sha256 digest.
 */
export async function gcOrphanedUserAttachments(
  input: AttachmentGcInput,
): Promise<SessionCleanupAttachmentGcReport> {
  const { adapter, persistenceRoot, remainingTrashAttachmentIds, signal } = input
  signal?.throwIfAborted()

  const uniqueCandidates = new Set<string>()
  for (const id of input.candidateAttachmentIds) {
    if (extractAttachmentSha256(id) !== undefined) uniqueCandidates.add(id)
  }
  const candidateAttachments = uniqueCandidates.size
  if (candidateAttachments === 0) {
    return {
      scannedSessions: 0,
      candidateAttachments: 0,
      removedObjects: 0,
      freedBytes: 0,
      skippedShared: 0,
      aborted: false,
      warnings: [],
    }
  }

  let skippedShared = 0
  if (remainingTrashAttachmentIds !== undefined) {
    for (const id of [...uniqueCandidates]) {
      if (remainingTrashAttachmentIds.has(id)) {
        uniqueCandidates.delete(id)
        skippedShared += 1
      }
    }
  }

  if (uniqueCandidates.size === 0) {
    return {
      scannedSessions: 0,
      candidateAttachments,
      removedObjects: 0,
      freedBytes: 0,
      skippedShared,
      aborted: false,
      warnings: [],
    }
  }

  const warnings: string[] = []
  let scannedSessions = 0

  // Scan every surviving session log in a single pass with early short-circuit.
  try {
    const rootStat = await lstat(persistenceRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      warnings.push('Persistence root is unsafe; aborted attachment GC to prevent data loss')
      return {
        scannedSessions: 0,
        candidateAttachments,
        removedObjects: 0,
        freedBytes: 0,
        skippedShared,
        aborted: true,
        warnings,
      }
    }
    const realPersistenceRoot = await realpath(persistenceRoot)
    const projectEntries = await readdir(realPersistenceRoot, { withFileTypes: true })
    for (const projectEntry of projectEntries) {
      if (uniqueCandidates.size === 0) break
      signal?.throwIfAborted()
      if (projectEntry.name.startsWith('.')) continue
      const projectPath = join(realPersistenceRoot, projectEntry.name)
      const projectStat = await lstat(projectPath)
      if (projectStat.isSymbolicLink() || !projectStat.isDirectory()) continue
      const sessionEntries = await readdir(projectPath, { withFileTypes: true })
      for (const sessionEntry of sessionEntries) {
        if (uniqueCandidates.size === 0) break
        signal?.throwIfAborted()
        if (sessionEntry.name.startsWith('.')) continue
        const sessionPath = join(projectPath, sessionEntry.name)
        const sessionStat = await lstat(sessionPath)
        if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) continue
        const files = await readdir(sessionPath, { withFileTypes: true })
        const logFiles = files.filter((entry) => entry.isFile() && isGenerationLogFilename(entry.name))
        if (logFiles.length === 0) continue
        scannedSessions += 1
        for (const logFile of logFiles) {
          if (uniqueCandidates.size === 0) break
          signal?.throwIfAborted()
          const logPath = join(sessionPath, logFile.name)
          try {
            skippedShared += await scanLogForCandidateAttachments(logPath, uniqueCandidates, signal)
          } catch (error) {
            if (isEnoent(error)) continue
            warnings.push(`Failed to scan surviving session log "${logPath}": ${error instanceof Error ? error.message : String(error)}`)
            return {
              scannedSessions,
              candidateAttachments,
              removedObjects: 0,
              freedBytes: 0,
              skippedShared,
              aborted: true,
              warnings,
            }
          }
        }
        await yieldToEventLoop()
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    warnings.push(`Attachment reference scan failed: ${error instanceof Error ? error.message : String(error)}`)
    return {
      scannedSessions,
      candidateAttachments,
      removedObjects: 0,
      freedBytes: 0,
      skippedShared,
      aborted: true,
      warnings,
    }
  }

  if (uniqueCandidates.size === 0) {
    return {
      scannedSessions,
      candidateAttachments,
      removedObjects: 0,
      freedBytes: 0,
      skippedShared,
      aborted: false,
      warnings,
    }
  }

  // Validate attachment store root before deleting any files.
  let realAttachmentRoot: string
  try {
    const attRootStat = await lstat(adapter.root)
    if (attRootStat.isSymbolicLink() || !attRootStat.isDirectory()) {
      warnings.push('Attachment storage root is unsafe or not a real directory; aborted attachment GC')
      return {
        scannedSessions,
        candidateAttachments,
        removedObjects: 0,
        freedBytes: 0,
        skippedShared,
        aborted: true,
        warnings,
      }
    }
    realAttachmentRoot = await realpath(adapter.root)
  } catch (error) {
    if (isEnoent(error)) {
      return {
        scannedSessions,
        candidateAttachments,
        removedObjects: 0,
        freedBytes: 0,
        skippedShared,
        aborted: false,
        warnings,
      }
    }
    warnings.push(`Unable to access attachment root: ${error instanceof Error ? error.message : String(error)}`)
    return {
      scannedSessions,
      candidateAttachments,
      removedObjects: 0,
      freedBytes: 0,
      skippedShared,
      aborted: true,
      warnings,
    }
  }

  let removedObjects = 0
  let freedBytes = 0

  for (const attachmentId of uniqueCandidates) {
    signal?.throwIfAborted()
    const sha256 = extractAttachmentSha256(attachmentId)
    if (sha256 === undefined) continue

    const imageRes = await safeDeleteRegularFile(realAttachmentRoot, adapter.imageObjectPath(sha256))
    if (imageRes.removed) {
      removedObjects += 1
      freedBytes += imageRes.bytes
    } else if (imageRes.warning !== undefined) {
      warnings.push(imageRes.warning)
    }

    const fileObjRes = await safeDeleteRegularFile(realAttachmentRoot, adapter.fileObjectPath(sha256))
    if (fileObjRes.removed) {
      removedObjects += 1
      freedBytes += fileObjRes.bytes
    } else if (fileObjRes.warning !== undefined) {
      warnings.push(fileObjRes.warning)
    }

    const aliasDirRes = await safeDeleteFlatFileDir(realAttachmentRoot, adapter.fileAliasDirPath(sha256))
    if (aliasDirRes.removed) {
      // Alias files are typically hardlinks to file-objects; don't double-count bytes when file-object was also deleted.
      if (!fileObjRes.removed) freedBytes += aliasDirRes.bytes
    } else if (aliasDirRes.warning !== undefined) {
      warnings.push(aliasDirRes.warning)
    }

    if (adapter.cacheRoot !== undefined) {
      const cacheFreed = await cleanupAttachmentCacheForDigest(adapter.cacheRoot, sha256, warnings)
      freedBytes += cacheFreed
    }
  }

  return {
    scannedSessions,
    candidateAttachments,
    removedObjects,
    freedBytes,
    skippedShared,
    aborted: false,
    warnings,
  }
}

async function safeDeleteRegularFile(
  realRoot: string,
  targetPath: string,
): Promise<{ readonly removed: boolean; readonly bytes: number; readonly warning?: string }> {
  try {
    const stat = await lstat(targetPath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { removed: false, bytes: 0, warning: `Skipped non-regular attachment path: ${targetPath}` }
    }
    const realTarget = await realpath(targetPath)
    if (!isInsideRoot(realRoot, realTarget)) {
      return { removed: false, bytes: 0, warning: `Skipped attachment path escaping root: ${targetPath}` }
    }
    await rm(realTarget, { force: true })
    return { removed: true, bytes: stat.size }
  } catch (error) {
    if (isEnoent(error)) return { removed: false, bytes: 0 }
    return { removed: false, bytes: 0, warning: `Failed to delete attachment file "${targetPath}": ${error instanceof Error ? error.message : String(error)}` }
  }
}

async function safeDeleteFlatFileDir(
  realRoot: string,
  dirPath: string,
): Promise<{ readonly removed: boolean; readonly bytes: number; readonly warning?: string }> {
  try {
    const stat = await lstat(dirPath)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { removed: false, bytes: 0, warning: `Skipped unsafe attachment alias directory: ${dirPath}` }
    }
    const realDir = await realpath(dirPath)
    if (!isInsideRoot(realRoot, realDir)) {
      return { removed: false, bytes: 0, warning: `Skipped attachment alias directory escaping root: ${dirPath}` }
    }
    const entries = await readdir(realDir, { withFileTypes: true })
    let bytes = 0
    for (const entry of entries) {
      const entryPath = join(realDir, entry.name)
      const entryStat = await lstat(entryPath)
      if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
        return { removed: false, bytes: 0, warning: `Skipped unexpected non-file entry inside "${dirPath}"` }
      }
      bytes += entryStat.size
    }
    await rm(realDir, { recursive: true, force: true })
    return { removed: true, bytes }
  } catch (error) {
    if (isEnoent(error)) return { removed: false, bytes: 0 }
    return { removed: false, bytes: 0, warning: `Failed to delete attachment alias directory "${dirPath}": ${error instanceof Error ? error.message : String(error)}` }
  }
}

async function cleanupAttachmentCacheForDigest(
  cacheRoot: string,
  sha256: string,
  warnings: string[],
): Promise<number> {
  try {
    const rootStat = await lstat(cacheRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0
    const realCacheRoot = await realpath(cacheRoot)
    let freed = 0
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 4) return
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const entryPath = join(dir, entry.name)
        const st = await lstat(entryPath)
        if (st.isSymbolicLink()) continue
        if (entry.name.includes(sha256)) {
          const realEntry = await realpath(entryPath)
          if (!isInsideRoot(realCacheRoot, realEntry)) continue
          if (st.isFile()) {
            await rm(realEntry, { force: true })
            freed += st.size
          } else if (st.isDirectory()) {
            const subBytes = await sumRegularFileBytes(realEntry)
            await rm(realEntry, { recursive: true, force: true })
            freed += subBytes
          }
        } else if (st.isDirectory()) {
          await walk(entryPath, depth + 1)
        }
      }
    }
    await walk(realCacheRoot, 0)
    return freed
  } catch (error) {
    if (!isEnoent(error)) {
      warnings.push(`Best-effort attachment cache cleanup warning: ${error instanceof Error ? error.message : String(error)}`)
    }
    return 0
  }
}

async function sumRegularFileBytes(dir: string): Promise<number> {
  let total = 0
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    const st = await lstat(full)
    if (st.isSymbolicLink()) continue
    if (st.isFile()) total += st.size
    else if (st.isDirectory()) total += await sumRegularFileBytes(full)
  }
  return total
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
