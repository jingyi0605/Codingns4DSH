import assert from 'node:assert/strict'
import test from 'node:test'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'
import { createWorkspacePendingQuestionsAdapter, supportsWorkspacePendingQuestions } from '../src/dsh-capabilities/host/workspace-pending-questions-adapter.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { setAdapterRegistry } from '../src/host/cli-adapters/registry-holder.js'
import { registerNativeTeamSubagentProviders, withTeamSubagentSelection } from '../src/host/cli-adapters/native-team-subagent.js'
import { inspectSessionActivityAndLineage } from '../src/host/session-deletion/activity-inspector.js'
import { SessionAdmissionGuard } from '../src/host/session-deletion/admission-guard.js'

function fakeDriver(id: string) {
  return {
    descriptor: { id, name: id },
    async detect() { return { installed: true, version: '1.0.0', command: `fake-${id}` } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { assert.fail('binding test must not execute turns') },
  }
}

test('DSH 0.3.0-rc.1 subagent/start binds external child session and inherits approval without prepareContinuable', async () => {
  const registry = new CodingNsCliAdapterRegistry([fakeDriver('codex'), fakeDriver('mcode')] as never)
  setAdapterRegistry(registry)
  registry.setSession('parent-codex', { adapterId: 'codex', nativeApprovalMode: 'full-access' })

  const listeners = new Map<string, Array<(...args: any[]) => void>>()
  const dshContext = {
    get(name: string) {
      if (name === 'sessions') return { get: (id: string) => id === 'parent-codex' ? { header: { id: 'parent-codex' } } : undefined }
      if (name === 'agents') return { get: () => undefined }
      return undefined
    },
    on(name: string, listener: (...args: any[]) => void) {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
      return () => {
        const current = listeners.get(name)
        if (!current) return
        const idx = current.indexOf(listener)
        if (idx >= 0) current.splice(idx, 1)
      }
    },
  }
  const registered = new Map<string, any>()
  const dispose = registerNativeTeamSubagentProviders({
    registerProvider(provider) {
      registered.set(provider.name, provider)
      return () => registered.delete(provider.name)
    },
  }, { dshContext: dshContext as never })

  try {
    assert.equal(registered.get('codingns-external-codex')?.continuable, true)
    assert.equal(registered.get('codingns-external-codex')?.inheritsParentContext, false)

    await withTeamSubagentSelection('parent-codex', 'codex', 'gpt-5.3-codex', async () => {
      for (const listener of listeners.get('subagent/start') ?? []) {
        listener({ id: 'child-030', provider: 'codingns-external-codex', parentSessionId: 'parent-codex', local: true })
        listener({ id: 'child-native', provider: 'spawn', parentSessionId: 'parent-codex', local: true })
      }
    })

    assert.deepEqual(registry.getSession('child-030'), {
      adapterId: 'codex',
      parentSessionId: 'parent-codex',
      origin: 'subagent',
      nativeApprovalMode: 'full-access',
      modelId: 'gpt-5.3-codex',
    })
    assert.equal(registry.getSession('child-native').adapterId, 'dsh')
  } finally {
    dispose()
    setAdapterRegistry(undefined)
    await registry.dispose()
  }
})

test('DSH 0.3.0-rc.1 session deletion reads subagentCatalog via sessionProjections.getProjectionsFromCache', async () => {
  const rootHeader = { version: 4, id: 'root-1', createdAt: 1, isSeeded: false }
  const childHeader = { version: 4, id: 'child-1', createdAt: 2, isSeeded: false, origin: 'subagent' as const, parentSession: 'root-1' }
  const persistence = {
    root: '/tmp/fake-sessions',
    async list() { return [] },
    async stat(id: string) {
      if (id === 'root-1') return { header: rootHeader, revision: 'r1' }
      if (id === 'child-1') return { header: childHeader, revision: 'r2' }
      return undefined
    },
    async open() { return undefined },
    async create() { return undefined },
  }
  const dshContext = {
    get(name: string) {
      if (name === 'sessionProjections') {
        return {
          getProjectionsFromCache(header: { id: string }, keys?: readonly string[]) {
            if (header.id === 'root-1' && keys?.includes('subagentCatalog')) {
              return { values: { subagentCatalog: [{ id: 'child-1', mode: 'continuable' }] } }
            }
            return undefined
          },
        }
      }
      return undefined
    },
  }
  const result = await inspectSessionActivityAndLineage({
    sessionId: 'root-1',
    header: rootHeader,
    persistence,
    dshContext,
    admissionGuard: new SessionAdmissionGuard(),
  })
  assert.deepEqual(result.descendantSubagentIds, ['child-1'])
})

test('workspace.pending-questions supports session.readonlyView().getState without sessionProjections.stateOf', () => {
  const session = {
    header: { id: 's-1' },
    readonlyView() {
      return {
        getState(key: string) {
          if (key !== 'userQuestions') return undefined
          return {
            value: {
              questions: {
                active: [{ callId: 'c-1', state: 'open', questions: [{ id: 'q-1', question: 'Continue?' }] }],
              },
            },
          }
        },
      }
    },
  }
  const context = {
    get(name: string) {
      if (name === 'sessions') return { get: (id: string) => id === 's-1' ? session : undefined }
      if (name === 'agents') return { get: (id: string) => id === 's-1' ? { session } : undefined }
      if (name === 'sessionData') return {}
      if (name === 'userQuestions') return { answer: () => true }
      return undefined
    },
  }
  assert.equal(supportsWorkspacePendingQuestions(context), true)
  const adapter = createWorkspacePendingQuestionsAdapter(context)
  const list = adapter.list('s-1')
  assert.equal(list?.length, 1)
  assert.equal(list?.[0]?.callId, 'c-1')
})

test('deprecated 0.2.2 routes remain usable on 0.2.2 while 0.3.0-rc.1 through 0.3.0-rc.5 select supported routes', () => {
  const legacyBrowser = createDshCapabilityRegistry('0.2.2-rc.5', 'host', {
    connection: { authenticatedUrl: (url: string) => `${url}/?token=ok` },
  }).getProfile({
    connection: { authenticatedUrl: (url: string) => `${url}/?token=ok` },
  })
  assert.equal(legacyBrowser.capabilities.get('web.browser-entry-url')?.routeId, 'web-browser-entry-connection-022')
  assert.equal(legacyBrowser.capabilities.get('web.browser-entry-url')?.status, 'degraded')
  assert.ok(legacyBrowser.diagnostics.some(d => d.capability === 'web.browser-entry-url' && d.code === 'CAPABILITY_DEPRECATED'))

  for (const version of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5']) {
    const modernBrowser = createDshCapabilityRegistry(version, 'host', {
      webServer: {},
      emit: () => undefined,
      get: () => undefined,
      on: () => () => undefined,
    }).getProfile({
      webServer: {},
      emit: () => undefined,
      get: () => undefined,
      on: () => () => undefined,
    })
    assert.equal(modernBrowser.capabilities.get('web.browser-entry-url')?.routeId, 'web-browser-entry-event-023', version)
    assert.equal(modernBrowser.capabilities.get('web.browser-entry-url')?.status, 'ready', version)
    assert.equal(modernBrowser.capabilities.get('session.external-compaction-pressure')?.routeId, 'session-external-compaction-pressure-basic', version)
    assert.equal(modernBrowser.capabilities.get('session.external-compaction-pressure')?.status, 'ready', version)
  }
})
