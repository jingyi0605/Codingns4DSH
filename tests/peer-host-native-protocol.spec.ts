import assert from 'node:assert/strict'
import test from 'node:test'
import { createScopedNativeIdResolver } from '../data/build/dist/host/features/peer-host.js'
import {
  DSH_NATIVE_REMOTE_METHODS,
  decodeNativeResponseBytes,
  encodeNativeResponseBytes,
  isDshNativeRemoteMethod,
  rewriteNativeRequestIds,
  rewriteNativeResponseIds,
} from '../data/build/dist/host/modules/peer-host/peer-host-native-protocol.js'
import { VirtualWorkspaceRegistry } from '../data/build/dist/host/modules/peer-host/peer-host-virtual-registry.js'
import { createVirtualSessionId } from '../data/build/dist/shared/index.js'

const resolver = {
  resolveWorkspace: (id: string) => id === 'codingns:peer-host:v1:workspace:peer-a:remote-ws'
    ? { workspaceId: 'remote-ws', targetHostId: 'peer-a' }
    : null,
  resolveSession: (id: string) => id === 'codingns:peer-host:v1:session:peer-a:remote-session'
    ? { sessionId: 'remote-session', targetHostId: 'peer-a' }
    : null,
  resolveWorkspacePath: (path: string) => {
    const prefix = 'codingns-peer-host://codingns%3Apeer-host%3Av1%3Aworkspace%3Apeer-a%3Aremote-ws'
    return path === prefix ? '/Users/remote/project' : path.startsWith(`${prefix}/`) ? `/Users/remote/project${path.slice(prefix.length)}` : null
  },
}

test('新建会话尚未进入聚合 Registry 时，按作用域改写临时虚拟会话 ID', () => {
  const registry = new VirtualWorkspaceRegistry()
  const scope = {
    hostId: 'host-local',
    targetHostId: 'peer-a',
    workspaceId: 'remote-ws',
    sessionId: 'new-session',
    scopeGeneration: 0,
  }
  const scopedResolver = createScopedNativeIdResolver(registry, scope)
  const request = rewriteNativeRequestIds('session/follow', {
    args: { request: { address: { kind: 'session', sessionId: createVirtualSessionId('peer-a', 'new-session') } } },
  }, scopedResolver)
  assert.deepEqual(request, { args: { request: { address: { kind: 'session', sessionId: 'new-session' } } } })

  const unrelated = rewriteNativeRequestIds('session/follow', {
    sessionId: createVirtualSessionId('peer-a', 'other-session'),
  }, scopedResolver)
  assert.equal((unrelated as { sessionId: string }).sessionId, createVirtualSessionId('peer-a', 'other-session'))
})

test('DSH 原生 Workspace/Session Remote 方法使用正式命名空间', () => {
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('workspace/archiveAllSessions'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('workspace/checkResources'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('workspace/follow'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('workspace/insertBefore'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('workspace/updateEnvironment'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('models/catalog'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('models/initializeDefaultModel'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('desktopFiles/applications'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('desktopFiles/canOpen'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('desktopFiles/open'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('session/control'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('session/follow'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('session/page'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('session/prompt'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('session/resumeQueue'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('session/searchStream'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('sessionReferenceResolver/candidates'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('subagents/prompt'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('subagents/interruptByParent'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('officeToPdf/generation'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('officeToPdf/render'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('workspaceFiles/changes'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('fileUploads/upload'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('terminal/environment'))
  assert.ok(DSH_NATIVE_REMOTE_METHODS.includes('terminal/follow'))
  assert.equal(isDshNativeRemoteMethod('workspace/list'), false)
  assert.equal(isDshNativeRemoteMethod('session/send'), false)
})

test('子智能体目录的 id 和位置参数状态通知使用同一虚拟身份，普通 id 与正文不改写', () => {
  const encode = (id: string) => createVirtualSessionId('peer-a', id)
  const snapshot = rewriteNativeResponseIds({
    projections: { values: { subagentCatalog: [{ id: 'child', mode: 'continuable', label: '子任务' }], todos: [{ id: 'child' }] } },
    records: [{ event: { data: { id: 'child', text: 'child' } } }],
  }, id => id, encode) as any
  assert.equal(snapshot.projections.values.subagentCatalog[0].id, encode('child'))
  assert.equal(snapshot.projections.values.todos[0].id, 'child')
  assert.equal(snapshot.records[0].event.data.id, 'child')
  assert.deepEqual(rewriteNativeResponseIds({ type: 'emit', event: 'api-session/status', args: ['child', true] }, id => id, encode), {
    type: 'emit', event: 'api-session/status', args: [encode('child'), true],
  })
  const settings = { type: 'emit', event: 'settings/document-updated', args: ['child'] }
  assert.deepEqual(rewriteNativeResponseIds(settings, id => id, encode), settings)
  assert.deepEqual(rewriteNativeResponseIds({
    archivedSessionIds: ['child'],
    newlyArchivedSessionIds: ['child'],
    pinnedSessionIds: ['child'],
  }, id => id, encode), {
    archivedSessionIds: [encode('child')],
    newlyArchivedSessionIds: [encode('child')],
    pinnedSessionIds: [encode('child')],
  })
})

test('原生请求只改写 Workspace/Session 资源 ID，不污染 requestId 和正文', () => {
  const value = rewriteNativeRequestIds('workspace/insertBefore', {
    workspaceId: 'codingns:peer-host:v1:workspace:peer-a:remote-ws',
    beforeWorkspaceId: 'codingns:peer-host:v1:workspace:peer-a:other',
    sessionId: 'codingns:peer-host:v1:session:peer-a:remote-session',
    requestId: 'codingns:peer-host:v1:session:peer-a:remote-session',
    content: [{ text: 'workspaceId=sessionId 不应解析' }],
  }, resolver)
  assert.deepEqual(value, {
    workspaceId: 'remote-ws',
    beforeWorkspaceId: 'codingns:peer-host:v1:workspace:peer-a:other',
    sessionId: 'remote-session',
    requestId: 'codingns:peer-host:v1:session:peer-a:remote-session',
    content: [{ text: 'workspaceId=sessionId 不应解析' }],
  })
})

test('文件请求中的虚拟 Workspace 路径在 Host 边界还原为真实路径', () => {
  const value = rewriteNativeRequestIds('workspaceFiles/list', {
    workspaceFileScopeId: 'codingns:peer-host:v1:session:peer-a:remote-session',
    path: 'codingns-peer-host://codingns%3Apeer-host%3Av1%3Aworkspace%3Apeer-a%3Aremote-ws',
  }, resolver)
  assert.deepEqual(value, {
    workspaceFileScopeId: 'remote-session',
    path: '/Users/remote/project',
  })

  const nested = rewriteNativeRequestIds('workspaceFiles/read', {
    path: 'codingns-peer-host://codingns%3Apeer-host%3Av1%3Aworkspace%3Apeer-a%3Aremote-ws/src/index.ts',
  }, resolver)
  assert.deepEqual(nested, { path: '/Users/remote/project/src/index.ts' })

  const locationRequest = rewriteNativeRequestIds('workspaceFiles/read', {
    args: {
      workspaceFileScopeId: 'codingns:peer-host:v1:session:peer-a:remote-session',
      location: {
        path: 'codingns-peer-host://codingns%3Apeer-host%3Av1%3Aworkspace%3Apeer-a%3Aremote-ws/src/app.ts',
        hostId: 'exec-host-1',
      },
      range: { offset: 1, limit: 50 },
    },
  }, resolver)
  assert.deepEqual(locationRequest, {
    args: {
      workspaceFileScopeId: 'remote-session',
      location: {
        path: '/Users/remote/project/src/app.ts',
        hostId: 'exec-host-1',
      },
      range: { offset: 1, limit: 50 },
    },
  })
})

test('session/searchStream 改写请求 seen 列表与响应命中 sessionId', () => {
  const virtualId = 'codingns:peer-host:v1:session:peer-a:remote-session'
  const request = rewriteNativeRequestIds('session/searchStream', {
    args: {
      request: {
        query: 'needle',
        archived: 'include',
        seen: [virtualId, 'local-unrelated'],
      },
    },
  }, resolver)
  assert.deepEqual(request, {
    args: {
      request: {
        query: 'needle',
        archived: 'include',
        seen: ['remote-session', 'local-unrelated'],
      },
    },
  })

  const frame = rewriteNativeResponseIds(
    {
      type: 'matches',
      items: [{ sessionId: 'remote-session', field: 'response', snippet: 'hit', highlights: [{ start: 0, end: 3 }] }],
    },
    (id) => `codingns:peer-host:v1:workspace:peer-a:${id}`,
    (id) => `codingns:peer-host:v1:session:peer-a:${id}`,
    'session/searchStream',
  )
  assert.deepEqual(frame, {
    type: 'matches',
    items: [{ sessionId: virtualId, field: 'response', snippet: 'hit', highlights: [{ start: 0, end: 3 }] }],
  })
})

test('session/follow 流沿用同一套请求与帧 ID 改写', () => {
  const request = rewriteNativeRequestIds('session/follow', {
    args: { request: { address: { kind: 'session', sessionId: 'codingns:peer-host:v1:session:peer-a:remote-session' }, assistantStream: true } },
  }, resolver)
  assert.deepEqual(request, {
    args: { request: { address: { kind: 'session', sessionId: 'remote-session' }, assistantStream: true } },
  })
  const frame = rewriteNativeResponseIds(
    { type: 'snapshot', cursor: 1, records: [], header: { id: 'remote-session', cwd: '/repo' } },
    (id) => `codingns:peer-host:v1:workspace:peer-a:${id}`,
    (id) => `codingns:peer-host:v1:session:peer-a:${id}`,
  )
  assert.deepEqual(frame, {
    type: 'snapshot',
    cursor: 1,
    records: [],
    header: { id: 'codingns:peer-host:v1:session:peer-a:remote-session', cwd: '/repo' },
  })
})

test('对话引用候选同时改写 SessionId 和 dsh-session mention', () => {
  const encode = (id: string) => createVirtualSessionId('peer-a', id)
  assert.deepEqual(rewriteNativeRequestIds('sessionReferenceResolver/candidates', {
    args: { agentId: createVirtualSessionId('peer-a', 'remote-session'), query: '' },
  }, resolver), {
    args: { agentId: 'remote-session', query: '' },
  })
  const rewritten = rewriteNativeResponseIds(
    {
      candidates: [{
        sessionId: 'remote-session',
        label: '远端会话',
        mention: '@[远端会话](dsh-session:InJlbW90ZS1zZXNzaW9uIg)',
      }],
    },
    id => id,
    encode,
    'sessionReferenceResolver/candidates',
  ) as any
  const virtualId = encode('remote-session')
  const virtualUri = `dsh-session:${Buffer.from(JSON.stringify(virtualId), 'utf8').toString('base64url')}`
  assert.equal(rewritten.candidates[0].sessionId, virtualId)
  assert.equal(rewritten.candidates[0].mention, `@[远端会话](${virtualUri})`)
  const prompt = rewriteNativeRequestIds('session/prompt', {
    args: {
      request: {
        sessionId: virtualId,
        content: `@[远端会话](${virtualUri})`,
        requestId: virtualId,
      },
    },
  }, resolver) as any
  const realUri = 'dsh-session:InJlbW90ZS1zZXNzaW9uIg'
  assert.equal(prompt.args.request.content, `@[远端会话](${realUri})`)
  assert.equal(prompt.args.request.requestId, virtualId)
})

test('codingnsTerminal 的 agentId 承载会话身份并双向改写', () => {
  const request = rewriteNativeRequestIds('codingnsTerminal/environment', {
    args: { agentId: 'codingns:peer-host:v1:session:peer-a:remote-session' },
  }, resolver)
  assert.deepEqual(request, { args: { agentId: 'remote-session' } })
  const frame = rewriteNativeResponseIds(
    { agentId: 'remote-session', workspaceId: 'remote-ws' },
    (id) => `codingns:peer-host:v1:workspace:peer-a:${id}`,
    (id) => `codingns:peer-host:v1:session:peer-a:${id}`,
  )
  assert.deepEqual(frame, {
    agentId: 'codingns:peer-host:v1:session:peer-a:remote-session',
    workspaceId: 'codingns:peer-host:v1:workspace:peer-a:remote-ws',
  })
})

test('fileUploads/upload 的 agentId 复用 Session 虚拟身份改写', () => {
  assert.deepEqual(rewriteNativeRequestIds('fileUploads/upload', {
    args: {
      agentId: createVirtualSessionId('peer-a', 'remote-session'),
      request: { data: 'AA==', name: 'note.txt' },
    },
  }, resolver), {
    args: {
      agentId: 'remote-session',
      request: { data: 'AA==', name: 'note.txt' },
    },
  })
})

test('原生响应中的列表、header 和 projection key 可重新编码为虚拟 ID', () => {
  const value = rewriteNativeResponseIds({
    workspaceIds: ['remote-ws'],
    items: [{ workspaceId: 'remote-ws', sessionIds: ['remote-session'], archivedSessionIds: ['remote-archived'] }],
    archivedSessionIds: ['remote-archived'],
    header: { id: 'remote-session', parentSession: 'remote-parent' },
    projections: { 'remote-session': { sessionId: 'remote-session' } },
  }, (id) => `codingns:peer-host:v1:workspace:peer-a:${id}`,
  (id) => `codingns:peer-host:v1:session:peer-a:${id}`)
  assert.deepEqual(value, {
    workspaceIds: ['codingns:peer-host:v1:workspace:peer-a:remote-ws'],
    items: [{ workspaceId: 'codingns:peer-host:v1:workspace:peer-a:remote-ws', sessionIds: ['codingns:peer-host:v1:session:peer-a:remote-session'], archivedSessionIds: ['codingns:peer-host:v1:session:peer-a:remote-archived'] }],
    archivedSessionIds: ['codingns:peer-host:v1:session:peer-a:remote-archived'],
    header: { id: 'codingns:peer-host:v1:session:peer-a:remote-session', parentSession: 'codingns:peer-host:v1:session:peer-a:remote-parent' },
    projections: { 'remote-session': { sessionId: 'codingns:peer-host:v1:session:peer-a:remote-session' } },
  })
})

test('session/attachment 只改写会话作用域并保留 opaque attachmentId', () => {
  const virtualSession = 'codingns:peer-host:v1:session:peer-a:remote-session'
  const payload = {
    args: {
      request: {
        sessionId: virtualSession,
        attachmentId: 'sha256:' + 'a'.repeat(64),
      },
    },
  }
  assert.deepEqual(rewriteNativeRequestIds('session/attachment', payload, resolver), {
    args: {
      request: {
        sessionId: 'remote-session',
        attachmentId: 'sha256:' + 'a'.repeat(64),
      },
    },
  })
})

test('原生响应改写不会展开 Uint8Array，并可安全穿过 PeerHost JSON 边界', () => {
  const bytes = new Uint8Array([0, 45, 60, 255])
  const rewritten = rewriteNativeResponseIds(
    { offset: 0, data: bytes, absolutePath: '/repo/index.html' },
    (id) => `codingns:peer-host:v1:workspace:peer-a:${id}`,
    (id) => `codingns:peer-host:v1:session:peer-a:${id}`,
  ) as { data: Uint8Array }
  assert.equal(rewritten.data, bytes)

  const wire = JSON.parse(JSON.stringify(encodeNativeResponseBytes(rewritten)))
  const decoded = decodeNativeResponseBytes(wire) as { data: Uint8Array }
  assert.ok(decoded.data instanceof Uint8Array)
  assert.deepEqual([...decoded.data], [...bytes])
})
