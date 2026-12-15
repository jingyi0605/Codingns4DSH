import type { CodingNsAgentEvent, CodingNsAgentPlanItem } from '../../shared/contracts/cli-adapter.js'
import { isRecord } from './rpc-driver-utils.js'

/** Only a valid, complete snapshot can replace the previous checklist. [] explicitly clears it. */
export function readAgentPlan(value: unknown, field: 'step' | 'content' | 'title'): CodingNsAgentPlanItem[] | undefined {
  if (!Array.isArray(value) || value.length > 200) return undefined
  const items: CodingNsAgentPlanItem[] = []
  const seen = new Set<string>()
  for (const row of value) {
    if (!isRecord(row) || typeof row[field] !== 'string') return undefined
    const content = row[field].trim()
    if (!content || content.length > 2000) return undefined
    // AGY also reports skipped steps. DSH counts only pending, active and completed work.
    if (field === 'title' && row.status === 'skipped') continue
    const status = row.status === 'done' ? 'completed' : row.status === 'inProgress' ? 'in_progress' : row.status
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') return undefined
    if (seen.has(content)) return undefined
    seen.add(content)
    items.push({ content, status })
  }
  return items
}

export function acpPlanEvent(message: { method?: unknown; params?: unknown }, sessionId: string): CodingNsAgentEvent | null {
  const params = message.params
  if (message.method !== 'session/update' || !isRecord(params) || params.sessionId !== sessionId
    || !isRecord(params.update) || params.update.sessionUpdate !== 'plan') return null
  const items = readAgentPlan(params.update.entries, 'content')
  return items === undefined ? null : { type: 'plan-update', items }
}

export function readToolPlan(name: string, input: string | undefined): CodingNsAgentPlanItem[] | undefined {
  if (!input || input.length > 128_000) return undefined
  const tool = name.toLowerCase()
  if (tool !== 'todowrite' && tool !== 'write_todos' && tool !== 'update_plan') return undefined
  let args: unknown
  try { args = JSON.parse(input) } catch { return undefined }
  if (!isRecord(args)) return undefined
  return tool === 'update_plan' ? readAgentPlan(args.plan, 'step') : readAgentPlan(args.todos, 'content')
}
