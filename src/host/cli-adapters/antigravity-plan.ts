import type { CodingNsAgentPlanItem, CodingNsAgentToolEvent } from '../../shared/contracts/cli-adapter.js'
import { isRecord } from './rpc-driver-utils.js'
import { readAgentPlan } from './agent-plan.js'

function parseJson(text: string): unknown {
  if (text.length > 128_000) return undefined
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

export function readAntigravityPlan(args: unknown): CodingNsAgentPlanItem[] | undefined {
  if (!isRecord(args)) return undefined
  const steps = typeof args.steps === 'string' ? parseJson(args.steps) : args.steps
  return readAgentPlan(steps, 'title')
}

/** Both AGY transports expose the same update_steps tool. ACP can split arguments and result. */
export class AntigravityPlanTracker {
  private readonly pending = new Map<string, CodingNsAgentPlanItem[]>()
  private lastUpdate: string | undefined

  observe(event: CodingNsAgentToolEvent): CodingNsAgentPlanItem[] | undefined {
    const callId = event.callId
    if (event.agentId) {
      if (callId !== undefined) this.pending.delete(callId)
      return undefined
    }
    const previous = callId === undefined ? undefined : this.pending.get(callId)
    if (event.toolName !== 'update_steps' && previous === undefined) return undefined
    const items = event.input === undefined ? previous : readAntigravityPlan(parseJson(event.input)) ?? previous
    if (event.status !== 'completed' && event.status !== 'failed') {
      if (callId !== undefined && items !== undefined && this.pending.size < 128) this.pending.set(callId, items)
      return undefined
    }
    if (callId !== undefined) this.pending.delete(callId)
    if (event.status === 'failed' || event.error || items === undefined) return undefined
    const snapshot = JSON.stringify(items)
    if (snapshot === this.lastUpdate) return undefined
    this.lastUpdate = snapshot
    return items
  }
}
