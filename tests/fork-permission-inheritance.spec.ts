import assert from 'node:assert/strict'
import test from 'node:test'
import { nativeApprovalCurrentValue } from '../src/client/native-approval-selector.js'
import { createCliAdaptersFeature } from '../src/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../src/host/cli-adapters/session-store.js'
import { FeatureRegistry } from '../src/features/registry.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'

function createDshPermissionFixture() {
  const agents = new Map<string, { readonly id: string; readonly session: unknown }>()
  const presets = new Map<unknown, string>()
  const sandboxes = new Map<unknown, string>()
  const approvals = new Map<unknown, string>()
  const listeners = new Map<string, Set<(payload: unknown) => void>>()

  const setPreset = (session: unknown, preset: string) => {
    presets.set(session, preset)
    sandboxes.set(session, preset)
    approvals.set(session, preset === 'danger-full-access' ? 'never' : 'ask')
  }

  const dshContext = {
    get(name: string) {
      if (name === 'agents') {
        return {
          get: (id: string) => agents.get(id),
          list: () => [...agents.values()],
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
          config: { policy: 'ask' },
        }
      }
      if (name === 'permissionPresets') {
        return {
          current: (session: unknown) => presets.get(session),
          set: (session: unknown, preset: string) => {
            setPreset(session, preset)
          },
        }
      }
      return undefined
    },
    on(event: string, listener: (payload: unknown) => void) {
      let bucket = listeners.get(event)
      if (bucket === undefined) {
        bucket = new Set()
        listeners.set(event, bucket)
      }
      bucket.add(listener)
      return () => { bucket?.delete(listener) }
    },
  }

  const emit = (event: string, payload: unknown) => {
    for (const listener of listeners.get(event) ?? []) listener(payload)
  }

  return { dshContext: dshContext as never, agents, presets, sandboxes, approvals, setPreset, emit }
}

test('forking an Antigravity full-access session preserves full-access across UI, host turn, DSH preset, and grandchild fork', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  const fixture = createDshPermissionFixture()
  let streamListener: ((options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
  const receivedPermissions: unknown[] = []

  const parentSession = { id: 'parent-agy', header: { id: 'parent-agy', cwd: '/workspace', isSeeded: false }, snapshotEvents: () => [] }
  const childSession = {
    id: 'child-agy',
    header: { id: 'child-agy', cwd: '/workspace', isSeeded: true, parentSession: 'parent-agy' },
    snapshotEvents: () => [{ type: 'turn/start' }],
  }
  const grandChildSession = {
    id: 'grandchild-agy',
    header: { id: 'grandchild-agy', cwd: '/workspace', isSeeded: true, parentSession: 'child-agy' },
    snapshotEvents: () => [{ type: 'turn/start' }],
  }
  fixture.agents.set('parent-agy', { id: 'parent-agy', session: parentSession })
  fixture.setPreset(parentSession, 'danger-full-access')
  // Simulate DSH creating the forked child with a restrictive workspace-write preset before our hook syncs it.
  fixture.setPreset(childSession, 'workspace-write')
  fixture.setPreset(grandChildSession, 'workspace-write')

  const sessionsById = new Map<string, unknown>([['parent-agy', parentSession]])
  const controller = {
    async fork(request: { readonly sessionId: string }) {
      if (request.sessionId === 'parent-agy') {
        sessionsById.set('child-agy', childSession)
        return { sessionId: 'child-agy' }
      }
      sessionsById.set('grandchild-agy', grandChildSession)
      fixture.agents.set('grandchild-agy', { id: 'grandchild-agy', session: grandChildSession })
      return { sessionId: 'grandchild-agy' }
    },
  }
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller,
    get(sessionId: string) { return sessionsById.get(sessionId) },
    list() { return [...sessionsById.values()] },
    async listRemote() { return [...sessionsById.values()] },
    async ensure() { return null },
    async flush() {},
    subscribe() { return () => {} },
  }

  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'antigravity', name: 'Antigravity' },
    async detect() { return { installed: true, version: '1.0.0', command: 'agy' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn(input) {
      receivedPermissions.push(input.permission)
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore })
  registry.setSession('parent-agy', { adapterId: 'antigravity', nativeApprovalMode: 'full-access', providerSessionId: 'agy-1' })

  const events = {
    on(_name: string, next: (options: unknown, downstream: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) {
      streamListener = next
      return () => { streamListener = undefined }
    },
  }
  const features = new FeatureRegistry({
    rpc: table,
    events,
    dshContext: fixture.dshContext,
    nativeSessions: nativeSessions as never,
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  try {
    await controller.fork({ sessionId: 'parent-agy' })
    assert.equal(sessionStore.get('child-agy')?.nativeApprovalMode, 'full-access')
    assert.equal(registry.getSession('child-agy').nativeApprovalMode, 'full-access')
    assert.equal(
      nativeApprovalCurrentValue('antigravity', registry.getSession('child-agy').nativeApprovalMode, fixture.presets.get(childSession)),
      'danger-full-access',
    )
    assert.equal(fixture.presets.get(childSession), 'danger-full-access')

    // Register the child agent lazily (like opening the forked session in DSH).
    fixture.agents.set('child-agy', { id: 'child-agy', session: childSession })
    fixture.emit('agent/created', { agent: { id: 'child-agy', session: childSession } })

    for await (const _chunk of streamListener!({
      sessionId: 'child-agy',
      messages: [{ role: 'user', source: { kind: 'user' }, content: 'continue' }],
    }, async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })) { /* consume */ }

    assert.deepEqual(receivedPermissions, [{
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      nativeApprovalMode: 'full-access',
    }])
    assert.equal(fixture.presets.get(childSession), 'danger-full-access')

    // Forking the forked session keeps full-access as well.
    await controller.fork({ sessionId: 'child-agy' })
    assert.equal(registry.getSession('grandchild-agy').nativeApprovalMode, 'full-access')
    assert.equal(fixture.presets.get(grandChildSession), 'danger-full-access')
  } finally {
    await features.disable('cliAdapters')
  }
})

test('fork preserves Codex/Claude/DSH permissions and applies pending DSH preset once on lazy agent/created', async () => {
  const table = new CodingNsRpcTable()
  const sessionStore = new CodingNsCliSessionStore()
  const fixture = createDshPermissionFixture()

  const codexParent = { id: 'parent-codex', header: { id: 'parent-codex', isSeeded: false }, snapshotEvents: () => [] }
  const codexChild = { id: 'child-codex', header: { id: 'child-codex', isSeeded: true, parentSession: 'parent-codex' }, snapshotEvents: () => [{ type: 'turn/start' }] }
  const claudeConfirmParent = { id: 'parent-claude-confirm', header: { id: 'parent-claude-confirm', isSeeded: false }, snapshotEvents: () => [] }
  const claudeConfirmChild = { id: 'child-claude-confirm', header: { id: 'child-claude-confirm', isSeeded: true, parentSession: 'parent-claude-confirm' }, snapshotEvents: () => [{ type: 'turn/start' }] }
  const dshParent = { id: 'parent-dsh', header: { id: 'parent-dsh', isSeeded: false }, snapshotEvents: () => [] }
  const dshChild = { id: 'child-dsh', header: { id: 'child-dsh', isSeeded: true, parentSession: 'parent-dsh' }, snapshotEvents: () => [{ type: 'turn/start' }] }

  fixture.agents.set('parent-codex', { id: 'parent-codex', session: codexParent })
  fixture.agents.set('parent-claude-confirm', { id: 'parent-claude-confirm', session: claudeConfirmParent })
  fixture.agents.set('parent-dsh', { id: 'parent-dsh', session: dshParent })
  fixture.setPreset(codexParent, 'danger-full-access')
  fixture.setPreset(claudeConfirmParent, 'workspace-write')
  fixture.setPreset(dshParent, 'danger-full-access')
  fixture.setPreset(codexChild, 'workspace-write')
  fixture.setPreset(claudeConfirmChild, 'workspace-write')
  fixture.setPreset(dshChild, 'workspace-write')

  const sessionsById = new Map<string, unknown>([
    ['parent-codex', codexParent],
    ['parent-claude-confirm', claudeConfirmParent],
    ['parent-dsh', dshParent],
  ])
  const controller = {
    async fork(request: { readonly sessionId: string }) {
      if (request.sessionId === 'parent-codex') {
        sessionsById.set('child-codex', codexChild)
        fixture.agents.set('child-codex', { id: 'child-codex', session: codexChild })
        return { sessionId: 'child-codex' }
      }
      if (request.sessionId === 'parent-claude-confirm') {
        sessionsById.set('child-claude-confirm', claudeConfirmChild)
        fixture.agents.set('child-claude-confirm', { id: 'child-claude-confirm', session: claudeConfirmChild })
        return { sessionId: 'child-claude-confirm' }
      }
      // dshChild is intentionally NOT in sessionsById or agents yet to test lazy agent/created sync.
      return { sessionId: 'child-dsh' }
    },
  }
  const nativeSessions = {
    available: true,
    supportsEvents: false,
    store: undefined,
    controller,
    get(sessionId: string) { return sessionsById.get(sessionId) },
    list() { return [...sessionsById.values()] },
    async listRemote() { return [...sessionsById.values()] },
    async ensure() { return null },
    async flush() {},
    subscribe() { return () => {} },
  }

  const makeDriver = (id: string) => ({
    descriptor: { id, name: id },
    async detect() { return { installed: true, version: '1.0.0', command: id } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  })
  const registry = new CodingNsCliAdapterRegistry([makeDriver('codex'), makeDriver('claude-code')], {}, { sessionStore })
  // Codex parent has no explicit nativeApprovalMode and inherits DSH danger-full-access.
  sessionStore.upsert('parent-codex', { adapterId: 'codex' })
  registry.setSession('parent-claude-confirm', { adapterId: 'claude-code', nativeApprovalMode: 'full-access-confirm' })

  const features = new FeatureRegistry({
    rpc: table,
    dshContext: fixture.dshContext,
    nativeSessions: nativeSessions as never,
  })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')

  try {
    await controller.fork({ sessionId: 'parent-codex' })
    assert.equal(registry.getSession('child-codex').nativeApprovalMode, 'full-access')
    assert.equal(fixture.presets.get(codexChild), 'danger-full-access')

    await controller.fork({ sessionId: 'parent-claude-confirm' })
    assert.equal(registry.getSession('child-claude-confirm').nativeApprovalMode, 'full-access-confirm')
    // Must not escalate full-access-confirm (approvalPolicy='ask') to unattended DSH danger-full-access.
    assert.equal(fixture.presets.get(claudeConfirmChild), 'workspace-write')

    await controller.fork({ sessionId: 'parent-dsh' })
    assert.equal(fixture.presets.get(dshChild), 'workspace-write')
    // First agent/created syncs the pending fork preset.
    fixture.emit('agent/created', { agent: { id: 'agent-opaque-child-dsh', session: dshChild } })
    assert.equal(fixture.presets.get(dshChild), 'danger-full-access')
    // User manually narrows child-dsh to read-only; subsequent agent/created must not overwrite it.
    fixture.setPreset(dshChild, 'read-only')
    fixture.emit('agent/created', { agent: { id: 'agent-opaque-child-dsh', session: dshChild } })
    assert.equal(fixture.presets.get(dshChild), 'read-only')
  } finally {
    await features.disable('cliAdapters')
  }
})

test('legacy fork migration preserves parent nativeApprovalMode and user forks can borrow remembered adapter modes on switch', async () => {
  const store = new CodingNsCliSessionStore()
  const parent = {
    id: 'agy-parent',
    header: { id: 'agy-parent', cwd: '/workspace', isSeeded: false },
    snapshotEvents: () => [{ type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-flash' } }],
  }
  const child = {
    id: 'agy-child',
    header: { id: 'agy-child', cwd: '/workspace', isSeeded: true, parentSession: 'agy-parent' },
    snapshotEvents: () => [{ type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-flash' } }],
  }
  store.upsert('agy-parent', { adapterId: 'antigravity', nativeApprovalMode: 'full-access', modelId: 'gemini-4-neon' })

  const migrated = store.migrateLegacySessions([child, parent])
  assert.equal(migrated.migrated, 1)
  assert.equal(store.get('agy-child')?.adapterId, 'antigravity')
  assert.equal(store.get('agy-child')?.nativeApprovalMode, 'full-access')

  const driver = (id: string) => ({
    descriptor: { id, name: id },
    detect: async () => ({ installed: true, version: '1.0.0', command: id }),
    async *executeTurn() {},
  })
  const registry = new CodingNsCliAdapterRegistry([driver('antigravity'), driver('claude-code')] as never, {}, { sessionStore: store })
  try {
    registry.setSession('ordinary-agy', { adapterId: 'antigravity', nativeApprovalMode: 'full-access' })
    // User-owned forked session (parentSessionId without origin='subagent') switching to Antigravity borrows remembered mode.
    store.upsert('forked-user-session', { adapterId: 'claude-code', parentSessionId: 'source-claude' })
    assert.equal(registry.setSession('forked-user-session', { adapterId: 'antigravity' }).nativeApprovalMode, 'full-access')
    // Subagents stay isolated from remembered preferences.
    assert.equal(
      registry.setSession('subagent-session', { adapterId: 'antigravity', parentSessionId: 'ordinary-agy', origin: 'subagent' }).nativeApprovalMode,
      undefined,
    )
  } finally {
    await registry.dispose()
  }
})
