import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { observeEnvironmentMount } from '../data/build/dist/client/environment-subscription-strip.js'
import {
  CLOUD_COMPUTER_OPEN_EVENT,
  startCloudComputerManagementPanel,
} from '../data/build/dist/client/cloud-computer-management-tab.js'
import {
  CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE,
  startCloudComputerSessionPreview,
} from '../data/build/dist/client/cloud-computer-session-preview.js'

class FakeElement {
  readonly children: FakeElement[] = []
  readonly style: Record<string, string> = {}
  readonly dataset: Record<string, string> = {}
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Set<(event: Event) => void>>()
  parentElement: FakeElement | null = null
  ownerDocument!: FakeDocument
  tagName: string
  textContent = ''
  innerHTML = ''
  title = ''
  value = ''
  type = ''
  src = ''
  alt = ''
  placeholder = ''
  checked = false
  required = false
  disabled = false
  hidden = false

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get lastElementChild() { return this.children.at(-1) ?? null }
  get parentNode() { return this.parentElement }
  get firstElementChild() { return this.children[0] ?? null }
  contains(node: FakeElement | null): boolean {
    return node === this || this.children.some(child => child.contains(node))
  }
  matches(selector: string): boolean {
    return selector.split(', ').some(part => matches(this, part))
  }
  closest(selector: string): FakeElement | null {
    return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null
  }
  appendChild(node: FakeElement) {
    node.remove()
    this.append(node)
    return node
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  get nextSibling(): FakeElement | null {
    if (this.parentElement === null) return null
    const idx = this.parentElement.children.indexOf(this)
    return idx >= 0 ? (this.parentElement.children[idx + 1] ?? null) : null
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parentElement = this
      node.ownerDocument = this.ownerDocument
      this.children.push(node)
    }
  }

  insertBefore(node: FakeElement, reference: FakeElement | null): FakeElement {
    node.parentElement = this
    node.ownerDocument = this.ownerDocument
    if (reference === null) {
      this.children.push(node)
      return node
    }
    const index = this.children.indexOf(reference)
    if (index >= 0) this.children.splice(index, 0, node)
    else this.children.push(node)
    return node
  }

  remove(): void {
    if (this.parentElement === null) return
    const index = this.parentElement.children.indexOf(this)
    if (index >= 0) this.parentElement.children.splice(index, 1)
    this.parentElement = null
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
    if (name === 'src') this.src = value
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
    if (name === 'src') this.src = ''
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  getBoundingClientRect() {
    if (this.tagName === 'IMG' || this.attributes.has('data-codingns-cc-canvas')) {
      return { left: 100, top: 50, width: 1000, height: 500, right: 1100, bottom: 550 }
    }
    return { left: 0, top: 0, width: 200, height: 40, right: 200, bottom: 40 }
  }

  addEventListener(name: string, listener: (event: Event) => void): void {
    const set = this.listeners.get(name) ?? new Set()
    set.add(listener)
    this.listeners.set(name, set)
  }

  removeEventListener(name: string, listener: (event: Event) => void): void {
    this.listeners.get(name)?.delete(listener)
  }

  dispatchEvent(event: Event): void {
    for (const listener of this.listeners.get(event.type) ?? []) {
      listener(event)
    }
  }

  click(): void {
    if (this.disabled) return
    const ev = Object.assign(new Event('click'), { preventDefault() {}, stopPropagation() {} })
    this.dispatchEvent(ev)
    if (this.type === 'submit' && this.parentElement !== null) {
      let cur: FakeElement | null = this.parentElement
      while (cur !== null && cur.tagName !== 'FORM') cur = cur.parentElement
      cur?.submit()
    }
  }

  submit(): void {
    const ev = Object.assign(new Event('submit'), { preventDefault() {}, stopPropagation() {} })
    this.dispatchEvent(ev)
  }

  querySelector<T extends FakeElement = FakeElement>(selector: string): T | null {
    for (const child of this.children) {
      if (matches(child, selector)) return child as T
      const nested = child.querySelector<T>(selector)
      if (nested !== null) return nested
    }
    return null
  }

  querySelectorAll<T extends FakeElement = FakeElement>(selector: string): T[] {
    const out: T[] = []
    for (const child of this.children) {
      if (matches(child, selector)) out.push(child as T)
      out.push(...child.querySelectorAll<T>(selector))
    }
    return out
  }
}

class FakeWindow extends EventEmitter {
  override addEventListener(name: string, listener: (event: Event) => void): void { this.on(name, listener) }
  override removeEventListener(name: string, listener: (event: Event) => void): void { this.off(name, listener) }
  dispatchEvent(event: Event): boolean { this.emit(event.type, event); return true }
}

class FakeDocument {
  readonly body = new FakeElement('body')
  readonly documentElement = new FakeElement('html')
  readonly defaultView = new FakeWindow()

  constructor() {
    this.body.ownerDocument = this
    this.documentElement.ownerDocument = this
  }

  createElement(tag: string): FakeElement {
    const el = new FakeElement(tag)
    el.ownerDocument = this
    return el
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return this.createElement(tag)
  }

  querySelector<T extends FakeElement = FakeElement>(selector: string): T | null {
    return this.body.querySelector<T>(selector)
  }

  querySelectorAll<T extends FakeElement = FakeElement>(selector: string): T[] {
    return this.body.querySelectorAll<T>(selector)
  }
}

function matches(node: FakeElement, selector: string): boolean {
  if (selector === '*') return true
  const classPart = /^\[class\*="([^"]+)"\]$/u.exec(selector)
  if (classPart) return node.attributes.get('class')?.includes(classPart[1]!) === true
  const exactAttr = /^\[([^=\]]+)="([^"]+)"\]$/u.exec(selector)
  if (exactAttr !== null) return node.attributes.get(exactAttr[1]!) === exactAttr[2]
  const attr = /^\[([^\]]+)\]$/u.exec(selector)
  if (attr !== null) return node.attributes.has(attr[1]!)
  return node.tagName === selector.toUpperCase()
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 15))
}

test('环境订阅条忽略侧栏与悬停浮层，支持旧版卡片延迟挂载、原生锚点替换与恢复', () => {
  const dom = new FakeDocument()
  const host = dom.createElement('div')
  const tree = dom.createElement('div')
  tree.setAttribute('role', 'tree')
  const conv = dom.createElement('section')
  conv.setAttribute('data-conversation-session', 'a')
  dom.body.append(tree, conv)
  let frame: FrameRequestCallback | undefined
  Object.assign(dom.defaultView, {
    requestAnimationFrame(fn: FrameRequestCallback) { frame = fn; return 1 },
    cancelAnimationFrame() { frame = undefined },
  })
  const flush = () => {
    const run = frame
    frame = undefined
    assert.ok(run)
    run(0)
  }
  let notify: MutationCallback
  const previous = globalThis.MutationObserver
  globalThis.MutationObserver = class {
    constructor(callback: MutationCallback) { notify = callback }
    observe() {}
    disconnect() {}
  } as never
  const change = (target: FakeElement, addedNodes: FakeElement[], removedNodes: FakeElement[] = []) => {
    notify([{ type: 'childList', target, addedNodes, removedNodes }] as never, {} as MutationObserver)
  }
  let scans = 0
  const query = dom.querySelectorAll.bind(dom)
  dom.querySelectorAll = selector => { scans++; return query(selector) }
  const mount = observeEnvironmentMount(dom as never, host as never)
  try {
    assert.equal(host.parentElement, null)
    const portal = dom.createElement('span')
    const tip = dom.createElement('span')
    tip.setAttribute('role', 'tooltip')
    tip.textContent = 'Environment'
    const baseline = scans
    for (const selector of ['[data-git-management-panel]', '[data-document-preview]', '[data-files-state="tree"]', '.xterm', 'pre', 'code']) {
      const panel = dom.createElement('div')
      panel.closest = (query: string) => query.includes(selector) ? panel : null
      const code = dom.createElement('span')
      Object.defineProperty(code, 'textContent', { get() { assert.fail('环境标题扫描进入了 ' + selector) } })
      panel.append(code)
      change(panel, [code])
    }
    const chunk = dom.createElement('div')
    chunk.querySelector = () => assert.fail('流式节点不应查询环境锚点')
    for (const marker of ['data-chat-flow-kind', 'assistantRow', 'userRow', 'data-message-bubble', 'data-composer-card']) {
      const row = dom.createElement('div')
      if (marker.startsWith('data-')) row.setAttribute(marker, '')
      else row.setAttribute('class', 'dsh_' + marker)
      const content = dom.createElement('div')
      conv.append(row)
      row.append(content)
      change(content, [chunk], [chunk])
    }
    change({ nodeType: 3, parentElement: tree } as never, [conv])
    change(dom.body, [{ tagName: 'SPAN', className: { toString() { assert.fail('SVG className 不应转为字符串') } }, getAttribute: () => null } as never])
    change(tree, [tip])
    change(dom.body, [portal], [tip])
    change(dom.body, [tip], [portal])
    change(conv, [dom.createElement('p')])
    assert.equal(frame, undefined)
    assert.equal(scans, baseline)
    const card = dom.createElement('div')
    const title = dom.createElement('span')
    title.textContent = '环境'
    card.append(title)
    conv.append(card)
    change(conv, [card])
    flush()
    const detail = dom.createElement('div')
    detail.textContent = 'project'
    card.append(detail)
    change(card, [detail])
    flush()
    assert.equal(host.parentElement, card)
    change(tree, [portal])
    change(dom.body, [portal])
    change(conv, [dom.createElement('p')])
    assert.equal(frame, undefined)
    const section = dom.createElement('div')
    section.setAttribute('data-session-panel-section', 'environment')
    conv.append(section)
    change(conv, [section])
    flush()
    assert.equal(host.parentElement, section)
    host.remove()
    change(section, [], [host])
    flush()
    assert.equal(host.parentElement, section)
    conv.setAttribute('data-conversation-session', 'b')
    notify!([{ type: 'attributes', target: conv, attributeName: 'data-conversation-session' }] as never, {} as MutationObserver)
    flush()
    assert.equal(host.parentElement, section)
    conv.remove()
    change(dom.body, [], [conv])
    flush()
    assert.equal(host.parentElement, null)
    dom.body.append(conv)
    mount.refresh()
    assert.equal(host.parentElement, section)
    notify!([], {} as MutationObserver)
    assert.ok(frame)
  } finally {
    mount.dispose()
    globalThis.MutationObserver = previous
  }
  assert.equal(frame, undefined)
})

test('cloud-computer panel pairs machine, enforces read-only vs normalized takeover coordinates, downgrades on conflict, falls back to PNG, and manages sessions/snapshots cleanly', async () => {
  const dom = new FakeDocument()
  const rpcCalls: Array<{ endpoint: string; payload: Record<string, unknown> }> = []

  const computers = [
    {
      id: 'cc-1',
      displayName: 'Alpha VM',
      host: '127.0.0.1',
      port: 8766,
      scheme: 'http',
      isDefault: true,
      status: 'ready',
      lastCheckedAt: Date.now(),
      protocolVersion: 1,
    },
  ]

  let sessions = [
    {
      id: 'default',
      name: 'default',
      slot: 0,
      state: 'ready',
      width: 1280,
      height: 800,
      browserRunning: false,
      viewerCount: 1,
      lock: {
        mode: 'idle',
        holderId: null,
        holderLabel: null,
        revision: 1,
        acquiredAt: null,
        lastActivityAt: null,
        expiresAt: null,
      } as Record<string, unknown>,
    },
  ]

  let snapshots = [
    {
      id: 'snap-base',
      name: 'base-clean',
      isActive: true,
      createdAt: '2026-12-11T00:00:00Z',
      fileCount: 10,
      aptPackageCount: 2,
      logicalBytes: 1024,
      addedBlobBytes: 512,
    },
  ]

  let clipboardText = 'from-container'
  let simulateExternalLockConflict = false

  const rpc = {
    call: async (_channel: string, endpoint: string, payload: Record<string, unknown>) => {
      rpcCalls.push({ endpoint, payload })
      switch (endpoint) {
        case 'cloudComputer/list':
          return { ok: true, value: computers }
        case 'cloudComputer/pair': {
          const created = {
            id: 'cc-2',
            displayName: (payload.displayName as string) || 'Beta VM',
            host: payload.host,
            port: payload.port,
            scheme: 'http',
            isDefault: Boolean(payload.isDefault),
            status: 'ready',
          }
          if (created.isDefault) {
            for (const c of computers) c.isDefault = false
          }
          computers.push(created as never)
          return { ok: true, value: created }
        }
        case 'cloudComputer/sessions/list':
          return { ok: true, value: sessions }
        case 'cloudComputer/sessions/create': {
          const created = {
            id: 'work',
            name: (payload.name as string) || 'work',
            slot: 1,
            state: 'ready',
            width: 1280,
            height: 800,
            browserRunning: false,
            viewerCount: 0,
            lock: {
              mode: 'idle',
              holderId: null,
              holderLabel: null,
              revision: 1,
              acquiredAt: null,
              lastActivityAt: null,
              expiresAt: null,
            },
          }
          sessions = [...sessions, created]
          return { ok: true, value: created }
        }
        case 'cloudComputer/sessions/close': {
          sessions = sessions.filter((s) => s.id !== payload.sessionId)
          return { ok: true, value: { closed: true } }
        }
        case 'cloudComputer/lock/takeover': {
          const nextLock = {
            mode: 'user',
            holderId: `user:${String(payload.actorId)}`,
            holderLabel: 'Browser User',
            revision: 4,
            acquiredAt: '2026-12-11T00:00:00Z',
            lastActivityAt: '2026-12-11T00:00:00Z',
            expiresAt: null,
          }
          sessions = sessions.map((s) => (s.id === payload.sessionId ? { ...s, lock: nextLock } : s))
          return {
            ok: true,
            value: {
              computerId: payload.computerId,
              desktopSessionId: payload.sessionId,
              lock: nextLock,
            },
          }
        }
        case 'cloudComputer/lock/release': {
          const nextLock = {
            mode: 'idle',
            holderId: null,
            holderLabel: null,
            revision: 5,
            acquiredAt: null,
            lastActivityAt: null,
            expiresAt: null,
          }
          sessions = sessions.map((s) => (s.id === payload.sessionId ? { ...s, lock: nextLock } : s))
          return {
            ok: true,
            value: {
              computerId: payload.computerId,
              desktopSessionId: payload.sessionId,
              lock: nextLock,
            },
          }
        }
        case 'cloudComputer/desktop/act': {
          if (simulateExternalLockConflict) {
            sessions = sessions.map((s) => (
              s.id === payload.sessionId
                ? {
                  ...s,
                  lock: {
                    mode: 'user',
                    holderId: 'web:other-tab',
                    holderLabel: 'Other Tab',
                    revision: 9,
                    acquiredAt: '2026-12-11T00:00:00Z',
                    lastActivityAt: '2026-12-11T00:00:00Z',
                    expiresAt: null,
                  },
                }
                : s
            ))
            return {
              ok: false,
              error: { code: 'LOCK_REVISION_MISMATCH', message: 'Stale lock revision' },
            }
          }
          return {
            ok: true,
            value: {
              executed: 1,
              lock: {
                mode: 'user',
                holderId: payload.actorId,
                holderLabel: 'Browser User',
                revision: 4,
                acquiredAt: '2026-12-11T00:00:00Z',
                lastActivityAt: '2026-12-11T00:00:00Z',
                expiresAt: null,
              },
            },
          }
        }
        case 'cloudComputer/desktop/openApp':
          return { ok: true, value: { executed: 1 } }
        case 'cloudComputer/desktop/clipboard':
          if (payload.mode === 'read') return { ok: true, value: { text: clipboardText } }
          clipboardText = String(payload.text ?? '')
          return { ok: true, value: { ok: true } }
        case 'cloudComputer/snapshots/list':
          return {
            ok: true,
            value: {
              ok: true,
              activeSnapshotId: snapshots.find((s) => s.isActive)?.id ?? null,
              snapshots,
            },
          }
        case 'cloudComputer/snapshots/create': {
          const created = {
            id: 'snap-2',
            name: String(payload.name),
            isActive: false,
            createdAt: '2026-12-11T01:00:00Z',
            fileCount: 12,
            aptPackageCount: 3,
            logicalBytes: 2048,
            addedBlobBytes: 1024,
          }
          snapshots = [...snapshots, created]
          return { ok: true, value: created }
        }
        case 'cloudComputer/snapshots/jump':
          snapshots = snapshots.map((s) => ({ ...s, isActive: s.id === payload.snapshotId }))
          return { ok: true, value: { jumped: true, activeSnapshotId: payload.snapshotId } }
        case 'cloudComputer/snapshots/delete':
          snapshots = snapshots.filter((s) => s.id !== payload.snapshotId)
          return { ok: true, value: { deleted: true } }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const panel = startCloudComputerManagementPanel({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 40,
    heartbeatIntervalMs: 0,
    viewerId: 'web:tab-1',
  })

  try {
    dom.defaultView.dispatchEvent(new CustomEvent(CLOUD_COMPUTER_OPEN_EVENT))
    await flushMicrotasks()

    const modal = dom.querySelector('[data-codingns-cc-modal]')
    assert.ok(modal)
    assert.ok(modal.querySelector('[data-codingns-cc-styles]'))
    assert.equal(dom.querySelector('[data-codingns-management-panel]'), null)
    const root = dom.querySelector('[data-codingns-cc-panel]')
    assert.ok(root)
    assert.ok(root.querySelector('[data-codingns-cc-card="cc-1"]'))
    assert.equal(root.querySelector('[data-codingns-cc-bottom-grid]'), null)

    // 0. Full-height left sidebar rail collapses & expands smoothly without resizing the modal
    const dialog = modal.querySelector('[data-codingns-cc-dialog]')!
    const styleEl = modal.querySelector('[data-codingns-cc-styles]')!
    const layout = root.querySelector('[data-codingns-cc-layout]')!
    const header = root.querySelector('[data-codingns-cc-header]')!
    const main = root.querySelector('[data-codingns-cc-main]')!
    const sidebar = root.querySelector('[data-codingns-cc-sidebar]')!
    const sidebarInner = root.querySelector('[data-codingns-cc-sidebar-inner]')!
    const sidebarToggle = modal.querySelector('[data-codingns-cc-sidebar-toggle]')!
    assert.match(styleEl.textContent, /transition:\s*grid-template-columns/)
    assert.match(styleEl.textContent, /\[data-codingns-cc-sidebar-inner\]/)
    assert.equal(dialog.style.width, 'min(1260px, 100%)')
    assert.equal(dialog.style.height, 'min(860px, 92vh)')
    assert.equal(layout.style.display, 'grid')
    assert.equal(layout.style.gridTemplateColumns, '210px minmax(0, 1fr)')
    assert.equal(sidebar.style.width, '210px')
    assert.equal(sidebar.style.display, 'flex')
    assert.equal(sidebarInner.style.width, '210px')
    assert.equal(sidebar.style.gridColumn, '1')
    assert.equal(sidebar.style.gridRow, '1 / -1')
    assert.equal(sidebar.style.borderRadius, '0')
    assert.equal(header.style.gridColumn, '2')
    assert.equal(header.style.gridRow, '1')
    assert.equal(main.style.gridColumn, '2')
    assert.equal(main.style.gridRow, '2')
    assert.ok(header.querySelector('[data-codingns-cc-sidebar-toggle]'))
    assert.equal(sidebar.getAttribute('data-collapsed'), 'false')
    sidebarToggle.click()
    assert.equal(sidebar.getAttribute('data-collapsed'), 'true')
    assert.equal(sidebar.getAttribute('aria-hidden'), 'true')
    assert.equal(sidebar.hidden, true)
    assert.equal(sidebar.style.display, 'flex')
    assert.equal(sidebar.style.width, '0px')
    assert.equal(layout.style.gridTemplateColumns, '0px minmax(0, 1fr)')
    assert.equal(header.style.gridColumn, '2')
    assert.equal(header.style.gridRow, '1')
    assert.equal(main.style.gridColumn, '2')
    assert.equal(main.style.gridRow, '2')
    assert.equal(dialog.style.width, 'min(1260px, 100%)')
    assert.equal(dialog.style.height, 'min(860px, 92vh)')
    sidebarToggle.click()
    assert.equal(sidebar.getAttribute('data-collapsed'), 'false')
    assert.equal(sidebar.getAttribute('aria-hidden'), 'false')
    assert.equal(sidebar.hidden, false)
    assert.equal(sidebar.style.width, '210px')
    assert.equal(layout.style.gridTemplateColumns, '210px minmax(0, 1fr)')
    assert.equal(header.style.gridColumn, '2')
    assert.equal(main.style.gridColumn, '2')
    assert.equal(dialog.style.width, 'min(1260px, 100%)')
    assert.equal(dialog.style.height, 'min(860px, 92vh)')

    // 0a. Left computer card expands/collapses its desktop session tree and shows Idle usage
    const treeBranch = root.querySelector('[data-codingns-cc-computer-sessions="cc-1"]')!
    assert.equal(treeBranch.hidden, false)
    const defaultTreeNode = root.querySelector('[data-codingns-cc-tree-session="cc-1:default"]')!
    assert.ok(defaultTreeNode)
    const initialUsage = defaultTreeNode.querySelector('[data-codingns-cc-session-usage]')!
    assert.equal(initialUsage.getAttribute('data-usage-kind'), 'idle')
    assert.equal(initialUsage.textContent, '空闲')

    root.querySelector('[data-codingns-cc-tree-toggle="cc-1"]')!.click()
    assert.equal(root.querySelector('[data-codingns-cc-computer-sessions="cc-1"]')!.hidden, true)
    root.querySelector('[data-codingns-cc-tree-toggle="cc-1"]')!.click()
    assert.equal(root.querySelector('[data-codingns-cc-computer-sessions="cc-1"]')!.hidden, false)

    // 0b. Top icon toolbar opens & switches floating popovers cleanly
    const popoverHost = root.querySelector('[data-codingns-cc-popover-host]')!
    assert.equal(popoverHost.hidden, true)
    root.querySelector('[data-codingns-cc-tool-clipboard]')!.click()
    assert.equal(popoverHost.hidden, false)
    assert.equal(root.querySelector('[data-codingns-cc-popover="clipboard"]')!.hidden, false)
    assert.equal(root.querySelector('[data-codingns-cc-popover="snapshots"]')!.hidden, true)
    root.querySelector('[data-codingns-cc-tool-clipboard]')!.click()
    assert.equal(popoverHost.hidden, true)

    // 1. Live stream uses host proxy MJPEG endpoint without leaking token
    const frameImg = root.querySelector('[data-codingns-cc-frame-img]')!
    assert.match(frameImg.src, /^\/api\/codingns\/cloud-computer\/frame\?computerId=cc-1&sessionId=default&mode=mjpeg/)
    assert.equal(frameImg.src.includes('token'), false)

    // 2. Read-only mode must NOT emit desktop/act events
    const canvas = root.querySelector('[data-codingns-cc-canvas]')!
    assert.equal(canvas.getAttribute('data-controlling'), 'false')
    canvas.dispatchEvent(Object.assign(new Event('click'), { clientX: 350, clientY: 175 }))
    await flushMicrotasks()
    assert.equal(rpcCalls.some((c) => c.endpoint === 'cloudComputer/desktop/act'), false)

    // 3. Single text toggle button switches Take Over -> Release Control and tree shows "你"
    const controlBtn = root.querySelector('[data-codingns-cc-control-toggle]')!
    assert.equal(controlBtn.getAttribute('data-state'), 'readonly')
    assert.equal(controlBtn.textContent, '接管控制')
    assert.equal(root.querySelector('[data-codingns-cc-release-btn]'), null)
    controlBtn.click()
    await flushMicrotasks()
    assert.equal(canvas.getAttribute('data-controlling'), 'true')
    assert.equal(controlBtn.getAttribute('data-state'), 'controlling')
    assert.equal(controlBtn.textContent, '释放控制')
    const selfUsage = root.querySelector('[data-codingns-cc-tree-session="cc-1:default"]')?.querySelector('[data-codingns-cc-session-usage]')
    assert.equal(selfUsage?.getAttribute('data-usage-kind'), 'self')
    assert.equal(selfUsage?.textContent, '你')

    canvas.dispatchEvent(Object.assign(new Event('click'), { clientX: 350, clientY: 175 }))
    await flushMicrotasks()
    const actCall = rpcCalls.find((c) => c.endpoint === 'cloudComputer/desktop/act')
    assert.ok(actCall)
    assert.equal(actCall.payload.expectedRevision, 4)
    assert.deepEqual((actCall.payload.steps as Array<Record<string, unknown>>)[0], {
      action: 'click',
      x: 320,
      y: 200,
      button: 'left',
    })

    // Quick app launch + Clipboard read/write with transient success feedback
    const browserAppBtn = root.querySelector('[data-codingns-cc-open-app="chromium"]')!
    assert.equal(browserAppBtn.title, '浏览器')
    browserAppBtn.click()
    await flushMicrotasks()
    const appCall = rpcCalls.find((c) => c.endpoint === 'cloudComputer/desktop/openApp')
    assert.equal(appCall?.payload.app, 'chromium')
    const noticeToast = root.querySelector('[data-codingns-cc-notice]')!
    assert.equal(noticeToast.style.position, 'fixed')
    assert.equal(noticeToast.getAttribute('data-tone'), 'success')
    assert.match(noticeToast.textContent, /已启动浏览器/)
    noticeToast.click()
    assert.equal(noticeToast.hidden, true)
    assert.equal(noticeToast.style.display, 'none')

    root.querySelector('[data-codingns-cc-clipboard-read]')!.click()
    await flushMicrotasks()
    assert.equal(root.querySelector('[data-codingns-cc-clipboard-input]')!.value, 'from-container')
    assert.equal(root.querySelector('[data-codingns-cc-notice]')!.getAttribute('data-tone'), 'success')

    // 4. Cross-tab conflict automatically downgrades to read-only with notice and flips button back to "接管控制"
    simulateExternalLockConflict = true
    canvas.dispatchEvent(Object.assign(new Event('click'), { clientX: 200, clientY: 100 }))
    await flushMicrotasks()
    assert.equal(canvas.getAttribute('data-controlling'), 'false')
    assert.equal(controlBtn.getAttribute('data-state'), 'readonly')
    assert.equal(controlBtn.textContent, '接管控制')
    assert.equal(root.querySelector('[data-codingns-cc-notice]')!.hidden, false)
    assert.match(root.querySelector('[data-codingns-cc-notice]')!.textContent, /Other Tab/)

    // 5. MJPEG stream error triggers PNG polling fallback; retry button restores MJPEG
    frameImg.dispatchEvent(new Event('error'))
    await flushMicrotasks()
    assert.equal(root.querySelector('[data-codingns-cc-stream-mode]')!.getAttribute('data-mode'), 'png')
    assert.match(frameImg.src, /mode=png/)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.match(frameImg.src, /mode=png&t=/)

    root.querySelector('[data-codingns-cc-retry-mjpeg]')!.click()
    assert.equal(root.querySelector('[data-codingns-cc-stream-mode]')!.getAttribute('data-mode'), 'mjpeg')
    assert.match(frameImg.src, /mode=mjpeg/)

    // 6. Pair new Cloud Computer via form modal
    dom.querySelector('[data-codingns-cc-pair-btn]')!.click()
    const pairForm = dom.querySelector('[data-codingns-cc-pair-form]')!
    pairForm.querySelector('[data-codingns-cc-field-name]')!.value = 'Beta VM'
    pairForm.querySelector('[data-codingns-cc-field-host]')!.value = '10.0.0.9'
    pairForm.querySelector('[data-codingns-cc-field-port]')!.value = '9001'
    pairForm.querySelector('[data-codingns-cc-field-code]')!.value = 'secret-code'
    pairForm.submit()
    await flushMicrotasks()
    assert.equal(dom.querySelector('[data-codingns-cc-form-dialog]'), null)
    assert.ok(root.querySelector('[data-codingns-cc-card="cc-2"]'))

    // 7. Create & switch desktop session updates frame query, and Agent lock displays "xxAgent（工作区名称）" in tree
    sessions = [
      ...sessions,
      {
        id: 'agent-desk',
        name: 'Agent Desk',
        slot: 2,
        state: 'ready',
        width: 1280,
        height: 800,
        browserRunning: false,
        viewerCount: 0,
        lock: {
          mode: 'agent',
          holderId: 'agent:sess-xyz',
          holderLabel: 'Claude Code（dsh-codingns）',
          revision: 2,
          acquiredAt: '2026-12-11T00:00:00Z',
          lastActivityAt: '2026-12-11T00:00:00Z',
          expiresAt: null,
        },
      },
    ]
    root.querySelector('[data-codingns-cc-new-session-name]')!.value = 'work'
    root.querySelector('[data-codingns-cc-create-session]')!.click()
    await flushMicrotasks()
    assert.ok(root.querySelector('[data-codingns-cc-session="work"]'))
    assert.match(frameImg.src, /sessionId=work/)

    const agentTreeNode = root.querySelector('[data-codingns-cc-tree-session="cc-2:agent-desk"]')!
    const agentUsage = agentTreeNode.querySelector('[data-codingns-cc-session-usage]')!
    assert.equal(agentUsage.getAttribute('data-usage-kind'), 'agent')
    assert.equal(agentUsage.textContent, 'Claude Code（dsh-codingns）')
    agentTreeNode.click()
    assert.match(frameImg.src, /sessionId=agent-desk/)

    // 8. Create, Jump (with confirmation), and Delete snapshot
    root.querySelector('[data-codingns-cc-snapshot-name]')!.value = 'before-upgrade'
    root.querySelector('[data-codingns-cc-create-snapshot]')!.click()
    await flushMicrotasks()
    assert.ok(root.querySelector('[data-codingns-cc-snapshot="snap-2"]'))

    root.querySelector('[data-codingns-cc-jump-snapshot="snap-2"]')!.click()
    const confirmJump = dom.querySelector('[data-codingns-cc-confirm-accept]')!
    confirmJump.click()
    await flushMicrotasks()
    assert.equal(root.querySelector('[data-codingns-cc-snapshot="snap-2"]')!.getAttribute('data-active'), 'true')
    assert.equal(root.querySelector('[data-codingns-cc-snapshot-status]')!.hidden, false)

    root.querySelector('[data-codingns-cc-delete-snapshot="snap-base"]')!.click()
    dom.querySelector('[data-codingns-cc-confirm-accept]')!.click()
    await flushMicrotasks()
    assert.equal(root.querySelector('[data-codingns-cc-snapshot="snap-base"]'), null)
  } finally {
    panel.dispose()
    assert.equal(dom.querySelector('[data-codingns-cc-panel]'), null)
  }
})

test('right-sidebar session preview mounts live thumbnail below Environment card for bound conversations and opens targeted Cloud Computer window', async () => {
  const dom = new FakeDocument()
  const convRoot = dom.createElement('div')
  convRoot.setAttribute('data-conversation-session', 'dsh-sess-1')
  const rightRail = dom.createElement('aside')
  const envCard = dom.createElement('div')
  const envHeading = dom.createElement('div')
  envHeading.textContent = '环境'
  const envBody = dom.createElement('div')
  envBody.textContent = 'TEST · ~/Code'
  envCard.append(envHeading, envBody)
  rightRail.append(envCard)
  convRoot.append(rightRail)
  dom.body.append(convRoot)

  const bindings: Record<string, Record<string, unknown> | null> = {
    'dsh-sess-1': {
      dshSessionId: 'dsh-sess-1',
      computerId: 'cc-1',
      computerName: '1号',
      computerStatus: 'ready',
      desktopSessionId: 'sess-google',
      desktopSessionName: 'Google Session',
      lock: {
        mode: 'agent',
        holderId: 'agent:dsh-sess-1',
        holderLabel: 'Antigravity（TEST）',
        revision: 3,
        acquiredAt: '2026-12-11T00:00:00Z',
        lastActivityAt: '2026-12-11T00:00:00Z',
        expiresAt: null,
      },
      isAgentActive: true,
    },
    'dsh-sess-plain': null,
  }

  const rpc = {
    call: async (_channel: string, endpoint: string, payload: Record<string, unknown>) => {
      switch (endpoint) {
        case 'cloudComputer/session/binding':
          return { ok: true, value: bindings[String(payload.dshSessionId)] ?? null }
        case 'cloudComputer/list':
          return {
            ok: true,
            value: [
              {
                id: 'cc-1',
                displayName: '1号',
                host: '127.0.0.1',
                port: 8790,
                scheme: 'http',
                isDefault: true,
                status: 'ready',
                protocolVersion: 1,
              },
            ],
          }
        case 'cloudComputer/sessions/list':
          return {
            ok: true,
            value: [
              {
                id: 'default',
                name: 'Default Desktop',
                slot: 0,
                state: 'ready',
                width: 1280,
                height: 800,
                browserRunning: false,
                viewerCount: 0,
                lock: { mode: 'idle', holderId: null, holderLabel: null, revision: 1, acquiredAt: null, lastActivityAt: null, expiresAt: null },
              },
              {
                id: 'sess-google',
                name: 'Google Session',
                slot: 1,
                state: 'ready',
                width: 1280,
                height: 800,
                browserRunning: true,
                viewerCount: 1,
                lock: { mode: 'idle', holderId: null, holderLabel: null, revision: 2, acquiredAt: null, lastActivityAt: null, expiresAt: null },
              },
            ],
          }
        case 'cloudComputer/snapshots/list':
          return { ok: true, value: { ok: true, activeSnapshotId: null, snapshots: [] } }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const panel = startCloudComputerManagementPanel({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
    heartbeatIntervalMs: 0,
  })
  const originalObserver = globalThis.MutationObserver
  let notify: MutationCallback
  globalThis.MutationObserver = class {
    constructor(callback: MutationCallback) { notify = callback }
    observe() {}
    disconnect() {}
  } as never
  const preview = startCloudComputerSessionPreview({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
  })

  try {
    await flushMicrotasks()
    const card = rightRail.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`)
    assert.ok(card, 'Expected preview card mounted directly under Environment card')
    assert.equal(rightRail.children[0], envCard)
    assert.equal(rightRail.children[1], card)
    let measurements = 0
    Object.assign(convRoot, { getBoundingClientRect() { measurements++; return { width: 600, height: 400 } } })
    Object.assign(dom.defaultView, { getComputedStyle() { measurements++; return {} } })
    const portal = dom.createElement('span')
    const tree = dom.createElement('div')
    tree.setAttribute('role', 'tree')
    notify!([
      { type: 'attributes', attributeName: 'data-state', target: portal },
      { type: 'childList', target: dom.body, addedNodes: [portal], removedNodes: [] },
      { type: 'childList', target: tree, addedNodes: [convRoot], removedNodes: [] },
      { type: 'childList', target: card, addedNodes: [portal], removedNodes: [] },
    ] as never, {} as MutationObserver)
    await new Promise(resolve => setTimeout(resolve, 35))
    assert.equal(measurements, 0)
    card.remove()
    notify!([{ type: 'childList', target: rightRail, removedNodes: [card] }] as never, {} as MutationObserver)
    assert.equal(measurements, 0)
    await new Promise(resolve => setTimeout(resolve, 35))
    assert.equal(rightRail.children[1], card)
    assert.ok(measurements > 0)
    assert.equal(card.querySelector('[data-codingns-cc-preview-subtitle]')!.textContent, '1号 · Google Session')
    assert.equal(card.querySelector('[data-codingns-cc-preview-status]')!.textContent, 'Agent 操作中')
    assert.equal(card.getAttribute('data-agent-active'), 'true')
    assert.match(card.querySelector('[data-codingns-cc-preview-style]')!.textContent, /codingnsCcAgentBorderPulse/)

    const img = card.querySelector('[data-codingns-cc-preview-img]')!
    assert.equal(img.hidden, false)
    assert.match(img.src, /^\/api\/codingns\/cloud-computer\/frame\?computerId=cc-1&sessionId=sess-google&mode=mjpeg&fps=2$/)

    // Clicking the live thumbnail opens the standalone modal directly on cc-1 / sess-google
    card.querySelector('[data-codingns-cc-preview-viewport]')!.click()
    await flushMicrotasks()
    const modal = dom.querySelector('[data-codingns-cc-modal]')
    assert.ok(modal)
    const modalImg = modal.querySelector('[data-codingns-cc-frame-img]')!
    assert.match(modalImg.src, /computerId=cc-1&sessionId=sess-google/)

    // Switching to an unbound conversation removes the preview card & stops stream
    convRoot.setAttribute('data-conversation-session', 'dsh-sess-plain')
    const before = measurements
    notify!([{ type: 'attributes', attributeName: 'data-conversation-session', target: convRoot }] as never, {} as MutationObserver)
    assert.equal(measurements, before)
    await new Promise(resolve => setTimeout(resolve, 35))
    assert.equal(rightRail.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`), null)
    assert.equal(img.src, '')
  } finally {
    globalThis.MutationObserver = originalObserver
    preview.dispose()
    panel.dispose()
  }
})

test('cloud-computer panel hides desktop viewer until a computer is paired and returns to empty state after removing the last computer', async () => {
  const dom = new FakeDocument()
  let computers: Array<Record<string, unknown>> = []
  let liveWidth = 1280
  let liveHeight = 800

  const rpc = {
    call: async (_channel: string, endpoint: string, payload: Record<string, unknown>) => {
      switch (endpoint) {
        case 'cloudComputer/list':
          return { ok: true, value: computers }
        case 'cloudComputer/pair': {
          const created = {
            id: 'cc-first',
            displayName: (payload.displayName as string) || 'First VM',
            host: payload.host,
            port: payload.port,
            scheme: 'http',
            isDefault: true,
            status: 'ready',
            protocolVersion: 1,
          }
          computers = [created]
          return { ok: true, value: created }
        }
        case 'cloudComputer/remove':
          computers = computers.filter((item) => item.id !== payload.computerId)
          return { ok: true, value: { removed: true } }
        case 'cloudComputer/sessions/list':
          return {
            ok: true,
            value: [
              {
                id: 'default',
                name: 'default',
                slot: 0,
                state: 'ready',
                width: 1280,
                height: 800,
                browserRunning: false,
                viewerCount: 1,
                lock: {
                  mode: 'idle',
                  holderId: null,
                  holderLabel: null,
                  revision: 1,
                  acquiredAt: null,
                  lastActivityAt: null,
                  expiresAt: null,
                },
              },
            ],
          }
        case 'cloudComputer/snapshots/list':
          return { ok: true, value: [] }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const panel = startCloudComputerManagementPanel({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
    heartbeatIntervalMs: 0,
  })

  try {
    dom.defaultView.dispatchEvent(new CustomEvent(CLOUD_COMPUTER_OPEN_EVENT))
    await flushMicrotasks()

    const root = dom.querySelector('[data-codingns-cc-panel]')!
    const emptyState = root.querySelector('[data-codingns-cc-empty-state]')!
    const viewer = root.querySelector('[data-codingns-cc-viewer]')!
    const frameImg = root.querySelector('[data-codingns-cc-frame-img]')!

    // No paired computers: desktop viewer stays hidden; frameImg has no src
    assert.equal(emptyState.hidden, false)
    assert.equal(emptyState.style.display, 'flex')
    assert.equal(viewer.hidden, true)
    assert.equal(viewer.style.display, 'none')
    assert.equal(frameImg.hidden, true)
    assert.equal(frameImg.style.display, 'none')
    assert.equal(frameImg.src, '')

    // Pair the first computer via empty-state CTA -> viewer appears and starts MJPEG stream
    root.querySelector('[data-codingns-cc-empty-pair-btn]')!.click()
    const pairForm = dom.querySelector('[data-codingns-cc-pair-form]')!
    pairForm.querySelector('[data-codingns-cc-field-name]')!.value = 'First VM'
    pairForm.querySelector('[data-codingns-cc-field-host]')!.value = '127.0.0.1'
    pairForm.querySelector('[data-codingns-cc-field-port]')!.value = '8790'
    pairForm.querySelector('[data-codingns-cc-field-code]')!.value = 'pair-code'
    pairForm.submit()
    await flushMicrotasks()

    assert.equal(emptyState.hidden, true)
    assert.equal(emptyState.style.display, 'none')
    assert.equal(viewer.hidden, false)
    assert.equal(viewer.style.display, 'flex')
    assert.equal(frameImg.hidden, false)
    assert.equal(frameImg.style.display, 'block')
    assert.match(frameImg.src, /^\/api\/codingns\/cloud-computer\/frame\?computerId=cc-first&sessionId=default&mode=mjpeg/)

    // Remove the last computer -> returns to empty state and clears frame stream
    root.querySelector('[data-codingns-cc-remove="cc-first"]')!.click()
    dom.querySelector('[data-codingns-cc-confirm-accept]')!.click()
    await flushMicrotasks()

    assert.equal(emptyState.hidden, false)
    assert.equal(emptyState.style.display, 'flex')
    assert.equal(viewer.hidden, true)
    assert.equal(viewer.style.display, 'none')
    assert.equal(frameImg.hidden, true)
    assert.equal(frameImg.style.display, 'none')
    assert.equal(frameImg.src, '')
  } finally {
    panel.dispose()
    assert.equal(dom.querySelector('[data-codingns-cc-panel]'), null)
  }
})

test('cloud-computer panel shows a loading state while the list loads, then the desktop with a connecting overlay until the first frame arrives', async () => {
  const dom = new FakeDocument()
  let releaseList: () => void = () => {}
  let releaseSessions: () => void = () => {}
  const listGate = new Promise<void>((resolve) => { releaseList = resolve })
  const sessionsGate = new Promise<void>((resolve) => { releaseSessions = resolve })
  const computer = {
    id: 'cc-slow',
    displayName: 'Slow VM',
    host: '127.0.0.1',
    port: 8790,
    scheme: 'http',
    isDefault: true,
    status: 'ready',
    protocolVersion: 1,
  }

  const rpc = {
    call: async (_channel: string, endpoint: string) => {
      switch (endpoint) {
        case 'cloudComputer/list':
          await listGate
          return { ok: true, value: [computer] }
        case 'cloudComputer/sessions/list':
          // 机器连不上或响应很慢：会话列表迟迟不返回。
          await sessionsGate
          return { ok: true, value: [] }
        case 'cloudComputer/snapshots/list':
          return { ok: true, value: [] }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const panel = startCloudComputerManagementPanel({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
    heartbeatIntervalMs: 0,
  })

  try {
    dom.defaultView.dispatchEvent(new CustomEvent(CLOUD_COMPUTER_OPEN_EVENT))
    await flushMicrotasks()

    const root = dom.querySelector('[data-codingns-cc-panel]')!
    const loading = root.querySelector('[data-codingns-cc-loading-state]')!
    const emptyState = root.querySelector('[data-codingns-cc-empty-state]')!
    const viewer = root.querySelector('[data-codingns-cc-viewer]')!
    const connecting = root.querySelector('[data-codingns-cc-connecting-overlay]')!
    const frameImg = root.querySelector('[data-codingns-cc-frame-img]')!

    // 列表还没返回：显示加载中，不能闪“请先选择云电脑”。
    assert.equal(loading.hidden, false)
    assert.equal(emptyState.hidden, true)
    assert.equal(viewer.hidden, true)

    // 列表返回、会话列表仍卡住：直接显示桌面画面区，并盖着“正在连接”遮罩。
    releaseList()
    await flushMicrotasks()
    assert.equal(loading.hidden, true)
    assert.equal(emptyState.hidden, true)
    assert.equal(viewer.hidden, false)
    assert.equal(frameImg.hidden, false)
    assert.match(frameImg.src, /^\/api\/codingns\/cloud-computer\/frame\?computerId=cc-slow&sessionId=default&mode=mjpeg/)
    assert.equal(connecting.hidden, false)
    assert.equal(connecting.style.display, 'flex')

    // 第一帧到达：遮罩撤掉，直接看到云电脑画面。
    frameImg.dispatchEvent(new Event('load'))
    assert.equal(connecting.hidden, true)
    assert.equal(connecting.style.display, 'none')
    assert.equal(emptyState.hidden, true)
    assert.equal(viewer.hidden, false)
  } finally {
    releaseList()
    releaseSessions()
    panel.dispose()
  }
})

test('right-sidebar session preview mounts live thumbnail below Environment card for bound conversations and opens targeted Cloud Computer window', async () => {
  const dom = new FakeDocument()
  const convRoot = dom.createElement('div')
  convRoot.setAttribute('data-conversation-session', 'dsh-sess-1')
  const rightRail = dom.createElement('aside')
  const envCard = dom.createElement('div')
  const envHeading = dom.createElement('div')
  envHeading.textContent = '环境'
  const envBody = dom.createElement('div')
  envBody.textContent = 'TEST · ~/Code'
  envCard.append(envHeading, envBody)
  rightRail.append(envCard)
  convRoot.append(rightRail)
  dom.body.append(convRoot)

  const bindings: Record<string, Record<string, unknown> | null> = {
    'dsh-sess-1': {
      dshSessionId: 'dsh-sess-1',
      computerId: 'cc-1',
      computerName: '1号',
      computerStatus: 'ready',
      desktopSessionId: 'sess-google',
      desktopSessionName: 'Google Session',
      lock: {
        mode: 'agent',
        holderId: 'agent:dsh-sess-1',
        holderLabel: 'Antigravity（TEST）',
        revision: 3,
        acquiredAt: '2026-12-11T00:00:00Z',
        lastActivityAt: '2026-12-11T00:00:00Z',
        expiresAt: null,
      },
      isAgentActive: true,
    },
    'dsh-sess-plain': null,
  }

  const rpc = {
    call: async (_channel: string, endpoint: string, payload: Record<string, unknown>) => {
      switch (endpoint) {
        case 'cloudComputer/session/binding':
          return { ok: true, value: bindings[String(payload.dshSessionId)] ?? null }
        case 'cloudComputer/list':
          return {
            ok: true,
            value: [
              {
                id: 'cc-1',
                displayName: '1号',
                host: '127.0.0.1',
                port: 8790,
                scheme: 'http',
                isDefault: true,
                status: 'ready',
                protocolVersion: 1,
              },
            ],
          }
        case 'cloudComputer/sessions/list':
          return {
            ok: true,
            value: [
              {
                id: 'default',
                name: 'Default Desktop',
                slot: 0,
                state: 'ready',
                width: 1280,
                height: 800,
                browserRunning: false,
                viewerCount: 0,
                lock: { mode: 'idle', holderId: null, holderLabel: null, revision: 1, acquiredAt: null, lastActivityAt: null, expiresAt: null },
              },
              {
                id: 'sess-google',
                name: 'Google Session',
                slot: 1,
                state: 'ready',
                width: 1280,
                height: 800,
                browserRunning: true,
                viewerCount: 1,
                lock: { mode: 'idle', holderId: null, holderLabel: null, revision: 2, acquiredAt: null, lastActivityAt: null, expiresAt: null },
              },
            ],
          }
        case 'cloudComputer/snapshots/list':
          return { ok: true, value: { ok: true, activeSnapshotId: null, snapshots: [] } }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const panel = startCloudComputerManagementPanel({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
    heartbeatIntervalMs: 0,
  })
  const preview = startCloudComputerSessionPreview({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
  })

  try {
    await flushMicrotasks()
    const card = rightRail.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`)
    assert.ok(card, 'Expected preview card mounted directly under Environment card')
    assert.equal(rightRail.children[0], envCard)
    assert.equal(rightRail.children[1], card)
    assert.equal(card.querySelector('[data-codingns-cc-preview-subtitle]')!.textContent, '1号 · Google Session')
    assert.equal(card.querySelector('[data-codingns-cc-preview-status]')!.textContent, 'Agent 操作中')
    assert.equal(card.getAttribute('data-agent-active'), 'true')
    assert.match(card.querySelector('[data-codingns-cc-preview-style]')!.textContent, /codingnsCcAgentBorderPulse/)

    const img = card.querySelector('[data-codingns-cc-preview-img]')!
    assert.equal(img.hidden, false)
    assert.match(img.src, /^\/api\/codingns\/cloud-computer\/frame\?computerId=cc-1&sessionId=sess-google&mode=mjpeg&fps=2$/)

    // Clicking the live thumbnail opens the standalone modal directly on cc-1 / sess-google
    card.querySelector('[data-codingns-cc-preview-viewport]')!.click()
    await flushMicrotasks()
    const modal = dom.querySelector('[data-codingns-cc-modal]')
    assert.ok(modal)
    const modalImg = modal.querySelector('[data-codingns-cc-frame-img]')!
    assert.match(modalImg.src, /computerId=cc-1&sessionId=sess-google/)

    // Switching to an unbound conversation removes the preview card & stops stream
    convRoot.setAttribute('data-conversation-session', 'dsh-sess-plain')
    preview.refresh()
    await flushMicrotasks()
    assert.equal(rightRail.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`), null)
    assert.equal(img.src, '')
  } finally {
    preview.dispose()
    panel.dispose()
  }
})

test('right-sidebar session preview embeds natively inside DSH SessionPanel and recovers live non-default sessions from historical transcripts', async () => {
  const dom = new FakeDocument()
  const convRoot = dom.createElement('div')
  convRoot.setAttribute('data-conversation-session', 'dsh-sess-hist')

  const transcript = dom.createElement('div')
  const msg = dom.createElement('p')
  msg.textContent = '已创建并绑定新会话 sess-mxiuj1me (slot 1)，并访问 Google'
  transcript.append(msg)

  const sessionPanel = dom.createElement('aside')
  sessionPanel.setAttribute('id', 'dsh-session-panel-dsh-sess-hist')
  sessionPanel.setAttribute('data-session-panel', 'docked')
  const envSection = dom.createElement('section')
  envSection.setAttribute('data-session-panel-section', 'environment')
  const envHead = dom.createElement('div')
  const envTitle = dom.createElement('h2')
  envTitle.textContent = '环境'
  envHead.append(envTitle)
  const envBody = dom.createElement('div')
  envBody.textContent = 'TEST · ~/Code'
  envSection.append(envHead, envBody)
  sessionPanel.append(envSection)

  convRoot.append(transcript, sessionPanel)
  dom.body.append(convRoot)

  const rpc = {
    call: async (_channel: string, endpoint: string) => {
      switch (endpoint) {
        case 'cloudComputer/session/binding':
          // Simulate a historical conversation after Host restart before binding persistence
          return { ok: true, value: null }
        case 'cloudComputer/list':
          return {
            ok: true,
            value: [
              {
                id: 'cc-1',
                displayName: '1号',
                host: '127.0.0.1',
                port: 8790,
                scheme: 'http',
                isDefault: true,
                status: 'ready',
                protocolVersion: 1,
              },
            ],
          }
        case 'cloudComputer/sessions/list':
          return {
            ok: true,
            value: [
              {
                id: 'default',
                name: 'Default Desktop',
                slot: 0,
                state: 'ready',
                width: 1280,
                height: 800,
                browserRunning: false,
                viewerCount: 0,
                lock: { mode: 'idle', holderId: null, holderLabel: null, revision: 1, acquiredAt: null, lastActivityAt: null, expiresAt: null },
              },
              {
                id: 'sess-mxiuj1me',
                name: 'Google Session',
                slot: 1,
                state: 'ready',
                width: 1280,
                height: 800,
                browserRunning: true,
                viewerCount: 0,
                lock: { mode: 'idle', holderId: null, holderLabel: null, revision: 3, acquiredAt: null, lastActivityAt: null, expiresAt: null },
              },
            ],
          }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const preview = startCloudComputerSessionPreview({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
  })

  try {
    await flushMicrotasks()
    const card = sessionPanel.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`)
    assert.ok(card, 'Expected preview embedded inside DSH <aside data-session-panel>')
    assert.equal(card.getAttribute('data-codingns-cc-preview-surface'), 'session-panel')
    assert.equal(sessionPanel.children[0], envSection)
    assert.equal(sessionPanel.children[1], card)
    assert.equal(card.querySelector('[data-codingns-cc-preview-subtitle]')!.textContent, '1号 · Google Session')
    assert.match(
      card.querySelector('[data-codingns-cc-preview-img]')!.src,
      /^\/api\/codingns\/cloud-computer\/frame\?computerId=cc-1&sessionId=sess-mxiuj1me&mode=mjpeg&fps=2$/,
    )

    // Unrelated conversation without live session ID in transcript must NOT show any preview
    msg.textContent = '普通对话内容，没有使用云电脑'
    convRoot.setAttribute('data-conversation-session', 'dsh-sess-unrelated')
    sessionPanel.setAttribute('id', 'dsh-session-panel-dsh-sess-unrelated')
    preview.refresh()
    await flushMicrotasks()
    assert.equal(sessionPanel.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`), null)
  } finally {
    preview.dispose()
  }
})

test('cloud-computer fallback discovery respects cooldown during streaming and allows explicit refresh without duplicate polls', async () => {
  const dom = new FakeDocument()
  const convRoot = dom.createElement('div')
  convRoot.setAttribute('data-conversation-session', 'dsh-sess-stream')
  const transcript = dom.createElement('div')
  const msg = dom.createElement('p')
  msg.textContent = 'streaming chunk 1'
  transcript.append(msg)
  const sessionPanel = dom.createElement('aside')
  sessionPanel.setAttribute('data-session-panel', '')
  sessionPanel.setAttribute('id', 'dsh-session-panel-dsh-sess-stream')
  const envSection = dom.createElement('section')
  envSection.setAttribute('data-session-panel-section', 'environment')
  sessionPanel.append(envSection)
  convRoot.append(transcript, sessionPanel)
  dom.body.append(convRoot)

  let listCalls = 0
  let bindingCalls = 0
  const rpc = {
    call: async (_channel: string, endpoint: string) => {
      switch (endpoint) {
        case 'cloudComputer/session/binding':
          bindingCalls += 1
          return { ok: true, value: null }
        case 'cloudComputer/list':
          listCalls += 1
          return {
            ok: true,
            value: [{ id: 'cc-1', displayName: '1号', status: 'ready', controlMode: 'agent', activeSessionId: 'sess-recover99' }],
          }
        case 'cloudComputer/sessions/list':
          return {
            ok: true,
            value: [{
              id: 'sess-recover99',
              name: 'Recover Session',
              slot: 1,
              state: 'ready',
              width: 1280,
              height: 800,
              browserRunning: true,
              viewerCount: 0,
              lock: { mode: 'idle', holderId: null, holderLabel: null, revision: 1, acquiredAt: null, lastActivityAt: null, expiresAt: null },
            }],
          }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const preview = startCloudComputerSessionPreview({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 15,
    pngPollIntervalMs: 0,
  })

  try {
    await flushMicrotasks()
    assert.equal(listCalls, 1, 'initial discovery runs once for a new session')

    // 流式输出持续增加文本长度：冷却期内轮询不得反复扫描并请求 cloudComputer/list。
    msg.textContent = 'streaming chunk 1 + chunk 2 + chunk 3'
    await new Promise((resolve) => setTimeout(resolve, 45))
    assert.equal(listCalls, 1, 'streaming text growth must not bypass fallback discovery cooldown')
    assert.ok(bindingCalls >= 2, 'poll timer should have ticked at least once during cooldown')
  } finally {
    preview.dispose()
  }

  // 独立无定时器实例验证显式 refresh() 绕过冷却且切换会话不重复发请求。
  listCalls = 0
  bindingCalls = 0
  msg.textContent = 'streaming chunk 1'
  convRoot.setAttribute('data-conversation-session', 'dsh-sess-manual')
  sessionPanel.setAttribute('id', 'dsh-session-panel-dsh-sess-manual')
  const manualPreview = startCloudComputerSessionPreview({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
  })
  try {
    await flushMicrotasks()
    assert.equal(listCalls, 1)
    assert.equal(bindingCalls, 1)

    // 显式 refresh() 应绕过冷却立刻发现刚出现的桌面会话 ID。
    msg.textContent = 'opened desktop session sess-recover99'
    manualPreview.refresh()
    await flushMicrotasks()
    assert.equal(listCalls, 2, 'explicit refresh bypasses cooldown')
    assert.equal(bindingCalls, 2)
    assert.ok(sessionPanel.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`) !== null)

    // 切换会话后显式 refresh() 只发起一次 binding 请求，不重复触发。
    msg.textContent = 'plain new session'
    convRoot.setAttribute('data-conversation-session', 'dsh-sess-other')
    sessionPanel.setAttribute('id', 'dsh-session-panel-dsh-sess-other')
    manualPreview.refresh()
    await flushMicrotasks()
    assert.equal(bindingCalls, 3, 'session switch via refresh must not duplicate pollBinding')
  } finally {
    manualPreview.dispose()
  }
})

test('cloud-computer panel supports one-click local install, remote docker run generator, edit-dialog delete, and container+volume removal options', async () => {
  const dom = new FakeDocument()
  let computers: Array<Record<string, unknown>> = []
  let liveWidth = 1280
  let liveHeight = 800
  const removeCalls: Array<Record<string, unknown>> = []
  const localActionCalls: Array<Record<string, unknown>> = []
  const updateCalls: Array<Record<string, unknown>> = []
  const restartCalls: Array<Record<string, unknown>> = []
  let dockerReady = false

  const rpc = {
    call: async (_channel: string, endpoint: string, payload: Record<string, unknown>) => {
      switch (endpoint) {
        case 'cloudComputer/list':
          return { ok: true, value: computers }
        case 'cloudComputer/local/env':
          return {
            ok: true,
            value: dockerReady
              ? {
                  available: true,
                  daemonRunning: true,
                  dockerVersion: '27.4.1',
                  defaultImage: 'ghcr.io/jingyi0605/codingns4dsh-cloud-computer:latest',
                  suggestedPort: 8791,
                }
              : {
                  available: false,
                  daemonRunning: false,
                  defaultImage: 'ghcr.io/jingyi0605/codingns4dsh-cloud-computer:latest',
                  suggestedPort: 8790,
                  error: 'Docker CLI not found',
                },
          }
        case 'cloudComputer/local/installStatus':
          return { ok: true, value: { stage: 'pulling', message: 'Pulling image...' } }
        case 'cloudComputer/local/install': {
          const created = {
            id: 'cc-local-1',
            displayName: (payload.displayName as string) || 'Local 1',
            host: '127.0.0.1',
            port: payload.port ?? 8791,
            scheme: 'http',
            isDefault: true,
            status: 'ready',
            protocolVersion: 1,
            localDocker: {
              containerName: 'dsh-cc-a1b2c3',
              image: 'ghcr.io/jingyi0605/codingns4dsh-cloud-computer:latest',
              volumePrefix: 'dsh_cc_a1b2c3',
              memoryLimit: payload.memoryLimit ?? '3g',
              cpus: '2',
              port: payload.port ?? 8791,
            },
          }
          computers = [created]
          return { ok: true, value: created }
        }
        case 'cloudComputer/local/action': {
          localActionCalls.push(payload)
          computers = computers.map((c) =>
            c.id === payload.computerId
              ? { ...c, status: payload.action === 'stop' ? 'unreachable' : 'ready' }
              : c,
          )
          return { ok: true, value: computers[0] }
        }
        case 'cloudComputer/update': {
          updateCalls.push(payload)
          computers = computers.map((c) =>
            c.id === payload.computerId
              ? {
                  ...c,
                  ...(payload.displayName !== undefined ? { displayName: payload.displayName } : {}),
                  ...(payload.screenWidth !== undefined ? { screenWidth: payload.screenWidth } : {}),
                  ...(payload.screenHeight !== undefined ? { screenHeight: payload.screenHeight } : {}),
                }
              : c,
          )
          return { ok: true, value: computers[0] }
        }
        case 'cloudComputer/restart': {
          restartCalls.push(payload)
          if (typeof payload.screenWidth === 'number') liveWidth = payload.screenWidth
          if (typeof payload.screenHeight === 'number') liveHeight = payload.screenHeight
          computers = computers.map((c) =>
            c.id === payload.computerId
              ? {
                  ...c,
                  status: 'ready',
                  ...(payload.screenWidth !== undefined ? { screenWidth: payload.screenWidth } : {}),
                  ...(payload.screenHeight !== undefined ? { screenHeight: payload.screenHeight } : {}),
                }
              : c,
          )
          return { ok: true, value: computers[0] }
        }
        case 'cloudComputer/remove':
          removeCalls.push(payload)
          computers = computers.filter((item) => item.id !== payload.computerId)
          return { ok: true, value: { removed: true } }
        case 'cloudComputer/sessions/list':
          return {
            ok: true,
            value: computers.length > 0
              ? [{
                  id: 'default',
                  name: 'Default Desktop',
                  slot: 0,
                  state: 'ready',
                  width: liveWidth,
                  height: liveHeight,
                  browserRunning: false,
                  viewerCount: 1,
                  lock: { mode: 'idle', holderId: null, holderLabel: null, revision: 1, expiresAt: null },
                }]
              : [],
          }
        case 'cloudComputer/snapshots/list':
          return { ok: true, value: [] }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const panel = startCloudComputerManagementPanel({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
    heartbeatIntervalMs: 0,
  })

  try {
    dom.defaultView.dispatchEvent(new CustomEvent(CLOUD_COMPUTER_OPEN_EVENT))
    await flushMicrotasks()

    // 0. Header "+" icon toggles dropdown menu with Local Install and Manual Pair choices
    const addMenuBtn = dom.querySelector('[data-codingns-cc-add-menu-btn]')!
    const addMenu = dom.querySelector('[data-codingns-cc-add-menu]')!
    assert.equal(addMenu.hidden, true)
    addMenuBtn.click()
    assert.equal(addMenu.hidden, false)
    assert.equal(addMenuBtn.getAttribute('aria-expanded'), 'true')
    assert.ok(addMenu.querySelector('[data-codingns-cc-install-btn]'))
    assert.ok(addMenu.querySelector('[data-codingns-cc-pair-btn]'))

    // 1. Pair dialog includes remote docker run command synced with pre-filled pairing code & performance params
    addMenu.querySelector('[data-codingns-cc-pair-btn]')!.click()
    assert.equal(addMenu.hidden, true)
    const pairForm = dom.querySelector('[data-codingns-cc-pair-form]')!
    const initialCode = pairForm.querySelector('[data-codingns-cc-field-code]')!.value
    assert.match(initialCode, /^CC-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    pairForm.querySelector('[data-codingns-cc-remote-toggle]')!.click()
    const cmdEl = pairForm.querySelector('[data-codingns-cc-remote-cmd]')!
    assert.ok(cmdEl.textContent.includes(`CLOUD_COMPUTER_PAIRING_CODE=${initialCode}`))
    assert.ok(cmdEl.textContent.includes('ghcr.io/jingyi0605/codingns4dsh-cloud-computer:latest'))

    // Customize performance params -> shm-size & pids-limit auto-scale and command updates live
    const remoteMemory = pairForm.querySelector('[data-codingns-cc-remote-memory]')!
    remoteMemory.value = '6g'
    remoteMemory.dispatchEvent(new Event('change'))
    const remoteCpus = pairForm.querySelector('[data-codingns-cc-remote-cpus]')!
    remoteCpus.value = '4'
    remoteCpus.dispatchEvent(new Event('change'))
    const remoteRes = pairForm.querySelector('[data-codingns-cc-remote-resolution]')!
    remoteRes.value = '1920x1080'
    remoteRes.dispatchEvent(new Event('change'))
    const remoteContainer = pairForm.querySelector('[data-codingns-cc-remote-container]')!
    remoteContainer.value = 'cc-workstation'
    remoteContainer.dispatchEvent(new Event('input'))

    assert.ok(cmdEl.textContent.includes('--memory=6g --memory-swap=6g --cpus=4 --pids-limit=2048 --shm-size=1g'))
    assert.ok(cmdEl.textContent.includes('-e CLOUD_COMPUTER_SCREEN_WIDTH=1920 -e CLOUD_COMPUTER_SCREEN_HEIGHT=1080'))
    assert.ok(cmdEl.textContent.includes('--name cc-workstation'))
    assert.ok(cmdEl.textContent.includes('-v cc_workstation_workspace:/workspace'))

    pairForm.querySelector('[data-codingns-cc-remote-regen]')!.click()
    const regenCode = pairForm.querySelector('[data-codingns-cc-field-code]')!.value
    assert.ok(cmdEl.textContent.includes(regenCode))
    dom.querySelector('[data-codingns-cc-form-dialog]')!.remove()

    // 2. Local install dialog handles Docker missing -> retry after Docker ready -> install & auto-pair
    dom.querySelector('[data-codingns-cc-empty-install-btn]')!.click()
    await flushMicrotasks()
    const installDialog = dom.querySelector('[data-codingns-cc-install-dialog]')!
    assert.equal(installDialog.querySelector('[data-codingns-cc-install-form]')!.hidden, true)

    dockerReady = true
    installDialog.querySelector('[data-codingns-cc-install-retry]')!.click()
    await flushMicrotasks()
    const installForm = installDialog.querySelector('[data-codingns-cc-install-form]')!
    assert.equal(installForm.hidden, false)
    assert.equal(installForm.querySelector('[data-codingns-cc-install-port]')!.value, '8791')
    installForm.submit()
    await flushMicrotasks()

    // Local badge & power toggle appear on installed local computer card
    assert.ok(dom.querySelector('[data-codingns-cc-local-badge]'))
    dom.querySelector('[data-codingns-cc-local-power="cc-local-1"]')!.click()
    await flushMicrotasks()
    assert.equal(localActionCalls.length, 1)
    assert.equal(localActionCalls[0]!.action, 'stop')

    // 3. Edit dialog supports resolution change + one-click Restart Computer (and forces fresh cache-busted MJPEG URL)
    const frameImg = dom.querySelector('[data-codingns-cc-frame-img]')!
    const resolutionBadge = dom.querySelector('[data-codingns-cc-resolution-badge]')!
    const restartOverlay = dom.querySelector('[data-codingns-cc-restart-overlay]')!
    assert.equal(resolutionBadge.hidden, false)
    assert.equal(resolutionBadge.textContent, '1280×800')
    assert.equal(restartOverlay.hidden, true)
    const srcBeforeRestart = frameImg.src
    assert.match(srcBeforeRestart, /mode=mjpeg&fps=5&t=\d+/)
    dom.querySelector('[data-codingns-cc-edit="cc-local-1"]')!.click()
    const editForm = dom.querySelector('[data-codingns-cc-pair-form]')!
    const widthInput = editForm.querySelector('[data-codingns-cc-field-width]')!
    const heightInput = editForm.querySelector('[data-codingns-cc-field-height]')!
    widthInput.value = '1920'
    heightInput.value = '1080'
    editForm.querySelector('[data-codingns-cc-edit-restart-btn]')!.click()
    await flushMicrotasks()
    assert.equal(updateCalls.length, 1)
    assert.equal(updateCalls[0]!.screenWidth, 1920)
    assert.equal(updateCalls[0]!.screenHeight, 1080)
    assert.equal(restartCalls.length, 1)
    assert.deepEqual(restartCalls[0], {
      computerId: 'cc-local-1',
      screenWidth: 1920,
      screenHeight: 1080,
    })
    assert.equal(restartOverlay.hidden, true)
    assert.equal(resolutionBadge.textContent, '1920×1080')
    assert.notEqual(frameImg.src, srcBeforeRestart)
    assert.match(frameImg.src, /mode=mjpeg&fps=5&t=\d+/)

    // 4. Edit dialog provides delete entry -> delete confirm dialog sends removeContainer + removeVolumes
    dom.querySelector('[data-codingns-cc-edit="cc-local-1"]')!.click()
    dom.querySelector('[data-codingns-cc-edit-delete-btn]')!.click()
    const confirmDialog = dom.querySelector('[data-codingns-cc-confirm-dialog]')!
    const delContainer = confirmDialog.querySelector('[data-codingns-cc-delete-container]')!
    const delVolumes = confirmDialog.querySelector('[data-codingns-cc-delete-volumes]')!
    assert.equal(delContainer.checked, true)
    assert.equal(delVolumes.checked, false)
    delVolumes.checked = true
    confirmDialog.querySelector('[data-codingns-cc-confirm-accept]')!.click()
    await flushMicrotasks()

    assert.equal(removeCalls.length, 1)
    assert.deepEqual(removeCalls[0], {
      computerId: 'cc-local-1',
      removeContainer: true,
      removeVolumes: true,
    })
    assert.equal(dom.querySelector('[data-codingns-cc-empty-state]')!.hidden, false)
  } finally {
    panel.dispose()
  }
})

test('mobile viewport hides add/pair controls, uses full-bleed drawer layout, supports draggable/closable session floating preview, and minimizes modal to floating PiP', async () => {
  const dom = new FakeDocument()
  ;(dom.defaultView as unknown as { innerWidth: number; innerHeight: number }).innerWidth = 390
  ;(dom.defaultView as unknown as { innerWidth: number; innerHeight: number }).innerHeight = 844

  const convRoot = dom.createElement('div')
  convRoot.setAttribute('data-conversation-session', 'dsh-mobile-1')
  dom.body.append(convRoot)

  const computers = [
    {
      id: 'cc-1',
      displayName: '1号',
      host: '127.0.0.1',
      port: 8790,
      scheme: 'http',
      isDefault: true,
      status: 'ready',
      protocolVersion: 1,
    },
  ]
  const sessions = [
    {
      id: 'default',
      name: 'Default Desktop',
      slot: 0,
      state: 'ready',
      width: 1280,
      height: 800,
      browserRunning: true,
      viewerCount: 1,
      lock: {
        mode: 'idle',
        holderId: null,
        holderLabel: null,
        revision: 1,
        acquiredAt: null,
        lastActivityAt: null,
        expiresAt: null,
      },
    },
  ]

  const rpc = {
    call: async (_channel: string, endpoint: string) => {
      switch (endpoint) {
        case 'cloudComputer/list':
          return { ok: true, value: computers }
        case 'cloudComputer/sessions/list':
          return { ok: true, value: sessions }
        case 'cloudComputer/snapshots/list':
          return { ok: true, value: [] }
        case 'cloudComputer/session/binding':
          return {
            ok: true,
            value: {
              dshSessionId: 'dsh-mobile-1',
              computerId: 'cc-1',
              computerName: '1号',
              computerStatus: 'ready',
              desktopSessionId: 'default',
              desktopSessionName: 'Default Desktop',
              lock: sessions[0]!.lock,
              isAgentActive: false,
            },
          }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const panel = startCloudComputerManagementPanel({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
    heartbeatIntervalMs: 0,
  })
  const preview = startCloudComputerSessionPreview({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 25,
  })

  try {
    // 1. Mobile session page renders minimal bordered draggable/closable floating thumbnail on body
    await flushMicrotasks()
    const floatingCard = dom.body.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`)!
    assert.ok(floatingCard, 'Expected floating preview card mounted on mobile')
    assert.equal(floatingCard.getAttribute('data-codingns-cc-preview-surface'), 'floating')
    assert.equal(floatingCard.style.position, 'fixed')
    assert.equal(floatingCard.style.padding, '0')
    assert.equal(floatingCard.getAttribute('data-agent-active'), 'false')
    assert.equal(floatingCard.querySelector('[data-codingns-cc-preview-subtitle]')!.hidden, true)

    // Press & drag thumbnail moves card, clamps within viewport, and does NOT open full-screen on release click
    const dragHandle = floatingCard.querySelector('[data-codingns-cc-preview-drag-handle]')!
    assert.equal(dragHandle, floatingCard.querySelector('[data-codingns-cc-preview-viewport]'))
    dragHandle.dispatchEvent(Object.assign(new Event('mousedown'), { clientX: 200, clientY: 600, button: 0 }))
    dom.defaultView.dispatchEvent(Object.assign(new Event('mousemove'), { clientX: 120, clientY: 200 }))
    dom.defaultView.dispatchEvent(new Event('mouseup'))
    assert.ok(floatingCard.style.left.endsWith('px'))
    assert.ok(floatingCard.style.top.endsWith('px'))
    dragHandle.click()
    assert.equal(dom.querySelector('[data-codingns-cc-modal]'), null)

    // Close button dismisses floating preview and stops frame stream
    const floatingImg = floatingCard.querySelector('[data-codingns-cc-preview-img]')!
    const firstFrameSrc = floatingImg.src
    assert.match(firstFrameSrc, /mode=png&t=\d+/)
    floatingImg.dispatchEvent(new Event('load'))
    await new Promise((resolve) => setTimeout(resolve, 45))
    assert.notEqual(floatingImg.src, firstFrameSrc)
    assert.match(floatingImg.src, /mode=png&t=\d+/)
    floatingCard.querySelector('[data-codingns-cc-preview-close]')!.click()
    assert.equal(dom.body.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`), null)
    assert.equal(floatingImg.src, '')

    // 2. Open management modal on mobile: no "+" add button, sidebar collapsed by default for full-width viewer
    dom.defaultView.dispatchEvent(new CustomEvent(CLOUD_COMPUTER_OPEN_EVENT))
    await flushMicrotasks()
    const modal = dom.querySelector('[data-codingns-cc-modal]')!
    assert.equal(modal.getAttribute('data-mobile'), 'true')
    assert.equal(modal.querySelector('[data-codingns-cc-add-menu-wrap]')!.hidden, true)
    assert.equal(modal.querySelector('[data-codingns-cc-sidebar]')!.hidden, true)

    // Toggle drawer open -> selecting session auto-collapses drawer back to full-width desktop
    const mobileHeader = modal.querySelector('[data-codingns-cc-header]')!
    const mobileSidebar = modal.querySelector('[data-codingns-cc-sidebar]')!
    const mobileMain = modal.querySelector('[data-codingns-cc-main]')!
    assert.equal(mobileHeader.style.gridColumn, '1')
    assert.equal(mobileHeader.style.gridRow, '1')
    assert.equal(mobileSidebar.style.maxHeight, '0px')
    assert.equal(mobileMain.style.gridRow, '3')
    modal.querySelector('[data-codingns-cc-sidebar-toggle]')!.click()
    assert.equal(mobileSidebar.hidden, false)
    assert.equal(mobileSidebar.style.gridRow, '2')
    assert.equal(mobileSidebar.style.maxHeight, '44vh')
    assert.equal(mobileMain.style.gridRow, '3')
    modal.querySelector('[data-codingns-cc-tree-session="cc-1:default"]')!.click()
    assert.equal(mobileSidebar.hidden, true)
    assert.equal(mobileSidebar.style.maxHeight, '0px')
    assert.equal(mobileMain.style.gridRow, '3')

    // 2b. Mobile action toolbar sits at the bottom with large 4-column grid buttons & upward popovers, and zoom controls work
    const toolbar = modal.querySelector('[data-codingns-cc-toolbar]')!
    const canvas = modal.querySelector('[data-codingns-cc-canvas]')!
    const toolbarActions = modal.querySelector('[data-codingns-cc-toolbar-actions]')!
    const popoverHost = modal.querySelector('[data-codingns-cc-popover-host]')!
    const frameImg = modal.querySelector('[data-codingns-cc-frame-img]')!
    assert.equal(toolbar.getAttribute('data-placement'), 'bottom')
    assert.equal(canvas.style.order, '1')
    assert.equal(toolbar.style.order, '2')
    assert.equal(toolbarActions.style.display, 'grid')
    assert.equal(popoverHost.style.bottom, 'calc(100% + 8px)')

    const zoomInBtn = modal.querySelector('[data-codingns-cc-zoom-in]')!
    const zoomOutBtn = modal.querySelector('[data-codingns-cc-zoom-out]')!
    const zoomResetBtn = modal.querySelector('[data-codingns-cc-zoom-reset]')!
    assert.equal(zoomResetBtn.textContent, '100%')
    zoomInBtn.click()
    assert.equal(canvas.getAttribute('data-zoom'), '1.25')
    assert.equal(zoomResetBtn.textContent, '125%')
    assert.equal(canvas.style.overflow, 'auto')
    assert.equal(frameImg.style.width, '125%')
    zoomResetBtn.click()
    assert.equal(canvas.getAttribute('data-zoom'), '1')
    assert.equal(zoomResetBtn.textContent, '100%')
    zoomOutBtn.click()
    assert.equal(canvas.getAttribute('data-zoom'), '0.75')
    assert.equal(zoomResetBtn.textContent, '75%')
    zoomResetBtn.click()

    // 3. Click PiP minimize button -> closes full modal and floats live thumbnail card
    modal.querySelector('[data-codingns-cc-pip-btn]')!.click()
    await flushMicrotasks()
    assert.equal(dom.querySelector('[data-codingns-cc-modal]'), null)
    const pipCard = dom.body.querySelector(`[${CLOUD_COMPUTER_SESSION_PREVIEW_ATTRIBUTE}]`)!
    assert.ok(pipCard, 'Expected floating PiP preview after clicking minimize button')
    assert.equal(pipCard.getAttribute('data-codingns-cc-preview-surface'), 'floating')
    assert.match(pipCard.querySelector('[data-codingns-cc-preview-img]')!.src, /computerId=cc-1&sessionId=default/)

    // Clicking floating PiP viewport restores full management modal
    pipCard.querySelector('[data-codingns-cc-preview-viewport]')!.click()
    await flushMicrotasks()
    assert.ok(dom.querySelector('[data-codingns-cc-modal]'))
  } finally {
    preview.dispose()
    panel.dispose()
  }
})

test('cloud-computer panel displays update badge, upgrades local containers in-place, and renders customizable remote upgrade commands', async () => {
  const dom = new FakeDocument()
  const upgradeCalls: Array<Record<string, unknown>> = []

  const computers = [
    {
      id: 'cc-local',
      displayName: 'Local Box',
      host: '127.0.0.1',
      port: 8790,
      scheme: 'http',
      protocolVersion: 1,
      daemonVersion: '0.1.0',
      isDefault: true,
      status: 'ready',
      localDocker: {
        containerName: 'dsh-cc-112233',
        image: 'ghcr.io/jingyi0605/codingns4dsh-cloud-computer:0.1.0',
        volumePrefix: 'dsh_cc_112233',
        memoryLimit: '3g',
        cpus: '2',
        port: 8790,
      },
      createdAt: '2026-12-11T00:00:00Z',
    },
    {
      id: 'cc-remote',
      displayName: 'Remote NAS',
      host: '192.168.1.50',
      port: 8791,
      scheme: 'http',
      protocolVersion: 1,
      daemonVersion: '0.1.0',
      isDefault: false,
      status: 'ready',
      createdAt: '2026-12-11T00:00:00Z',
    },
  ]

  const rpc = {
    call: async (_channel: string, endpoint: string, payload: Record<string, unknown>) => {
      switch (endpoint) {
        case 'cloudComputer/list':
          return { ok: true, value: computers }
        case 'cloudComputer/sessions/list':
          return {
            ok: true,
            value: [
              {
                id: 'default',
                name: 'default',
                slot: 0,
                state: 'ready',
                width: 1280,
                height: 800,
                browserRunning: false,
                viewerCount: 1,
                lock: { mode: 'idle', holderId: null, holderLabel: null, revision: 1, acquiredAt: null, lastActivityAt: null, expiresAt: null },
              },
            ],
          }
        case 'cloudComputer/snapshots/list':
          return { ok: true, value: [] }
        case 'cloudComputer/version/check': {
          const target = computers.find((c) => c.id === payload.computerId)!
          const current = target.daemonVersion ?? '0.1.0'
          const updateAvailable = current !== '0.2.0'
          return {
            ok: true,
            value: {
              computerId: target.id,
              currentVersion: current,
              currentBuildSha: null,
              recommendedVersion: '0.2.0',
              latestVersion: '0.2.0',
              latestSource: 'bundled',
              status: updateAvailable ? 'update-available' : 'up-to-date',
              updateAvailable,
              isLocalManaged: Boolean(target.localDocker),
              targetImage: 'ghcr.io/jingyi0605/codingns4dsh-cloud-computer:0.2.0',
              upgradeCommand:
                'docker pull ghcr.io/jingyi0605/codingns4dsh-cloud-computer:0.2.0 && docker rm -f dsh-cloud-computer && docker run -d --name dsh-cloud-computer ghcr.io/jingyi0605/codingns4dsh-cloud-computer:0.2.0',
              composeUpgradeCommand: 'docker compose pull && docker compose up -d',
              releaseUrl: null,
              checkedAt: '2026-12-11T12:00:00Z',
            },
          }
        }
        case 'cloudComputer/local/upgradeStatus':
          return { ok: true, value: { stage: 'pulling', message: 'Pulling...' } }
        case 'cloudComputer/local/upgrade': {
          upgradeCalls.push(payload)
          computers[0]!.daemonVersion = '0.2.0'
          return { ok: true, value: computers[0] }
        }
        default:
          return { ok: true, value: {} }
      }
    },
  }

  const panel = startCloudComputerManagementPanel({
    document: dom as unknown as Document,
    rpc: rpc as never,
    pollIntervalMs: 0,
    pngPollIntervalMs: 0,
    heartbeatIntervalMs: 0,
  })

  try {
    dom.defaultView.dispatchEvent(new CustomEvent(CLOUD_COMPUTER_OPEN_EVENT))
    await flushMicrotasks()
    await flushMicrotasks()

    const modal = dom.querySelector('[data-codingns-cc-modal]')!
    assert.ok(modal)

    // Ready computer card shows only IP:port and version (no Ready / 在线就绪 status text)
    const localMeta = modal.querySelector('[data-codingns-cc-card-meta="cc-local"]')!
    assert.equal(localMeta.textContent, '127.0.0.1:8790 · v0.1.0')
    assert.doesNotMatch(localMeta.textContent, /Ready|在线就绪/)

    // Update badge and upgrade button render only when a newer version is available
    const localUpdateBadge = modal.querySelector('[data-codingns-cc-update-badge="cc-local"]')!
    assert.ok(localUpdateBadge, 'Expected update badge on outdated local computer card')
    assert.match(localUpdateBadge.textContent, /0\.2\.0/)
    assert.ok(modal.querySelector('[data-codingns-cc-upgrade="cc-local"]'), 'Expected upgrade button when update is available')

    // Clicking update badge opens local upgrade dialog with one-click upgrade button
    localUpdateBadge.click()
    await flushMicrotasks()
    const localDialog = modal.querySelector('[data-codingns-cc-upgrade-dialog="cc-local"]')!
    assert.ok(localDialog)
    const upgradeSubmitBtn = localDialog.querySelector('[data-codingns-cc-upgrade-local-submit]')!
    assert.ok(upgradeSubmitBtn)
    upgradeSubmitBtn.click()
    await flushMicrotasks()
    await flushMicrotasks()

    assert.equal(upgradeCalls.length, 1)
    assert.equal(upgradeCalls[0]!.computerId, 'cc-local')
    assert.equal(upgradeCalls[0]!.targetVersion, '0.2.0')
    assert.equal(modal.querySelector('[data-codingns-cc-upgrade-dialog="cc-local"]'), null)
    assert.equal(modal.querySelector('[data-codingns-cc-update-badge="cc-local"]'), null)
    assert.equal(
      modal.querySelector('[data-codingns-cc-upgrade="cc-local"]'),
      null,
      'Upgrade button must be hidden once computer is up-to-date',
    )
    assert.equal(modal.querySelector('[data-codingns-cc-card-meta="cc-local"]')!.textContent, '127.0.0.1:8790 · v0.2.0')

    // Opening upgrade dialog on remote computer shows editable container name & copyable Docker/Compose commands
    const remoteUpgradeBtn = modal.querySelector('[data-codingns-cc-upgrade="cc-remote"]')!
    assert.ok(remoteUpgradeBtn)
    remoteUpgradeBtn.click()
    await flushMicrotasks()

    const remoteDialog = modal.querySelector('[data-codingns-cc-upgrade-dialog="cc-remote"]')!
    assert.ok(remoteDialog)
    assert.equal(remoteDialog.querySelector('[data-codingns-cc-upgrade-local-submit]'), null)
    const cmdPre = remoteDialog.querySelector('[data-codingns-cc-upgrade-command]')!
    const composePre = remoteDialog.querySelector('[data-codingns-cc-upgrade-compose-command]')!
    assert.match(cmdPre.textContent, /^docker pull ghcr\.io\/jingyi0605\/codingns4dsh-cloud-computer:0\.2\.0 && docker rm -f dsh-cloud-computer-8791/)
    assert.equal(composePre.textContent, 'docker compose pull && docker compose up -d')

    // Changing container name dynamically updates volume prefix and command
    const containerInput = remoteDialog.querySelector('[data-codingns-cc-upgrade-container-name]')!
    containerInput.value = 'my-nas-box'
    containerInput.dispatchEvent(new Event('input'))
    assert.match(cmdPre.textContent, /docker rm -f my-nas-box/)
    assert.match(cmdPre.textContent, /-v my_nas_box_store:\/computer-store/)
  } finally {
    panel.dispose()
  }
})
