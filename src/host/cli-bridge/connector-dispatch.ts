import { randomBytes } from 'node:crypto'
import { connectorName, type ConnectorAdapter, type ConnectorTool } from '../../dsh-capabilities/host/connector-adapter.js'

type Result = { ok: boolean; text: string }
type Dispatch = (body: unknown, signal: AbortSignal) => Promise<Result>

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const fail = (text: string): Result => ({ ok: false, text })
const success = (data: unknown): Result => ({ ok: true, text: JSON.stringify(data) })

/** A cached provider process can reuse its token only while its own Agent is active. */
export class ConnectorBridge {
  private readonly credentials = new WeakMap<object, Map<string, string>>()
  private readonly active = new Map<string, { token: string; dispatch: Dispatch; abort: AbortController }>()

  token(sessionId: string): string | undefined {
    return this.active.get(sessionId)?.token
  }

  authorize(token: string): Dispatch | undefined {
    for (const entry of this.active.values()) if (entry.token === token) return entry.dispatch
    return undefined
  }

  clear(): void {
    for (const entry of this.active.values()) entry.abort.abort()
    this.active.clear()
  }

  bind(adapter: ConnectorAdapter, sessionId: string, provider: string, declarations: unknown, signal: AbortSignal): (() => void) | undefined {
    if (!sessionId || signal.aborted || !Array.isArray(declarations)) return
    const names = new Set(declarations.filter(record).map(item => item.name)
      .filter((name): name is string => typeof name === 'string' && name.startsWith('mcp__')))
    if (!names.size) return
    const agent = adapter.agent(sessionId)
    if (!agent) return
    const allowed = new Map(adapter.list(agent).filter(tool => names.has(tool.name)).map(tool => [tool.name, tool.identity]))
    if (!allowed.size) return
    const tokens = this.credentials.get(agent) ?? new Map<string, string>()
    this.credentials.set(agent, tokens)
    const token = tokens.get(provider) ?? randomBytes(32).toString('hex')
    tokens.set(provider, token)
    const abort = new AbortController()
    const dispatch: Dispatch = async (body, requestSignal) => {
      const combined = AbortSignal.any([signal, abort.signal, requestSignal])
      const current = () => !combined.aborted && adapter.agent(sessionId) === agent ? adapter.list(agent) : []
      try {
        return await dispatchConnector(body, current, allowed, combined)
      } catch {
        return fail(combined.aborted ? 'Connector call cancelled.' : 'Connector execution failed. Verify the outcome before retrying.')
      }
    }
    this.active.get(sessionId)?.abort.abort()
    this.active.set(sessionId, { token, dispatch, abort })
    return () => {
      abort.abort()
      if (this.active.get(sessionId)?.abort === abort) this.active.delete(sessionId)
    }
  }
}

async function dispatchConnector(body: unknown, current: () => ConnectorTool[], allowed: Map<string, object>, signal: AbortSignal): Promise<Result> {
  if (!record(body) || !record(body.args)) return fail('Invalid connector request.')
  const visible = current().filter(tool => allowed.get(tool.name) === tool.identity)
  if (body.toolName === 'connector_list') return success({ servers: [...new Set(visible.map(tool => tool.server))] })
  const { server, tools = [], tool, arguments: args } = body.args
  const entries = visible.filter(entry => entry.server === server)
  if (typeof server !== 'string' || !entries.length) return fail('Connector unavailable to this Agent.')
  if (body.toolName === 'connector_call') {
    if (typeof tool !== 'string' || !record(args)) return fail('Expected a tool and an arguments object.')
    const selected = entries.find(entry => entry.catalog === undefined && entry.name === connectorName(server, tool))
    if (!selected) return fail('Tool unavailable. Check connector_tools and load the tool first.')
    return selected.run(args, signal)
  }
  if (body.toolName !== 'connector_tools' || !Array.isArray(tools) || tools.length > 32
    || tools.some(name => typeof name !== 'string' || !name || name === 'load_tools')) return fail('Invalid connector tool selection.')
  const loader = entries.find(entry => entry.catalog !== undefined)
  const requested = new Map<string, string>(tools.map(raw => [connectorName(server, raw), raw]))
  const missing = [...requested].filter(([id]) => !entries.some(entry => entry.name === id))
  if (missing.length) {
    if (!loader) return fail('Tool unavailable on this connector.')
    const loaded = await loader.run({ tools: missing.map(([, raw]) => raw) }, signal)
    if (!loaded.ok) return loaded
  }
  // A successful loader publishes new definitions only for the calling Agent.
  const refreshed = missing.length ? current().filter(entry => entry.server === server) : entries
  if (loader && !refreshed.some(entry => entry.identity === loader.identity)) return fail('Connector changed during loading.')
  const available = refreshed.filter(entry => entry.catalog === undefined && (requested.size
    ? requested.has(entry.name) : allowed.get(entry.name) === entry.identity))
  if (requested.size && available.length !== requested.size) return fail('Requested tools are no longer available.')
  for (const entry of available) allowed.set(entry.name, entry.identity)
  return success({
    ...(requested.size === 0 && loader ? { catalog: loader.catalog?.() } : {}),
    tools: available.map(entry => ({
      tool: requested.get(entry.name) ?? entry.name.slice(('mcp__' + server + '__').length),
      description: entry.description, inputSchema: entry.parameters,
    })),
  })
}
