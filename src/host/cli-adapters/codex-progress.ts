import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CodingNsAgentGoal } from '../../shared/contracts/cli-adapter.js'
import type { AgentSessionProgress } from '../../shared/contracts/agent-progress.js'
import type { CodingNsCliSessionStore } from './session-store.js'
import { isRecord } from './rpc-driver-utils.js'

const STORED_CACHE_TTL_MS = 15_000

function statToken(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true })
    return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null
  } catch {
    return null
  }
}

export function sqliteFileFingerprint(path: string): string | null {
  const main = statToken(path)
  if (main === null) return null
  return `${main}|${statToken(`${path}-wal`) ?? ''}`
}

export function readCodexGoal(value: unknown): CodingNsAgentGoal | null {
  if (!isRecord(value) || typeof value.objective !== 'string' || typeof value.status !== 'string') return null
  const objective = value.objective.trim().slice(0, 12_000)
  const status = value.status === 'usage_limited' ? 'usageLimited'
    : value.status === 'budget_limited' ? 'budgetLimited' : value.status.trim().slice(0, 64)
  return objective && status ? { objective, status } : null
}

function resolveCodexGoalDatabasePath(home: string): string | null {
  const goals = join(home, 'goals_1.sqlite')
  if (existsSync(goals)) return goals
  const state = join(home, 'state_5.sqlite')
  return existsSync(state) ? state : null
}

/** A missing row means cleared. An unavailable database must not erase a live update. */
function storedGoal(path: string, threadId: string): CodingNsAgentGoal | null | undefined {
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
  private readonly storedCache = new Map<string, { at: number; key: string; goal: CodingNsAgentGoal | null }>()

  constructor(
    private readonly store: Pick<CodingNsCliSessionStore, 'get'>,
    private readonly home = process.env.CODEX_HOME ?? join(homedir(), '.codex'),
    private readonly now = Date.now,
  ) {}

  observe(threadId: string, goal: CodingNsAgentGoal | null): void {
    this.storedCache.delete(threadId)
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
    const now = this.now()
    const recent = this.live.get(threadId)
    // Allow the app-server to commit a change, then follow edits made outside DSH as well.
    if (recent && now - recent.at < 5000) return { goal: recent.goal }
    const path = resolveCodexGoalDatabasePath(this.home)
    const fingerprint = path === null ? null : sqliteFileFingerprint(path)
    if (path === null || fingerprint === null) return recent ? { goal: recent.goal } : null
    const cacheKey = `${path}|${fingerprint}`
    const cached = this.storedCache.get(threadId)
    if (cached !== undefined && cached.key === cacheKey && now - cached.at < STORED_CACHE_TTL_MS) {
      this.live.delete(threadId)
      return { goal: cached.goal }
    }
    const stored = storedGoal(path, threadId)
    if (stored === undefined) return recent ? { goal: recent.goal } : null
    if (sqliteFileFingerprint(path) === fingerprint) {
      this.storedCache.delete(threadId)
      if (this.storedCache.size >= 64) this.storedCache.delete(this.storedCache.keys().next().value!)
      this.storedCache.set(threadId, { at: now, key: cacheKey, goal: stored })
    }
    this.live.delete(threadId)
    return { goal: stored }
  }
}
