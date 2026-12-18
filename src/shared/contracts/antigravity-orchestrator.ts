import type { CodingNsCliModel } from './cli-adapter.js'

export interface AntigravityOrchestratorSelection {
  readonly planner?: string
  readonly executor?: string
}

export function isAntigravityOrchestratorModel(modelId: string | undefined): boolean {
  return modelId !== undefined && /^gemini-pro-orchestrator(?:-[a-z0-9]+)?$/u.test(modelId)
}

export const ANTIGRAVITY_ORCHESTRATOR_ROLES = {
  planner: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'claude-opus-5-5'],
  executor: ['gemini-4-hydrogen', 'gemini-4-neon', 'claude-sonnet-5-5'],
} as const

const effortNames: Readonly<Record<string, string>> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' }

/** Role eligibility follows the native chooser; the model and effort list comes from the account. */
export function antigravityOrchestratorOptions(
  models: readonly CodingNsCliModel[],
  role: keyof AntigravityOrchestratorSelection,
): readonly string[] {
  return ANTIGRAVITY_ORCHESTRATOR_ROLES[role].flatMap(id => {
    const model = models.find(item => item.id === id && item.source !== 'magpie')
    if (model === undefined) return []
    if (model.efforts.length === 0) return [model.name]
    return model.efforts.flatMap(effort => effortNames[effort] === undefined ? [] : [`${model.name} (${effortNames[effort]})`])
  })
}

/** An empty selection explicitly follows Antigravity's own settings for both roles. */
export function readAntigravityOrchestratorSelection(value: unknown): AntigravityOrchestratorSelection | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { planner, executor } = value as Record<string, unknown>
  const valid = (role: unknown): role is string => typeof role === 'string'
    && /^[a-zA-Z0-9][a-zA-Z0-9 .()_-]{0,99}$/u.test(role)
  if ((planner !== undefined && !valid(planner)) || (executor !== undefined && !valid(executor))) return undefined
  return {
    ...(valid(planner) ? { planner } : {}),
    ...(valid(executor) ? { executor } : {}),
  }
}
