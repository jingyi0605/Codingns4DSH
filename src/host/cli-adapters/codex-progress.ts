import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CodingNsAgentGoal } from '../../shared/contracts/cli-adapter.js'
import type { AgentSessionProgress } from '../../shared/contracts/agent-progress.js'
import type { CodingNsCliSessionStore } from './session-store.js'
import { isRecord } from './rpc-driver-utils.js'

export function readCodexGoal(value: unknown): CodingNsAgentGoal | null {
  if (!isRecord(value) || typeof value.objective !== 'string' || typeof value.status !== 'string') return null
  const objective = value.objective.trim().slice(0, 12_000)
  const status = value.status === 'usage_limited' ? 'usageLimited'
    : value.status === 'budget_limited' ? 'budgetLimited' : value.status.trim().slice(0, 64)
  return objective && status ? { objective, status } : null
}

/** A missing row means cleared. An unavailable database must not erase a live update. */
function storedGoal(home: string, threadId: string): CodingNsAgentGoal | null | undefined {
  const goals = join(home, 'goals_1.sqlite')
  const path = existsSync(goals) ? goals : join(home, 'state_5.sqlite')
  if (!existsSync(path)) return undefined
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=0')
    const row = db.prepare('SELECT substr(objective,1,12000) AS objective, status FROM thread_goals WHERE thread_id=?').get(threadId)
    return readCodexGoal(row)
  } catch {
    // The external CLI may be migrating its database or have no goal support.
    return undefined
  } finally { db?.close() }
}

/** Display only. Neither the thread id nor a native path is accepted from the browser. */
export class CodexProgressService {
  private readonly live = new Map<string, { at: number; goal: CodingNsAgentGoal | null }>()

  constructor(
    private readonly store: Pick<CodingNsCliSessionStore, 'get'>,
    private readonly home = process.env.CODEX_HOME ?? join(homedir(), '.codex'),
    private readonly now = Date.now,
  ) {}

  observe(threadId: string, goal: CodingNsAgentGoal | null): void {
    this.live.delete(threadId)
    if (this.live.size >= 64) this.live.delete(this.live.keys().next().value!)
    this.live.set(threadId, { at: this.now(), goal })
  }

  readProgress(payload: unknown): AgentSessionProgress | null {
    const id = isRecord(payload) ? payload.sessionId : undefined
    if (typeof id !== 'string' || !id || id.length > 200) return null
    const binding = this.store.get(id)
    if (binding?.adapterId !== 'codex' || binding.status === 'archived') return null
    const threadId = binding.providerSessionId
    if (!threadId) return null
    const recent = this.live.get(threadId)
    // Allow the app-server to commit a change, then follow edits made outside DSH as well.
    if (recent && this.now() - recent.at < 5000) return { goal: recent.goal }
    const stored = storedGoal(this.home, threadId)
    if (stored === undefined) return recent ? { goal: recent.goal } : null
    this.live.delete(threadId)
    return { goal: stored }
  }
}
