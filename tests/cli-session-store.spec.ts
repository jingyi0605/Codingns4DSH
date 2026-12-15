import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import {
  CodingNsCliSessionStore,
  createFileCliSessionPersistence,
  removeCliSessionRecordFromFile,
} from '../data/build/dist/host/cli-adapters/session-store.js'
import {
  clearSessionProbeWalkCache,
  probeStoredSession,
} from '../data/build/dist/host/cli-adapters/session-probe.js'
import {
  parseLegacyImportedAdapterPreferences,
  parseLegacyImportedSessionRecords,
} from '../data/build/dist/host/cli-adapters/legacy-session-settings.js'

test('旧版导入设置中的外部会话索引可恢复', () => {
  const records = parseLegacyImportedSessionRecords(`
codingns:
  cliSessions:
    - dshSessionId: session-old
      adapterId: codex
      modelId: gpt-5.6-sol
      providerSessionId: provider-old
      rawStoreRef: /Users/jackson/.codex/session.jsonl
      title: 写1000字的科幻小说
      cwd: /Users/jackson/Code/头脑风暴
      status: idle
      createdAt: 2026-09-24T15:32:34.161Z
      updatedAt: 2026-09-25T00:29:15.302Z
`)
  assert.deepEqual(records, [{
    dshSessionId: 'session-old',
    adapterId: 'codex',
    modelId: 'gpt-5.6-sol',
    providerSessionId: 'provider-old',
    rawStoreRef: '/Users/jackson/.codex/session.jsonl',
    title: '写1000字的科幻小说',
    cwd: '/Users/jackson/Code/头脑风暴',
    status: 'idle',
    createdAt: '2026-09-24T15:32:34.161Z',
    updatedAt: '2026-09-25T00:29:15.302Z',
  }])
})

test('旧版导入设置中的适配器模型和思考强度偏好可恢复', () => {
  const preferences = parseLegacyImportedAdapterPreferences(`
codingns:
  agentAdapterPreferences:
    codex:
      modelId: gpt-5.6-sol
      effortId: high
    kimi:
      modelId: kimi-k2
`)
  assert.deepEqual(preferences, {
    codex: { modelId: 'gpt-5.6-sol', effortId: 'high' },
    kimi: { modelId: 'kimi-k2' },
  })
})

test('ZCode reply language survives partial session updates and a store restart', () => {
  const store = new CodingNsCliSessionStore()
  store.upsert('one', { adapterId: 'zcode', zcodeReplyLanguage: 'zh-CN' })
  store.upsert('one', { modelId: 'GLM-5.4' })
  store.upsert('two', { adapterId: 'zcode' })
  const settings = { get: () => ({ cliSessions: [store.get('one'), store.get('two')] }) } as never
  const restored = new CodingNsCliSessionStore({ settings })
  assert.equal(restored.get('one')?.zcodeReplyLanguage, 'zh-CN')
  assert.equal(restored.get('two')?.zcodeReplyLanguage, undefined)
  restored.upsert('one', { zcodeReplyLanguage: 'auto' })
  assert.equal(restored.get('one')?.zcodeReplyLanguage, 'auto')
  store.dispose()
  restored.dispose()
})

test('Antigravity Orchestrator survives partial updates and reload, and can reset to native defaults', () => {
  const store = new CodingNsCliSessionStore()
  const pair = { planner: 'Gemini 4 Carbon (Low)', executor: 'Gemini 4 Hydrogen (XHigh)' }
  store.upsert('orchestrator', { adapterId: 'antigravity', modelId: 'gemini-pro-orchestrator-neon', antigravityOrchestrator: pair })
  store.upsert('orchestrator', { translationEnabled: true })
  const restored = new CodingNsCliSessionStore()
  restored.sync(JSON.parse(JSON.stringify(store.list())))
  assert.deepEqual(restored.get('orchestrator')?.antigravityOrchestrator, pair)
  restored.upsert('orchestrator', { antigravityOrchestrator: {} })
  assert.deepEqual(restored.get('orchestrator')?.antigravityOrchestrator, {})
  restored.upsert('orchestrator', { adapterId: 'zcode' })
  assert.equal(restored.get('orchestrator')?.antigravityOrchestrator, undefined)
})

test('Host 会话索引串行持久化并支持归档筛选', async () => {
  const writes = []
  const store = new CodingNsCliSessionStore({ persistence: { async write(records) { writes.push(records) } } })
  store.upsert('dsh-1', { adapterId: 'codex', providerSessionId: 'thread-1', title: '修复登录', status: 'active' })
  store.upsert('dsh-2', { adapterId: 'kimi', title: '整理文档' })
  store.archive('dsh-2')
  await store.flush()

  assert.equal(writes.length, 1, '同一轮的变更只保存最新快照')
  assert.deepEqual(store.list().map((record) => record.dshSessionId), ['dsh-1'])
  assert.deepEqual(store.list({ includeArchived: true }).map((record) => record.dshSessionId).sort(), ['dsh-1', 'dsh-2'])
  assert.equal(store.get('dsh-1')?.providerSessionId, 'thread-1')
  store.upsert('dsh-1', {
    adapterId: 'codex',
    providerState: 'missing',
    providerCheckedAt: '2026-09-22T00:00:00.000Z',
    providerStateReason: '原始文件不存在',
  })
  assert.equal(store.get('dsh-1')?.providerState, 'missing')
  const activityTime = store.get('dsh-1')?.updatedAt
  store.updateProviderState('dsh-1', {
    state: 'available',
    checkedAt: '2026-09-22T00:01:00.000Z',
  })
  assert.equal(store.get('dsh-1')?.updatedAt, activityTime)
  assert.equal(store.get('dsh-1')?.providerStateReason, undefined)
  store.upsert('dsh-1', { adapterId: 'gemini' })
  assert.equal(store.get('dsh-1')?.providerSessionId, undefined)
  assert.equal(store.get('dsh-1')?.providerState, undefined)
})

test('Session V4 委托元数据可持久化，Team 诊断明确返回未接入', () => {
  const store = new CodingNsCliSessionStore()
  store.upsert('child-1', {
    adapterId: 'codex',
    parentSessionId: 'lead-1',
    origin: 'subagent',
    delegationDepth: 1,
    continuationId: 'continuation-1',
    teamId: 'team-1',
    teamMemberId: 'member-1',
  })
  assert.deepEqual(store.get('child-1'), {
    dshSessionId: 'child-1',
    adapterId: 'codex',
    parentSessionId: 'lead-1',
    origin: 'subagent',
    delegationDepth: 1,
    continuationId: 'continuation-1',
    teamId: 'team-1',
    teamMemberId: 'member-1',
    status: 'idle',
    createdAt: store.get('child-1')?.createdAt,
    updatedAt: store.get('child-1')?.updatedAt,
  })
})

test('设置服务写入失败时不会让 Host 会话索引队列崩溃', async () => {
  const store = new CodingNsCliSessionStore({
    settings: {
      get() { return { cliSessions: [] } },
      async update() { throw new Error('settings unavailable') },
    } as never,
  })

  store.upsert('dsh-settings-failure', { adapterId: 'codex' })
  await assert.doesNotReject(store.flush())
})

test('SessionStore 停用后不再调用已失效的设置上下文', async () => {
  let updates = 0
  const store = new CodingNsCliSessionStore({
    settings: {
      get() { return { cliSessions: [] } },
      async update() { updates += 1 },
    } as never,
  })

  store.dispose()
  store.upsert('dsh-inactive-context', { adapterId: 'codex' })
  await store.flush()
  assert.equal(updates, 0)
})

test('旧原生外部会话只在日志明确给出适配器时自动迁移，且归档映射仍可展示', async () => {
  const store = new CodingNsCliSessionStore()
  const migrated = store.migrateLegacySessions([
    {
      id: 'legacy-codex',
      header: { id: 'legacy-codex', cwd: '/workspace', createdAt: 1790237955435 },
      snapshotEvents() {
        return [
          {
            type: 'assistant/message',
            data: { message: { source: { kind: 'model', provider: 'codingns-external', model: 'external-agent' } } },
          },
          { type: 'request/context', data: { provider: 'codex', model: 'gpt-5.6-terra' } },
        ]
      },
    },
    {
      id: 'legacy-unknown',
      snapshotEvents() {
        return [{
          type: 'assistant/message',
          data: { message: { source: { kind: 'model', provider: 'codingns-external', model: 'external-agent' } } },
        }]
      },
    },
  ])

  assert.deepEqual(migrated, { migrated: 1, unresolved: 1 })
  assert.equal(store.get('legacy-codex')?.adapterId, 'codex')
  assert.equal(store.get('legacy-unknown'), undefined)
  store.archive('legacy-codex')
  assert.deepEqual(store.adapterBindings(), [{ sessionId: 'legacy-codex', adapterId: 'codex' }])
  await store.flush()
})

test('forked sessions recover a namespaced external adapter from model/selection', () => {
  const store = new CodingNsCliSessionStore()
  const child = {
    id: 'claude-fork-child',
    header: {
      id: 'claude-fork-child',
      cwd: '/workspace',
      isSeeded: true,
    },
    snapshotEvents() {
      return [{
        type: 'model/selection',
        data: { provider: 'codingns-cli-claude-code', model: 'kiro/claude-sonnet-5.5' },
      }]
    },
  }

  const migrated = store.migrateLegacySessions([child])

  assert.deepEqual(migrated, { migrated: 1, unresolved: 0 })
  assert.equal(store.get('claude-fork-child')?.adapterId, 'claude-code')
})

test('SessionStore 恢复时清理遗留 active，并在 Provider 重绑时丢弃旧探测状态', () => {
  const persisted = [{
    dshSessionId: 'dsh-restarted',
    adapterId: 'codex',
    providerSessionId: 'thread-old',
    rawStoreRef: '/old/rollout.jsonl',
    status: 'active',
    providerState: 'missing',
    providerCheckedAt: '2026-09-22T00:00:00.000Z',
    providerStateReason: '旧记录不存在',
    createdAt: '2026-09-22T00:00:00.000Z',
    updatedAt: '2026-09-22T00:00:00.000Z',
  }] as const
  const store = new CodingNsCliSessionStore({
    settings: {
      get() { return { cliSessions: persisted } },
      async update() {},
    } as never,
  })

  assert.equal(store.get('dsh-restarted')?.status, 'idle')
  store.sync([{ ...persisted[0], status: 'active' }])
  assert.equal(store.get('dsh-restarted')?.status, 'active')
  store.upsert('dsh-restarted', { adapterId: 'codex', providerSessionId: 'thread-new' })
  const rebound = store.get('dsh-restarted')
  assert.equal(rebound?.providerSessionId, 'thread-new')
  assert.equal(rebound?.rawStoreRef, undefined)
  assert.equal(rebound?.providerState, undefined)
  assert.equal(rebound?.providerCheckedAt, undefined)
  assert.equal(rebound?.providerStateReason, undefined)
})

test('Registry 同适配器重绑 Provider 身份时不继承旧原始路径', () => {
  const store = new CodingNsCliSessionStore()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }], {}, { sessionStore: store })
  registry.setSession('dsh-rebind', {
    adapterId: 'fake',
    providerSessionId: 'provider-old',
    rawStoreRef: '/old/session.jsonl',
  })
  store.updateProviderState('dsh-rebind', {
    state: 'missing',
    checkedAt: '2026-09-22T00:00:00.000Z',
    reason: '旧会话不存在',
  })

  assert.deepEqual(registry.setSession('dsh-rebind', {
    adapterId: 'fake',
    providerSessionId: 'provider-new',
  }), {
    adapterId: 'fake',
    providerSessionId: 'provider-new',
  })
  assert.equal(store.get('dsh-rebind')?.rawStoreRef, undefined)
  assert.equal(store.get('dsh-rebind')?.providerState, undefined)
})

test('Registry 为新会话回填适配器最近模型和思考强度，并允许显式覆盖', () => {
  const store = new CodingNsCliSessionStore()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }], {}, {
    sessionStore: store,
    settings: {
      get() {
        return {
          agentAdapterPreferences: {
            fake: { modelId: 'remembered-model', effortId: 'high' },
          },
        }
      },
      async update() {},
    } as never,
  })

  assert.deepEqual(registry.setSession('new-session', { adapterId: 'fake' }), {
    adapterId: 'fake', modelId: 'remembered-model', effortId: 'high',
  })
  assert.deepEqual(registry.setSession('another-session', {
    adapterId: 'fake', modelId: 'explicit-model', effortId: 'low',
  }), {
    adapterId: 'fake', modelId: 'explicit-model', effortId: 'low',
  })
  // 0.1.7 ConfigForms 切换 entry 时可能短暂发布默认空字典，不能抹掉当前缓存。
  registry.syncPreferences({})
  assert.deepEqual(registry.setSession('latest-session', { adapterId: 'fake' }), {
    adapterId: 'fake', modelId: 'explicit-model', effortId: 'low',
  })
})

test('Registry 没有适配器偏好设置时从历史会话恢复最近选择', () => {
  const store = new CodingNsCliSessionStore()
  store.upsert('old-session', { adapterId: 'dsh', modelId: 'dsh-model', effortId: 'medium' })
  const registry = new CodingNsCliAdapterRegistry([], {}, { sessionStore: store })
  assert.deepEqual(registry.getSession('brand-new-dsh-session'), {
    adapterId: 'dsh', modelId: 'dsh-model', effortId: 'medium',
  })
  assert.deepEqual(registry.setSession('new-dsh-session', { adapterId: 'dsh' }), {
    adapterId: 'dsh', modelId: 'dsh-model', effortId: 'medium',
  })
})

test('Registry 直接执行一轮时也会记住真实使用的模型和思考强度', async () => {
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }])

  for await (const _event of registry.execute({
    sessionId: 'direct-session',
    adapterId: 'fake',
    messages: [],
    prompt: '直接执行',
    modelId: 'direct-model',
    effortId: 'xhigh',
  })) { /* 消费完整执行流 */ }

  assert.deepEqual(registry.getSession('direct-session'), {
    adapterId: 'fake',
    modelId: 'direct-model',
    effortId: 'xhigh',
  })
  assert.deepEqual(registry.setSession('next-session', { adapterId: 'fake' }), {
    adapterId: 'fake',
    modelId: 'direct-model',
    effortId: 'xhigh',
  })
})

test('直接更新会话索引时从委派指令提取任务标题', () => {
  const store = new CodingNsCliSessionStore()
  const title = '[CodingNS delegation instructions]\nTask: 检查截图\nAllowed external Agents:\n- codex (Codex, model: adapter default)'
  assert.equal(store.upsert('delegation-title', { adapterId: 'codex', title }).title, '检查截图')
  assert.equal(store.upsert('delegation-title', { adapterId: 'codex', status: 'idle' }).title, '检查截图')
  assert.equal(store.upsert('delegation-title', { adapterId: 'codex', title: ' 手动标题 ' }).title, '手动标题')
})

test('Registry 在 session-binding 和完成时更新持久化会话摘要', async () => {
  const store = new CodingNsCliSessionStore()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      yield { type: 'session-binding', providerSessionId: 'provider-1' }
      yield { type: 'text-delta', text: '完成' }
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore: store })

  registry.setSession('dsh-1', { adapterId: 'fake', modelId: 'm1' })
  const chunks = []
  for await (const chunk of registry.execute({ sessionId: 'dsh-1', adapterId: 'fake', messages: [], prompt: '修复登录', cwd: '/workspace' })) chunks.push(chunk)
  await store.flush()

  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.deepEqual(registry.getSession('dsh-1'), { adapterId: 'fake', modelId: 'm1', providerSessionId: 'provider-1' })
  assert.deepEqual(store.get('dsh-1'), {
    dshSessionId: 'dsh-1', adapterId: 'fake', modelId: 'm1', providerSessionId: 'provider-1',
    title: '修复登录', cwd: '/workspace', status: 'idle',
    providerState: 'available', providerCheckedAt: store.get('dsh-1')?.providerCheckedAt,
    createdAt: store.get('dsh-1')?.createdAt, updatedAt: store.get('dsh-1')?.updatedAt,
  })
})

test('Registry 同一轮重复绑定时保留首次确认的原始路径', async () => {
  const store = new CodingNsCliSessionStore()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      yield { type: 'session-binding', providerSessionId: 'provider-1', rawStoreRef: '/new/session.jsonl' }
      yield { type: 'session-binding', providerSessionId: 'provider-1' }
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore: store })
  registry.setSession('dsh-repeat-binding', { adapterId: 'fake' })

  for await (const _chunk of registry.execute({
    sessionId: 'dsh-repeat-binding',
    adapterId: 'fake',
    messages: [],
    prompt: '继续',
  })) { /* 消费标准流 */ }

  assert.equal(store.get('dsh-repeat-binding')?.rawStoreRef, '/new/session.jsonl')
})

test('Registry 连续确认 Provider 会话缺失并在恢复前阻止错误关联', async () => {
  const store = new CodingNsCliSessionStore()
  let probes = 0
  let executions = 0
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async probeSession() {
      probes += 1
      return { state: 'missing', reason: '原始会话不存在' }
    },
    async *executeTurn() {
      executions += 1
      yield { type: 'finish', reason: 'stop' }
    },
  }], {}, { sessionStore: store, providerProbeTtlMs: 0, missingConfirmationDelayMs: 0 })
  registry.setSession('dsh-missing', { adapterId: 'fake', providerSessionId: 'provider-missing' })

  const records = await registry.listSessions()
  assert.equal(probes, 2)
  assert.equal(records[0]?.providerState, 'missing')
  assert.equal(records[0]?.providerStateReason, '原始会话不存在')
  assert.equal(records[0]?.rawStoreRef, undefined)

  await assert.rejects(async () => {
    for await (const _chunk of registry.execute({
      sessionId: 'dsh-missing',
      adapterId: 'fake',
      messages: [],
      prompt: '继续',
    })) { /* 不会进入驱动 */ }
  }, /原始会话已删除/u)
  assert.equal(executions, 0)
})

test('Registry 先归档 DSH 原生会话再保留插件绑定 tombstone', async () => {
  const store = new CodingNsCliSessionStore()
  store.upsert('dsh-archived', { adapterId: 'fake', providerSessionId: 'provider-1' })
  const calls: string[] = []
  const registry = new CodingNsCliAdapterRegistry([], {}, {
    sessionStore: store,
    nativeSessions: {
      available: true,
      store: undefined,
      controller: undefined,
      get() { return undefined },
      list() { return [] },
      async listRemote() { return [] },
      async ensure() { return null },
      async flush() {},
      async archive(sessionId) { calls.push(`native:${sessionId}`); return true },
      subscribe() { return () => {} },
    },
  })
  const archived = await registry.archiveSession('dsh-archived')
  calls.push(`store:${archived?.status ?? ''}`)
  assert.deepEqual(calls, ['native:dsh-archived', 'store:archived'])
  assert.equal(store.get('dsh-archived')?.providerSessionId, 'provider-1')
  assert.equal(store.list().length, 0)
  assert.equal(store.list({ includeArchived: true }).length, 1)
})

test('Registry 在 DSH 原生归档失败时不修改插件索引', async () => {
  const store = new CodingNsCliSessionStore()
  store.upsert('dsh-not-archived', { adapterId: 'fake', providerSessionId: 'provider-1' })
  const registry = new CodingNsCliAdapterRegistry([], {}, {
    sessionStore: store,
    nativeSessions: {
      available: false,
      store: undefined,
      controller: undefined,
      get() { return undefined },
      list() { return [] },
      async listRemote() { return [] },
      async ensure() { return null },
      async flush() {},
      async archive() { return false },
      subscribe() { return () => {} },
    },
  })

  await assert.rejects(registry.archiveSession('dsh-not-archived'), /原生会话归档服务不可用/u)
  assert.equal(store.get('dsh-not-archived')?.status, 'idle')
  assert.equal(store.list().length, 1)
})

test('Registry 用会话级状态阻止执行与归档并发穿透', async () => {
  const store = new CodingNsCliSessionStore()
  let releaseExecution: (() => void) | undefined
  let executionStarted: (() => void) | undefined
  const executionGate = new Promise<void>((resolve) => { releaseExecution = resolve })
  const executionReady = new Promise<void>((resolve) => { executionStarted = resolve })
  let releaseArchive: (() => void) | undefined
  let archiveStarted: (() => void) | undefined
  const archiveGate = new Promise<void>((resolve) => { releaseArchive = resolve })
  const archiveReady = new Promise<void>((resolve) => { archiveStarted = resolve })
  let nativeArchiveCalls = 0
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() {
      executionStarted?.()
      await executionGate
      yield { type: 'finish', reason: 'stop' } as const
    },
  }], {}, {
    sessionStore: store,
    nativeSessions: {
      available: true,
      store: undefined,
      controller: undefined,
      get() { return undefined },
      list() { return [] },
      async listRemote() { return [] },
      async ensure() { return null },
      async flush() {},
      async archive() {
        nativeArchiveCalls += 1
        archiveStarted?.()
        await archiveGate
        return true
      },
      subscribe() { return () => {} },
    },
  })

  registry.setSession('executing', { adapterId: 'fake' })
  const iterator = registry.execute({ sessionId: 'executing', adapterId: 'fake', messages: [], prompt: '执行' })[Symbol.asyncIterator]()
  const firstChunk = iterator.next()
  await executionReady
  await assert.rejects(registry.archiveSession('executing'), /正在执行/u)
  assert.equal(nativeArchiveCalls, 0)
  releaseExecution?.()
  await firstChunk
  await iterator.return?.()

  registry.setSession('archiving', { adapterId: 'fake' })
  const archivePromise = registry.archiveSession('archiving')
  await archiveReady
  await assert.rejects(async () => {
    for await (const _chunk of registry.execute({ sessionId: 'archiving', adapterId: 'fake', messages: [], prompt: '执行' })) {
      // 归档锁会在进入驱动前拒绝。
    }
  }, /正在归档/u)
  releaseArchive?.()
  assert.equal((await archivePromise)?.status, 'archived')
})

test('归档 tombstone 不会被延迟完成事件改回 idle', () => {
  const store = new CodingNsCliSessionStore()
  store.upsert('archived-tombstone', { adapterId: 'fake' })
  store.archive('archived-tombstone')
  store.upsert('archived-tombstone', { adapterId: 'fake', status: 'idle' })
  assert.equal(store.get('archived-tombstone')?.status, 'archived')
})

test('Registry 对 Provider 探测设置超时并限制列表探测并发', async () => {
  const store = new CodingNsCliSessionStore()
  let active = 0
  let maxActive = 0
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async probeSession(input) {
      if (input.providerSessionId === 'hang') return new Promise(() => {})
      if (input.providerSessionId === 'throws') throw new Error('probe failed')
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      return { state: 'available', reason: 'ok' }
    },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } },
  }], {}, {
    sessionStore: store,
    providerProbeTtlMs: 0,
    providerProbeTimeoutMs: 25,
    providerProbeConcurrency: 2,
  })
  for (let index = 0; index < 5; index += 1) {
    registry.setSession(`dsh-${index}`, { adapterId: 'fake', providerSessionId: `provider-${index}` })
  }
  registry.setSession('dsh-hang', { adapterId: 'fake', providerSessionId: 'hang' })
  registry.setSession('dsh-throws', { adapterId: 'fake', providerSessionId: 'throws' })

  const records = await registry.listSessions()
  assert.equal(maxActive, 2)
  assert.equal(records.find((record) => record.dshSessionId === 'dsh-hang')?.providerState, 'unreachable')
  assert.match(records.find((record) => record.dshSessionId === 'dsh-hang')?.providerStateReason ?? '', /超过 25ms/u)
  assert.equal(records.find((record) => record.dshSessionId === 'dsh-throws')?.providerState, 'unknown')
})

test('Registry 重绑期间的新 Provider 探测不会被旧身份的在途探测阻塞', async () => {
  const store = new CodingNsCliSessionStore()
  let releaseOld: (() => void) | undefined
  let oldStarted: (() => void) | undefined
  const started = new Promise<void>((resolve) => { oldStarted = resolve })
  const oldProbe = new Promise<void>((resolve) => { releaseOld = resolve })
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'fake', name: 'Fake' },
    async detect() { return { installed: true, version: '1.0.0', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async probeSession(input) {
      if (input.providerSessionId === 'provider-old') {
        oldStarted?.()
        await oldProbe
      }
      return { state: 'available', reason: String(input.providerSessionId) } as const
    },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }], {}, { sessionStore: store, providerProbeTtlMs: 0, providerProbeTimeoutMs: 1_000 })
  registry.setSession('dsh-rebind-probe', { adapterId: 'fake', providerSessionId: 'provider-old' })

  const firstList = registry.listSessions()
  await started
  registry.setSession('dsh-rebind-probe', { adapterId: 'fake', providerSessionId: 'provider-new' })
  const secondList = await registry.listSessions()
  assert.equal(secondList[0]?.providerState, 'available')
  assert.equal(secondList[0]?.providerStateReason, 'provider-new')

  releaseOld?.()
  await firstList
  assert.equal(store.get('dsh-rebind-probe')?.providerStateReason, 'provider-new')
})

test('fork 子会话继承父会话的外部适配器，不落回默认 DSH 会话', () => {
  const store = new CodingNsCliSessionStore()
  // 真实 stage0 形态：父会话被用户显式选为 command-code，子会话 isSeeded
  // 只继承了父会话的 request/context，没有任何 codingns4dsh 插件痕迹。
  const parent = {
    id: 'session-parent',
    header: { id: 'session-parent', cwd: '/workspace', createdAt: 1790738653345, isSeeded: false },
    snapshotEvents() {
      return [
        { type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-flash' } },
        { type: 'request/context', data: { provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' } },
        {
          type: 'assistant/message',
          data: { message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } } },
        },
      ]
    },
  }
  const child = {
    id: 'session-child',
    header: {
      id: 'session-child',
      cwd: '/workspace',
      createdAt: 1790819437613,
      isSeeded: true,
      parentSession: 'session-parent',
    },
    snapshotEvents() {
      return [
        { type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-flash' } },
        { type: 'request/context', data: { provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' } },
        {
          type: 'assistant/message',
          data: { message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } } },
        },
      ]
    },
  }

  // 父会话必须先由外部运行时绑定；迁移只做回填，不发明绑定。
  store.upsert('session-parent', { adapterId: 'command-code', modelId: 'deepseek/deepseek-v4.1-flash' })
  // 子会话排在父会话之前，继承必须能跨顺序解析。
  const migrated = store.migrateLegacySessions([child, parent])

  assert.equal(migrated.migrated, 1)
  assert.equal(store.get('session-child')?.adapterId, 'command-code')
  assert.equal(store.get('session-child')?.modelId, 'deepseek/deepseek-v4.1-flash')
  assert.deepEqual(
    store.adapterBindings().slice().sort((left, right) => left.sessionId.localeCompare(right.sessionId)),
    [
      { sessionId: 'session-child', adapterId: 'command-code' },
      { sessionId: 'session-parent', adapterId: 'command-code' },
    ],
  )
})

test('父会话不是外部 Agent 时，fork 子会话不得凭空继承', () => {
  const store = new CodingNsCliSessionStore()
  const parent = {
    id: 'plain-parent',
    header: { id: 'plain-parent', isSeeded: false },
    snapshotEvents() {
      return [{ type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-flash' } }]
    },
  }
  const child = {
    id: 'plain-child',
    header: { id: 'plain-child', isSeeded: true, parentSession: 'plain-parent' },
    snapshotEvents() {
      return [{ type: 'request/context', data: { provider: 'deepseek-official', model: 'deepseek-flash' } }]
    },
  }

  const migrated = store.migrateLegacySessions([parent, child])

  assert.deepEqual(migrated, { migrated: 0, unresolved: 0 })
  assert.equal(store.get('plain-child'), undefined)
})

test('迁移写入的绑定必须能被 Registry.getSession 读取并用于路由', () => {
  const store = new CodingNsCliSessionStore()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'command-code', name: 'Command Code' },
    async detect() { return { installed: true, version: '1.0.0', command: 'cc' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { yield { type: 'finish', reason: 'stop' } as const },
  }], {}, { sessionStore: store })

  assert.deepEqual(registry.getSession('late-child'), { adapterId: 'dsh' })

  store.upsert('late-parent', { adapterId: 'command-code', modelId: 'deepseek/deepseek-v4.1-flash' })
  store.migrateLegacySessions([{
    id: 'late-child',
    header: { id: 'late-child', isSeeded: true, parentSession: 'late-parent' },
    snapshotEvents() { return [] },
  }])

  assert.deepEqual(registry.getSession('late-child'), {
    adapterId: 'command-code',
    modelId: 'deepseek/deepseek-v4.1-flash',
  })
})

test('独立文件持久化自动迁移旧 settings.cliSessions 后清空旧字段，且写入失败时不清空旧数据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codingns-cli-sessions-'))
  const filePath = join(dir, 'cli-sessions.json')
  try {
    let settingsCliSessions = [{
      dshSessionId: 'migrated-1',
      adapterId: 'codex',
      providerSessionId: 'thread-legacy',
      title: 'A'.repeat(320),
      status: 'idle' as const,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }]
    const settingsUpdates: unknown[] = []
    const settings = {
      get() { return { cliSessions: settingsCliSessions } },
      async update(patch: { cliSessions?: typeof settingsCliSessions }) {
        settingsUpdates.push(patch)
        if (patch.cliSessions !== undefined) settingsCliSessions = patch.cliSessions
      },
    } as never

    // 独立文件写入失败时不得清空 settings.cliSessions，防止丢失迁移数据。
    const failingStore = new CodingNsCliSessionStore({
      settings,
      persistence: {
        readSync: () => [],
        async write() { throw new Error('disk full') },
      },
    })
    await failingStore.flush()
    assert.equal(settingsUpdates.length, 0)
    assert.equal(settingsCliSessions.length, 1)

    // 独立文件写入成功后一次性清空旧 settings.cliSessions，且后续写入不再触碰 settings。
    const persistence = createFileCliSessionPersistence(filePath)
    const store = new CodingNsCliSessionStore({ settings, persistence })
    await store.flush()
    assert.equal(settingsUpdates.length, 1)
    assert.deepEqual(settingsCliSessions, [])
    assert.equal(store.get('migrated-1')?.title?.length, 240, '超长索引标题必须截断到上限')

    store.upsert('migrated-2', { adapterId: 'claude-code', providerSessionId: 'claude-2', title: '新会话' })
    await store.flush()
    assert.equal(settingsUpdates.length, 1, '迁移完成后后续 upsert 不再重写 settings.cliSessions')

    // 重启后从独立文件完整恢复两条记录。
    const restored = new CodingNsCliSessionStore({ settings, persistence })
    assert.equal(restored.get('migrated-1')?.providerSessionId, 'thread-legacy')
    assert.equal(restored.get('migrated-2')?.providerSessionId, 'claude-2')

    // remove 与 removeCliSessionRecordFromFile 均能彻底删除记录。
    assert.equal(restored.remove('migrated-1'), true)
    await restored.flush()
    assert.equal(await removeCliSessionRecordFromFile(filePath, 'migrated-2'), true)
    assert.deepEqual(persistence.readSync?.(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('updateProviderState 仅刷新探测时间戳 providerCheckedAt 时不触发落盘，实质变化时立即落盘', async () => {
  let writes = 0
  const store = new CodingNsCliSessionStore({
    persistence: { async write() { writes += 1 } },
  })
  store.upsert('dsh-probe', { adapterId: 'codex', providerSessionId: 'thread-p' })
  await store.flush()
  assert.equal(writes, 1)

  store.updateProviderState('dsh-probe', {
    state: 'available',
    checkedAt: '2026-12-13T10:00:00.000Z',
    reason: 'Provider 原始会话可用',
    rawStoreRef: '/tmp/thread-p.jsonl',
  })
  await store.flush()
  assert.equal(writes, 2)

  // 状态、原因和路径完全未变，仅 checkedAt 刷新：更新内存保鲜，不触发磁盘落盘。
  store.updateProviderState('dsh-probe', {
    state: 'available',
    checkedAt: '2026-12-13T10:02:00.000Z',
    reason: 'Provider 原始会话可用',
    rawStoreRef: '/tmp/thread-p.jsonl',
  })
  await store.flush()
  assert.equal(writes, 2)
  assert.equal(store.get('dsh-probe')?.providerCheckedAt, '2026-12-13T10:02:00.000Z')
})

test('probeStoredSession 在短窗口复用目录快照，但 bypassDirectoryCache 强制读取最新磁盘', async () => {
  clearSessionProbeWalkCache()
  const dir = await mkdtemp(join(tmpdir(), 'codingns-probe-cache-'))
  try {
    const options = {
      roots: [dir],
      matches: (_path: string, entry: { isFile(): boolean; name: string }, id: string) => entry.isFile() && entry.name === `${id}.jsonl`,
      validate: async () => true,
    }
    const first = await probeStoredSession({ providerSessionId: 'late-session' }, options)
    assert.equal(first.state, 'missing')

    // 紧接着在根目录补写会话文件：短窗口普通探测命中快照仍见旧目录，bypassDirectoryCache 必须立即发现新文件。
    await writeFile(join(dir, 'late-session.jsonl'), '{"id":"late-session"}\n')
    const cached = await probeStoredSession({ providerSessionId: 'late-session' }, options)
    assert.equal(cached.state, 'missing')

    const bypassed = await probeStoredSession({ providerSessionId: 'late-session', bypassDirectoryCache: true }, options)
    assert.equal(bypassed.state, 'available')
    assert.equal(bypassed.rawStoreRef, join(dir, 'late-session.jsonl'))
  } finally {
    clearSessionProbeWalkCache()
    await rm(dir, { recursive: true, force: true })
  }
})
