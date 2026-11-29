import assert from 'node:assert/strict'
import test from 'node:test'
import { createCodingNsSettingsRpcHandler } from '../src/host/rpc.js'
import { CodingNsSettingsSchema } from '../src/host/settings.js'
import { DEFAULT_CODINGNS_SETTINGS } from '../src/shared/contracts/config.js'
import type { CodingNsSettings } from '../src/shared/contracts/config.js'
import type { CodingNsSettingsOperation } from '../src/dsh-capabilities/settings-store.js'
import { isAntigravitySubagentEnabled } from '../src/host/cli-bridge/bridge-holder.js'
import { createCliAdaptersFeature } from '../src/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { FeatureRegistry } from '../src/features/registry.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'

test('Antigravity bridge schema defaults antigravitySubagent to false and RPC only admits declared fields', async () => {
  assert.equal(CodingNsSettingsSchema({} as never).subagentBridge?.antigravitySubagent, false)
  assert.equal(CodingNsSettingsSchema({ subagentBridge: { antigravitySubagent: true } } as never).subagentBridge?.antigravitySubagent, true)
  let persisted = structuredClone(DEFAULT_CODINGNS_SETTINGS)
  const writes: CodingNsSettingsOperation[] = []
  const handler = createCodingNsSettingsRpcHandler({
    writable: true,
    describe: () => [{ ns: 'codingns', revision: 1, value: persisted }],
    get: () => persisted,
    async mutate(_namespace: string, operations: readonly CodingNsSettingsOperation[]) {
      writes.push(...operations)
      for (const operation of operations) {
        if (operation.op !== 'set') assert.fail('Expected set')
        persisted.subagentBridge!.antigravitySubagent = operation.value as boolean
      }
      persisted = CodingNsSettingsSchema(persisted as never)
    },
  } as never)
  for (const value of [true, false]) {
    await handler('set', { ops: [{ op: 'set', path: ['subagentBridge', 'antigravitySubagent'], value }] })
    assert.equal(persisted.subagentBridge!.antigravitySubagent, value)
  }
  for (const path of [
    ['subagentBridge', 'antigravityTools'],
    ['subagentBridge', 'antigravityTools', 'webSearch'],
    ['subagentBridge', 'antigravitySubagent', 'nested'],
    ['subagentBridge', 'unknown'],
  ]) {
    await assert.rejects(handler('set', { ops: [{ op: 'set', path, value: true }] }), { code: 'CODINGNS_SETTINGS_FIELD_FORBIDDEN' })
  }
  assert.equal(writes.length, 2, 'Forbidden paths must never reach the settings provider')
})

test('CLI feature synchronizes antigravitySubagent initially and on updates, then resets on disposal', async () => {
  let settings = structuredClone(DEFAULT_CODINGNS_SETTINGS)
  settings.subagentBridge!.antigravitySubagent = true
  let listener: ((next: CodingNsSettings) => void) | undefined
  const features = new FeatureRegistry({
    rpc: new CodingNsRpcTable(),
    settings: {
      get: () => settings,
      watch: (callback: typeof listener) => { listener = callback; return () => { listener = undefined } },
    },
  })
  features.register(createCliAdaptersFeature({
    registry: new CodingNsCliAdapterRegistry([]),
    magpieDetection: { async detect() { return { installed: false } } } as never,
    magpieCommandStore: { async read() { return null }, async write() {} },
  }))
  try {
    await features.start('cliAdapters')
    assert.equal(isAntigravitySubagentEnabled(), true)
    settings = { ...settings, subagentBridge: { enabled: false, maxConcurrentSubagents: 8, antigravitySubagent: false } }
    listener!(settings)
    assert.equal(isAntigravitySubagentEnabled(), false)
  } finally { await features.disable('cliAdapters') }
  assert.equal(listener, undefined)
  assert.equal(isAntigravitySubagentEnabled(), false)
})
