import assert from 'node:assert/strict'
import test from 'node:test'
import {
  loadWorkspaceArchivedSessions,
  startWorkspaceSessionArchiveDom,
  WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE,
  WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE,
  WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE,
} from '../data/build/dist/client/workspace-session-archive-dom.js'
import {
  clearSessionAdapters,
  replaceSessionAdapters,
} from '../data/build/dist/client/session-adapter-cache.js'

test('归档摘要按工作区路径过滤并按最近归档时间倒序', async () => {
  const calls: string[] = []
  const remote = {
    workspace: {
      async *follow() {
        yield {
          type: 'baseline',
          value: {
            items: [
              { workspaceId: 'workspace-a', path: '/work/a', sessionIds: ['active-a'], title: 'A', createdAt: '', updatedAt: '' },
              { workspaceId: 'workspace-b', path: '/work/b', sessionIds: [], title: 'B', createdAt: '', updatedAt: '' },
            ],
            archivedSessionIds: ['archived-a-1', 'archived-a-2', 'archived-b-1'],
          },
        }
      },
      async unarchiveSession(input: { sessionId: string }) {
        calls.push(input.sessionId)
      },
    },
    session: {
      async list() {
        return {
          items: [
            { sessionId: 'archived-a-1', updatedAt: 1_700_000_000_000, cwd: '/work/a/project', projections: { values: { title: '较早会话' } } },
            { sessionId: 'archived-a-2', updatedAt: 1_800_000_000_000, cwd: '/work/a', projections: { values: { title: '最近会话' } } },
            { sessionId: 'archived-b-1', updatedAt: 1_900_000_000_000, cwd: '/work/b', projections: { values: { title: 'B 会话' } } },
            { sessionId: 'other', updatedAt: 2_000_000_000_000, cwd: '/other', projections: { values: { title: '不应出现' } } },
          ],
        }
      },
    },
  }

  const result = await loadWorkspaceArchivedSessions(remote, () => 1)
  assert.deepEqual(result.get('workspace-a'), [
    { sessionId: 'archived-a-2', title: '最近会话', archivedAt: 1_800_000_000_000, workspaceId: 'workspace-a' },
    { sessionId: 'archived-a-1', title: '较早会话', archivedAt: 1_700_000_000_000, workspaceId: 'workspace-a' },
  ])
  assert.deepEqual(result.get('workspace-b'), [
    { sessionId: 'archived-b-1', title: 'B 会话', archivedAt: 1_900_000_000_000, workspaceId: 'workspace-b' },
  ])
  assert.equal(result.has('other'), false)
  await remote.workspace.unarchiveSession({ sessionId: 'archived-a-2' })
  assert.deepEqual(calls, ['archived-a-2'])
})

test('归档摘要兼容没有工作目录的单工作区会话', async () => {
  const result = await loadWorkspaceArchivedSessions({
    workspace: {
      async *follow() {
        yield { type: 'baseline', value: { items: [{ workspaceId: 'only', path: '/work', sessionIds: [] }], archivedSessionIds: ['archived'] } }
      },
    },
    session: {
      async list() {
        return { items: [{ sessionId: 'archived', updatedAt: 0, projections: { values: { title: null } } }] }
      },
    },
  }, () => 123)

  assert.deepEqual(result.get('only'), [{ sessionId: 'archived', title: 'archived', archivedAt: 123, workspaceId: 'only' }])
})

test('归档摘要兼容 DSH RemoteResult 并优先使用工作区成员关系', async () => {
  const result = await loadWorkspaceArchivedSessions({
    workspace: {
      async *follow() {
        yield {
          type: 'baseline',
          value: {
            items: [{ workspaceId: 'workspace-a', path: '/work/a', sessionIds: ['archived'] }],
            archivedSessionIds: ['archived'],
          },
        }
      },
    },
    session: {
      async list() {
        return {
          ok: true,
          value: {
            items: [{ sessionId: 'archived', updatedAt: 1_800_000_000_000, projections: { values: { title: '成员会话' } } }],
          },
        }
      },
    },
  }, () => 123)

  assert.deepEqual(result.get('workspace-a'), [{
    sessionId: 'archived',
    title: '成员会话',
    archivedAt: 1_800_000_000_000,
    workspaceId: 'workspace-a',
  }])
})

test('归档摘要兼容远端 session/list 的顶层标题字段', async () => {
  const result = await loadWorkspaceArchivedSessions({
    workspace: {
      async *follow() {
        yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/work/a', sessionIds: ['archived'] }], archivedSessionIds: ['archived'] } }
      },
    },
    session: {
      async list() {
        return { items: [{ sessionId: 'archived', updatedAt: 1_800_000_000_000, title: '远端归档标题' }] }
      },
    },
  })

  assert.equal(result.get('workspace-a')?.[0]?.title, '远端归档标题')
})

test('归档摘要从远端 session/projections 补齐缺失的标题', async () => {
  const result = await loadWorkspaceArchivedSessions({
    workspace: {
      async *follow() {
        yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/work/a', sessionIds: ['archived'] }], archivedSessionIds: ['archived'] } }
      },
    },
    session: {
      async list() {
        return { items: [{ sessionId: 'archived', updatedAt: 1_800_000_000_000 }] }
      },
      async projections() {
        return { ok: true, value: { asOfSeq: 8, values: { title: '投影中的远端标题' } } }
      },
    },
  })

  assert.equal(result.get('workspace-a')?.[0]?.title, '投影中的远端标题')
})

test('归档摘要从远端 session/follow 快照补齐缺失的标题', async () => {
  const result = await loadWorkspaceArchivedSessions({
    workspace: {
      async *follow() {
        yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/work/a', sessionIds: ['archived'] }], archivedSessionIds: ['archived'] } }
      },
    },
    session: {
      async list() {
        return { items: [{ sessionId: 'archived', updatedAt: 1_800_000_000_000 }] }
      },
      async projections() {
        return { ok: true, value: null }
      },
      async *follow() {
        yield { type: 'snapshot', projections: { asOfSeq: 9, values: { title: '快照中的远端标题' } }, records: [] }
      },
    },
  })

  assert.equal(result.get('workspace-a')?.[0]?.title, '快照中的远端标题')
})

test('没有归档会话时不渲染归档入口', async () => {
  const header = new FakeArchiveElement('div')
  header.setAttribute('role', 'treeitem')
  header.setAttribute('aria-expanded', 'true')
  Object.defineProperty(header, '__reactFiber$archive', {
    value: { memoizedProps: { group: { workspaceId: 'workspace-a' } } },
  })
  const more = new FakeArchiveElement('button')
  more.textContent = '展开其余 27 个会话'
  const group = new FakeArchiveElement('section')
  group.append(header, more)
  const document = new FakeArchiveDocument(group)
  const controller = startWorkspaceSessionArchiveDom({
    document,
    remote: {
      workspace: {
        async *follow() {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/work', sessionIds: [] }], archivedSessionIds: [] } }
        },
      },
      session: {
        async list() {
          return { ok: true, value: { items: [] } }
        },
      },
    },
  })

  await nextArchiveTurn()
  assert.equal(document.querySelectorAll(`[${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`).length, 0)
  controller.dispose()
})

test('未注入的 Cordis Remote namespace 不应阻断归档模块启动', async () => {
  const remote = new Proxy({}, {
    get(_target, property) {
      throw new Error(`cannot get property ${String(property)} without inject`)
    },
  })

  await assert.doesNotReject(() => loadWorkspaceArchivedSessions(remote))
})

test('归档入口位于工作区会话末尾并跟随工作区折叠', async () => {
  const header = new FakeArchiveElement('div')
  header.setAttribute('role', 'treeitem')
  header.setAttribute('aria-expanded', 'true')
  Object.defineProperty(header, '__reactFiber$archive', {
    value: { memoizedProps: { group: { workspaceId: 'workspace-a' } } },
  })
  const sessionOne = new FakeArchiveElement('div')
  sessionOne.setAttribute('role', 'treeitem')
  sessionOne.textContent = '会话一'
  const sessionTwo = new FakeArchiveElement('div')
  sessionTwo.setAttribute('role', 'treeitem')
  sessionTwo.textContent = '会话二'
  const more = new FakeArchiveElement('button')
  more.textContent = '展开其余 27 个会话'
  const group = new FakeArchiveElement('section')
  group.append(header, sessionOne, sessionTwo, more)
  const document = new FakeArchiveDocument(group)
  const controller = startWorkspaceSessionArchiveDom({
    document,
    remote: {
      workspace: {
        async *follow() {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/work', sessionIds: [] }], archivedSessionIds: ['archived'] } }
        },
      },
      session: {
        async list() {
          return { ok: true, value: { items: [{ sessionId: 'archived', updatedAt: 1_800_000_000_000, cwd: '/work', projections: { values: { title: '已归档' } } }] } }
        },
      },
    },
  })

  await nextArchiveTurn()
  const entry = group.children[group.children.length - 2]
  assert.equal(entry.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE), '')
  assert.equal(group.children.indexOf(more), group.children.length - 1)
  assert.equal(entry.hidden, false)

  header.setAttribute('aria-expanded', 'false')
  controller.refresh()
  await nextArchiveTurn()
  const collapsedEntry = group.children[group.children.length - 2]
  assert.equal(collapsedEntry.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE), '')
  assert.equal(collapsedEntry.hidden, true)
  assert.equal(collapsedEntry.style.display, 'none')
  assert.equal(group.children.indexOf(more), group.children.length - 1)

  more.remove()
  header.setAttribute('aria-expanded', 'true')
  controller.refresh()
  await nextArchiveTurn()
  const shortListEntry = group.children[group.children.length - 1]
  assert.equal(shortListEntry.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE), '')
  assert.equal(group.children.indexOf(shortListEntry), group.children.length - 1)
  assert.equal(shortListEntry.hidden, false)
  controller.dispose()
})

test('多个工作区没有展开按钮时，归档入口不追加到侧栏底部', async () => {
  const headerA = workspaceHeader('workspace-a')
  const headerB = workspaceHeader('workspace-b')
  const groupA = new FakeArchiveElement('section')
  const groupB = new FakeArchiveElement('section')
  groupA.append(headerA)
  groupB.append(headerB)
  const root = new FakeArchiveElement('main')
  root.append(groupA, groupB)
  const document = new FakeArchiveDocument(root)
  const controller = startWorkspaceSessionArchiveDom({
    document,
    remote: {
      workspace: {
        async *follow() {
          yield {
            type: 'baseline',
            value: {
              items: [
                { workspaceId: 'workspace-a', path: '/work/a', sessionIds: [] },
                { workspaceId: 'workspace-b', path: '/work/b', sessionIds: [] },
              ],
              archivedSessionIds: ['archived-a', 'archived-b'],
            },
          }
        },
      },
      session: {
        async list() {
          return {
            items: [
              { sessionId: 'archived-a', cwd: '/work/a', updatedAt: 2, projections: { values: { title: 'A' } } },
              { sessionId: 'archived-b', cwd: '/work/b', updatedAt: 1, projections: { values: { title: 'B' } } },
            ],
          }
        },
      },
    },
  })

  await nextArchiveTurn()
  const archiveAttribute = `[${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`
  assert.equal(groupA.querySelectorAll(archiveAttribute).length, 1)
  assert.equal(groupB.querySelectorAll(archiveAttribute).length, 1)
  assert.equal(root.querySelectorAll(archiveAttribute).length, 2)
  assert.equal(document.body.children.some((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null), false)
  controller.dispose()
})

function nextArchiveTurn() {
  return new Promise((resolve) => setImmediate(resolve))
}

test('归档入口使用 12px 文本，模态框为每个会话显示彩色 Agent 标签', async () => {
  clearSessionAdapters()
  replaceSessionAdapters([
    { sessionId: 'archived-codex', adapterId: 'codex' },
    { sessionId: 'archived-claude', adapterId: 'claude-code' },
  ])
  const header = workspaceHeader('workspace-a')
  const more = new FakeArchiveElement('button')
  more.textContent = '展开其余 27 个会话'
  const group = new FakeArchiveElement('section')
  group.append(header, more)
  const document = new FakeArchiveDocument(group)
  const controller = startWorkspaceSessionArchiveDom({
    document,
    remote: {
      workspace: {
        async *follow() {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/work', sessionIds: ['archived-codex', 'archived-claude', 'archived-native'] }], archivedSessionIds: ['archived-codex', 'archived-claude', 'archived-native'] } }
        },
      },
      session: {
        async list() {
          return {
            items: [
              { sessionId: 'archived-codex', updatedAt: 3, cwd: '/work', projections: { values: { title: 'Codex 会话' } } },
              { sessionId: 'archived-claude', updatedAt: 2, cwd: '/work', projections: { values: { title: 'Claude 会话' } } },
              { sessionId: 'archived-native', updatedAt: 1, cwd: '/work', projections: { values: { title: '原生会话' } } },
            ],
          }
        },
      },
    },
  })

  await nextArchiveTurn()
  const entry = group.children.find((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null)
  assert.equal(entry.style.fontSize, '12px')

  entry.listeners.get('click')()
  await nextArchiveTurn()
  await nextArchiveTurn()
  assert.equal(document.body.children.some((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE) !== null), true)

  const badges = document.querySelectorAll(`[${WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE}]`)
  assert.deepEqual(badges.map((badge) => ({
    adapterId: badge.getAttribute(WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE),
    label: badge.textContent,
    color: badge.style.color,
    background: badge.style.background,
  })), [
    { adapterId: 'codex', label: 'Codex', color: '#10a37f', background: 'color-mix(in srgb, #10a37f 14%, transparent)' },
    { adapterId: 'claude-code', label: 'Claude Code', color: '#d97757', background: 'color-mix(in srgb, #d97757 14%, transparent)' },
    { adapterId: 'dsh', label: 'DeepSeek Harness', color: '#2563eb', background: 'color-mix(in srgb, #2563eb 14%, transparent)' },
  ])
  controller.dispose()
  clearSessionAdapters()
})

test('归档会话行显示标题、类型标签、创建时间和归档时间，取消归档为图标按钮', async () => {
  clearSessionAdapters()
  replaceSessionAdapters([{ sessionId: 'archived-codex', adapterId: 'codex' }])
  const header = workspaceHeader('workspace-a')
  const more = new FakeArchiveElement('button')
  more.textContent = '展开其余 27 个会话'
  const group = new FakeArchiveElement('section')
  group.append(header, more)
  const document = new FakeArchiveDocument(group)
  let creationStreamClosed = false
  const controller = startWorkspaceSessionArchiveDom({
    document,
    remote: {
      workspace: {
        async *follow() {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/work', sessionIds: ['archived-codex'] }], archivedSessionIds: ['archived-codex'] } }
        },
        async unarchiveSession() {},
      },
      session: {
        async list() {
          return { items: [{ sessionId: 'archived-codex', updatedAt: 1_800_000_000_000, projections: { values: { title: '修复移动端布局' } } }] }
        },
        async *follow(request) {
          assert.deepEqual(request, { address: { kind: 'session', sessionId: 'archived-codex' }, maxMessages: 1 })
          try {
            yield { type: 'snapshot', header: { createdAt: 1_700_000_000_000 } }
          } finally {
            creationStreamClosed = true
          }
        },
      },
    },
  })

  await nextArchiveTurn()
  const entry = group.children.find((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null)
  entry.listeners.get('click')()
  await nextArchiveTurn()
  await nextArchiveTurn()
  await nextArchiveTurn()

  const overlay = document.body.children.find((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE) !== null)
  const list = overlay.children[0].children[2]
  const row = list.children[0]
  const content = row.children[0]
  // 第一行只显示标题：标题独占一行，不再与标签并排。
  const title = content.children[0]
  assert.equal(title.tagName, 'STRONG')
  assert.equal(title.textContent, '修复移动端布局')
  assert.equal(title.children.length, 0)
  // Metadata includes the badge and both timestamps, wrapping when the row is narrow.
  const meta = content.children[1]
  assert.equal(meta.style.flexWrap, 'wrap')
  const badge = meta.children[0]
  assert.equal(badge.getAttribute(WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE), 'codex')
  assert.equal(badge.textContent, 'Codex')
  assert.equal(badge.style.whiteSpace, 'nowrap')
  const createdAt = meta.children[1]
  assert.match(createdAt.textContent, /^创建时间：\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/u)
  assert.equal(createdAt.style.whiteSpace, 'nowrap')
  const archivedAt = meta.children[2]
  assert.match(archivedAt.textContent, /^归档时间：\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/u)
  assert.equal(archivedAt.style.whiteSpace, 'nowrap')
  assert.equal(creationStreamClosed, true, 'the metadata read closes its follow stream after the opening snapshot')
  // 取消归档改为图标按钮：无文字、保留无障碍名称、内含 DSH 原生取消归档图形。
  const restore = row.children[1]
  assert.equal(restore.textContent, '')
  assert.equal(restore.getAttribute('aria-label'), '取消归档')
  assert.equal(restore.title, '取消归档')
  const icon = restore.children[0]
  assert.equal(icon.tagName, 'SVG')
  assert.equal(icon.getAttribute('viewBox'), '0 0 20 20')
  assert.deepEqual(icon.children.map((path) => path.getAttribute('d') !== null), [true, true])
  controller.dispose()
  clearSessionAdapters()
})

test('远端虚拟工作区按原生 Store 快照显示归档入口并可取消归档', async () => {
  const virtualWorkspaceId = 'codingns:peer-host:v1:workspace:peer-1:workspace-1'
  const virtualSessionId = 'codingns:peer-host:v1:session:peer-1:session-archived'
  const header = workspaceHeader(virtualWorkspaceId)
  const more = new FakeArchiveElement('button')
  more.textContent = '展开其余 3 个会话'
  const group = new FakeArchiveElement('section')
  group.append(header, more)
  const document = new FakeArchiveDocument(group)
  const unarchiveCalls: string[] = []
  const events: string[] = []
  const nativeSnapshot = {
    items: [{ workspaceId: virtualWorkspaceId, path: '/remote/project', title: '远端工作区', sessionIds: [virtualSessionId] }],
    archivedSessionIds: ['local-archived', virtualSessionId],
  }
  const controller = startWorkspaceSessionArchiveDom({
    document,
    readNativeWorkspaceSnapshot: () => nativeSnapshot,
    onSessionUnarchived: async (sessionId) => {
      events.push(`notify:${sessionId}`)
      await nextArchiveTurn()
      events.push('notified')
    },
    remote: {
      workspace: {
        // `workspace/follow` 只有本机基线：远端虚拟工作区必须来自原生 Store 快照。
        async *follow() {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'local-workspace', path: '/work', sessionIds: [] }], archivedSessionIds: ['local-archived'] } }
        },
        async unarchiveSession(input: { sessionId: string }) { unarchiveCalls.push(input.sessionId) },
      },
      session: {
        async list() {
          events.push('list')
          return { items: [{ sessionId: virtualSessionId, updatedAt: 1_800_000_000_000, cwd: '/remote/project', projections: { values: { title: '远端归档会话' } } }] }
        },
      },
    },
  })

  await nextArchiveTurn()
  const entry = group.children.find((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null)
  assert.equal(entry.textContent, '已归档的会话 1')

  entry.listeners.get('click')()
  await nextArchiveTurn()
  await nextArchiveTurn()
  const row = document.querySelectorAll(`[${WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE}]`)
  assert.deepEqual(row.map((badge) => badge.getAttribute(WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE)), ['dsh'])

  const restore = document.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === '取消归档')
  assert.equal(restore.textContent, '')
  assert.equal(restore.children[0].tagName, 'SVG')
  restore.listeners.get('click')()
  await nextArchiveTurn()
  await nextArchiveTurn()
  assert.deepEqual(unarchiveCalls, [virtualSessionId])
  // 聚合通知先兑现，随后才重读归档摘要，避免入口计数停留在旧值。
  assert.deepEqual(events.slice(-3), [`notify:${virtualSessionId}`, 'notified', 'list'])
  controller.dispose()
})

test('已排队等待重启删除的归档会话显示“下次重启后彻底删除”标签并支持在弹窗中取消', async () => {
  clearSessionAdapters()
  const header = workspaceHeader('workspace-a')
  const more = new FakeArchiveElement('button')
  more.textContent = '展开其余 3 个会话'
  const group = new FakeArchiveElement('section')
  group.append(header, more)
  const document = new FakeArchiveDocument(group)
  const cancelCalls: string[] = []
  let archivedIds = ['queued-del-1']
  const controller = startWorkspaceSessionArchiveDom({
    document,
    isPendingDeletion: (id) => id === 'queued-del-1',
    onCancelPendingDeletion: async (id) => {
      cancelCalls.push(id)
      archivedIds = []
      return { cancelled: true, unarchived: true }
    },
    remote: {
      workspace: {
        async *follow() {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/work', sessionIds: ['queued-del-1'] }], archivedSessionIds: archivedIds } }
        },
        async unarchiveSession() {},
      },
      session: {
        async list() {
          return { items: [{ sessionId: 'queued-del-1', updatedAt: 1_800_000_000_000, projections: { values: { title: '待重启删除对话' } } }] }
        },
      },
    },
  })

  await nextArchiveTurn()
  const entry = group.children.find((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null)
  entry.listeners.get('click')()
  await nextArchiveTurn()
  await nextArchiveTurn()

  const overlay = document.body.children.find((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE) !== null)
  const list = overlay.children[0].children[2]
  const row = list.children[0]
  const badge = collectArchiveNodes(row).find((node) => node.getAttribute('data-codingns-session-archive-pending-delete') === 'queued-del-1')
  assert.equal(badge?.textContent, '下次重启后彻底删除')

  const cancelBtn = collectArchiveNodes(row).find((node) => node.getAttribute('data-codingns-session-archive-cancel-delete') === 'queued-del-1')
  assert.equal(cancelBtn?.textContent, '取消删除')
  await cancelBtn.listeners.get('click')()
  assert.deepEqual(cancelCalls, ['queued-del-1'])
  assert.equal(list.children.length, 0)
  controller.dispose()
})

test('归档入口在重复扫描时原地复用节点且忽略对话流无关 DOM 变动', async () => {
  const header = workspaceHeader('workspace-a')
  const more = new FakeArchiveElement('button')
  more.textContent = '展开其余 3 个会话'
  const group = new FakeArchiveElement('section')
  group.setAttribute('role', 'tree')
  group.append(header, more)
  const conversation = new FakeArchiveElement('div')
  conversation.setAttribute('data-conversation-session', 'session-live')
  const streamChunk = new FakeArchiveElement('p')
  conversation.appendChild(streamChunk)
  const chatButton = new FakeArchiveElement('button')
  Object.defineProperty(chatButton, 'textContent', { get() { assert.fail('归档扫描读取了对话按钮') } })
  conversation.appendChild(chatButton)

  const root = new FakeArchiveElement('div')
  root.append(group, conversation)
  const document = new FakeArchiveDocument(root)
  let observerCallback
  let disconnectCount = 0
  class SpyObserver {
    constructor(callback) { observerCallback = callback }
    observe() {}
    disconnect() { disconnectCount += 1 }
  }

  let queryButtonsCalls = 0
  let headerScans = 0
  const originalQueryAll = document.querySelectorAll.bind(document)
  document.querySelectorAll = (selector) => {
    if (selector === 'button') queryButtonsCalls += 1
    if (selector === '[role="tree"]') return [group]
    if (selector === '[role="treeitem"][aria-expanded]') headerScans++
    return originalQueryAll(selector)
  }

  const controller = startWorkspaceSessionArchiveDom({
    document,
    MutationObserver: SpyObserver,
    remote: {
      workspace: {
        async *follow() {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'workspace-a', path: '/work', sessionIds: ['s1'] }], archivedSessionIds: ['s1'] } }
        },
        async unarchiveSession() {},
      },
      session: {
        async list() {
          return { items: [{ sessionId: 's1', updatedAt: 1_800_000_000_000, cwd: '/work', projections: { values: { title: '归档会话' } } }] }
        },
      },
    },
  })

  await nextArchiveTurn()
  const initialEntry = group.children.find((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null)
  assert.ok(initialEntry)
  const baselineQueryCalls = queryButtonsCalls
  const baselineDisconnects = disconnectCount
  assert.equal(queryButtonsCalls, 0)
  const initialScans = headerScans
  for (const name of ['data-codingns-session-logo', 'data-codingns-peer-host-tag', 'data-codingns-cross-host-agent-tag', 'data-codingns-peer-host-dismiss']) {
    const badge = new FakeArchiveElement('span')
    badge.setAttribute(name, '')
    observerCallback([{ type: 'childList', target: group, addedNodes: [badge], removedNodes: [] }])
  }
  for (const role of ['tooltip', 'status']) {
    const tip = new FakeArchiveElement('span')
    tip.setAttribute('role', role)
    observerCallback([{ type: 'childList', target: group, addedNodes: [], removedNodes: [tip] }])
  }
  observerCallback([{ type: 'childList', target: header, addedNodes: [new FakeArchiveElement('span')], removedNodes: [] }])
  await nextArchiveTurn()
  assert.equal(headerScans, initialScans)
  observerCallback([{ type: 'childList', target: header, addedNodes: [more], removedNodes: [] }])
  await nextArchiveTurn()
  assert.equal(headerScans, initialScans + 1)

  // 模拟任务流式输出期间对话区高频追加节点：必须被完全忽略。
  const addedTextContainer = new FakeArchiveElement('span')
  conversation.appendChild(addedTextContainer)
  observerCallback([{
    type: 'childList',
    target: conversation,
    addedNodes: [addedTextContainer],
    removedNodes: [],
  }])
  await nextArchiveTurn()
  assert.equal(queryButtonsCalls, baselineQueryCalls, '对话区流式变更不应触发归档入口扫描')
  assert.equal(disconnectCount, baselineDisconnects, '未发生 DOM 写入时不应断开重连观察器')

  // 即使侧栏树发生有效变动并触发重扫，只要位置与数量未变，归档节点必须原地复用且零 DOM 写入。
  observerCallback([{
    type: 'childList',
    target: group,
    addedNodes: [new FakeArchiveElement('div')],
    removedNodes: [],
  }])
  await nextArchiveTurn()
  const entryAfterRescan = group.children.find((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null)
  assert.equal(entryAfterRescan, initialEntry, '归档入口应原地复用而不是销毁重建')
  assert.equal(disconnectCount, baselineDisconnects, '内容和位置未变化时不应改写 DOM')

  // 工作区折叠后原地更新状态而不重建节点。
  header.setAttribute('aria-expanded', 'false')
  observerCallback([{
    type: 'attributes',
    attributeName: 'aria-expanded',
    target: header,
    addedNodes: [],
    removedNodes: [],
  }])
  await nextArchiveTurn()
  assert.equal(group.children.find((child) => child.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null), initialEntry)
  assert.equal(initialEntry.hidden, true)
  assert.equal(initialEntry.style.display, 'none')
  controller.dispose()
})

test('loadWorkspaceArchivedSessions 优先使用 Host 记录的真实归档时间，而非回退到等于创建时间的 updatedAt', async () => {
  const createdAt = Date.UTC(2026, 11, 19, 10, 0)
  const recordedArchivedAt = Date.UTC(2026, 11, 20, 2, 30)
  const remoteArchivedAt = Date.UTC(2026, 11, 20, 1, 15)
  const remote = {
    workspace: {
      async *follow() {
        yield {
          type: 'baseline',
          value: {
            items: [{ workspaceId: 'ws-1', path: '/work', sessionIds: ['s-local', 's-remote', 's-legacy'] }],
            archivedSessionIds: ['s-local', 's-remote', 's-legacy'],
          },
        }
      },
    },
    session: {
      async list() {
        return {
          items: [
            // DSH 原生 session/list 不返回 archivedAt，且无 user prompt 时 updatedAt === createdAt
            { sessionId: 's-local', createdAt, updatedAt: createdAt, cwd: '/work', projections: { values: { title: '本机归档会话' } } },
            // 远端 PeerHost 投影直接携带远端 archivedAt，优先级高于本机表
            { sessionId: 's-remote', createdAt, updatedAt: createdAt, archivedAt: remoteArchivedAt, cwd: '/work', projections: { values: { title: '远端归档会话' } } },
            // 历史归档会话没有本地记录时回退到 updatedAt
            { sessionId: 's-legacy', createdAt, updatedAt: createdAt + 60_000, cwd: '/work', projections: { values: { title: '历史归档会话' } } },
          ],
        }
      },
    },
  }

  const map = await loadWorkspaceArchivedSessions(remote, () => Date.UTC(2026, 11, 20, 8, 0), async () => ({
    's-local': recordedArchivedAt,
  }))
  const items = map.get('ws-1') ?? []
  assert.deepEqual(
    items.map((item) => ({ id: item.sessionId, archivedAt: item.archivedAt })),
    [
      { id: 's-local', archivedAt: recordedArchivedAt },
      { id: 's-remote', archivedAt: remoteArchivedAt },
      { id: 's-legacy', archivedAt: createdAt + 60_000 },
    ],
  )

  // 最新实时拉取到的记录优先级高于旧快照中的 session.archivedAt
  const fresher = await loadWorkspaceArchivedSessions(remote, () => Date.UTC(2026, 11, 20, 8, 0), async () => ({
    's-local': recordedArchivedAt,
    's-remote': recordedArchivedAt + 120_000,
  }))
  assert.equal(fresher.get('ws-1')?.find((item) => item.sessionId === 's-remote')?.archivedAt, recordedArchivedAt + 120_000)

  // readArchiveTimestamps 抛错时不影响归档列表加载，平滑回退到 updatedAt
  const fallback = await loadWorkspaceArchivedSessions(remote, () => Date.UTC(2026, 11, 20, 8, 0), async () => {
    throw new Error('RPC unavailable')
  })
  assert.equal(fallback.get('ws-1')?.find((item) => item.sessionId === 's-local')?.archivedAt, createdAt)
})

function workspaceHeader(workspaceId) {
  const header = new FakeArchiveElement('div')
  header.setAttribute('role', 'treeitem')
  header.setAttribute('aria-expanded', 'true')
  Object.defineProperty(header, '__reactFiber$archive', {
    value: { memoizedProps: { group: { workspaceId } } },
  })
  return header
}

class FakeArchiveElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase()
    this.children = []
    this.parentElement = null
    this.attributes = new Map()
    this.style = {}
    this.hidden = false
    this.textContent = ''
    this.value = ''
    this.listeners = new Map()
  }

  setAttribute(name, value) { this.attributes.set(name, value) }
  getAttribute(name) { return this.attributes.get(name) ?? null }
  closest(selector) {
    let current = this
    while (current !== null) {
      if (selector.split(',').some((part) => {
        const value = part.trim()
        const match = /^\[([^=\]]+)(?:="([^"]*)")?\]$/u.exec(value)
        if (match === null) return false
        const actual = current.getAttribute(match[1])
        return actual !== null && (match[2] === undefined || actual === match[2])
      })) return current
      current = current.parentElement
    }
    return null
  }
  querySelectorAll(selector) {
    const nodes = collectArchiveNodes(this)
    if (selector === 'button') return nodes.filter((node) => node.tagName === 'BUTTON')
    if (selector === '[role="treeitem"]') return nodes.filter((node) => node.getAttribute('role') === 'treeitem')
    if (selector === `[${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`) return nodes.filter((node) => node.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null)
    if (selector === `[${WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE}]`) return nodes.filter((node) => node.getAttribute(WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE) !== null)
    return []
  }
  append(...children) { for (const child of children) this.appendChild(child) }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child }
  replaceChildren() { this.children = [] }
  insertBefore(child, before) {
    child.parentElement = this
    const index = before === null ? -1 : this.children.indexOf(before)
    if (index < 0) this.children.push(child)
    else this.children.splice(index, 0, child)
    return child
  }
  addEventListener(name, handler) { this.listeners.set(name, handler) }
  focus() {}
  remove() {
    if (this.parentElement === null) return
    const index = this.parentElement.children.indexOf(this)
    if (index >= 0) this.parentElement.children.splice(index, 1)
    this.parentElement = null
  }
  replaceWith(node) {
    if (this.parentElement === null) return
    const index = this.parentElement.children.indexOf(this)
    node.parentElement = this.parentElement
    if (index >= 0) this.parentElement.children[index] = node
    this.parentElement = null
  }
}

class FakeArchiveDocument {
  constructor(group) {
    this.body = new FakeArchiveElement('body')
    this.documentElement = new FakeArchiveElement('html')
    this.body.appendChild(group)
  }

  createElement(tagName) { return new FakeArchiveElement(tagName) }

  createElementNS(_namespace, tagName) { return new FakeArchiveElement(tagName) }

  querySelectorAll(selector) {
    const nodes = collectArchiveNodes(this.body)
    if (selector === 'button') return nodes.filter((node) => node.tagName === 'BUTTON')
    if (selector === '[role="treeitem"][aria-expanded]') return nodes.filter((node) => node.getAttribute('role') === 'treeitem' && node.getAttribute('aria-expanded') !== null)
    if (selector === `[${WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE}]`) return nodes.filter((node) => node.getAttribute(WORKSPACE_SESSION_ARCHIVE_ATTRIBUTE) !== null)
    if (selector === `[${WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE}]`) return nodes.filter((node) => node.getAttribute(WORKSPACE_SESSION_ARCHIVE_AGENT_ATTRIBUTE) !== null)
    return []
  }

  querySelector(selector) {
    if (selector === `[${WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE}]`) {
      return collectArchiveNodes(this.body).find((node) => node.getAttribute(WORKSPACE_SESSION_ARCHIVE_MODAL_ATTRIBUTE) !== null) ?? null
    }
    return null
  }
}

function collectArchiveNodes(root) {
  return [root, ...root.children.flatMap((child) => collectArchiveNodes(child))]
}
