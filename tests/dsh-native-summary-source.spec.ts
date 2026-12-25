import assert from 'node:assert/strict'
import test from 'node:test'
import { createDshNativeSummarySource } from '../data/build/dist/host/modules/peer-host/dsh-native-summary-source.js'

test('原生摘要 source 从 workspaceRegistry 和 sessionController 生成工作区会话摘要', async () => {
  const source = createDshNativeSummarySource({
    get(name: string) {
      if (name === 'workspaceRegistry') return { list: () => [{ id: 'workspace-a', title: '本地工作区', path: '/Users/dev/local' }] }
      return undefined
    },
  } as never, {
    list: () => [],
    async listRemote() {
      return [
        // blank 会话由 DSH 原生 UI 显示“新建会话”，不能把临时标题投影成正式标题。
        { id: 'session-a', workspaceId: 'workspace-a', title: '远端记录', status: 'running', updatedAt: 123, blank: true },
        { id: 'session-b', workspaceId: 'workspace-a', title: '已完成会话', status: 'idle', updatedAt: 122, blank: false },
      ]
    },
  })
  assert.equal(source.available, true)
  assert.deepEqual(await source.load(), [{
    workspaceId: 'workspace-a',
    displayName: '本地工作区',
    path: '/Users/dev/local',
    sessions: [
      { sessionId: 'session-a', title: '', status: 'running', updatedAt: 123, blank: true },
      { sessionId: 'session-b', title: '已完成会话', status: 'idle', updatedAt: 122, blank: false },
    ],
  }])
})

test('DSH 0.4.0 workspaceRegistry 无实体 path 字段时通过 environments.mainDirectory 解析路径', async () => {
  const source = createDshNativeSummarySource({
    get(name: string) {
      if (name !== 'workspaceRegistry') return undefined
      return {
        environments: { mainDirectory: (envId: string) => envId === 'env-a' ? '/Users/dev/env-main' : undefined },
        list: () => [{ id: 'workspace-env', title: '多目录工作区', defaultEnvironmentId: 'env-a', sessionIds: [] }],
      }
    },
  } as never, {
    list: () => [],
    async listRemote() { return [] },
  })
  assert.deepEqual(await source.load(), [{
    workspaceId: 'workspace-env',
    displayName: '多目录工作区',
    path: '/Users/dev/env-main',
    sessions: [],
  }])
})

test('缺少稳定 DSH 服务时 source 明确降级而不是伪造空成功', async () => {
  const source = createDshNativeSummarySource({ get: () => undefined } as never, undefined)
  assert.equal(source.available, false)
  assert.match(source.reason ?? '', /未提供/u)
  assert.deepEqual(await source.load(), [])
})

test('成员指纹未变时在 TTL 内复用 listRemote 结果，成员变化或过期后立即重读，且实时应用过滤规则', async () => {
  let clock = 1_000
  let listCalls = 0
  let hiddenSessionId: string | undefined
  let workspaceTitle = '本地工作区'
  let sessionIds = ['session-a']
  let archivedSessionIds: string[] = []
  let remoteSessions = [
    { id: 'session-a', workspaceId: 'workspace-a', title: '旧标题', status: 'idle', updatedAt: 100 },
  ]
  const source = createDshNativeSummarySource(
    {
      get(name: string) {
        if (name !== 'workspaceRegistry') return undefined
        return {
          get archivedSessionIds() { return archivedSessionIds },
          list: () => [{ id: 'workspace-a', title: workspaceTitle, path: '/Users/dev/local', sessionIds }],
        }
      },
    } as never,
    {
      list: () => [],
      async listRemote() {
        listCalls += 1
        return remoteSessions
      },
    },
    { isHiddenSession: (id) => id === hiddenSessionId },
    { cacheTtlMs: 15_000, now: () => clock },
  )

  const first = await source.load()
  assert.equal(listCalls, 1)
  assert.equal(first[0]?.sessions.length, 1)

  // 5 秒断线复检窗口内成员未变：命中缓存，不重复调用 listRemote，但工作区标题与隐藏过滤仍即时生效。
  clock += 5_000
  workspaceTitle = '改名后的工作区'
  hiddenSessionId = 'session-a'
  const second = await source.load()
  assert.equal(listCalls, 1)
  assert.equal(second[0]?.displayName, '改名后的工作区')
  assert.equal(second[0]?.sessions.length, 0)

  // 新建会话使成员指纹变化：即使未满 TTL 也立即绕过缓存重新读取。
  hiddenSessionId = undefined
  sessionIds = ['session-a', 'session-b']
  remoteSessions = [
    { id: 'session-a', workspaceId: 'workspace-a', title: '旧标题', status: 'idle', updatedAt: 100 },
    { id: 'session-b', workspaceId: 'workspace-a', title: '新会话', status: 'running', updatedAt: 200 },
  ]
  const third = await source.load()
  assert.equal(listCalls, 2)
  assert.deepEqual(third[0]?.sessions.map((item) => item.sessionId), ['session-a', 'session-b'])

  // 归档列表变化同样立即失效缓存。
  archivedSessionIds = ['session-a']
  remoteSessions = [{ id: 'session-b', workspaceId: 'workspace-a', title: '新会话', status: 'idle', updatedAt: 201 }]
  const fourth = await source.load()
  assert.equal(listCalls, 3)
  assert.deepEqual(fourth[0]?.sessions.map((item) => item.sessionId), ['session-b'])

  // TTL 过期后即使成员未变也会刷新标题与时间戳。
  clock += 15_000
  remoteSessions = [{ id: 'session-b', workspaceId: 'workspace-a', title: '更新后标题', status: 'idle', updatedAt: 300 }]
  const fifth = await source.load()
  assert.equal(listCalls, 4)
  assert.equal(fifth[0]?.sessions[0]?.title, '更新后标题')
})

test('并发 load 共用单次 listRemote，单方取消不中断其余等待方，且异常空列表不污染缓存', async () => {
  let listCalls = 0
  let resolveList!: (items: readonly unknown[]) => void
  let innerAborted = false
  let returnEmpty = false
  const source = createDshNativeSummarySource(
    {
      get(name: string) {
        if (name !== 'workspaceRegistry') return undefined
        return { list: () => [{ id: 'workspace-a', title: '本地', path: '/Users/dev/local', sessionIds: ['session-a'] }] }
      },
    } as never,
    {
      list: () => [],
      listRemote(signal) {
        listCalls += 1
        if (returnEmpty) return Promise.resolve([])
        signal?.addEventListener('abort', () => { innerAborted = true }, { once: true })
        return new Promise((resolve) => { resolveList = resolve })
      },
    },
    undefined,
    { cacheTtlMs: 15_000, now: () => 1_000 },
  )

  // 已知 workspace 有 sessionIds 时，listRemote 返回空数组（如短暂异常兜底）不得写入缓存。
  returnEmpty = true
  assert.equal((await source.load())[0]?.sessions.length, 0)
  assert.equal(listCalls, 1)

  returnEmpty = false
  const abortA = new AbortController()
  const first = source.load(abortA.signal)
  const second = source.load()
  assert.equal(listCalls, 2)
  abortA.abort(new Error('caller-a-aborted'))
  await assert.rejects(first, /caller-a-aborted/u)
  assert.equal(innerAborted, false)

  resolveList([{ id: 'session-a', workspaceId: 'workspace-a', title: '会话 A', status: 'idle', updatedAt: 50 }])
  const settled = await second
  assert.deepEqual(settled[0]?.sessions.map((item) => item.sessionId), ['session-a'])

  // 唯一等待方取消时，底层 listRemote 的 AbortSignal 也会同步中止且不触发未处理拒绝。
  let soleAborted = false
  const soleSource = createDshNativeSummarySource(
    { get: () => ({ list: () => [{ id: 'workspace-a', title: '本地', path: '/Users/dev/local', sessionIds: ['session-a'] }] }) } as never,
    {
      list: () => [],
      listRemote(signal) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            soleAborted = true
            reject(signal.reason ?? new Error('aborted'))
          }, { once: true })
        })
      },
    },
    undefined,
    { cacheTtlMs: 15_000, now: () => 1_000 },
  )
  const abortSole = new AbortController()
  const solePending = soleSource.load(abortSole.signal)
  abortSole.abort(new Error('sole-aborted'))
  await assert.rejects(solePending, /sole-aborted/u)
  assert.equal(soleAborted, true)
})
