import { open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import type { CodingNsCliSessionStore } from './session-store.js'
import type { AgentSessionProgress } from '../../shared/contracts/agent-progress.js'
import { readAntigravityPlan } from './antigravity-plan.js'

const maxTranscriptBytes = 8 * 1024 * 1024
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu

type RecordValue = Record<string, unknown>
type Step = RecordValue & { step_index: number }
type Transcript = readonly Step[]
function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
}

function decode(value: string): unknown {
  try { return JSON.parse(value) as unknown } catch { return undefined }
}

function calls(step: Step): readonly unknown[] {
  return Array.isArray(step.tool_calls) ? step.tool_calls : []
}

export class AntigravityProgressService {
  private readonly transcripts = new Map<string, { key: string; rows: Promise<Transcript> }>()

  constructor(
    private readonly store: Pick<CodingNsCliSessionStore, 'get'>,
    private readonly brain = join(homedir(), '.gemini', 'antigravity-cli', 'brain'),
  ) {}

  /** Restore the latest successful parent plan for sessions predating native todo/write. */
  async readProgress(payload: unknown): Promise<AgentSessionProgress | null> {
    const id = this.parentId(record(payload).sessionId)
    if (!id) return null
    const rows = await this.readTranscript(id)
    const steps = new Map(rows.map(step => [step.step_index, step]))
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!
      if (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL' || row.status !== 'DONE') continue
      const tools = calls(row)
      for (let index = tools.length - 1; index >= 0; index--) {
        const call = record(tools[index])
        if (call.name !== 'update_steps') continue
        const result = steps.get(row.step_index + index + 1)
        if (result?.type !== 'GENERIC' || result.source !== 'MODEL' || result.status !== 'DONE' || result.error) continue
        const todos = readAntigravityPlan(call.args)
        if (todos !== undefined) return { goal: null, todos }
      }
    }
    return null
  }

  private parentId(value: unknown): string | null {
    const binding = typeof value === 'string' && value.length <= 200 ? this.store.get(value) : undefined
    if (binding?.adapterId !== 'antigravity' || binding.status === 'archived') return null
    const id = binding.providerSessionId
    return id && uuid.test(id) ? id : null
  }

  private async readTranscript(id: string): Promise<Transcript> {
    const file = join(this.brain, id, '.system_generated', 'logs', 'transcript.jsonl')
    try {
      const [root, resolved] = await Promise.all([realpath(this.brain), realpath(file)])
      // The native result also has a file URI. Resolve only our own UUID-based path.
      if (relative(root, resolved) !== [id, '.system_generated', 'logs', 'transcript.jsonl'].join(sep)) return []
      const handle = await open(resolved, 'r')
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.size > maxTranscriptBytes) return []
        const key = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
        const cached = this.transcripts.get(id)
        if (cached?.key === key) return await cached.rows
        const rows = (async () => {
          const buffer = Buffer.alloc(stat.size)
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
          const steps = new Map<number, Step>()
          // An incomplete final line can occur while agy is appending.
          for (const line of buffer.toString('utf8', 0, bytesRead).split(/\r?\n/u)) {
            const row = record(decode(line))
            if (typeof row.step_index === 'number' && Number.isSafeInteger(row.step_index)) steps.set(row.step_index, { ...row, step_index: row.step_index })
          }
          return [...steps.values()].sort((a, b) => a.step_index - b.step_index)
        })()
        if (stat.size <= 1024 * 1024) {
          if (this.transcripts.size >= 64) this.transcripts.delete(this.transcripts.keys().next().value!)
          this.transcripts.set(id, { key, rows })
        }
        try { return await rows }
        catch (error) {
          if (this.transcripts.get(id)?.rows === rows) this.transcripts.delete(id)
          throw error
        }
      } finally { await handle.close() }
    } catch (error) {
      const code = record(error).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return []
      throw error
    }
  }
}
