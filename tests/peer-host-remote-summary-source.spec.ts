import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeerHostRemoteSummarySource, readPeerHostRemoteWorkspaceCandidates } from '../data/build/dist/host/modules/peer-host/peer-host-remote-summary-source.js'

const scope = { hostId: 'local-host', targetHostId: 'peer-1', workspaceId: '__aggregate__', sessionId: null, scopeGeneration: 0 }

function asyncIterableOf(frames: readonly unknown[]): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const frame of frames) yield frame
    },
  }
}

test('远端摘要用 workspace/follow 首帧和 session/list 组装工作区会话', async () => {
  const calls: string[] = []
  let closed = 0
  const source = createPeerHostRemoteSummarySource({
    scope,
    transport: {
      async rpc(request) {
        calls.push(`${request.method}:${String(request.scope.targetHostId)}:${JSON.stringify(request.payload)}`)
        return {
          items: [
            { sessionId: 'session-a', cwd: '/Users/dev/project-a', running: true, updatedAt: 42, blank: false, projections: { values: { title: '修复登录问题' } } },
            { sessionId: 'session-b', cwd: 'C:\\work\\project-b', updatedAt: 11, blank: true },
            { sessionId: 'session-done', cwd: '/Users/dev/project-a', updatedAt: 10, blank: false, completed: true },
            { sessionId: 'session-error', cwd: '/Users/dev/project-a', updatedAt: 9, blank: false, status: 'failed' },
            { sessionId: 'session-archived', cwd: '/Users/dev/project-a', updatedAt: 7, blank: false },
            { sessionId: 'session-side', cwd: '/Users/dev/project-a', projections: { values: { title: '侧栏对话' } }, origin: 'side', parentSessionId: 'session-a' },
            { sessionId: 'session-subagent', cwd: '/Users/dev/project-a', updatedAt: 8, blank: true, origin: 'subagent' },
          ],
        }
      },
      stream(request) {
        calls.push(`${request.method}:${String(request.scope.targetHostId)}:${JSON.stringify(request.payload ?? null)}`)
        const frames = [
          { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', title: '项目 A', path: '/Users/dev/project-a', sessionIds: ['session-a', 'session-b', 'session-done', 'session-error', 'session-archived', 'session-subagent', 'session-side'] }], archivedSessionIds: ['session-archived'], pinnedSessionIds: [] } },
          { type: 'upsert', workspace: { workspaceId: 'workspace-b' } },
        ]
        let index = 0
        return {
          [Symbol.asyncIterator]() { return this },
          async next() {
            const value = frames[index]
            index += 1
            return index > frames.length ? { done: true, value: undefined } : { done: false, value }
          },
          async return() {
            closed += 1
            return { done: true, value: undefined }
          },
        }
      },
    },
  })
  assert.equal(source.available, true)
  assert.equal(source.capabilityId, 'peer-host.native-workspace-session-summary')
  assert.deepEqual(await source.load(), [{
    workspaceId: 'workspace-a',
    displayName: '项目 A',
    path: '/Users/dev/project-a',
    sessions: [
      { sessionId: 'session-a', title: '修复登录问题', status: 'running', activity: 'running', updatedAt: 42, blank: false },
      // 临时占位不伪造 cwd 目录名；原生 UI 会根据 blank 显示“新建会话”。
      { sessionId: 'session-b', title: '', status: 'idle', activity: 'unknown', updatedAt: 11, blank: true },
      { sessionId: 'session-done', title: 'project-a', status: 'completed', activity: 'idle', updatedAt: 10, blank: false },
      { sessionId: 'session-error', title: 'project-a', status: 'failed', activity: 'idle', updatedAt: 9, blank: false },
      { sessionId: 'session-side', title: '侧栏对话', status: 'idle', activity: 'unknown', updatedAt: 0, blank: false, origin: 'side', parentSessionId: 'session-a' },
    ],
    // 归档会话单独归类：原生侧栏默认隐藏，但归档入口与取消归档路由需要它们。
    archivedSessions: [
      { sessionId: 'session-archived', title: 'project-a', status: 'idle', activity: 'unknown', updatedAt: 7, blank: false },
    ],
    subagentSessions: [
      { sessionId: 'session-subagent', title: '', status: 'idle', activity: 'unknown', updatedAt: 8, blank: true, origin: 'subagent' },
    ],
  }])
  assert.deepEqual(calls.sort(), [
    'session/list:peer-1:{"args":{"_request":{}}}',
    'workspace/follow:peer-1:null',
  ])
  assert.equal(closed, 1)
})

test('标题投影只携带原生标题和序号，空标题与归档会话都保留原义', async () => {
  const source = createPeerHostRemoteSummarySource({
    scope,
    transport: {
      async rpc() {
        return { items: [
          { sessionId: 'blank', blank: true, projections: { kind: 'sequenced', asOfSeq: 0, values: { title: null, inbox: { private: '不进入摘要' } } } },
          { sessionId: 'archived', projections: { kind: 'cached', asOfSeq: 12, values: { title: '  原始标题  ', todos: ['不进入摘要'] } } },
        ] }
      },
      stream() {
        return asyncIterableOf([{ type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', sessionIds: ['blank', 'archived'] }], archivedSessionIds: ['archived'] } }])
      },
    },
  })
  const [workspace] = await source.load()
  assert.equal(workspace?.sessions[0]?.title, '')
  assert.deepEqual(workspace?.sessions[0]?.titleProjection, { kind: 'sequenced', asOfSeq: 0, values: { title: null } })
  assert.deepEqual(workspace?.archivedSessions?.[0]?.titleProjection, { kind: 'cached', asOfSeq: 12, values: { title: '  原始标题  ' } })
})

test('旧版或无效投影不伪造实时序号，仍保留标题回退', async () => {
  const invalidBlocks = [
    { values: { title: '旧版标题' } },
    { kind: 'sequenced', values: { title: '缺少序号' } },
    { kind: 'sequenced', asOfSeq: NaN, values: { title: '无效序号' } },
    { kind: 'sequenced', asOfSeq: 1.5, values: { title: '小数序号' } },
    { kind: 'unknown', asOfSeq: 1, values: { title: '未知来源' } },
    { kind: 'sequenced', asOfSeq: 1, values: {} },
    { kind: 'sequenced', asOfSeq: 1, values: { title: 42 } },
  ]
  for (const projections of invalidBlocks) {
    const source = createPeerHostRemoteSummarySource({
      scope,
      transport: {
        async rpc() { return { items: [{ sessionId: 'session-a', cwd: '/repo', projections }] } },
        stream() { return asyncIterableOf([{ type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', sessionIds: ['session-a'] }] } }]) },
      },
    })
    const session = (await source.load())[0]?.sessions[0]
    assert.equal(session?.titleProjection, undefined)
    assert.equal(session?.title, typeof projections.values.title === 'string' ? projections.values.title : 'repo')
  }
})

test('归档成员缺少 session/list 元数据时按未命名会话投影', async () => {
  const source = createPeerHostRemoteSummarySource({
    scope,
    transport: {
      async rpc() { return { items: [] } },
      stream() {
        return asyncIterableOf([{ type: 'baseline', value: {
          items: [{ workspaceId: 'workspace-a', sessionIds: ['archived'] }],
          archivedSessionIds: ['archived'],
        } }])
      },
    },
  })

  const session = (await source.load())[0]?.archivedSessions?.[0]
  assert.equal(session?.blank, true)
  assert.equal(session?.title, 'archived')
})

test('远端摘要合并目标 Host 的 CLI 会话适配器映射', async () => {
  const source = createPeerHostRemoteSummarySource({
    scope,
    transport: {
      async rpc() { return { items: [{ sessionId: 'session-a', cwd: '/repo', updatedAt: 1 }] } },
      stream() { return asyncIterableOf([{ type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/repo', sessionIds: ['session-a'] }], archivedSessionIds: [] } }]) },
      async cli() { return { ok: true, value: [{ sessionId: 'session-a', adapterId: 'codex' }] } },
    },
  })
  assert.deepEqual(await source.load(), [{
    workspaceId: 'workspace-a',
    displayName: 'workspace-a',
    path: '/repo',
    sessions: [{ sessionId: 'session-a', title: 'repo', status: 'idle', activity: 'unknown', updatedAt: 1, blank: false, adapterId: 'codex' }],
  }])
})

test('远端摘要对缺失字段和空 baseline 保持容错', async () => {
  const source = createPeerHostRemoteSummarySource({
    scope,
    transport: {
      async rpc() { return {} },
      stream() { return asyncIterableOf([{ type: 'baseline', value: { items: [{ title: '缺少 ID' }, { workspaceId: 'workspace-b', sessionIds: ['missing-session'] }] } }]) },
    },
  })
  assert.deepEqual(await source.load(), [{
    workspaceId: 'workspace-b',
    displayName: 'workspace-b',
    // 目标未上报 path 时退回 workspaceId，保证原生视图字段完整。
    path: 'workspace-b',
    sessions: [{ sessionId: 'missing-session', title: 'missing-session', status: 'idle', activity: 'unknown', updatedAt: 0, blank: true }],
  }])

  const empty = createPeerHostRemoteSummarySource({
    scope,
    transport: {
      async rpc() { return { items: [] } },
      stream() { return asyncIterableOf([{ type: 'baseline', value: { items: [] } }]) },
    },
  })
  assert.deepEqual(await empty.load(), [])
})

test('工作区流未收到完整 baseline 就结束时报告断线，不能伪装为空工作区', async () => {
  for (const frames of [[], [{ type: 'baseline', value: {} }]]) {
    const source = createPeerHostRemoteSummarySource({ scope, transport: {
      async rpc() { return { items: [] } }, stream() { return asyncIterableOf(frames) },
    } })
    await assert.rejects(source.load(), /baseline/u)
  }
})

test('会话摘要网络读取失败时交给断线缓存，不用成员 ID 覆盖标题', async () => {
  const source = createPeerHostRemoteSummarySource({ scope, transport: {
    async rpc() { throw Object.assign(new Error('network down'), { code: 'PEER_HOST_PROXY_UNREACHABLE' }) },
    stream() { return asyncIterableOf([{ type: 'baseline', value: { items: [{ workspaceId: 'w-1', sessionIds: ['s-1'] }] } }]) },
  } })
  await assert.rejects(source.load(), /network down/u)
})

test('session/list 协议失败时仍保留已显式添加的远端工作区', async () => {
  const source = createPeerHostRemoteSummarySource({
    scope,
    visibleWorkspaceIds: ['workspace-a'],
    transport: {
      async rpc() {
        throw new Error('目标 Host 暂时不支持 session/list')
      },
      stream() {
        return asyncIterableOf([{
          type: 'baseline',
          value: {
            items: [{ workspaceId: 'workspace-a', title: '项目 A', path: '/repo/a', sessionIds: ['session-a'] }],
            archivedSessionIds: [],
          },
        }])
      },
    },
  })
  assert.deepEqual(await source.load(), [{
    workspaceId: 'workspace-a',
    displayName: '项目 A',
    path: '/repo/a',
    sessions: [{ sessionId: 'session-a', title: 'session-a', status: 'idle', activity: 'unknown', updatedAt: 0, blank: true }],
  }])
})

test('显式添加的工作区白名单只投影集合内的远端工作区', async () => {
  const source = createPeerHostRemoteSummarySource({
    scope,
    visibleWorkspaceIds: ['workspace-b'],
    transport: {
      async rpc() {
        return { items: [{ sessionId: 'session-b', cwd: '/Users/dev/project-b', updatedAt: 11 }] }
      },
      stream() {
        return asyncIterableOf([{
          type: 'baseline',
          value: {
            items: [
              { workspaceId: 'workspace-a', title: '项目 A', path: '/Users/dev/project-a', sessionIds: [] },
              { workspaceId: 'workspace-b', title: '项目 B', path: '/Users/dev/project-b', sessionIds: ['session-b'] },
            ],
            archivedSessionIds: [],
          },
        }])
      },
    },
  })
  assert.deepEqual((await source.load()).map((workspace) => workspace.workspaceId), ['workspace-b'])
})

test('未显式添加任何工作区时不访问目标 Host，直接返回空摘要', async () => {
  let touched = 0
  const source = createPeerHostRemoteSummarySource({
    scope,
    visibleWorkspaceIds: [],
    transport: {
      async rpc() { touched += 1; return { items: [] } },
      stream() { touched += 1; return asyncIterableOf([]) },
    },
  })
  assert.deepEqual(await source.load(), [])
  // 默认不显示远端工作区时不应该产生任何代理往返。
  assert.equal(touched, 0)
})

test('不传白名单时保持不过滤，供显式调用方使用', async () => {
  const source = createPeerHostRemoteSummarySource({
    scope,
    transport: {
      async rpc() { return { items: [] } },
      stream() {
        return asyncIterableOf([{
          type: 'baseline',
          value: {
            items: [
              { workspaceId: 'workspace-a', title: '项目 A', path: '/Users/dev/project-a', sessionIds: [] },
              { workspaceId: 'workspace-b', title: '项目 B', path: '/Users/dev/project-b', sessionIds: [] },
            ],
            archivedSessionIds: [],
          },
        }])
      },
    },
  })
  assert.deepEqual((await source.load()).map((workspace) => workspace.workspaceId), ['workspace-a', 'workspace-b'])
})

test('工作区候选读取不做可见性过滤，供“添加工作区”选择器使用', async () => {
  const candidates = await readPeerHostRemoteWorkspaceCandidates({
    scope,
    transport: {
      async rpc() { return { items: [] } },
      stream() {
        return asyncIterableOf([{
          type: 'baseline',
          value: {
            items: [
              { workspaceId: 'workspace-a', title: '项目 A', path: '/Users/dev/project-a', sessionIds: ['s1', 's2'] },
              { workspaceId: 'workspace-b', path: '/Users/dev/project-b', sessionIds: [] },
            ],
            archivedSessionIds: [],
          },
        }])
      },
    },
  })
  assert.deepEqual(candidates, [
    { workspaceId: 'workspace-a', displayName: '项目 A', path: '/Users/dev/project-a', sessionCount: 2 },
    { workspaceId: 'workspace-b', displayName: 'workspace-b', path: '/Users/dev/project-b', sessionCount: 0 },
  ])
})

test('远端存在归档会话时拉取 archiveTimestamps/list 并透传 archivedAt，旧远端失败时平滑降级', async () => {
  const archivedAt = 1_760_000_500_000
  const source = createPeerHostRemoteSummarySource({
    scope,
    visibleWorkspaceIds: ['workspace-a'],
    transport: {
      async rpc() {
        return {
          items: [
            { sessionId: 's-active', updatedAt: 1_760_000_100_000, cwd: '/Users/dev/project-a', projections: { values: { title: '活跃' } } },
            { sessionId: 's-archived', updatedAt: 1_760_000_000_000, cwd: '/Users/dev/project-a', projections: { values: { title: '已归档' } } },
          ],
        }
      },
      stream() {
        return asyncIterableOf([{
          type: 'baseline',
          value: {
            items: [
              { workspaceId: 'workspace-a', title: '项目 A', path: '/Users/dev/project-a', sessionIds: ['s-active', 's-archived'] },
            ],
            archivedSessionIds: ['s-archived'],
          },
        }])
      },
      async cli({ endpoint }) {
        if (endpoint === 'cli/session/adapter-map') return { ok: true, value: [] }
        if (endpoint === 'archiveTimestamps/list') return { ok: true, value: { 's-archived': archivedAt, 's-active': archivedAt } }
        return { ok: false }
      },
    },
  })

  const workspaces = await source.load()
  assert.equal(workspaces.length, 1)
  assert.equal(workspaces[0].sessions[0].archivedAt, undefined)
  assert.equal(workspaces[0].archivedSessions?.[0].archivedAt, archivedAt)

  const legacySource = createPeerHostRemoteSummarySource({
    scope,
    visibleWorkspaceIds: ['workspace-a'],
    transport: {
      async rpc() {
        return {
          items: [
            { sessionId: 's-archived', updatedAt: 1_760_000_000_000, cwd: '/Users/dev/project-a', projections: { values: { title: '已归档' } } },
          ],
        }
      },
      stream() {
        return asyncIterableOf([{
          type: 'baseline',
          value: {
            items: [
              { workspaceId: 'workspace-a', title: '项目 A', path: '/Users/dev/project-a', sessionIds: ['s-archived'] },
            ],
            archivedSessionIds: ['s-archived'],
          },
        }])
      },
      async cli({ endpoint }) {
        if (endpoint === 'archiveTimestamps/list') throw new Error('404 not found')
        return { ok: true, value: [] }
      },
    },
  })
  const legacyWorkspaces = await legacySource.load()
  assert.equal(legacyWorkspaces[0].archivedSessions?.[0].archivedAt, undefined)
})
