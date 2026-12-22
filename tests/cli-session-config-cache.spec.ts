import assert from 'node:assert/strict'
import test from 'node:test'
import { loadCliSessionConfig, rememberCliSessionConfig, subscribeCliSessionConfig, trackCliSessionConfigUpdate } from '../data/build/dist/client/cli-session-config-cache.js'

test('会话配置并发读取合并为一次 RPC，并在短期内复用快照', async () => {
  let calls = 0
  let release: (() => void) | undefined
  const rpc = {
    call: async (_channel: string, endpoint: string) => {
      assert.equal(endpoint, 'cli/session/get')
      calls += 1
      await new Promise<void>((resolve) => { release = resolve })
      return { ok: true as const, value: { adapterId: 'claude-code', modelId: 'sonnet' } }
    },
  }
  const first = loadCliSessionConfig(rpc, 'session-1')
  const second = loadCliSessionConfig(rpc, 'session-1')
  assert.equal(calls, 1)
  release?.()
  assert.deepEqual(await first, { adapterId: 'claude-code', modelId: 'sonnet' })
  assert.deepEqual(await second, { adapterId: 'claude-code', modelId: 'sonnet' })
  assert.deepEqual(await loadCliSessionConfig(rpc, 'session-1'), { adapterId: 'claude-code', modelId: 'sonnet' })
  assert.equal(calls, 1)
})

test('会话配置写入会立即替换共享快照', async () => {
  let calls = 0
  const rpc = {
    call: async () => {
      calls += 1
      return { ok: true as const, value: { adapterId: 'dsh' } }
    },
  }
  await loadCliSessionConfig(rpc, 'session-2')
  rememberCliSessionConfig(rpc, 'session-2', { adapterId: 'codex', modelId: 'gpt-5-codex' })
  assert.deepEqual(await loadCliSessionConfig(rpc, 'session-2'), { adapterId: 'codex', modelId: 'gpt-5-codex' })
  assert.equal(calls, 1)
})

test('较早在途读取完成后不会覆盖刚写入的会话选择', async () => {
  let release: (() => void) | undefined
  const rpc = {
    call: async () => {
      await new Promise<void>((resolve) => { release = resolve })
      return { ok: true as const, value: { adapterId: 'codex', modelId: '旧模型' } }
    },
  }
  const pending = loadCliSessionConfig(rpc, 'session-race')
  rememberCliSessionConfig(rpc, 'session-race', { adapterId: 'zcode', providerId: 'real-provider', modelId: '新模型' })
  release?.()
  assert.deepEqual(await pending, { adapterId: 'codex', modelId: '旧模型' })
  assert.deepEqual(await loadCliSessionConfig(rpc, 'session-race'), { adapterId: 'zcode', providerId: 'real-provider', modelId: '新模型' })
})

test('强制读取会跳过短期快照', async () => {
  let calls = 0
  const rpc = {
    call: async (_channel: string, endpoint: string) => {
      assert.equal(endpoint, 'cli/session/get')
      calls += 1
      return { ok: true as const, value: { adapterId: calls === 1 ? 'codex' : 'zcode', modelId: calls === 1 ? 'gpt-5' : 'provider/model' } }
    },
  }
  await loadCliSessionConfig(rpc, 'session-3')
  assert.deepEqual(await loadCliSessionConfig(rpc, 'session-3', { force: true }), { adapterId: 'zcode', modelId: 'provider/model' })
  assert.equal(calls, 2)
})

test('强制读取不会复用模型切换前的在途会话配置', async () => {
  let calls = 0
  const releases: Array<() => void> = []
  const rpc = {
    call: async () => {
      const call = ++calls
      await new Promise<void>((resolve) => { releases.push(resolve) })
      return {
        ok: true as const,
        value: call === 1
          ? { adapterId: 'dsh', providerId: 'deepseek-official', modelId: 'deepseek-chat' }
          : { adapterId: 'dsh', providerId: 'magpie', modelId: 'auto/deepseek-v4.1-flash' },
      }
    },
  }

  const stale = loadCliSessionConfig(rpc, 'session-selection-race')
  const current = loadCliSessionConfig(rpc, 'session-selection-race', { force: true })
  assert.equal(calls, 2, 'force must issue a fresh RPC while the old read is still pending')
  releases[0]?.()
  releases[1]?.()

  assert.deepEqual(await stale, { adapterId: 'dsh', providerId: 'deepseek-official', modelId: 'deepseek-chat' })
  assert.deepEqual(await current, { adapterId: 'dsh', providerId: 'magpie', modelId: 'auto/deepseek-v4.1-flash' })
  assert.deepEqual(await loadCliSessionConfig(rpc, 'session-selection-race'), {
    adapterId: 'dsh',
    providerId: 'magpie',
    modelId: 'auto/deepseek-v4.1-flash',
  })
})

test('强制读取会等待在途 session/set 完成后再请求 session/get', async () => {
  let hostModel = 'claude-sonnet-5-5'
  let releaseSet: (() => void) | undefined
  const rpc = {
    call: async (_channel: string, endpoint: string) => {
      assert.equal(endpoint, 'cli/session/get')
      return { ok: true as const, value: { adapterId: 'antigravity', modelId: hostModel } }
    },
  }
  const pendingSet = new Promise<void>((resolve) => {
    releaseSet = () => {
      hostModel = 'gemini-4-hydrogen'
      resolve()
    }
  })
  trackCliSessionConfigUpdate(rpc, 'session-set-race', pendingSet)
  const loaded = loadCliSessionConfig(rpc, 'session-set-race', { force: true })
  releaseSet?.()
  assert.deepEqual(await loaded, { adapterId: 'antigravity', modelId: 'gemini-4-hydrogen' })
})

test('subscribeCliSessionConfig 仅在最新快照写入时通知订阅方，取消后不再通知', async () => {
  const releases: Array<() => void> = []
  let calls = 0
  const rpc = {
    call: async () => {
      const call = ++calls
      await new Promise<void>((resolve) => { releases.push(resolve) })
      return {
        ok: true as const,
        value: call === 1
          ? { adapterId: 'dsh' }
          : { adapterId: 'antigravity', modelId: 'gemini-4-neon', effortId: 'high' },
      }
    },
  }
  const received: unknown[] = []
  const unsubscribe = subscribeCliSessionConfig(rpc, 'session-sub', (value) => { received.push(value) })
  const stale = loadCliSessionConfig(rpc, 'session-sub')
  const fresh = loadCliSessionConfig(rpc, 'session-sub', { force: true })
  releases[1]?.()
  await fresh
  releases[0]?.()
  await stale
  assert.deepEqual(received, [{ adapterId: 'antigravity', modelId: 'gemini-4-neon', effortId: 'high' }])

  rememberCliSessionConfig(rpc, 'session-sub', { adapterId: 'codex', modelId: 'gpt-5-codex' })
  assert.equal(received.length, 2)
  assert.deepEqual(received[1], { adapterId: 'codex', modelId: 'gpt-5-codex' })

  unsubscribe()
  rememberCliSessionConfig(rpc, 'session-sub', { adapterId: 'claude-code', modelId: 'sonnet' })
  assert.equal(received.length, 2)
})
