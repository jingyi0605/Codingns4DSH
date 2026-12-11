import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { AcpCliDriver } from '../src/host/cli-adapters/acp-cli-driver.js'
import { CodingNsDshMessageProjector } from '../src/host/cli-adapters/dsh-message-projector.js'
import { registerNativeTeamSubagentProviders } from '../src/host/cli-adapters/native-team-subagent.js'
import { setAdapterRegistry } from '../src/host/cli-adapters/registry-holder.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import {
  nativeSessionFor,
  resolveEffectiveSessionPermission,
  syncChildDshPermissionPreset,
} from '../src/host/cli-adapters/session-permission.js'
import {
  deriveChildNativeApprovalMode,
  deriveDshPermissionPreset,
  resolveNativeApprovalPermission,
} from '../src/shared/native-approval-modes.js'

const driver = (id: string) => ({
  descriptor: { id, name: id, protocol: 'command', capabilities: [] },
  detect: async () => ({ installed: true, version: '1.0.0', command: `/fake/${id}` }),
  async *executeTurn() {},
})

function createDshContextFixture(options: {
  readonly agentsByKey?: Record<string, any>
  readonly agentList?: readonly any[]
  readonly presets?: Map<unknown, string>
  readonly sandboxes?: Map<unknown, string>
  readonly approvals?: Map<unknown, string>
  readonly defaultApprovalPolicy?: string
} = {}) {
  const presets = options.presets ?? new Map<unknown, string>()
  const sandboxes = options.sandboxes ?? new Map<unknown, string>()
  const approvals = options.approvals ?? new Map<unknown, string>()
  const setCalls: Array<{ session: unknown; preset: string }> = []
  const dshContext = {
    get(name: string) {
      if (name === 'agents') {
        return {
          get: (id: string) => options.agentsByKey?.[id],
          list: () => options.agentList ?? Object.values(options.agentsByKey ?? {}),
        }
      }
      if (name === 'sandboxPolicy') {
        return {
          resolve: ({ session }: { session: unknown }) => {
            const mode = sandboxes.get(session)
            return mode === undefined ? undefined : { mode }
          },
        }
      }
      if (name === 'approval') {
        return {
          overrideOf: (session: unknown) => approvals.get(session),
          config: { policy: options.defaultApprovalPolicy ?? 'ask' },
        }
      }
      if (name === 'permissionPresets') {
        return {
          current: (session: unknown) => presets.get(session),
          set: (session: unknown, preset: string) => {
            setCalls.push({ session, preset })
            presets.set(session, preset)
            sandboxes.set(session, preset)
            approvals.set(session, preset === 'danger-full-access' ? 'never' : 'ask')
          },
        }
      }
      return undefined
    },
  }
  return { dshContext: dshContext as any, presets, sandboxes, approvals, setCalls }
}

test('deriveChildNativeApprovalMode and deriveDshPermissionPreset preserve full access without escalating ask modes', () => {
  const fullAccess = { sandboxMode: 'danger-full-access', approvalPolicy: 'never', preset: 'danger-full-access' } as const
  assert.equal(deriveChildNativeApprovalMode('antigravity', fullAccess), 'full-access')
  assert.equal(deriveChildNativeApprovalMode('codex', fullAccess), 'full-access')
  assert.equal(deriveChildNativeApprovalMode('zcode', fullAccess), 'full-access')
  assert.equal(deriveChildNativeApprovalMode('claude-code', fullAccess), undefined)
  assert.equal(deriveChildNativeApprovalMode('dsh', fullAccess), undefined)
  assert.equal(deriveDshPermissionPreset(fullAccess), 'danger-full-access')

  const fullConfirm = { sandboxMode: 'danger-full-access', approvalPolicy: 'ask', nativeApprovalMode: 'full-access-confirm' } as const
  assert.equal(deriveChildNativeApprovalMode('codex', fullConfirm), 'full-access-confirm')
  assert.equal(deriveChildNativeApprovalMode('claude-code', fullConfirm), 'full-access-confirm')
  assert.equal(deriveChildNativeApprovalMode('antigravity', fullConfirm), 'manual')
  assert.equal(deriveDshPermissionPreset(fullConfirm), undefined)

  const readOnly = { sandboxMode: 'read-only', approvalPolicy: 'ask' } as const
  assert.equal(deriveChildNativeApprovalMode('antigravity', readOnly), 'read-only')
  assert.equal(deriveChildNativeApprovalMode('codex', readOnly), 'read-only')
  assert.equal(deriveDshPermissionPreset(readOnly), 'read-only')

  const autoReview = { sandboxMode: 'workspace-write', approvalPolicy: 'ask', nativeApprovalMode: 'auto-review' } as const
  assert.equal(deriveChildNativeApprovalMode('codex', autoReview), 'auto-review')
  assert.equal(deriveChildNativeApprovalMode('zcode', autoReview), 'auto-review')
  assert.equal(deriveChildNativeApprovalMode('antigravity', autoReview), 'manual')

  assert.deepEqual(
    resolveNativeApprovalPermission({ adapterId: 'antigravity', origin: 'subagent' }, fullAccess),
    { sandboxMode: 'danger-full-access', approvalPolicy: 'never', nativeApprovalMode: 'full-access' },
  )
  assert.deepEqual(
    resolveNativeApprovalPermission({ adapterId: 'antigravity' }, fullAccess),
    { approvalPolicy: 'ask', nativeApprovalMode: 'manual' },
  )
})

test('prepareContinuable inherits parent full-access from both DSH preset and external nativeApprovalMode', async () => {
  const registry = new CodingNsCliAdapterRegistry(
    [driver('antigravity'), driver('codex'), driver('zcode'), driver('claude-code')] as never,
  )
  setAdapterRegistry(registry)
  const parentDshSession = { header: { id: 'parent-dsh' } }
  const parentCodexSession = { header: { id: 'parent-codex' } }
  const parentConfirmSession = { header: { id: 'parent-confirm' } }
  const fixture = createDshContextFixture({
    agentsByKey: {
      'parent-dsh': { id: 'parent-dsh', session: parentDshSession },
      'parent-codex': { id: 'parent-codex', session: parentCodexSession },
      'parent-confirm': { id: 'parent-confirm', session: parentConfirmSession },
    },
    presets: new Map([
      [parentDshSession, 'danger-full-access'],
      [parentCodexSession, 'workspace-write'],
      [parentConfirmSession, 'workspace-write'],
    ]),
    sandboxes: new Map([
      [parentDshSession, 'danger-full-access'],
      [parentCodexSession, 'workspace-write'],
      [parentConfirmSession, 'workspace-write'],
    ]),
    approvals: new Map([
      [parentDshSession, 'never'],
      [parentCodexSession, 'ask'],
      [parentConfirmSession, 'ask'],
    ]),
  })
  registry.setSession('parent-codex', { adapterId: 'codex', nativeApprovalMode: 'full-access' })
  registry.setSession('parent-confirm', { adapterId: 'codex', nativeApprovalMode: 'full-access-confirm' })

  const providers = new Map<string, any>()
  const dispose = registerNativeTeamSubagentProviders({
    registerProvider(provider) {
      providers.set(provider.name, provider)
      return () => providers.delete(provider.name)
    },
  }, { dshContext: fixture.dshContext })

  try {
    const signal = new AbortController().signal
    await providers.get('codingns-external-antigravity').prepareContinuable({
      sessionId: 'child-agy-from-dsh',
      parent: { id: 'agent-parent-dsh', session: parentDshSession },
      signal,
    })
    assert.equal(registry.getSession('child-agy-from-dsh').nativeApprovalMode, 'full-access')

    await providers.get('codingns-external-antigravity').prepareContinuable({
      sessionId: 'child-agy-from-codex',
      parent: { id: 'agent-parent-codex', session: parentCodexSession },
      signal,
    })
    assert.equal(registry.getSession('child-agy-from-codex').nativeApprovalMode, 'full-access')

    await providers.get('codingns-external-codex').prepareContinuable({
      sessionId: 'child-codex-from-codex',
      parent: { id: 'agent-parent-codex', session: parentCodexSession },
      signal,
    })
    assert.equal(registry.getSession('child-codex-from-codex').nativeApprovalMode, 'full-access')

    await providers.get('codingns-external-claude-code').prepareContinuable({
      sessionId: 'child-claude-from-confirm',
      parent: { id: 'agent-parent-confirm', session: parentConfirmSession },
      signal,
    })
    assert.equal(registry.getSession('child-claude-from-confirm').nativeApprovalMode, 'full-access-confirm')

    await providers.get('codingns-external-antigravity').prepareContinuable({
      sessionId: 'child-agy-from-confirm',
      parent: { id: 'agent-parent-confirm', session: parentConfirmSession },
      signal,
    })
    assert.equal(registry.getSession('child-agy-from-confirm').nativeApprovalMode, 'manual')
  } finally {
    dispose()
    setAdapterRegistry(undefined)
    await registry.dispose()
  }
})

test('nativeSessionFor falls back to agents.list and syncChildDshPermissionPreset syncs fresh children only', async () => {
  const registry = new CodingNsCliAdapterRegistry([driver('codex')] as never)
  const parentSession = { header: { id: 'parent-session' } }
  const freshChildSession = { header: { id: 'child-fresh', origin: 'subagent', parentSession: 'parent-session' }, snapshotEvents: () => [] }
  const existingChildSession = {
    header: { id: 'child-existing', origin: 'subagent', parentSession: 'parent-session' },
    snapshotEvents: () => [{ type: 'turn/start' }],
  }
  const fixture = createDshContextFixture({
    agentsByKey: {},
    agentList: [
      { id: 'agent-opaque-parent', session: parentSession },
      { id: 'agent-opaque-child', session: freshChildSession },
    ],
    presets: new Map([
      [parentSession, 'workspace-write'],
      [freshChildSession, 'workspace-write'],
      [existingChildSession, 'read-only'],
    ]),
    sandboxes: new Map([
      [parentSession, 'workspace-write'],
      [freshChildSession, 'workspace-write'],
      [existingChildSession, 'read-only'],
    ]),
    approvals: new Map([
      [parentSession, 'ask'],
      [freshChildSession, 'ask'],
      [existingChildSession, 'ask'],
    ]),
  })
  try {
    assert.equal(nativeSessionFor(fixture.dshContext, 'parent-session'), parentSession)
    registry.setSession('parent-session', { adapterId: 'codex', nativeApprovalMode: 'full-access' })
    assert.deepEqual(resolveEffectiveSessionPermission(fixture.dshContext, registry, 'parent-session'), {
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      nativeApprovalMode: 'full-access',
    })
    assert.equal(syncChildDshPermissionPreset(fixture.dshContext, registry, freshChildSession, 'parent-session'), true)
    assert.equal(fixture.presets.get(freshChildSession), 'danger-full-access')
    assert.equal(fixture.approvals.get(freshChildSession), 'never')
    assert.equal(syncChildDshPermissionPreset(fixture.dshContext, registry, existingChildSession, 'parent-session'), false)
    assert.equal(fixture.presets.get(existingChildSession), 'read-only')
  } finally {
    await registry.dispose()
  }
})

test('projector auto-approves subsequent tool requests after mid-turn switch to full access, while keeping plan and full-access-confirm interactive', async () => {
  const responses: any[] = []
  let approvalCalls = 0
  let livePermission: any = { sandboxMode: 'workspace-write', approvalPolicy: 'ask', nativeApprovalMode: 'manual' }
  const projector = new CodingNsDshMessageProjector({
    adapterId: 'antigravity',
    sessionId: 'child-live',
    permission: livePermission,
    resolveLivePermission: () => livePermission,
    nativeSessions: {
      available: true,
      get: () => undefined,
      list: () => [],
      subscribe: () => () => undefined,
      async requestApproval() {
        approvalCalls += 1
        return 'allowed-once'
      },
    } as never,
    respondPermission: (response) => { responses.push(response) },
  })

  await projector.push({
    type: 'permission-request',
    requestId: 'req-1',
    kind: 'tool',
    toolName: 'File ../../../openteam/apps/computer/src/screen/clipboard.ts',
  })
  assert.equal(approvalCalls, 1)
  assert.deepEqual(responses.at(-1), { requestId: 'req-1', approved: true })

  // User manually switches the running subagent to full access.
  livePermission = { sandboxMode: 'danger-full-access', approvalPolicy: 'never', nativeApprovalMode: 'full-access' }
  await projector.push({
    type: 'permission-request',
    requestId: 'req-2',
    kind: 'tool',
    toolName: 'File ../../../openteam/apps/computer/src/screen/actions.ts',
  })
  assert.equal(approvalCalls, 1, 'subsequent tool request should auto-approve without prompting DSH')
  assert.deepEqual(responses.at(-1), { requestId: 'req-2', approved: true, allowForSession: true })

  // Plan review remains interactive even in full access.
  await projector.push({
    type: 'permission-request',
    requestId: 'req-plan',
    kind: 'plan',
    toolName: 'ExitPlanMode',
  })
  assert.equal(approvalCalls, 2)

  // full-access-confirm has approvalPolicy='ask' and must remain interactive.
  livePermission = { sandboxMode: 'danger-full-access', approvalPolicy: 'ask', nativeApprovalMode: 'full-access-confirm' }
  await projector.push({
    type: 'permission-request',
    requestId: 'req-confirm',
    kind: 'command',
    toolName: 'shell',
  })
  assert.equal(approvalCalls, 3)
})

test('AcpCliDriver updates decidePermission input and signal when reusing an ACP process across turns', async () => {
  const seenModes: Array<string | undefined> = []
  const seenAborted: boolean[] = []
  let promptIndex = 0
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdin = new PassThrough()
  const proc = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    stdin,
    kill() {
      this.emit('close', 0)
      return true
    },
  })
  const responses: any[] = []
  let buffer = ''
  stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const message = JSON.parse(line)
      if (message.method === 'initialize') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } }) + '\n')
      } else if (message.method === 'session/new') {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'acp-1' } }) + '\n')
      } else if (message.method === 'session/prompt') {
        promptIndex += 1
        const permId = `perm-${promptIndex}`
        stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: permId,
          method: 'session/request_permission',
          params: {
            toolCall: { title: `File step-${promptIndex}.ts`, toolCallId: `call-${promptIndex}` },
            options: [
              { optionId: 'allow-1', kind: 'allow_once' },
              { optionId: 'reject-1', kind: 'reject_once' },
            ],
          },
        }) + '\n')
        const waitForPerm = () => {
          const found = responses.find((item) => item.id === permId)
          if (found !== undefined) {
            stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }) + '\n')
          } else {
            setTimeout(waitForPerm, 5)
          }
        }
        waitForPerm()
      } else if (message.id !== undefined && message.result !== undefined) {
        responses.push(message)
      }
    }
  })

  const acp = new AcpCliDriver({
    id: 'test-acp',
    name: 'Test ACP',
    binaries: ['fake-acp'],
    capabilities: ['stream', 'permission'],
    permissionOptions: 'once',
    decidePermission: (_message, input) => {
      seenModes.push(input.permission?.nativeApprovalMode)
      seenAborted.push(input.signal?.aborted === true)
      return input.permission?.nativeApprovalMode === 'full-access' ? 'allow' : 'reject'
    },
    spawnSync: (() => ({ status: 0, stdout: '1.0.0', stderr: '' })) as never,
    spawn: (() => proc) as never,
  })

  try {
    const turn1Abort = new AbortController()
    for await (const _event of acp.executeTurn({
      sessionId: 's-acp',
      messages: [],
      prompt: 'turn 1',
      permission: { approvalPolicy: 'ask', nativeApprovalMode: 'manual' },
      signal: turn1Abort.signal,
    })) {}
    // Abort turn 1's signal after turn 1 completes to verify turn 2 does not read it.
    turn1Abort.abort()

    const turn2Abort = new AbortController()
    for await (const _event of acp.executeTurn({
      sessionId: 's-acp',
      messages: [],
      prompt: 'turn 2',
      permission: { sandboxMode: 'danger-full-access', approvalPolicy: 'never', nativeApprovalMode: 'full-access' },
      signal: turn2Abort.signal,
    })) {}

    assert.deepEqual(seenModes, ['manual', 'full-access'])
    assert.deepEqual(seenAborted, [false, false])
    assert.deepEqual(responses.find((item) => item.id === 'perm-1')?.result, { outcome: { outcome: 'selected', optionId: 'reject-1' } })
    assert.deepEqual(responses.find((item) => item.id === 'perm-2')?.result, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
  } finally {
    acp.dispose()
  }
})
