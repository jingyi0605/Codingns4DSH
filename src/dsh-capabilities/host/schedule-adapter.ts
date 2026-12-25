/** Only model-facing Schedule tools. Remote UI operations are not Agent capabilities. */
const scheduleNames = new Set(['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'])

interface Agent {
  readonly session: { id: string; header: { origin?: string; delegationDepth?: number } }
  readonly options?: { subagentDepth?: number }
}

interface Agents {
  get(id: string): Agent | undefined
  withInitiator?<T>(agent: Agent, run: () => Promise<T>): Promise<T>
}

interface Tool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly guidance?: { text?: unknown }
}

interface Tools {
  getAll(agent: Agent): readonly Tool[]
  execute(input: unknown): Promise<{ results: { result: {
    isError: boolean
    content: { type: string; text?: string }[]
  } }[] }>
}

export interface ScheduleAdapter {
  agent(sessionId: string): Agent | undefined
  list(agent: Agent): readonly Tool[]
  run(agent: Agent, tool: Tool, args: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; text: string }>
}

export function createScheduleAdapter(agents: unknown, tools: unknown, schedule: unknown): ScheduleAdapter | undefined {
  const registry = agents as Agents | undefined
  const runtime = tools as Tools | undefined
  if (!schedule || typeof registry?.get !== 'function' || typeof runtime?.getAll !== 'function'
    || typeof runtime.execute !== 'function') return
  return {
    agent(sessionId) {
      const agent = registry.get(sessionId)
      const header = agent?.session?.header
      if (!header || agent?.session.id !== sessionId || header.origin === 'subagent'
        || (header.delegationDepth ?? 0) !== 0 || (agent.options?.subagentDepth ?? 0) !== 0) return
      return agent
    },
    list: agent => runtime.getAll(agent).filter(tool => scheduleNames.has(tool.name)
      && typeof tool.description === 'string' && tool.parameters?.type === 'object'),
    async run(agent, tool, args, signal) {
      // Keep the actual DSH policy, argument validation, actor identity and output projection.
      // Never call schedule.create/edit on behalf of a human Remote user.
      const execute = () => {
        signal.throwIfAborted()
        const toolStep = { agent, declarations: [tool], declares: (entry: Tool) => entry === tool }
        const calls = [{ type: 'tool-call', id: globalThis.crypto.randomUUID(), name: tool.name, arguments: JSON.stringify(args) }]
        return runtime.execute({ agent, calls, signal, toolStep })
      }
      const batch = await (registry.withInitiator ? registry.withInitiator(agent, execute) : execute())
      const result = batch.results[0]?.result
      const text = result?.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (!result || !text) throw new Error('Missing Schedule tool result')
      // DSH renders domain errors (including conflicts) as ordinary JSON tool values.
      if (result.isError) return { ok: false, text }
      const value = JSON.parse(text)
      return { ok: typeof value?.code !== 'string', text }
    },
  }
}
