import type { CodingNsAgentGoal, CodingNsAgentPlanItem } from './cli-adapter.js'

export interface AgentSessionProgress {
  readonly goal: CodingNsAgentGoal | null
  /** Missing means use the DSH projection. An explicit empty array clears the list. */
  readonly todos?: readonly CodingNsAgentPlanItem[]
}
