import assert from 'node:assert/strict'
import test from 'node:test'
import { FeatureRegistry } from '../data/build/dist/features/index.js'
import { createCliAdaptersFeature } from '../data/build/dist/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { externalTurnMessage, readExternalTurn } from '../data/build/dist/host/cli-adapters/background-turn.js'
import { TeamInputTracker, pendingPeerInput } from '../data/build/dist/host/cli-adapters/team-input.js'
import { hasNativeStepNoticeInput, isHumanUserMessage } from '../data/build/dist/host/cli-adapters/native-step-input.js'
import type { CodingNsCliMessage, CodingNsCliTurnInput } from '../data/build/dist/shared/contracts/cli-adapter.js'

const human = { id: 'old', role: 'user', content: 'Do not repeat this.' } as const
const assistant = { role: 'assistant', content: 'Finished.' } as const
const text = '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "a"\nreminder_prompt_json: "Check the build"'
const delivery = { id: 'due', role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text }] } as const
const change = { ...delivery, id: 'change', content: [{ type: 'text', text: '[SCHEDULE CHANGE]\nThis notice needs no action.' }] }
const step = { id: 'codingns-external-step-1', role: 'user', source: { kind: 'model-selection', form: 'notice' }, content: 'Continue' } as const

test('scheduled input is accepted once, in order, independently of manual input and Team messages', () => {
  const tracker = new TeamInputTracker()
  const manual = { ...human, id: 'manual', content: 'Extra request' }
  const next = { ...delivery, id: 'next', content: '[SCHEDULE REMINDER BATCH]\nsecond occurrence' }
  const peer = { ...manual, id: 'peer', source: { kind: 'team-message' } }
  tracker.accept('s', [change, delivery])
  tracker.accept('s', [delivery, manual, next, peer])
  assert.deepEqual(tracker.take('s', []), [delivery, manual, next, peer])
  tracker.accept('s', [step])
  assert.deepEqual(tracker.take('s', [delivery, step]), [])
  assert.deepEqual(pendingPeerInput([human, assistant, change, delivery, next]), [delivery, next])
  assert.deepEqual(pendingPeerInput([change, manual]), [])
  assert.equal(isHumanUserMessage(delivery), false)
  assert.equal(hasNativeStepNoticeInput([step, delivery]), false)
  assert.equal(readExternalTurn([externalTurnMessage({ sessionId: 's', providerSessionId: 'p', turnId: 't' }), delivery]), undefined)
  tracker.accept('cold', [])
  assert.throws(() => tracker.take('cold', [delivery]), { code: 'SCHEDULE_DELIVERY_UNCERTAIN' })
})

for (const adapterId of ['codex', 'zcode', 'antigravity']) {
  test(adapterId + ' receives the scheduled prompt without replaying the last request or a background turn', async t => {
    const inputs: CodingNsCliTurnInput[] = []
    const registry = new CodingNsCliAdapterRegistry([{
      descriptor: { id: adapterId, name: adapterId },
      async detect() { return { installed: true, version: 'test', command: 'fake' } },
      async *executeTurn(input: CodingNsCliTurnInput) {
        inputs.push(input)
        yield { type: 'text-delta', text: 'done' }
        yield { type: 'finish', reason: 'stop' }
      },
    } as never])
    const hooks = new Map<string, any>()
    const on = (name: string, listener: unknown) => { hooks.set(name, listener); return () => {} }
    const features = new FeatureRegistry({ rpc: new CodingNsRpcTable(), events: { on }, dshContext: { get() {}, on } as never })
    features.register(createCliAdaptersFeature({ registry }) as never)
    await features.start('cliAdapters')
    t.after(() => features.disable('cliAdapters'))
    registry.setSession('s', { adapterId })
    const agent = { id: 's' }
    const run = async (history: CodingNsCliMessage[], messages: CodingNsCliMessage[]) => {
      const decision = await hooks.get('agent/pre-step')({ agent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
      const request = { sessionId: 's', messages: [...history, ...decision.messages] }
      for await (const _chunk of hooks.get('llm/stream')(request, async function* () { assert.fail('Unexpected native route') })) {}
    }
    await run([human, assistant], [delivery])
    assert.equal(inputs[0]?.prompt, text)
    assert.equal(inputs[0]?.messages.at(-1)?.source?.kind, 'schedule')
    await run([human, assistant], [delivery])
    assert.equal(inputs.length, 1, 'Repeated input with the same message id cannot start another task')
    const prior = externalTurnMessage({ sessionId: 's', providerSessionId: 'p', turnId: 't' })
    await run([prior, assistant], [{ ...delivery, id: 'second' }])
    assert.equal(inputs[1]?.prompt, text)
    await run([human, assistant, delivery, assistant], [change, { ...human, id: 'new', content: 'A new request' }])
    assert.equal(inputs[2]?.prompt, change.content[0]!.text + '\n\nA new request')
    await run([human, assistant], [change, { role: 'user', source: { kind: 'runtime-context' }, content: 'context' }])
    assert.equal(inputs.length, 3, 'A passive task edit cannot submit the previous human instruction')
    await run([human, assistant, change, assistant], [{ ...human, id: 'later', content: 'No repeat' }])
    assert.equal(inputs[3]?.prompt, 'No repeat')
    const edit = { ...change, id: 'second-change' }
    await run([human, assistant], [edit])
    assert.equal(inputs.length, 4)
    await run([human, assistant, edit, assistant], [{ ...delivery, id: 'third' }])
    assert.equal(inputs[4]?.prompt, edit.content[0]!.text + '\n\n' + text)
    assert.equal(inputs[4]?.peerInput, true)
    const another = { ...change, id: 'another-change' }
    await run([human, assistant], [another, step])
    assert.equal(inputs[5]?.prompt, 'Continue', 'An internal continuation must not be replaced by a notice')
    await run([human, assistant, another, step, assistant], [{ ...human, id: 'follow', content: 'Check my tasks' }])
    assert.equal(inputs[6]?.prompt, another.content[0]!.text + '\n\nCheck my tasks')
  })
}
