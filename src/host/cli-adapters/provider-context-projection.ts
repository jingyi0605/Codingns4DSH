import { z } from 'zod'
import { ANTIGRAVITY_CONTEXT_PROJECTION, ZCODE_CONTEXT_PROJECTION } from '../../shared/request-performance.js'
import { fromCliProviderId } from '../../shared/cli-provider-route.js'
import { isProviderDefaultModel, knownAntigravityContextWindow } from './model-catalog.js'

const pressureSchema = z.object({
  contextWindow: z.number().int().positive().optional(),
  pressureTokens: z.number().int().nonnegative().optional(),
}).strict()
const stateSchema = pressureSchema.extend({ model: z.string().optional(), observedStep: z.string().optional() })
type State = z.infer<typeof stateSchema>

/** Replays both existing durable usage and live observations, never billing totals. */
function createProviderContextProjection(key: string, adapterId: 'antigravity' | 'zcode') {
  return {
    key, stateVersion: 2, stateSchema,
    init: (): State => ({}),
    apply(state: State, event: { type: string; data: any }): State {
      if (event.type === 'request/context') {
        if (fromCliProviderId(event.data.provider) !== adapterId) return {}
        const model = event.data.model
        if (typeof model === 'string' && model !== state.model) {
          if (adapterId === 'antigravity') return { model }
          const parsed = pressureSchema.safeParse({ contextWindow: event.data.contextWindow })
          return { model, ...(parsed.success ? parsed.data : {}) }
        }
        return state
      }
      if (event.type !== 'assistant/attempt' || !Array.isArray(event.data.stream)) return state
      if (adapterId === 'antigravity' && state.model === undefined) return state
      const { turn, step } = event.data
      const stepKey = adapterId === 'zcode' && Number.isInteger(turn) && Number.isInteger(step) ? `${turn}:${step}` : undefined
      for (const item of event.data.stream) {
        if (item?.type !== 'chunk' || item.chunk?.type !== 'usage') continue
        const observation = item.chunk.codingnsContextObservation
        const usage = observation ?? item.chunk.usage
        if (!usage) continue
        const parsed = pressureSchema.safeParse({ contextWindow: usage.contextWindow, pressureTokens: usage.contextTokens })
        if (!parsed.success) continue
        const { contextWindow, pressureTokens } = parsed.data
        if (contextWindow !== undefined) state = { ...state, contextWindow }
        if (pressureTokens === undefined) continue
        // 历史结算事件可能重复加过缓存，同一步的模型观察优先。
        if (observation == null && stepKey !== undefined && state.observedStep === stepKey) continue
        state = { ...state, pressureTokens, observedStep: observation == null ? undefined : stepKey }
      }
      return state
    },
    wire: {
      viewSchema: pressureSchema,
      view: ({ model, observedStep: _observedStep, ...pressure }: State) => {
        if (adapterId !== 'antigravity' || pressure.pressureTokens === undefined || pressure.contextWindow !== undefined) return pressure
        if (isProviderDefaultModel(model?.trim().toLowerCase())) return pressure
        const contextWindow = knownAntigravityContextWindow(model)
        return contextWindow === undefined ? pressure : { ...pressure, contextWindow }
      },
    },
  }
}

export const zcodeContextProjection = createProviderContextProjection(ZCODE_CONTEXT_PROJECTION, 'zcode')
export const antigravityContextProjection = createProviderContextProjection(ANTIGRAVITY_CONTEXT_PROJECTION, 'antigravity')
