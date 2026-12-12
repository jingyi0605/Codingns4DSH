import test from 'node:test'
import assert from 'node:assert/strict'
import { createSessionPromptAdapter } from '../src/dsh-capabilities/host/session-prompt-adapter.js'
import { CodingNsCliSessionStore } from '../src/host/cli-adapters/session-store.js'
import { rewriteDelegationMessages, delegationAdapterIds } from '../src/host/cli-adapters/delegation-mention-rewrite.js'
import { validateTeamInput } from '../src/host/cli-bridge/team-dispatch.js'
import {
  encodeDelegationCarrier,
  encodeRoleDelegationCarrier,
  findDelegationCarrier,
  insertRoleDelegationCarrier,
  parseDelegationCarriers,
} from '../src/shared/delegation-carrier.js'
import { parseDelegationInstruction } from '../src/shared/delegation-instruction.js'
import { createRoleSnapshot, type AgentRole } from '../src/shared/contracts/agent-role.js'

const SAMPLE_ROLE: AgentRole = {
  slug: 'reviewer',
  name: 'Code Reviewer',
  description: 'Adversarial review focusing on blocking bugs.',
  avatar: 'builtin:reviewer',
  accentColor: 'sage',
  adapterId: 'codex',
  modelId: 'gpt-5.4',
  effortId: 'high',
  instructions: '# Reviewer\nNEVER skip security boundaries.',
  updatedAt: '2026-12-12T00:00:00.000Z',
}

test('session-prompt-adapter respects includeSubagents option without changing default behavior', async () => {
  const listeners: Array<(assembly: unknown, ctx: any, next: () => Promise<any>) => Promise<any>> = []
  const fakeCtx = {
    on(_name: string, listener: any) {
      listeners.push(listener)
      return () => undefined
    },
    systemPrompt: {
      assemble: async () => ({ sections: [{ name: 'base', text: 'base' }], tools: [] }),
    },
  }
  const adapter = createSessionPromptAdapter(fakeCtx)
  let defaultHits = 0
  let roleHits = 0
  adapter.install(async (assembly) => {
    defaultHits += 1
    return assembly
  })
  adapter.install(async (assembly) => {
    roleHits += 1
    return { ...assembly, sections: [...assembly.sections, { name: 'codingns-role', text: 'role' }] }
  }, { includeSubagents: true })

  const subagentContext = { agent: { id: 'child-1', session: { header: { id: 'child-1', origin: 'subagent' } } } }
  const runWaterfall = async (idx: number): Promise<any> => {
    const fn = listeners[idx]
    if (!fn) return { sections: [{ name: 'base', text: 'base' }], tools: [] }
    return fn(undefined, subagentContext, () => runWaterfall(idx + 1))
  }
  const result = await runWaterfall(0)
  assert.equal(defaultHits, 0)
  assert.equal(roleHits, 1)
  assert.ok(result.sections.some((s: { name: string }) => s.name === 'codingns-role'))
})

test('CodingNsCliSessionStore persists immutable roleSnapshot, roleInstructionsDelivered, and clears cleanly', () => {
  const store = new CodingNsCliSessionStore()
  const snapshot = createRoleSnapshot(SAMPLE_ROLE)
  const created = store.upsert('sess-1', {
    adapterId: 'codex',
    roleSlug: 'reviewer',
    roleSnapshot: snapshot,
  })
  assert.equal(created.roleSlug, 'reviewer')
  assert.deepEqual(created.roleSnapshot, snapshot)
  assert.equal(store.adapterBindings()[0]?.roleSnapshot?.avatar, 'builtin:reviewer')

  const delivered = store.upsert('sess-1', {
    adapterId: 'codex',
    roleInstructionsDelivered: true,
  })
  assert.equal(delivered.roleInstructionsDelivered, true)
  assert.deepEqual(delivered.roleSnapshot, snapshot)

  const cleared = store.upsert('sess-1', {
    adapterId: 'dsh',
    roleSlug: '',
  })
  assert.equal(cleared.roleSlug, undefined)
  assert.equal(cleared.roleSnapshot, undefined)
  assert.equal(cleared.roleInstructionsDelivered, undefined)
})

test('delegation carrier v3 parses cleanly alongside v1/v2 and rewrites without leaking full role instructions', () => {
  const v1 = encodeDelegationCarrier('claude-code', 'Claude Code')
  const v3 = encodeRoleDelegationCarrier('reviewer', 'Code Reviewer')
  const draft = insertRoleDelegationCarrier(`${v1} Review this PR`, 'reviewer', 'Code Reviewer')
  assert.ok(draft.includes(v3))

  const parsed = parseDelegationCarriers(draft)
  assert.equal(parsed.errors.length, 0)
  assert.equal(parsed.carriers.length, 2)
  assert.ok(parsed.carriers.some((c) => c.version === 1 && c.adapterId === 'claude-code'))
  assert.ok(parsed.carriers.some((c) => c.version === 3 && c.roleSlug === 'reviewer'))

  const found = findDelegationCarrier(`Hello ${v3} world`, 0)
  assert.equal(found?.roleSlug, 'reviewer')
  assert.equal(found?.label, 'Code Reviewer')

  const messages = [{ role: 'user' as const, content: `${v3} Audit auth changes` }]
  const resolveRole = (slug: string) => (slug === 'reviewer' ? SAMPLE_ROLE : undefined)
  assert.deepEqual(delegationAdapterIds(messages, resolveRole), ['codex'])

  const outcome = rewriteDelegationMessages(
    messages,
    [{ id: 'codex', name: 'Codex', installed: true, enabled: true, version: '1.0', command: 'codex', capabilities: ['stream'] }],
    'en',
    resolveRole,
  )
  assert.equal(outcome.kind, 'rewritten')
  if (outcome.kind === 'rewritten') {
    assert.equal(outcome.value.targets[0]?.roleSlug, 'reviewer')
    assert.equal(outcome.value.targets[0]?.adapterId, 'codex')
    assert.equal(outcome.value.targets[0]?.modelId, 'gpt-5.4')
    assert.match(outcome.value.instruction, /role: reviewer/u)
    assert.match(outcome.value.instruction, /Adversarial review/u)
    // Full Markdown instructions must stay out of the parent prompt.
    assert.doesNotMatch(outcome.value.instruction, /NEVER skip security boundaries/u)
    const parsedInstruction = parseDelegationInstruction(outcome.value.instruction)
    assert.equal(parsedInstruction?.targets[0]?.roleSlug, 'reviewer')
  }
})

test('Team input validator accepts optional role parameter on spawn', () => {
  const validated = validateTeamInput({
    action: 'spawn',
    name: 'rev-1',
    role: 'reviewer',
    prompt: 'Review PR #42',
  })
  assert.equal(validated.role, 'reviewer')
})
