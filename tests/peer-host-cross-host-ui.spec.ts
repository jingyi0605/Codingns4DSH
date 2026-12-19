import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createVirtualSessionId } from '../src/shared/contracts/peer-host.js'
import type { CrossHostAgentHostOption, CrossHostSessionBinding } from '../src/shared/contracts/cross-host-agent.js'
import {
  clearAgentMenuReopen,
  markAgentMenuReopen,
  pendingAgentMenuReopenSessionId,
  registerCrossHostAgentSwitcher,
  shouldReopenAgentMenu,
  useCrossHostAgentHost,
  type CrossHostAgentHostState,
} from '../src/client/cross-host-agent-selector.js'
import { AgentSlot, beginHostSwitch, finishHostSwitch, leaveAgentMenuGhost, rememberHostPick, removeAgentMenuGhost } from '../src/client/cli-slots.js'
import {
  getCrossHostBindings,
  isCrossHostBlankSession,
  resetCrossHostClientStores,
  setCrossHostAgentHosts,
  setCrossHostBindings,
} from '../src/client/cross-host-bindings-store.js'
import { refreshPeerHostNativeSessions } from '../src/client/peer-host-native-store-projection.js'
import { resolveCodingNsTranslator, type CodingNsLocale } from '../src/client/locale.js'
import {
  PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE,
  startPeerHostWorkspaceTag,
} from '../src/client/peer-host-workspace-tag.js'

const zhTranslator = resolveCodingNsTranslator()
const locale: CodingNsLocale = {
  bind: () => zhTranslator,
  getSnapshot: () => 'zh-CN',
  subscribe: () => () => undefined,
} as unknown as CodingNsLocale

class MiniElement {
  readonly attributes = new Map<string, string>()
  readonly dataset: Record<string, string> = {}
  readonly style: Record<string, string> = {}
  readonly children: MiniElement[] = []
  parentElement: MiniElement | null = null
  textContent = ''
  title = ''
  isConnected = true

  readonly tagName: string
  constructor(tagName: string) {
    this.tagName = tagName
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  append(...nodes: MiniElement[]): void {
    for (const node of nodes) {
      node.parentElement = this
      this.children.push(node)
    }
  }

  remove(): void {
    if (this.parentElement === null) return
    const idx = this.parentElement.children.indexOf(this)
    if (idx >= 0) this.parentElement.children.splice(idx, 1)
    this.parentElement = null
  }

  matchesSelector(selector: string): boolean {
    if (selector === '[role="treeitem"][aria-selected]') {
      return this.getAttribute('role') === 'treeitem' && this.attributes.has('aria-selected')
    }
    if (selector === '[role="treeitem"][aria-expanded]') {
      return this.getAttribute('role') === 'treeitem' && this.attributes.has('aria-expanded')
    }
    const attrMatch = /^\[([a-z0-9-]+)\]$/iu.exec(selector)
    if (attrMatch !== null) return this.attributes.has(attrMatch[1]!)
    return false
  }

  querySelectorAll(selector: string): MiniElement[] {
    const found: MiniElement[] = []
    const walk = (node: MiniElement): void => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function renderHostState(sessionId: string): ReturnType<typeof JSON.parse> {
  const Probe = (): ReturnType<typeof createElement> => {
    const state = useCrossHostAgentHost(sessionId, locale)
    return createElement('pre', null, JSON.stringify(state === null ? null : { ...state, select: undefined }))
  }
  const html = renderToStaticMarkup(createElement(Probe))
  return JSON.parse(html.replace(/^<pre>/u, '').replace(/<\/pre>$/u, '').replace(/&quot;/gu, '"'))
}

test('useCrossHostAgentHost stays null for single-host users and reports host, color and choices for multi-host users', () => {
  resetCrossHostClientStores()
  const noopManagement = {
    async createCrossHostSession(): Promise<CrossHostSessionBinding> {
      throw new Error('unexpected')
    },
  }
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: noopManagement,
    resolveWorkspaceForSession: (sessionId) => sessionId === 'sess-1'
      ? { workspaceHostId: 'local', workspaceId: 'ws-local' }
      : { workspaceHostId: 'peer-1', workspaceId: 'ws-p1' },
  })

  try {
    // 1. Single-host (only local host): no heading, no color
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
    ])
    assert.equal(renderHostState('sess-1'), null)

    // 2. Multi-host: local session reports local host, remote session reports the Peerhost color
    const hosts: readonly CrossHostAgentHostOption[] = [
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', color: '#10b981', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-old', displayName: 'Old Box', status: 'ready', supportsCrossHost: false },
    ]
    setCrossHostAgentHosts(hosts)
    const localState = renderHostState('sess-1')
    assert.equal(localState.currentHostId, 'local')
    assert.equal(localState.remote, false)
    assert.equal(localState.canSwitch, true)
    assert.deepEqual(localState.choices.map((item: { hostId: string; disabled: boolean }) => [item.hostId, item.disabled]), [
      ['local', true],
      ['peer-1', false],
      ['peer-old', true],
    ])

    const remoteSessionId = createVirtualSessionId('peer-1', 'remote-blank')
    const remoteState = renderHostState(remoteSessionId)
    assert.equal(remoteState.currentHostId, 'peer-1')
    assert.equal(remoteState.currentName, 'Linux Dev')
    assert.equal(remoteState.color, '#10b981')
    assert.equal(remoteState.remote, true)

    // 3. Cross-host binding: the Agent runs locally while the workspace lives on the Peerhost
    setCrossHostBindings([{
      bindingId: 'b-1',
      agentHostId: 'local',
      agentSessionId: 'local-cross-1',
      agentScratchWorkspaceId: 'scratch-1',
      agentScratchCwd: '/tmp/s1',
      uiSessionId: 'local-cross-1',
      workspaceHostId: 'peer-1',
      workspaceId: 'ws-p1',
      workspacePath: '/srv/app',
      workspacePlatform: 'linux',
      workspaceAnchorSessionId: 'anchor-p1',
      createdAt: 1,
      updatedAt: 1,
    }])
    const boundState = renderHostState('local-cross-1')
    assert.equal(boundState.currentHostId, 'local')
    assert.equal(boundState.remote, false)

    // 4. Without a registered switcher there is nothing to show
    disposeSwitcher()
    assert.equal(renderHostState('sess-1'), null)
  } finally {
    disposeSwitcher()
    resetCrossHostClientStores()
  }
})

test('AgentSlot 在 Agent 跑在 Peerhost 上时显示主机名一体胶囊，本机会话不显示', () => {
  resetCrossHostClientStores()
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, textContent: '' }),
      head: { appendChild: () => undefined },
    },
  })
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { async createCrossHostSession(): Promise<CrossHostSessionBinding> { throw new Error('unexpected') } },
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', color: '#10b981', status: 'ready', supportsCrossHost: true },
    ])
    const rpc = { call: async () => ({ ok: false, error: { code: 'E', message: 'stub' } }) }
    const render = (sessionId: string): string => renderToStaticMarkup(createElement(AgentSlot, {
      sessionId,
      rpc: rpc as never,
      locale: locale as never,
      useSession: (selector: (value: never) => unknown) => selector({ sessionId, running: false } as never),
    } as never))

    const remoteHtml = render(createVirtualSessionId('peer-1', 'remote-blank'))
    assert.match(remoteHtml, /data-codingns-agent-host="peer-1"/)
    // 宽屏和窄屏都是一体胶囊：按钮带远程标记与主机配色变量，第一个子元素是主机名，排在适配器图标左侧。
    // 胶囊已经标明主机，名称不再单独上色。
    assert.doesNotMatch(remoteHtml, /codingns4dsh-agent-label" style="[^"]*color:/)
    assert.match(remoteHtml, /class="codingns4dsh-agent-trigger"[^>]*data-agent-host-remote="true"[^>]*style="[^"]*--codingns4dsh-agent-host-color:#10b981[^"]*"><span class="codingns4dsh-agent-host-chip" aria-hidden="true" style="[^"]*">Linux Dev<\/span>/)
    assert.match(remoteHtml, /aria-label="[^"]*Linux Dev/)

    // 本机会话只保留适配器图标，不显示主机名，也不套胶囊。
    const localHtml = render('sess-local')
    assert.match(localHtml, /data-codingns-agent-host="local"/)
    assert.doesNotMatch(localHtml, /codingns4dsh-agent-label" style="[^"]*color:/)
    assert.doesNotMatch(localHtml, /codingns4dsh-agent-host-chip|data-agent-host-remote|--codingns4dsh-agent-host-color/)

    // 只有本机一台主机时同样不显示，单机用户界面保持原样。
    setCrossHostAgentHosts([{ hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true }])
    assert.doesNotMatch(render('sess-local'), /codingns4dsh-agent-host-chip/)
  } finally {
    disposeSwitcher()
    resetCrossHostClientStores()
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', originalDocument)
  }
})

test('切换 Peerhost 会在目标会话打上「重新展开 Agent 下拉」标记并跳转，用户关闭后标记失效', async () => {
  resetCrossHostClientStores()
  clearAgentMenuReopen()
  const created: CrossHostSessionBinding = {
    bindingId: 'b-new',
    agentHostId: 'peer-1',
    agentSessionId: 'agent-sess',
    agentScratchWorkspaceId: 'scratch',
    agentScratchCwd: '/tmp/scratch',
    uiSessionId: createVirtualSessionId('peer-1', 'agent-sess'),
    workspaceHostId: 'local',
    workspaceId: 'ws-local',
    workspacePath: '/srv/app',
    workspacePlatform: 'linux',
    workspaceAnchorSessionId: 'anchor',
    createdAt: 1,
    updatedAt: 1,
  }
  const requests: unknown[] = []
  const navigated: string[] = []
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { async createCrossHostSession(input) { requests.push(input); return created } },
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
    onNavigateSession: (id) => { navigated.push(id) },
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', status: 'ready', supportsCrossHost: true },
    ])
    let captured: CrossHostAgentHostState | null = null
    const Probe = (): ReturnType<typeof createElement> => {
      captured = useCrossHostAgentHost('sess-1', locale)
      return createElement('span')
    }
    renderToStaticMarkup(createElement(Probe))
    assert.ok(captured !== null)
    const createdSessionId = await (captured as CrossHostAgentHostState).select('peer-1')

    assert.equal(createdSessionId, created.uiSessionId)
    assert.equal(requests.length, 1)
    assert.deepEqual(navigated, [created.uiSessionId])
    assert.equal(isCrossHostBlankSession(created.uiSessionId), true)
    assert.equal(shouldReopenAgentMenu(created.uiSessionId), true)
    assert.equal(shouldReopenAgentMenu('sess-1'), false)
    clearAgentMenuReopen()
    assert.equal(shouldReopenAgentMenu(created.uiSessionId), false)
  } finally {
    disposeSwitcher()
    clearAgentMenuReopen()
    resetCrossHostClientStores()
  }
})

test('新建会话时可以从 Peerhost 滑回工作区所在主机：换成工作区里的普通空白会话并解除跨 Host 绑定', async () => {
  resetCrossHostClientStores()
  clearAgentMenuReopen()
  const crossUiSessionId = createVirtualSessionId('peer-1', 'agent-sess')
  setCrossHostBindings([{
    bindingId: 'b-blank',
    agentHostId: 'peer-1',
    agentSessionId: 'agent-sess',
    agentScratchWorkspaceId: 'scratch',
    agentScratchCwd: '/tmp/scratch',
    uiSessionId: crossUiSessionId,
    workspaceHostId: 'local',
    workspaceId: 'ws-local',
    workspacePath: '/srv/app',
    workspacePlatform: 'linux',
    workspaceAnchorSessionId: 'anchor',
    createdAt: 1,
    updatedAt: 1,
  }])
  const crossRequests: unknown[] = []
  const workspaceRequests: unknown[] = []
  const createdEvents: unknown[] = []
  const navigated: string[] = []
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: {
      async createCrossHostSession(input) { crossRequests.push(input); throw new Error('unexpected') },
      async createWorkspaceSession(input) { workspaceRequests.push(input); return { uiSessionId: 'ws-blank-new' } },
    },
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
    onWorkspaceSessionCreated: (created) => { createdEvents.push(created) },
    onNavigateSession: (id) => { navigated.push(id) },
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', status: 'ready', supportsCrossHost: true },
    ])
    let captured: CrossHostAgentHostState | null = null
    const Probe = (): ReturnType<typeof createElement> => {
      captured = useCrossHostAgentHost(crossUiSessionId, locale)
      return createElement('span')
    }
    renderToStaticMarkup(createElement(Probe))
    assert.ok(captured !== null)
    const state = captured as CrossHostAgentHostState
    assert.equal(state.currentHostId, 'peer-1')
    assert.equal(state.workspaceHostId, 'local')
    assert.deepEqual(state.choices.map((item) => [item.hostId, item.disabled]), [
      ['local', false],
      ['peer-1', true],
    ])

    await state.select('local')

    assert.deepEqual(crossRequests, [])
    assert.deepEqual(workspaceRequests, [{
      workspaceHostId: 'local',
      workspaceId: 'ws-local',
      discardCrossHostUiSessionId: crossUiSessionId,
    }])
    assert.deepEqual(createdEvents, [{
      workspaceHostId: 'local',
      workspaceId: 'ws-local',
      uiSessionId: 'ws-blank-new',
    }])
    assert.deepEqual(navigated, ['ws-blank-new'])
    assert.deepEqual(getCrossHostBindings(), [])
    assert.equal(shouldReopenAgentMenu('ws-blank-new'), true)
  } finally {
    disposeSwitcher()
    clearAgentMenuReopen()
    resetCrossHostClientStores()
  }
})

test('普通会话已经在工作区所在主机上时，工作区主机仍是当前项，不会新建会话', async () => {
  resetCrossHostClientStores()
  const workspaceRequests: unknown[] = []
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: {
      async createCrossHostSession(): Promise<CrossHostSessionBinding> { throw new Error('unexpected') },
      async createWorkspaceSession(input) { workspaceRequests.push(input); return { uiSessionId: 'unexpected' } },
    },
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', status: 'ready', supportsCrossHost: true },
    ])
    let captured: CrossHostAgentHostState | null = null
    const Probe = (): ReturnType<typeof createElement> => {
      captured = useCrossHostAgentHost('sess-1', locale)
      return createElement('span')
    }
    renderToStaticMarkup(createElement(Probe))
    const state = captured as unknown as CrossHostAgentHostState
    assert.deepEqual(state.choices.map((item) => [item.hostId, item.disabled]), [
      ['local', true],
      ['peer-1', false],
    ])
    await state.select('local')
    assert.deepEqual(workspaceRequests, [])
  } finally {
    disposeSwitcher()
    resetCrossHostClientStores()
  }
})

test('switching PeerHost forces native session refresh past cooldown and navigates via uiWorkspace.openSession', async () => {
  resetCrossHostClientStores()
  clearAgentMenuReopen()
  const created: CrossHostSessionBinding = {
    bindingId: 'b-open-native',
    agentHostId: 'peer-1',
    agentSessionId: 'agent-sess-native',
    agentScratchWorkspaceId: 'scratch-native',
    agentScratchCwd: '/tmp/scratch-native',
    uiSessionId: createVirtualSessionId('peer-1', 'agent-sess-native'),
    workspaceHostId: 'local',
    workspaceId: 'ws-local',
    workspacePath: '/srv/app',
    workspacePlatform: 'linux',
    workspaceAnchorSessionId: 'anchor',
    createdAt: 1,
    updatedAt: 1,
  }
  let refreshCalls = 0
  let knownIds: string[] = ['sess-1']
  const opened: string[] = []
  const fakeUiContext = {
    get(name: string): unknown {
      if (name === 'sessions') {
        return {
          list: {
            getSnapshot: () => ({
              ids: knownIds,
              byId: Object.fromEntries(knownIds.map((id) => [id, { id, blank: true }])),
            }),
            subscribe: () => () => undefined,
          },
          async refresh(): Promise<void> {
            refreshCalls += 1
            // Simulate a coalesced stale refresh on the 2nd call; the 3rd follow-up pull brings in the new session.
            if (refreshCalls >= 3) knownIds = ['sess-1', created.uiSessionId]
          },
        }
      }
      if (name === 'uiWorkspace') {
        return {
          openSession(target: string): void {
            // Mirror DSH sessions.retain precondition: target must already be in sessions.list.
            assert.ok(knownIds.includes(target), `expected ${target} to be refreshed before openSession`)
            opened.push(target)
          },
        }
      }
      return undefined
    },
  }
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { async createCrossHostSession() { return created } },
    uiContext: fakeUiContext,
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', status: 'ready', supportsCrossHost: true },
    ])
    // Prime the 5-second throttle before switching hosts.
    await refreshPeerHostNativeSessions(fakeUiContext as never)
    assert.equal(refreshCalls, 1)

    let captured: CrossHostAgentHostState | null = null
    const Probe = (): ReturnType<typeof createElement> => {
      captured = useCrossHostAgentHost('sess-1', locale)
      return createElement('span')
    }
    renderToStaticMarkup(createElement(Probe))
    assert.ok(captured !== null)
    await (captured as CrossHostAgentHostState).select('peer-1')

    assert.equal(refreshCalls, 3)
    assert.deepEqual(opened, [created.uiSessionId])
    assert.equal(isCrossHostBlankSession(created.uiSessionId), true)
  } finally {
    disposeSwitcher()
    clearAgentMenuReopen()
    resetCrossHostClientStores()
  }
})

test('带重新展开标记的会话直接展开 Agent 下拉：执行主机横滑栏位于最上方且当前主机居中选中，新会话的目录到达前用转圈遮罩盖住列表且不残留角色', () => {
  resetCrossHostClientStores()
  clearAgentMenuReopen()
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: () => null,
      createElement: () => ({ dataset: {}, textContent: '' }),
      head: { appendChild: () => undefined },
    },
  })
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { async createCrossHostSession(): Promise<CrossHostSessionBinding> { throw new Error('unexpected') } },
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', color: '#10b981', status: 'ready', supportsCrossHost: true },
    ])
    const sessionId = createVirtualSessionId('peer-1', 'fresh')
    markAgentMenuReopen(sessionId)
    const rpc = { call: async () => ({ ok: false, error: { code: 'E', message: 'stub' } }) }
    const html = renderToStaticMarkup(createElement(AgentSlot, {
      sessionId,
      rpc: rpc as never,
      locale: locale as never,
      useSession: (selector: (value: never) => unknown) => selector({ sessionId, blank: true, running: false } as never),
    } as never))

    assert.match(html, /role="menu"/)
    // 加载中不再插入一行文字撑开布局，而是在列表区域上盖一层转圈遮罩。
    assert.match(html, /<div role="status" aria-label="正在加载 Agent…" data-codingns-agent-list-loading="true"[^>]*style="position:absolute;inset:0[^"]*"><span class="codingns4dsh-cli-spinner" aria-hidden="true"/)
    assert.doesNotMatch(html, />正在加载 Agent…</)
    assert.doesNotMatch(html, /切换中…/)
    // 执行主机横滑栏是下拉的第一项，同时决定角色和 Agent 来自哪台主机。
    const menu = html.slice(html.indexOf('role="menu"'))
    assert.match(menu, /^role="menu"[^>]*><div class="codingns4dsh-agent-host-bar" data-codingns-cross-host-carousel="peer-1"/)
    assert.match(menu, /role="radiogroup" aria-label="Agent 执行主机"/)
    assert.ok(menu.indexOf('codingns4dsh-agent-host-bar') < menu.indexOf('data-codingns-agent-list-loading'))
    assert.match(menu, /data-codingns-agent-list="true" aria-busy="true"/)
    assert.doesNotMatch(menu, />角色</, '目录到达前不显示任何主机的角色')
    // 所有主机横向平铺：当前主机是选中项，用它的配色加粗；其他主机灰色。
    assert.match(menu, /<button[^>]*role="radio" aria-checked="false"[^>]*data-cross-host-option="local"[^>]*>/)
    assert.match(menu, /<button[^>]*role="radio" aria-checked="true"[^>]*data-cross-host-option="peer-1"[^>]*style="[^"]*color:#10b981;font-weight:600[^"]*"[^>]*>.*?Linux Dev/)
    assert.doesNotMatch(html, /data-codingns-cross-host-popover/, '不再使用下拉弹层选择主机')
  } finally {
    disposeSwitcher()
    clearAgentMenuReopen()
    resetCrossHostClientStores()
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', originalDocument)
  }
})

test('startPeerHostWorkspaceTag injects and disposes cross-host Agent Host badges on sidebar session rows', async () => {
  resetCrossHostClientStores()
  const root = new MiniElement('body')
  const crossRow = new MiniElement('div')
  crossRow.setAttribute('role', 'treeitem')
  crossRow.setAttribute('aria-selected', 'false')
  crossRow.setAttribute('data-row-key', 'session:local-cross-1')
  const normalRow = new MiniElement('div')
  normalRow.setAttribute('role', 'treeitem')
  normalRow.setAttribute('aria-selected', 'false')
  normalRow.setAttribute('data-row-key', 'session:normal-1')
  root.append(crossRow, normalRow)

  const fakeDoc = {
    documentElement: null,
    createElement: (tag: string) => new MiniElement(tag),
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
    querySelector: (selector: string) => root.querySelector(selector),
  } as unknown as Document

  const controller = startPeerHostWorkspaceTag({
    document: fakeDoc,
    locale,
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
    ])
    setCrossHostBindings([{
      bindingId: 'b-1',
      agentHostId: 'local',
      agentSessionId: 'local-cross-1',
      agentScratchWorkspaceId: 'scratch-1',
      agentScratchCwd: '/tmp/s1',
      uiSessionId: 'local-cross-1',
      workspaceHostId: 'peer-1',
      workspaceId: 'ws-p1',
      workspacePath: '/srv/app',
      workspacePlatform: 'linux',
      workspaceAnchorSessionId: 'anchor-p1',
      createdAt: 1,
      updatedAt: 1,
    }])
    await new Promise((r) => setTimeout(r, 10))
    const badge = crossRow.querySelector(`[${PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE}]`)
    assert.ok(badge !== null)
    assert.equal(badge.textContent, '本机')
    assert.equal(normalRow.querySelector(`[${PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE}]`), null)
  } finally {
    controller.dispose()
    resetCrossHostClientStores()
  }
  assert.equal(root.querySelector(`[${PEER_HOST_CROSS_HOST_SESSION_TAG_ATTRIBUTE}]`), null)
})

test('切换主机期间 Agent 槽位被卸载时，菜单原样留在屏幕原位置，新菜单就位、点击页面或超时后移除', () => {
  clearAgentMenuReopen()
  interface FakeScrollable { scrollLeft: number; scrollTop: number }
  const listeners = new Map<string, (event: unknown) => void>()
  const appended: unknown[] = []
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body: { appendChild: (node: unknown) => { appended.push(node) } },
      addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener) },
      removeEventListener: (type: string) => { listeners.delete(type) },
    },
  })
  const createGhost = () => {
    const parts: Record<string, FakeScrollable> = {
      '.codingns4dsh-agent-host-carousel': { scrollLeft: 0, scrollTop: 0 },
      '[data-codingns-agent-list]': { scrollLeft: 0, scrollTop: 0 },
    }
    const attributes = new Map<string, string>([['role', 'menu']])
    return {
      parts,
      attributes,
      style: {} as Record<string, string>,
      removed: false,
      removeAttribute(name: string) { attributes.delete(name) },
      setAttribute(name: string, value: string) { attributes.set(name, value) },
      querySelector(selector: string) { return parts[selector] ?? null },
      remove() { this.removed = true; const index = appended.indexOf(this); if (index >= 0) appended.splice(index, 1) },
    }
  }
  let ghost = createGhost()
  const menu = {
    isConnected: true,
    getBoundingClientRect: () => ({ left: 300, top: 120, width: 238, height: 390 }),
    cloneNode: () => { ghost = createGhost(); return ghost },
    querySelector: (selector: string) => selector === '.codingns4dsh-agent-host-carousel'
      ? { scrollLeft: 120, scrollTop: 0 }
      : selector === '[data-codingns-agent-list]' ? { scrollLeft: 0, scrollTop: 40 } : null,
  }
  try {
    markAgentMenuReopen('target-session')
    leaveAgentMenuGhost(menu as never)
    assert.deepEqual(appended, [ghost])
    assert.equal(ghost.attributes.has('role'), false, '复制品不再是可操作的菜单')
    assert.equal(ghost.attributes.get('aria-hidden'), 'true')
    assert.equal(ghost.attributes.get('data-codingns-agent-menu-ghost'), 'true')
    assert.equal(ghost.style.position, 'fixed')
    assert.equal(ghost.style.left, '300px')
    assert.equal(ghost.style.top, '120px')
    assert.equal(ghost.style.width, '238px')
    assert.equal(ghost.style.height, '390px')
    assert.equal(ghost.style.pointerEvents, 'none')
    // 复制品沿用原菜单的滚动位置：横滑栏居中的主机、列表滚到的位置都不变。
    assert.equal(ghost.parts['.codingns4dsh-agent-host-carousel']!.scrollLeft, 120)
    assert.equal(ghost.parts['[data-codingns-agent-list]']!.scrollTop, 40)

    // 新菜单就位后移除，重新展开的标记保留给新会话。
    removeAgentMenuGhost()
    assert.equal(ghost.removed, true)
    assert.deepEqual(appended, [])
    assert.equal(listeners.has('pointerdown'), false)
    assert.equal(pendingAgentMenuReopenSessionId(), 'target-session')

    // 切换期间点了页面：复制品移除，同时取消重新展开。
    leaveAgentMenuGhost(menu as never)
    assert.equal(appended.length, 1)
    listeners.get('pointerdown')?.({})
    assert.deepEqual(appended, [])
    assert.equal(pendingAgentMenuReopenSessionId(), undefined)

    // 已经不在页面上的菜单不留复制品。
    leaveAgentMenuGhost({ ...menu, isConnected: false } as never)
    assert.deepEqual(appended, [])
  } finally {
    removeAgentMenuGhost()
    clearAgentMenuReopen()
    if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', originalDocument)
  }
})

function blankBinding(bindingId: string, agentSessionId: string): CrossHostSessionBinding {
  return {
    bindingId,
    agentHostId: 'peer-1',
    agentSessionId,
    agentScratchWorkspaceId: 'scratch',
    agentScratchCwd: '/tmp/scratch',
    uiSessionId: createVirtualSessionId('peer-1', agentSessionId),
    workspaceHostId: 'local',
    workspaceId: 'ws-local',
    workspacePath: '/srv/app',
    workspacePlatform: 'linux',
    workspaceAnchorSessionId: 'anchor',
    createdAt: 1,
    updatedAt: 1,
  }
}

test('切换主机期间用户关掉了 Agent 下拉，新会话建好后不再自动展开', async () => {
  resetCrossHostClientStores()
  clearAgentMenuReopen()
  const created = blankBinding('b-closed', 'agent-closed')
  let resolveCreate: (value: CrossHostSessionBinding) => void = () => undefined
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { createCrossHostSession: () => new Promise((resolve) => { resolveCreate = resolve }) },
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
    onNavigateSession: () => undefined,
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', status: 'ready', supportsCrossHost: true },
    ])
    let captured: CrossHostAgentHostState | null = null
    const Probe = (): ReturnType<typeof createElement> => {
      captured = useCrossHostAgentHost('sess-1', locale)
      return createElement('span')
    }
    renderToStaticMarkup(createElement(Probe))
    const switching = (captured as unknown as CrossHostAgentHostState).select('peer-1')
    // 新会话还在创建时用户点了页面别处（或已选好 Agent），下拉收起。
    clearAgentMenuReopen()
    resolveCreate(created)
    assert.equal(await switching, created.uiSessionId)
    assert.equal(shouldReopenAgentMenu(created.uiSessionId), false)
  } finally {
    disposeSwitcher()
    clearAgentMenuReopen()
    resetCrossHostClientStores()
  }
})

test('新会话已经出现在原生会话列表里时直接跳转，不再拉一次完整的会话列表', async () => {
  resetCrossHostClientStores()
  clearAgentMenuReopen()
  const created = blankBinding('b-known', 'agent-known')
  let refreshCalls = 0
  const opened: string[] = []
  const knownIds = ['sess-1', created.uiSessionId]
  const fakeUiContext = {
    get(name: string): unknown {
      if (name === 'sessions') {
        return {
          list: {
            getSnapshot: () => ({ ids: knownIds, byId: Object.fromEntries(knownIds.map((id) => [id, { id }])) }),
            subscribe: () => () => undefined,
          },
          async refresh(): Promise<void> { refreshCalls += 1 },
        }
      }
      if (name === 'uiWorkspace') return { openSession(target: string): void { opened.push(target) } }
      return undefined
    },
  }
  const disposeSwitcher = registerCrossHostAgentSwitcher({
    management: { async createCrossHostSession() { return created } },
    uiContext: fakeUiContext,
    resolveWorkspaceForSession: () => ({ workspaceHostId: 'local', workspaceId: 'ws-local' }),
  })
  try {
    setCrossHostAgentHosts([
      { hostId: 'local', displayName: 'Local', status: 'ready', supportsCrossHost: true },
      { hostId: 'peer-1', displayName: 'Linux Dev', status: 'ready', supportsCrossHost: true },
    ])
    let captured: CrossHostAgentHostState | null = null
    const Probe = (): ReturnType<typeof createElement> => {
      captured = useCrossHostAgentHost('sess-1', locale)
      return createElement('span')
    }
    renderToStaticMarkup(createElement(Probe))
    await (captured as unknown as CrossHostAgentHostState).select('peer-1')
    assert.equal(refreshCalls, 0)
    assert.deepEqual(opened, [created.uiSessionId])
  } finally {
    disposeSwitcher()
    clearAgentMenuReopen()
    resetCrossHostClientStores()
  }
})

test('切换主机期间选好的 Agent 在新会话建好后写入新会话；切换失败时丢弃并要求重新展开下拉', async () => {
  const calls: { method: string; payload: Record<string, unknown> }[] = []
  const rpc = {
    async call(_channel: string, method: string, payload: Record<string, unknown>) {
      calls.push({ method, payload })
      return { ok: true, value: { adapterId: payload.adapterId } }
    },
  }
  const sessionSets = (): Record<string, unknown>[] => calls.filter((item) => item.method === 'cli/session/set').map((item) => item.payload)

  // 新会话还在创建：先记下，不写任何会话。
  beginHostSwitch()
  rememberHostPick('peer-1', rpc as never, { adapterId: 'codex', roleSlug: '' })
  assert.deepEqual(sessionSets(), [])
  assert.equal(finishHostSwitch('peer-1', 'peer-session-new'), false)
  assert.deepEqual(sessionSets(), [{ sessionId: 'peer-session-new', adapterId: 'codex', roleSlug: '' }])

  // 会话已经建好、跳转还没生效时才点选：直接写进刚建好的会话。
  rememberHostPick('peer-1', rpc as never, { adapterId: 'claude', roleSlug: '' })
  assert.deepEqual(sessionSets()[1], { sessionId: 'peer-session-new', adapterId: 'claude', roleSlug: '' })

  // 切换失败：已选的项丢弃，调用方需要重新展开下拉让用户看到错误。
  beginHostSwitch()
  rememberHostPick('peer-1', rpc as never, { adapterId: 'codex', roleSlug: '' })
  assert.equal(finishHostSwitch('peer-1', undefined), true)
  assert.equal(sessionSets().length, 2)

  // 没选任何项时失败不需要重新展开。
  beginHostSwitch()
  assert.equal(finishHostSwitch('peer-1', undefined), false)
  await Promise.resolve()
})
