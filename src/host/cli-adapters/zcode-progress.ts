import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { CodingNsAgentPlanItem } from '../../shared/contracts/cli-adapter.js'
import type { AgentSessionProgress } from '../../shared/contracts/agent-progress.js'

export function readZcodeProgress(databasePath: string, nativeSessionId: string): AgentSessionProgress {
  if (!existsSync(databasePath)) return { goal: null }
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; BEGIN')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_target','todo')").all().map(row => row.name))
    const target = tables.has('session_target') ? db.prepare(`
      SELECT substr(objective, 1, 12000) AS objective, status FROM session_target WHERE session_id=?
    `).get(nativeSessionId) : undefined
    const objective = typeof target?.objective === 'string' ? target.objective.trim() : ''
    const status = typeof target?.status === 'string' ? target.status.slice(0, 64) : ''
    const goal = objective === '' ? null : { objective, status }
    if (!tables.has('todo')) return { goal }
    const tasks = db.prepare(`
      SELECT substr(content, 1, 2000) AS content, status FROM todo WHERE session_id=? ORDER BY position LIMIT 200
    `).all(nativeSessionId)
    const todos: CodingNsAgentPlanItem[] = []
    const seen = new Set<string>()
    for (const task of tasks) {
      const content = typeof task.content === 'string' ? task.content.trim() : ''
      if (content === '' || seen.has(content)) continue
      if (task.status !== 'pending' && task.status !== 'in_progress' && task.status !== 'completed') continue
      seen.add(content)
      todos.push({ content, status: task.status })
    }
    return { goal, todos }
  } finally {
    db.close()
  }
}
