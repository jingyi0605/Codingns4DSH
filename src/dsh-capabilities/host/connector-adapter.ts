import type { createHash as CreateHash } from 'node:crypto'

// Loaded lazily through Node's builtin API so routes.ts stays browser-bundle safe.
function sha256HexPrefix(input: string): string {
  const cryptoModule = (process as typeof process & {
    getBuiltinModule?: (id: string) => { createHash?: typeof CreateHash } | undefined
  }).getBuiltinModule?.('crypto')
  if (typeof cryptoModule?.createHash !== 'function') {
    throw new Error('Node crypto module is unavailable in this runtime')
  }
  return cryptoModule.createHash('sha256').update(input).digest('hex').slice(0, 12)
}

interface Definition {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
  readonly guidance?: { section: string; text: string | (() => string) }
}

interface ToolRuntime {
  getAll(agent: object): Definition[]
  execute(input: unknown): Promise<{ results: { result: {
    isError: boolean
    content: { type: string; text?: string }[]
  } }[] }>
}

export interface ConnectorTool {
  readonly identity: object
  readonly server: string
  readonly name: string
  readonly description: string
  readonly parameters: unknown
  readonly catalog?: () => string
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; text: string }>
}

export interface ConnectorAdapter {
  agent(sessionId: string): object | undefined
  list(agent: object): ConnectorTool[]
}

// DSH shortens lossy or long MCP identifiers with a hash of the raw identity.
export function connectorName(server: string, rawName: string): string {
  const joined = 'mcp__' + server + '__' + rawName
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return joined
  return normalized.slice(0, 51) + '_' + sha256HexPrefix(server + '\0' + rawName)
}

export function createConnectorAdapter(agents: unknown, tools: unknown, manager: unknown): ConnectorAdapter | undefined {
  const registry = agents as { get(id: string): object | undefined } | undefined
  const runtime = tools as ToolRuntime | undefined
  const servers = manager as { list(): { configured: boolean; name: string; status: { state: string } }[] } | undefined
  if (typeof registry?.get !== 'function' || typeof runtime?.getAll !== 'function'
    || typeof runtime.execute !== 'function' || typeof servers?.list !== 'function') return undefined
  return {
    agent: id => registry.get(id),
    list(agent) {
      const connected = new Set(servers.list()
        .filter(row => row.configured && row.status.state === 'connected')
        .map(row => row.name))
      const visible: ConnectorTool[] = []
      for (const definition of runtime.getAll(agent)) {
        const { name, description, parameters, guidance } = definition
        if (!name.startsWith('mcp__')) continue
        const end = name.indexOf('__', 5)
        const server = name.slice(5, end)
        if (end <= 5 || !connected.has(server)) continue
        const loader = name === connectorName(server, 'load_tools')
        const render = guidance?.text
        if (loader && (guidance?.section !== 'mcp:' + server + ':tools' || typeof render !== 'function')) continue
        visible.push({
          identity: definition, server, name, description, parameters,
          // The native preamble directs callers to a tool absent from the external CLI.
          ...(loader && typeof render === 'function'
            ? { catalog: () => render().split('\n').filter(line => line.startsWith('- ')).join('\n') }
            : {}),
          async run(args, signal) {
            signal.throwIfAborted()
            // Pin this exact definition. A replacement must be discovered again.
            const toolStep = { agent, declarations: [definition], declares: (entry: Definition) => entry === definition }
            const calls = [{ type: 'tool-call', id: globalThis.crypto.randomUUID(), name, arguments: JSON.stringify(args) }]
            const { results } = await runtime.execute({ agent, calls, signal, toolStep })
            const result = results[0]?.result
            if (!result) throw new Error('Missing connector result')
            // Only the rendered output has passed the model-facing redaction policy.
            const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
            return { ok: !result.isError, text: text || (result.isError ? 'DSH rejected the connector call.' : 'Completed without text output.') }
          },
        })
      }
      return visible
    },
  }
}
