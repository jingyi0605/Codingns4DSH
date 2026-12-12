import assert from 'node:assert/strict'
import test from 'node:test'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../src/host/cli-adapters/session-store.js'

const snapshot = { slug: 'reviewer', name: 'Reviewer', avatar: 'builtin:reviewer', accentColor: 'sage' } as const

function registryFor(sessionStore: CodingNsCliSessionStore) {
  return new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: null, command: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }], {}, { sessionStore })
}

for (const adapterId of ['codex', 'dsh'] as const) {
  test('restores the ' + adapterId + ' session role and delivery state after rebuilding the registry', async t => {
    const store = new CodingNsCliSessionStore()
    store.upsert('existing', {
      adapterId, roleSlug: snapshot.slug, roleSnapshot: snapshot, roleInstructionsDelivered: true,
    })
    const registry = registryFor(store)
    t.after(() => registry.dispose())
    const restored = registry.getSession('existing')
    assert.equal(restored.roleSlug, snapshot.slug)
    assert.deepEqual(restored.roleSnapshot, snapshot)
    assert.equal(restored.roleInstructionsDelivered, true)
    const cleared = registry.setSession('existing', { adapterId, roleSlug: '' })
    assert.equal(cleared.roleSlug, undefined)
    assert.equal(store.get('existing')?.roleSnapshot, undefined)
    assert.equal(registry.getSession('existing').roleInstructionsDelivered, undefined)
  })
}

test('role model from stored history is not a default for an ordinary session', async t => {
  const store = new CodingNsCliSessionStore()
  store.upsert('existing', {
    adapterId: 'codex', roleSlug: snapshot.slug, roleSnapshot: snapshot, modelId: 'review-model',
  })
  const registry = registryFor(store)
  t.after(() => registry.dispose())
  assert.equal(registry.setSession('new', { adapterId: 'codex' }).modelId, undefined)
})

test('executing a role keeps the model selected for ordinary sessions', async t => {
  const registry = registryFor(new CodingNsCliSessionStore())
  t.after(() => registry.dispose())
  registry.setSession('ordinary', { adapterId: 'codex', modelId: 'ordinary-model' })
  registry.setSession('role', {
    adapterId: 'codex', roleSlug: snapshot.slug, roleSnapshot: snapshot, modelId: 'review-model',
  })
  for await (const _ of registry.execute({
    sessionId: 'role', adapterId: 'codex', modelId: 'review-model', messages: [], prompt: 'review',
  })) { /* drain the local fake driver */ }
  assert.equal(registry.setSession('new', { adapterId: 'codex' }).modelId, 'ordinary-model')
})
