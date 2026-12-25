import { randomBytes } from 'node:crypto'
import type { ScheduleAdapter } from '../../dsh-capabilities/host/schedule-adapter.js'
import type { ScheduleSchema } from './schedule-tools.js'

type Dispatch = (body: unknown, signal: AbortSignal) => Promise<{ ok: boolean; text: string }>
interface Binding {
  readonly token: string
  readonly schemas: readonly ScheduleSchema[]
  readonly dispatch: Dispatch
  readonly abort: AbortController
}
interface Credential {
  readonly token: string
  readonly definitions: readonly object[]
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const fail = (text: string) => ({ ok: false, text })

/** A provider can cache its MCP process, but only the current DSH step grants access. */
export class ScheduleBridge {
  private readonly credentials = new WeakMap<object, Map<string, Credential>>()
  private readonly active = new Map<string, Binding>()

  get(sessionId: string): Binding | undefined {
    return this.active.get(sessionId)
  }

  authorize(token: string): Dispatch | undefined {
    for (const binding of this.active.values()) if (binding.token === token) return binding.dispatch
    return undefined
  }

  clear(): void {
    for (const binding of this.active.values()) binding.abort.abort()
    this.active.clear()
  }

  bind(adapter: ScheduleAdapter, sessionId: string, provider: string, declarations: unknown, signal: AbortSignal): (() => void) | undefined {
    if (!sessionId || signal.aborted) return
    this.active.get(sessionId)?.abort.abort()
    this.active.delete(sessionId)
    if (!Array.isArray(declarations)) return
    const names = new Set(declarations.filter(record).map(tool => tool.name))
    const agent = adapter.agent(sessionId)
    if (!agent) return
    const definitions = adapter.list(agent).filter(tool => names.has(tool.name))
    if (!definitions.length) return
    const schemas = definitions.map(({ name, description, parameters, guidance }) => ({
      name, inputSchema: parameters,
      description: typeof guidance?.text === 'string' ? description + ' ' + guidance.text : description,
    }))
    const providers = this.credentials.get(agent) ?? new Map<string, Credential>()
    this.credentials.set(agent, providers)
    const previous = providers.get(provider)
    const token = previous && definitions.length === previous.definitions.length
      && definitions.every((tool, i) => tool === previous.definitions[i]) ? previous.token : randomBytes(32).toString('hex')
    providers.set(provider, { token, definitions })
    const abort = new AbortController()
    const dispatch: Dispatch = async (body, requestSignal) => {
      const combined = AbortSignal.any([signal, abort.signal, requestSignal])
      try {
        if (!record(body) || combined.aborted || adapter.agent(sessionId) !== agent) return fail('DSH Schedule session unavailable.')
        const current = adapter.list(agent)
        if (body.action === 'tools/list') {
          return { ok: true, text: JSON.stringify(schemas.filter((_, i) => current.includes(definitions[i]!))) }
        }
        const tool = definitions.find(entry => entry.name === body.toolName)
        if (!tool || !current.includes(tool) || !record(body.args)) return fail('Invalid or unavailable DSH Schedule tool.')
        return await adapter.run(agent, tool, body.args, combined)
      } catch {
        return fail('DSH did not confirm the schedule operation. Check task state before retrying.')
      }
    }
    this.active.set(sessionId, { token, schemas, dispatch, abort })
    return () => {
      abort.abort()
      if (this.active.get(sessionId)?.abort === abort) this.active.delete(sessionId)
    }
  }
}
