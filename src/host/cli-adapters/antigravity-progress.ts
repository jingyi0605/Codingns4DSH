import { open, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import type { CodingNsAgentPlanItem } from '../../shared/contracts/cli-adapter.js'
import type { CodingNsCliSessionStore } from './session-store.js'
import type { AgentSessionProgress } from '../../shared/contracts/agent-progress.js'
import { readAntigravityPlan } from './antigravity-plan.js'

const CHUNK_BYTES = 512 * 1024
const MAX_SCAN_BYTES = 64 * 1024 * 1024
const MAX_LINE_BYTES = 4 * 1024 * 1024
const CACHE_LIMIT = 64
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu

type RecordValue = Record<string, unknown>

function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
}

function decode(value: string): unknown {
  try { return JSON.parse(value) as unknown } catch { return undefined }
}

function calls(step: RecordValue): readonly unknown[] {
  return Array.isArray(step.tool_calls) ? step.tool_calls : []
}

async function scanLatestPlanFromTail(handle: FileHandle, fileSize: number): Promise<readonly CodingNsAgentPlanItem[] | null> {
  if (fileSize <= 0) return null
  const seenSteps = new Set<number>()
  const genericSuccess = new Map<number, boolean>()
  const minOffset = Math.max(0, fileSize - MAX_SCAN_BYTES)
  let offset = fileSize
  let carry: Buffer = Buffer.alloc(0)
  let dropOversizedLine = false

  const inspectLine = (slice: Buffer): readonly CodingNsAgentPlanItem[] | null => {
    if (slice.length === 0) return null
    const trimmed = slice[slice.length - 1] === 0x0d ? slice.subarray(0, slice.length - 1) : slice
    if (trimmed.length === 0) return null
    const line = trimmed.toString('utf8')
    if (!line.includes('"step_index"')) return null
    if (!line.includes('"GENERIC"') && !line.includes('"PLANNER_RESPONSE"')) return null
    const row = record(decode(line))
    const stepIndex = row.step_index
    if (typeof stepIndex !== 'number' || !Number.isSafeInteger(stepIndex)) return null
    if (seenSteps.has(stepIndex)) return null
    seenSteps.add(stepIndex)
    if (row.type === 'GENERIC') {
      genericSuccess.set(stepIndex, row.source === 'MODEL' && row.status === 'DONE' && !row.error)
      return null
    }
    if (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL' || row.status !== 'DONE') return null
    const tools = calls(row)
    for (let index = tools.length - 1; index >= 0; index -= 1) {
      const call = record(tools[index])
      if (call.name !== 'update_steps') continue
      if (genericSuccess.get(stepIndex + index + 1) !== true) continue
      const todos = readAntigravityPlan(call.args)
      if (todos !== undefined) return todos
    }
    return null
  }

  while (offset > minOffset) {
    const readStart = Math.max(minOffset, offset - CHUNK_BYTES)
    const length = offset - readStart
    const chunk = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(chunk, 0, length, readStart)
    offset = readStart
    const segment = bytesRead === length ? chunk : chunk.subarray(0, bytesRead)

    let end = segment.length
    let nl = segment.lastIndexOf(0x0a, end - 1)
    if (nl === -1) {
      if (dropOversizedLine) continue
      if (segment.length + carry.length > MAX_LINE_BYTES) {
        carry = Buffer.alloc(0)
        dropOversizedLine = true
      } else {
        carry = carry.length === 0 ? Buffer.from(segment) : Buffer.concat([segment, carry])
      }
      continue
    }

    // Complete the line spanning the previous chunk boundary.
    if (dropOversizedLine) {
      dropOversizedLine = false
      carry = Buffer.alloc(0)
    } else {
      const tailPart = segment.subarray(nl + 1, end)
      const fullLine = carry.length === 0 ? tailPart : Buffer.concat([tailPart, carry])
      carry = Buffer.alloc(0)
      const found = inspectLine(fullLine)
      if (found !== null) return found
    }

    end = nl
    while (end > 0) {
      nl = segment.lastIndexOf(0x0a, end - 1)
      if (nl === -1) break
      const found = inspectLine(segment.subarray(nl + 1, end))
      if (found !== null) return found
      end = nl
    }

    const prefix = segment.subarray(0, end)
    if (prefix.length > MAX_LINE_BYTES) {
      carry = Buffer.alloc(0)
      dropOversizedLine = true
    } else {
      carry = prefix.length === 0 ? Buffer.alloc(0) : Buffer.from(prefix)
    }
  }

  if (offset === 0 && !dropOversizedLine && carry.length > 0) {
    return inspectLine(carry)
  }
  return null
}

export class AntigravityProgressService {
  /** Cache only the recovered todos per conversation fingerprint, never full transcripts. */
  private readonly cache = new Map<string, { key: string; todos: Promise<readonly CodingNsAgentPlanItem[] | null> }>()

  constructor(
    private readonly store: Pick<CodingNsCliSessionStore, 'get'>,
    private readonly brain = join(homedir(), '.gemini', 'antigravity-cli', 'brain'),
  ) {}

  /** Restore the latest successful parent plan for sessions predating native todo/write. */
  async readProgress(payload: unknown): Promise<AgentSessionProgress | null> {
    const id = this.parentId(record(payload).sessionId)
    if (!id) return null
    const todos = await this.readLatestTodos(id)
    return todos === null ? null : { goal: null, todos }
  }

  private parentId(value: unknown): string | null {
    const binding = typeof value === 'string' && value.length <= 200 ? this.store.get(value) : undefined
    if (binding?.adapterId !== 'antigravity' || binding.status === 'archived') return null
    const id = binding.providerSessionId
    return id && uuid.test(id) ? id : null
  }

  private async readLatestTodos(id: string): Promise<readonly CodingNsAgentPlanItem[] | null> {
    const file = join(this.brain, id, '.system_generated', 'logs', 'transcript.jsonl')
    try {
      const [root, resolved] = await Promise.all([realpath(this.brain), realpath(file)])
      // The native result also has a file URI. Resolve only our own UUID-based path.
      if (relative(root, resolved) !== [id, '.system_generated', 'logs', 'transcript.jsonl'].join(sep)) return null
      const handle = await open(resolved, 'r')
      try {
        const stat = await handle.stat({ bigint: true })
        if (!stat.isFile() || stat.size <= 0n) return null
        const key = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
        const cached = this.cache.get(id)
        if (cached?.key === key) {
          this.cache.delete(id)
          this.cache.set(id, cached)
          return await cached.todos
        }
        const todos = scanLatestPlanFromTail(handle, Number(stat.size))
        this.cache.delete(id)
        if (this.cache.size >= CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value!)
        this.cache.set(id, { key, todos })
        try { return await todos }
        catch (error) {
          if (this.cache.get(id)?.todos === todos) this.cache.delete(id)
          throw error
        }
      } finally { await handle.close() }
    } catch (error) {
      const code = record(error).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw error
    }
  }
}
