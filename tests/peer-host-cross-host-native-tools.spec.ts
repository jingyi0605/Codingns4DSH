import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ALL_PEER_WORKSPACE_TOOL_NAMES,
  PEER_WORKSPACE_TOOL_NAMES,
  type CrossHostAgentSessionMeta,
} from '../src/shared/contracts/cross-host-agent.js'
import { installCrossHostNativeTools } from '../src/host/modules/peer-host/cross-host-native-tools.js'

test('installCrossHostNativeTools isolates tools and prompt sections strictly to cross-host sessions', async () => {
  const registeredTools = new Map<string, Record<string, unknown>>()
  const executedCalls: Array<{ sessionId: string; toolName: string; args: Record<string, unknown> }> = []
  let waterfallListener: ((assembly: unknown, ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined

  const baseTools = [
    { name: 'Read' },
    { name: 'Write' },
    { name: 'Edit' },
    { name: 'Bash' },
    { name: 'working_directory' },
    { name: 'web_search' },
    ...ALL_PEER_WORKSPACE_TOOL_NAMES.map((name) => ({ name })),
  ]

  const systemPrompt = {
    async assemble(context?: { agent?: { id?: string } }) {
      const assembly = {
        sections: [{ name: 'base', text: 'You are DSH.' }],
        tools: baseTools,
      }
      if (waterfallListener !== undefined) {
        return waterfallListener(assembly, context, async () => assembly)
      }
      return assembly
    },
  }

  const fakeCtx = {
    systemPrompt,
    get(name: string) {
      return name === 'systemPrompt' ? systemPrompt : undefined
    },
    on(event: string, listener: typeof waterfallListener) {
      if (event === 'system-prompt/assemble') waterfallListener = listener
      return () => {
        if (waterfallListener === listener) waterfallListener = undefined
      }
    },
    inject(_services: readonly string[], callback: (scoped: { tools: { register(def: Record<string, unknown>): () => void } }) => void) {
      callback({
        tools: {
          register(def) {
            registeredTools.set(String(def.name), def)
            return () => { registeredTools.delete(String(def.name)) }
          },
        },
      })
      return { dispose() {} }
    },
  }

  const crossMeta: CrossHostAgentSessionMeta = {
    bindingId: 'b-1',
    sessionId: 'sess-cross',
    scratchWorkspaceId: 'ws-scratch',
    scratchCwd: '/tmp/scratch',
    workspaceHostId: 'peer-linux',
    workspaceHostLabel: 'Linux Dev Box',
    workspaceId: 'ws-1',
    workspacePath: '/srv/project',
    workspacePlatform: 'linux',
    relayMode: 'hub-direct',
    createdAt: 1,
  }

  const dispose = installCrossHostNativeTools(fakeCtx, {
    getBySessionId: (id) => (id === 'sess-cross' ? crossMeta : undefined),
    async executeToolForSession(input) {
      executedCalls.push({ sessionId: input.sessionId, toolName: input.toolName, args: input.args })
      return { ok: true, data: { path: 'README.md', content: 'hi' } }
    },
  })

  try {
    // All 8 tools registered
    assert.equal(registeredTools.size, ALL_PEER_WORKSPACE_TOOL_NAMES.length)

    // Cross-host session: keeps peer_workspace_* + web_search, removes local fs/shell tools, injects guidance
    const crossAssembly = await systemPrompt.assemble({ agent: { id: 'sess-cross' } }) as {
      sections: Array<{ name: string; text: string; order?: number; interpolate?: boolean }>
      tools: Array<{ name: string }>
    }
    const crossToolNames = crossAssembly.tools.map((t) => t.name)
    assert.ok(crossToolNames.includes(PEER_WORKSPACE_TOOL_NAMES.READ))
    assert.ok(crossToolNames.includes('web_search'))
    assert.equal(crossToolNames.includes('Read'), false)
    assert.equal(crossToolNames.includes('Bash'), false)
    assert.equal(crossToolNames.includes('working_directory'), false)
    const crossSection = crossAssembly.sections.find((s) => s.name === 'codingns-cross-host-workspace')
    assert.ok(crossSection !== undefined && crossSection.text.includes('Linux Dev Box'))
    assert.equal(typeof crossSection.order, 'number')
    assert.equal(Number.isFinite(crossSection.order), true)
    assert.equal(crossSection.interpolate, false)
    for (const section of crossAssembly.sections) {
      assert.equal(typeof section.order, 'number')
      assert.equal(Number.isFinite(section.order), true)
    }

    // Normal same-host session: removes peer_workspace_*, keeps all local fs/shell tools untouched
    const normalAssembly = await systemPrompt.assemble({ agent: { id: 'sess-local' } }) as {
      sections: Array<{ name: string; text: string }>
      tools: Array<{ name: string }>
    }
    const normalToolNames = normalAssembly.tools.map((t) => t.name)
    assert.ok(normalToolNames.includes('Read'))
    assert.ok(normalToolNames.includes('Bash'))
    assert.equal(normalToolNames.includes(PEER_WORKSPACE_TOOL_NAMES.READ), false)
    assert.equal(normalAssembly.sections.length, 1)

    // Executing native tool dispatches with agent session ID
    const readTool = registeredTools.get(PEER_WORKSPACE_TOOL_NAMES.READ) as {
      execute(args: Record<string, unknown>, exec: { agent: { id: string } }): Promise<{ ok: boolean }>
    }
    const res = await readTool.execute({ path: 'README.md' }, { agent: { id: 'sess-cross' } })
    assert.equal(res.ok, true)
    assert.deepEqual(executedCalls, [{ sessionId: 'sess-cross', toolName: PEER_WORKSPACE_TOOL_NAMES.READ, args: { path: 'README.md' } }])
  } finally {
    dispose()
  }

  assert.equal(registeredTools.size, 0)
  assert.equal(waterfallListener, undefined)
})

test('DSH 0.3.0-rc.1 prompt waterfall keeps sections JSON-serializable with finite numeric order and no synthetic tools leak', async () => {
  let waterfallListener: ((assembly: unknown, ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  let waterfallOutput: Record<string, unknown> | undefined

  const baseTools = [
    { name: 'Read' },
    { name: 'Bash' },
    ...ALL_PEER_WORKSPACE_TOOL_NAMES.map((name) => ({ name })),
  ]

  const systemPrompt = {
    async assemble(context?: { agent?: { id?: string } }) {
      const presentation = {
        sections: [
          { name: 'harness:identity', order: -1000, text: 'You are DSH.' },
          { name: 'tool:read', order: 1100, text: 'Read files.' },
        ],
        contexts: [],
        variables: {},
      }
      const afterWaterfall = waterfallListener !== undefined
        ? await waterfallListener(presentation, context, async () => presentation) as Record<string, unknown>
        : presentation
      waterfallOutput = afterWaterfall
      return { ...afterWaterfall, tools: baseTools }
    },
  }

  const fakeCtx = {
    systemPrompt,
    get(name: string) {
      return name === 'systemPrompt' ? systemPrompt : undefined
    },
    on(event: string, listener: typeof waterfallListener) {
      if (event === 'system-prompt/assemble') waterfallListener = listener
      return () => { if (waterfallListener === listener) waterfallListener = undefined }
    },
    inject() {
      return { dispose() {} }
    },
  }

  const dispose = installCrossHostNativeTools(fakeCtx, {
    getBySessionId: (id) => (id === 'sess-cross-030' ? {
      bindingId: 'b-030',
      sessionId: 'sess-cross-030',
      scratchWorkspaceId: 'ws-scratch',
      scratchCwd: '/tmp/scratch',
      workspaceHostId: 'peer-linux',
      workspaceHostLabel: 'Linux {{dev}} Box',
      workspaceId: 'ws-1',
      workspacePath: '/srv/{{project}}',
      workspacePlatform: 'linux',
      relayMode: 'hub-relay',
      createdAt: 1,
    } : undefined),
    async executeToolForSession() {
      return { ok: true, data: {} }
    },
  })

  try {
    const assembled = await systemPrompt.assemble({ agent: { id: 'sess-cross-030' } }) as {
      sections: Array<{ name: string; order: number; interpolate?: boolean; text: string }>
      tools: Array<{ name: string }>
    }
    assert.ok(waterfallOutput !== undefined)
    assert.equal(Object.hasOwn(waterfallOutput, 'tools'), false)
    const injected = assembled.sections.find((s) => s.name === 'codingns-cross-host-workspace')
    assert.ok(injected !== undefined)
    assert.equal(injected.order, 1110)
    assert.equal(injected.interpolate, false)
    // Verify the exact system/message source metadata structure DSH 0.3.0-rc.1 validates has no undefined values.
    const admittedSections = assembled.sections.map((section, contentIndex) => ({
      name: section.name,
      order: section.order,
      state: 'active',
      contentIndex,
    }))
    for (const entry of admittedSections) {
      for (const value of Object.values(entry)) {
        assert.notEqual(value, undefined)
      }
    }
    assert.equal(assembled.tools.some((t) => t.name === 'Read'), false)
    assert.equal(assembled.tools.some((t) => t.name === PEER_WORKSPACE_TOOL_NAMES.READ), true)
  } finally {
    dispose()
  }
})
