import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { slashProxySources, watchSlashMenuOrder } from '../src/client/slash-menu-order.js'
import { registerDelegateCommand } from '../data/build/dist/client/delegate-command.js'
import { DELEGATE_POPUP_CSS } from '../data/build/dist/client/delegate-popup-styles.js'
import { installProviderIcons } from '../data/build/dist/client/provider-icons.js'
import {
  DELEGATE_MENU_PROXY_ATTRIBUTE,
  DELEGATE_MENU_ROW_ATTRIBUTE,
  DELEGATE_CHIP_LOGO_ATTRIBUTE,
  DELEGATE_POPUP_LOGO_ATTRIBUTE,
  DELEGATE_TIMELINE_CARD_ATTRIBUTE,
  DELEGATE_TIMELINE_CHIP_ATTRIBUTE,
  DELEGATE_UI_STYLE_ID,
  parseDelegationTimelineCard,
  parseDelegationTimelineCarriers,
  setDelegatePopupOptions,
  startDelegateUiDom,
} from '../data/build/dist/client/delegate-ui-dom.js'

/**
 * `/委派` 界面增强的 DOM 测试。
 *
 * 只覆盖插件真正依赖的 DOM 契约：`/` 菜单的 listbox/option/sectionTitle 结构，
 * 以及委派弹层的搜索框 + option + labelText 结构。
 */

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

class FakeObserver {
  constructor(callback: (records: unknown[], observer: FakeObserver) => void) {
    this.callback = callback
    this.disconnected = false
  }

  callback: (records: unknown[], observer: FakeObserver) => void
  disconnected: boolean
  document: FakeDocument | null = null

  observe(target: { ownerDocument?: FakeDocument }): void {
    this.disconnected = false
    // 记录被观察的文档，属性写入时由它同步派发记录。
    this.document = target.ownerDocument ?? null
    if (this.document !== null) this.document.observer = this
  }

  disconnect(): void {
    this.disconnected = true
    if (this.document !== null && this.document.observer === this) this.document.observer = null
  }

  trigger(records: unknown[] = []): void {
    this.callback(records, this)
  }
}

class FakeElement {
  constructor(tagName: string, ownerDocument?: FakeDocument) {
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = ownerDocument
    this.children = []
    this.attributes = new Map()
    this.listeners = new Map()
    this.parent = null
    if (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') this.value = ''
  }

  tagName: string
  ownerDocument: FakeDocument | undefined
  children: FakeElement[]
  attributes: Map<string, string>
  listeners: Map<string, Array<(event: unknown) => void>>
  parent: FakeElement | null
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  hidden = false
  value?: string
  scrollTop = 0
  scrolledIntoView = 0
  private ownText = ''

  focus(): void {
    if (this.ownerDocument !== undefined) {
      this.ownerDocument.activeElement = this
      this.ownerDocument.onFocus?.(this)
    }
  }

  scrollIntoView(): void {
    this.scrolledIntoView += 1
  }

  get nodeType(): number {
    return this.tagName === '#TEXT' ? 3 : this.tagName === '#FRAGMENT' ? 11 : 1
  }

  get nodeValue(): string | null {
    return this.nodeType === 3 ? this.textContent : null
  }

  get childNodes(): FakeElement[] {
    return this.children
  }

  /** 与真实 DOM 一致：没有自有文本时聚合子节点文本。 */
  get textContent(): string {
    if (this.ownText !== '') return this.ownText
    return this.children.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    this.ownText = value
    this.children = []
  }

  get parentNode(): FakeElement | null {
    return this.parent
  }

  get childNodes(): FakeElement[] {
    return this.children
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  get nextSibling(): FakeElement | null {
    if (this.parent === null) return null
    const index = this.parent.children.indexOf(this)
    return this.parent.children[index + 1] ?? null
  }

  get nextElementSibling(): FakeElement | null {
    return this.nextSibling
  }

  appendChild<T extends FakeElement>(child: T): T {
    child.parent = this
    this.children.push(child)
    return child
  }

  append(...children: FakeElement[]): void {
    for (const child of children) this.appendChild(child)
  }

  replaceChild(replacement: FakeElement, oldChild: FakeElement): void {
    const children = replacement.nodeType === 11 ? [...replacement.children] : [replacement]
    for (const child of children) this.insertBefore(child, oldChild)
    oldChild.remove()
  }

  insertBefore<T extends FakeElement>(child: T, reference: FakeElement | null): T {
    child.parent = this
    if (reference === null) {
      this.children.push(child)
      return child
    }
    const index = this.children.indexOf(reference)
    if (index < 0) this.children.push(child)
    else this.children.splice(index, 0, child)
    return child
  }

  remove(): void {
    if (this.parent === null) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
  }

  replaceChildren(...children: FakeElement[]): void {
    for (const child of [...this.children]) child.remove()
    this.append(...children)
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, bottom: 24, width: 240 }
  }

  cloneNode(deep?: boolean): FakeElement {
    const copy = new FakeElement(this.tagName, this.ownerDocument)
    for (const [name, value] of this.attributes) copy.attributes.set(name, value)
    // 真实 DOM 里文本是子节点；这里的 ownText 是节点自身文本，深浅拷贝都要保留，
    // 否则克隆行的标题会丢失（deep 只决定是否继续复制子树）。
    copy.ownText = this.ownText
    if (deep === true) for (const child of this.children) copy.appendChild(child.cloneNode(true))
    return copy
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
    // 真实 MutationObserver 在「写入相同值」时同样产生记录，测试必须照此建模，
    // 否则复现不出「无脑写属性 → 观察器触发 → 再写」的自激循环。
    this.ownerDocument?.notifyMutation?.(this, name)
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
    this.ownerDocument?.notifyMutation?.(this, name)
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  dispatchEvent(event: { type: string; preventDefault?: () => void; stopPropagation?: () => void }): boolean {
    // 浏览器事件天然带这两个方法；测试传入的裸对象补齐，避免转发逻辑误报。
    const normalized = {
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
      ...event,
    }
    for (const listener of this.listeners.get(normalized.type) ?? []) listener(normalized)
    return true
  }

  matches(selector: string): boolean {
    return matchesSelector(this, selector)
  }

  closest(selector: string): FakeElement | null {
    return this.matches(selector) ? this : this.parent?.closest(selector) ?? null
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  querySelectorAll(selector: string): FakeElement[] {
    return findAll(this, selector)
  }
}

class FakeMouseEvent {
  type: string
  init: { bubbles?: boolean; cancelable?: boolean } | undefined

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type
    this.init = init
  }

  preventDefault(): void {}
  stopPropagation(): void {}
}

class FakeDocument {
  documentElement = new FakeElement('html')
  head = new FakeElement('head')
  body = new FakeElement('body')
  activeElement: FakeElement | null = null
  onFocus: ((target: FakeElement) => void) | undefined
  defaultView = { MouseEvent: FakeMouseEvent }
  /** 当前挂载的假观察器；属性写入时同步回调，模拟 MutationObserver 的记录派发。 */
  observer: FakeObserver | null = null
  /** 一次写入触发的回调计数，用来给自激循环设上限。 */
  mutations = 0

  constructor() {
    this.documentElement.ownerDocument = this
    this.head.ownerDocument = this
    this.body.ownerDocument = this
  }

  /**
   * 属性变化通知。
   *
   * 真实 MutationObserver 的回调是异步微任务，但「回调里再写属性」同样会再入队一条
   * 记录，最终表现为无限循环。这里同步回调即可复现同一失效模式，并让死循环以计数
   * 上限直接失败而不是挂住测试。
   */
  notifyMutation(target: FakeElement, name: string): void {
    if (name !== 'aria-selected') return
    if (this.observer === null || this.observer.disconnected) return
    this.mutations += 1
    if (this.mutations > 500) throw new Error('观察器自激循环：属性写入触发了过多回调')
    this.observer.callback([{ type: 'attributes', attributeName: name, target }], this.observer)
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this)
  }

  createTextNode(value: string): FakeElement {
    const node = this.createElement('#text')
    node.textContent = value
    return node
  }

  createDocumentFragment(): FakeElement {
    return this.createElement('#fragment')
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  querySelectorAll(selector: string): FakeElement[] {
    return findAll(this.body, selector).concat(findAll(this.head, selector))
  }
}

/** 支持 tag、[attr]、[attr="v"]、[attr^="v"]、[attr*="v"] 与 tag[attr="v"]。 */
function matchesSelector(element: FakeElement, selector: string): boolean {
  if (selector.includes(',')) return selector.split(',').some(part => matchesSelector(element, part))
  const parsed = parseSelector(selector)
  if (parsed === null) return false
  if (parsed.tag !== undefined && element.tagName !== parsed.tag.toUpperCase()) return false
  for (const test of parsed.tests) {
    const value = element.getAttribute(test.name)
    if (value === null) return false
    if (test.op === undefined) continue
    if (test.op === '=' && value !== test.value) return false
    if (test.op === '^=' && !value.startsWith(test.value ?? '')) return false
    if (test.op === '*=' && !value.includes(test.value ?? '')) return false
  }
  return true
}

function parseSelector(selector: string): { tag?: string; tests: Array<{ name: string; op?: string; value?: string }> } | null {
  const match = /^([A-Za-z][A-Za-z0-9-]*)?((?:\[[^\]]*\])*)$/u.exec(selector.trim())
  if (match === null) return null
  const tests: Array<{ name: string; op?: string; value?: string }> = []
  for (const raw of match[2]?.match(/\[[^\]]*\]/gu) ?? []) {
    const body = raw.slice(1, -1)
    const attr = /^([^=^$*~|]+)(?:([\^$*~|]?=)"([^"]*)")?$/u.exec(body)
    if (attr === null) return null
    tests.push({
      name: attr[1]!,
      ...(attr[2] === undefined ? {} : { op: attr[2] }),
      ...(attr[3] === undefined ? {} : { value: attr[3] }),
    })
  }
  return { ...(match[1] === undefined ? {} : { tag: match[1] }), tests }
}

function findAll(root: FakeElement, selector: string): FakeElement[] {
  const found: FakeElement[] = []
  const visit = (node: FakeElement): void => {
    for (const child of node.children) {
      if (matchesSelector(child, selector)) found.push(child)
      visit(child)
    }
  }
  visit(root)
  return found
}

function element(dom: FakeDocument, tagName: string, attributes: Record<string, string> = {}): FakeElement {
  const node = dom.createElement(tagName)
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
  return node
}

/** 构造 `/` 菜单：添加分类（file/goal/plan/feedback）+ 指令分类（委派）。 */
function slashMenu(dom: FakeDocument, label = '委派'): { listbox: FakeElement; delegateRow: FakeElement } {
  const listbox = element(dom, 'div', { role: 'listbox' })
  const viewport = element(dom, 'div')
  listbox.appendChild(viewport)
  viewport.appendChild(element(dom, 'div', { class: 'x_sectionTitle' })).textContent = '添加'
  for (const [index, name] of ['文件', '目标', '计划', '反馈'].entries()) {
    viewport.appendChild(menuRow(dom, `dsh-slash-option-command-${index}`, name))
  }
  viewport.appendChild(element(dom, 'div', { class: 'x_sectionTitle' })).textContent = '指令'
  const delegateRow = menuRow(dom, 'dsh-slash-option-command-99', label)
  viewport.appendChild(delegateRow)
  dom.body.appendChild(listbox)
  return { listbox, delegateRow }
}

function menuRow(dom: FakeDocument, id: string, label: string): FakeElement {
  const row = element(dom, 'button', { role: 'option', id, 'aria-selected': 'false' })
  const name = element(dom, 'span', { class: 'x_itemName' })
  name.textContent = label
  row.appendChild(name)
  return row
}

/** 构造委派弹层：card > input(placeholder) + listbox > option > label > labelText。 */
function delegatePopup(dom: FakeDocument, labels: readonly string[], placeholder = '搜索外部 Agent'): FakeElement {
  const card = element(dom, 'div')
  card.appendChild(element(dom, 'input', { placeholder }))
  const listbox = element(dom, 'div', { role: 'listbox' })
  for (const [index, label] of labels.entries()) {
    const row = element(dom, 'div', { role: 'option' })
    const wrap = element(dom, 'span', { class: 'x_label' })
    const text = element(dom, 'span', { class: 'x_labelText' })
    text.textContent = label
    wrap.appendChild(text)
    row.appendChild(wrap)
    row.setAttribute('data-index', String(index))
    listbox.appendChild(row)
  }
  card.appendChild(listbox)
  dom.body.appendChild(card)
  return listbox
}

const ICONS: Record<string, string> = { codex: 'data:image/png;base64,CODEX', gemini: 'data:image/png;base64,GEMINI' }

test('委派菜单行被搬进「添加」分类，真实行隐藏且不被移动', async () => {
  const dom = new FakeDocument()
  const { listbox, delegateRow } = slashMenu(dom)
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })
  await nextTurn()
  try {
    // 真实行仍留在原分类，只被标记隐藏（绝不移动 React 拥有的节点）。
    assert.equal(delegateRow.hasAttribute(DELEGATE_MENU_ROW_ATTRIBUTE), true)
    const viewport = listbox.children[0]!
    assert.equal(delegateRow.parent, viewport, '真实行必须仍在原视口内，不能被移动')
    assert.equal(viewport.children.at(-1), delegateRow, '真实行仍留在指令分类末尾')

    const proxies = listbox.querySelectorAll(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)
    assert.equal(proxies.length, 1)
    const proxy = proxies[0]!
    // 代理行紧跟添加分类的最后一行，位于指令分类标题之前。
    const order = viewport.children.map((child) => child.getAttribute('class') === 'x_sectionTitle' ? `#${child.textContent}` : (child.textContent ?? ''))
    assert.deepEqual(order, ['#添加', '文件', '目标', '计划', '反馈', '委派', '#指令', '委派'])
    assert.equal(proxy.getAttribute('id'), null, '克隆行不能复制真实行的 DOM id')
  } finally {
    controller.dispose()
  }
})

test('委派使用原生输入提示插槽并保留 DSH 管理的节点', async (testContext) => {
  const { createPresentationSlots } = await import('./fixtures/presentation-slots.ts')
  const placeholderSlot = 'conversation.input.placeholder'
  const dom = new FakeDocument()
  const placeholder = element(dom, 'div', { 'data-composer-placeholder': 'true' })
  const nativeNode = element(dom, 'span', { 'data-slot': placeholderSlot })
  nativeNode.textContent = '发消息或创建任务'
  placeholder.appendChild(nativeNode)
  dom.body.appendChild(placeholder)
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom })
  testContext.after(() => {
    if (previousDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Object.defineProperty(globalThis, 'document', previousDocument)
  })
  const ctx = new Context()
  const slots = createPresentationSlots()
  ctx.provide('slots', slots)
  const dispose = registerDelegateCommand(ctx, {
    rpc: { call: async () => { throw new Error('输入提示不应请求 RPC') } },
    locale: { bind: () => (key: string) => key } as never,
  })
  try {
    assert.equal(placeholder.firstChild, nativeNode)
    assert.equal(slots.entries(placeholderSlot).length, 0)
    testContext.after(slots.register({ name: 'root', children: {
      [placeholderSlot]: { kind: 'chain', scope: 'session', inline: true },
    } }, () => null))
    await nextTurn()
    assert.equal(slots.entries(placeholderSlot).length, 1)
  } finally {
    dispose()
  }
  await nextTurn()
  assert.equal(slots.entries(placeholderSlot).length, 0)
  assert.equal(placeholder.firstChild, nativeNode)
})

test('the # and /delegate menus show the Host diagnostic, and @ exposes no delegate candidates', async (testContext) => {
  const dom = new FakeDocument()
  const events = new FakeElement('document', dom)
  const view = new FakeElement('window', dom)
  Object.assign(dom, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: () => undefined,
  })
  Object.assign(view, { innerWidth: 800, innerHeight: 600, getSelection: () => null, removeEventListener: () => undefined })
  for (const [name, value] of Object.entries({ document: dom, window: view, Element: FakeElement, HTMLElement: FakeElement })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    testContext.after(() => {
      if (previous === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, previous)
    })
  }
  const conversation = dom.body.appendChild(element(dom, 'div', { 'data-conversation-session': 'external-parent' }))
  const editor = conversation.appendChild(element(dom, 'div', { contenteditable: 'true' }))
  const notices: [string, string][] = []
  const input = {
    state: { getSnapshot: () => ({ draft: '#', draftRev: 1, phase: 'plain' }) },
    caretSpan: () => ({ start: 1, end: 1, draftRev: 1 }),
    notify: (level: string, message: string) => notices.push([level, message]),
  }
  const ctx = new Context()
  const session = { sessionId: 'external-parent' }
  let menu: { name: string; ui: { options(session: { sessionId: string }, signal: AbortSignal): Promise<readonly unknown[]> } } | undefined
  let referenceSource: { trigger: string; showGroupTitle: boolean; candidates(session: { sessionId: string }, request: { query: string; signal: AbortSignal }): Promise<readonly unknown[]> } | undefined
  ctx.provide('commandUi', { register(contribution: NonNullable<typeof menu>) {
    menu = contribution
    return () => undefined
  } })
  ctx.provide('inputTriggers', { registerSource(source: NonNullable<typeof referenceSource>) {
    referenceSource = source
    return () => undefined
  } })
  ctx.provide('conversation', { input: { for: () => input, shell: () => input } })
  const calls: string[] = []
  const signals: AbortSignal[] = []
  let capabilityFailure: (() => Promise<never>) | undefined
  const message = 'Enable Managed subagents in settings to use /delegate in an external Agent session.'
  const dispose = registerDelegateCommand(ctx, {
    rpc: { call: async (_channel, action, payload, signal) => {
      calls.push(action)
      assert.deepEqual(payload, session)
      assert.ok(signal instanceof AbortSignal)
      signals.push(signal)
      if (capabilityFailure !== undefined) return capabilityFailure()
      return { ok: true, value: { supported: false, code: 'CODINGNS_DELEGATE_UNAVAILABLE', message } }
    } },
    locale: { bind: () => (key: string) => key } as never,
  })
  try {
    await nextTurn()
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    const popup = dom.querySelector('[data-codingns-delegate-hash-popup]')
    assert.equal(popup?.textContent, message)
    assert.equal(popup?.querySelector('[role="option"]'), null)
    assert.deepEqual(calls, ['cli/delegate/capability'])

    const signal = new AbortController().signal
    assert.equal(referenceSource?.trigger, '@')
    assert.equal(referenceSource?.showGroupTitle, false)
    assert.deepEqual(await referenceSource?.candidates(session, { query: 'codex', signal }), [])
    assert.equal(menu?.name, 'delegate')
    assert.deepEqual(await menu?.ui.options(session, signal), [])
    assert.deepEqual(notices, [['error', message]])
    assert.deepEqual(calls, ['cli/delegate/capability', 'cli/delegate/capability'])
    assert.equal(signals[1], signal)

    capabilityFailure = async () => { throw new Error('Host connection interrupted') }
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    assert.equal(popup?.textContent, 'Host connection interrupted')
    assert.deepEqual(await menu?.ui.options(session, signal), [])
    assert.deepEqual(notices.at(-1), ['error', 'Host connection interrupted'])

    const deferred = Promise.withResolvers<never>()
    capabilityFailure = () => deferred.promise
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    const hashSignal = signals.at(-1)!
    events.dispatchEvent({ type: 'keydown', key: 'Escape' } as never)
    assert.equal(hashSignal.aborted, true)
    const controller = new AbortController()
    const slashOptions = menu!.ui.options(session, controller.signal)
    assert.equal(signals.at(-1), controller.signal)
    controller.abort()
    deferred.reject(new Error('Cancelled request'))
    assert.deepEqual(await slashOptions, [])
    assert.equal(dom.querySelector('[data-codingns-delegate-hash-popup]'), null)
    assert.equal(notices.length, 2)
    assert.ok(calls.every(action => action === 'cli/delegate/capability'))
  } finally {
    dispose()
    await nextTurn()
  }
})

test('点击「添加」分类里的委派行会转发交互到真实行', async () => {
  const dom = new FakeDocument()
  const { listbox, delegateRow } = slashMenu(dom)
  const seen: string[] = []
  delegateRow.addEventListener('mousedown', () => seen.push('mousedown'))
  delegateRow.addEventListener('mousemove', () => seen.push('mousemove'))
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })
  await nextTurn()
  try {
    const proxy = listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)!
    proxy.dispatchEvent({ type: 'mousedown' })
    proxy.dispatchEvent({ type: 'mousemove' })
    assert.deepEqual(seen, ['mousedown', 'mousemove'], '代理行必须把选择与高亮都转发给真实行')
  } finally {
    controller.dispose()
  }
})

test('真实行被高亮时，添加分类里的克隆行同步高亮', async () => {
  const dom = new FakeDocument()
  const { listbox, delegateRow } = slashMenu(dom)
  const observer = new FakeObserver(() => undefined)
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: class {
      constructor(callback: (records: unknown[], observer: FakeObserver) => void) {
        observer.callback = callback
      }
      observe(): void {}
      disconnect(): void {}
    } as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })
  await nextTurn()
  try {
    const proxy = listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)!
    assert.equal(proxy.getAttribute('data-active'), 'false')

    delegateRow.setAttribute('aria-selected', 'true')
    observer.trigger()
    await nextTurn()
    assert.equal(proxy.getAttribute('data-active'), 'true')
    assert.equal(proxy.getAttribute('aria-selected'), 'true')

    delegateRow.setAttribute('aria-selected', 'false')
    observer.trigger()
    await nextTurn()
    assert.equal(proxy.getAttribute('data-active'), 'false')
  } finally {
    controller.dispose()
  }
})

test('委派弹层的适配器行带上对应 Provider 图标', async () => {
  const dom = new FakeDocument()
  const listbox = delegatePopup(dom, ['Command Code', 'Codex', 'Gemini CLI'])
  setDelegatePopupOptions([
    { id: 'command-code', label: 'Command Code', detail: '1.73.2' },
    { id: 'codex', label: 'Codex', detail: '0.159.2' },
    { id: 'gemini', label: 'Gemini CLI', detail: '0.43.0' },
  ])
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
    iconUrlForAdapter: (adapterId) => ICONS[adapterId],
  })
  await nextTurn()
  try {
    const rows = listbox.querySelectorAll('[role="option"]')
    assert.equal(rows.length, 3)
    // 只有插件提供图标的适配器会插图标；未知/无图标行保持原样。
    assert.equal(rows[0]!.querySelector(`[${DELEGATE_POPUP_LOGO_ATTRIBUTE}]`), null)
    assert.equal(rows[1]!.querySelector(`[${DELEGATE_POPUP_LOGO_ATTRIBUTE}]`)?.getAttribute('src'), ICONS.codex)
    assert.equal(rows[2]!.querySelector(`[${DELEGATE_POPUP_LOGO_ATTRIBUTE}]`)?.getAttribute('src'), ICONS.gemini)
    // 图标必须插在行首，且不打断文本节点。
    assert.equal(rows[1]!.firstChild?.getAttribute(DELEGATE_POPUP_LOGO_ATTRIBUTE), 'codex')
    assert.equal(rows[1]!.querySelector('[class*="labelText"]')?.textContent, 'Codex')
  } finally {
    controller.dispose()
  }
})

test('委派输入 ReferenceChip 显示 Provider Logo 和 Agent 名称', async () => {
  const dom = new FakeDocument()
  setDelegatePopupOptions([{ id: 'codex', label: 'Codex' }])
  const chip = element(dom, 'span', { 'data-composer-chip': 'codingns-delegate' })
  const label = element(dom, 'span', { title: 'Codex' })
  label.textContent = 'Codex'
  chip.appendChild(label)
  dom.body.appendChild(chip)
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
    iconUrlForAdapter: (adapterId) => ICONS[adapterId],
  })
  await nextTurn()
  try {
    const logo = chip.querySelector(`[${DELEGATE_CHIP_LOGO_ATTRIBUTE}]`)
    assert.equal(logo?.getAttribute('src'), ICONS.codex)
    assert.equal(logo, chip.firstChild)
    assert.equal(label.textContent, 'Codex')
  } finally {
    controller.dispose()
  }
})

test('时间线 carrier 解析出稳定 Agent 标识和展示名称', () => {
  const source = '请先实现 @Claude Code<!--codingns:delegate:v1:claude-code:Claude%20Code-->，再交给 @Codex<!--codingns:delegate:v1:codex:Codex--> 复核'
  assert.deepEqual(parseDelegationTimelineCarriers(source), [
    {
      raw: '@Claude Code<!--codingns:delegate:v1:claude-code:Claude%20Code-->',
      adapterId: 'claude-code',
      label: 'Claude Code',
      start: 5,
      end: 70,
    },
    {
      raw: '@Codex<!--codingns:delegate:v1:codex:Codex-->',
      adapterId: 'codex',
      label: 'Codex',
      start: 75,
      end: 120,
    },
  ])
  assert.equal(parseDelegationTimelineCarriers('<!--codingns:delegate:v1:codex:%E0%A4%A-->').length, 0)
  const withOtherMention = '联系 @someone 后交给 @Codex<!--codingns:delegate:v1:codex:Codex-->'
  const [mention] = parseDelegationTimelineCarriers(withOtherMention)
  assert.equal(mention?.raw, '@Codex<!--codingns:delegate:v1:codex:Codex-->')
})

test('带图消息的回显和时间线只替换 carrier 文本，停用时保留原图片节点', async () => {
  const dom = new FakeDocument()
  const carrier = '@Codex<!--codingns:delegate:v1:codex:Codex-->'
  const rows = [element(dom, 'div', { 'data-submission-echo': '' }), element(dom, 'div', { class: 'x_userRow' })]
  const attachments = rows.map((row, index) => {
    const bubble = row.appendChild(element(dom, 'div', { class: index === 0 ? 'x_preview' : 'x_bubble' }))
    const image = element(dom, 'img', { src: '/attachments/screenshot.png' })
    bubble.append(dom.createTextNode(`${carrier} inspect`), image)
    dom.body.appendChild(row)
    return { bubble, image }
  })
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
    iconUrlForAdapter: () => undefined,
  })
  try {
    controller.refresh()
    await nextTurn()
    for (const { bubble, image } of attachments) {
      assert.equal(bubble.querySelector(`[${DELEGATE_TIMELINE_CHIP_ATTRIBUTE}]`)?.textContent, '@Codex')
      assert.equal(bubble.textContent, '@Codex inspect')
      assert.equal(bubble.querySelector('img'), image)
    }
  } finally {
    controller.dispose()
  }
  for (const { bubble, image } of attachments) {
    assert.equal(bubble.textContent, `${carrier} inspect`)
    assert.equal(bubble.querySelector('img'), image)
  }
})

test('Host 改写后的委派指令解析为任务卡片数据', () => {
  const instruction = [
    '[CodingNS 委派指令]',
    '任务：/ 检查登录流程并补充回归测试',
    '这条消息的附件会自动随首条任务消息发送给每个已授权的子会话。',
    '允许使用的外部 Agent：',
    '- command-code（Command Code，模型：适配器默认，能力：stream、tool-events）',
    '- codex（Codex，模型：gpt-5.4，能力：models）',
    '请先根据任务语义制定简短的角色和步骤计划：明确每一步的目标 Agent、职责和 dependsOn。',
    '然后调用已有 agent_subagent 工具执行委派。',
  ].join('\n')
  assert.deepEqual(parseDelegationTimelineCard(instruction), {
    raw: instruction,
    task: '检查登录流程并补充回归测试',
    targets: [
      { adapterId: 'command-code', label: 'Command Code' },
      { adapterId: 'codex', label: 'Codex', modelId: 'gpt-5.4' },
    ],
  })
  assert.equal(parseDelegationTimelineCard('[CodingNS 委派指令]\n任务：空目标\n允许使用的外部 Agent：\n'), undefined)
})

function englishInstruction(task: string, attachmentNotice: string): string {
  return [
    '[CodingNS delegation instructions]', `Task: ${task}`, attachmentNotice, 'Allowed external Agents:',
    '- codex (Codex, model: gpt-5.4, capabilities: models, stream)',
    '- dsh (DeepSeek Harness, model: adapter default, capabilities: reasoning)',
    'First create a short role and step plan from the task semantics.',
    'Then use the existing agent_subagent tool to delegate.',
  ].join('\n')
}

test('English delegation cards strip current and previously persisted attachment notices', () => {
  for (const [task, notice] of [
    ['Review the attached content.', 'Attachments from this message are automatically forwarded with the first task message to each authorized child session.'],
    ['Review the attached content.', 'Attachments from this message are automatically included in the initial prompt of each authorized child session.'],
    ['问codex这是什么图片\n也请检查文件', '这条消息的附件会自动随首条任务消息发送给每个已授权的子会话。'],
  ]) {
    const raw = englishInstruction(task!, notice!).replaceAll('\n', '\r\n')
    assert.deepEqual(parseDelegationTimelineCard(raw), { raw, task, targets: [
      { adapterId: 'codex', label: 'Codex', modelId: 'gpt-5.4' },
      { adapterId: 'dsh', label: 'DeepSeek Harness' },
    ] })
  }
})

test('the Chinese attachment-only fallback yields a task and omits the adapter default model', () => {
  const raw = [
    '[CodingNS 委派指令]', '任务：查看所附内容。',
    '这条消息的附件会自动随首条任务消息发送给每个已授权的子会话。',
    '允许使用的外部 Agent：', '- codex（Codex，模型：适配器默认，能力：stream）',
  ].join('\n')
  assert.deepEqual(parseDelegationTimelineCard(raw), { raw, task: '查看所附内容。', targets: [{ adapterId: 'codex', label: 'Codex' }] })
})

test('timeline fallback places roles sharing an adapter beside their assigned tasks', async () => {
  const dom = new FakeDocument()
  const user = dom.body.appendChild(element(dom, 'div', { 'data-chat-flow-kind': 'user' }))
  const bubble = user.appendChild(element(dom, 'div', { 'data-message-bubble': '' }))
  bubble.append(dom.createTextNode([
    '[CodingNS delegation instructions]', 'Task: First `@role:review` check the spec.\nThen `@role:dev` implement.',
    'Allowed external Agents:',
    '- codex (Developer, role: dev, model: adapter default, capabilities: stream)',
    '- codex (Reviewer, role: review, model: adapter default, capabilities: stream)',
  ].join('\n')))
  const controller = startDelegateUiDom({
    document: dom as never, MutationObserver: FakeObserver as never,
    menuLabel: () => 'Delegate', popupPlaceholder: () => 'Search agents', iconUrlForAdapter: () => undefined,
  })
  try {
    await nextTurn()
    const card = bubble.querySelector(`[${DELEGATE_TIMELINE_CARD_ATTRIBUTE}]`)
    assert.equal(card?.textContent, 'First Reviewer check the spec.\nThen Developer implement.')
    assert.equal(card?.querySelectorAll('[data-codingns-delegation-card-target]').length, 2)
  } finally {
    controller.dispose()
  }
})

test('native and translated user rows render the persisted mixed-language instruction and restore the original text node', async () => {
  const dom = new FakeDocument()
  const raw = [
    '[CodingNS delegation instructions]', 'Task: 问codex这是什么图片',
    '这条消息的附件会自动随首条任务消息发送给每个已授权的子会话。',
    'Allowed external Agents:', '- codex (Codex, model: adapter default, capabilities: ...)',
    'First create a short role and step plan from the task semantics.',
    'Then use the existing agent_subagent tool to delegate.',
  ].join('\n')
  assert.deepEqual(parseDelegationTimelineCard(raw), { raw, task: '问codex这是什么图片', targets: [{ adapterId: 'codex', label: 'Codex' }] })
  const rows = [
    { userAttrs: { class: 'x_userRow' }, assistantAttrs: { class: 'x_assistantRow' } },
    { userAttrs: { 'data-chat-flow-kind': 'user' }, assistantAttrs: { 'data-chat-flow-kind': 'assistant' } },
  ].map(({ userAttrs, assistantAttrs }) => {
    const user = dom.body.appendChild(element(dom, 'div', userAttrs))
    const attachments = user.appendChild(element(dom, 'div', { 'data-message-attachments': '' }))
    const image = attachments.appendChild(element(dom, 'img', { src: '/attachments/image.png' }))
    const caption = attachments.appendChild(element(dom, 'div', { class: 'x_preview' }))
    caption.append(dom.createTextNode(raw))
    const bubble = user.appendChild(element(dom, 'div', { 'data-message-bubble': '' }))
    const code = bubble.appendChild(element(dom, 'code'))
    const pre = bubble.appendChild(element(dom, 'pre'))
    code.append(dom.createTextNode(raw))
    pre.append(dom.createTextNode(raw))
    const originalText = dom.createTextNode(raw)
    bubble.append(originalText)
    const assistant = dom.body.appendChild(element(dom, 'div', assistantAttrs))
    const assistantBubble = assistant.appendChild(element(dom, 'div', { 'data-message-bubble': '' }))
    assistantBubble.append(dom.createTextNode(raw))
    return { user, attachments, image, caption, bubble, code, pre, originalText, assistantBubble }
  })
  const controller = startDelegateUiDom({
    document: dom as never, MutationObserver: FakeObserver as never,
    menuLabel: () => 'Delegate', popupPlaceholder: () => 'Search agents', iconUrlForAdapter: () => undefined,
  })
  try {
    await nextTurn()
    controller.refresh()
    await nextTurn()
    const cards = dom.querySelectorAll(`[${DELEGATE_TIMELINE_CARD_ATTRIBUTE}]`)
    assert.equal(cards.length, rows.length)
    for (const [index, { user, attachments, image, caption, bubble, code, pre, assistantBubble }] of rows.entries()) {
      const card = cards[index]!
      assert.equal(card.parentNode, bubble)
      assert.equal(card.tagName, 'SPAN')
      assert.equal(card.querySelector('[data-codingns-delegation-card-title]'), null)
      assert.equal(card.querySelector('[data-codingns-delegation-card-status]'), null)
      assert.equal(card.textContent, 'Codex 问codex这是什么图片')
      assert.equal(card.querySelector('[data-codingns-delegation-card-task]')?.textContent, '问codex这是什么图片')
      const badge = card.querySelector('[data-codingns-delegation-card-target="codex"]')
      assert.equal(badge?.textContent, 'Codex')
      assert.equal(badge?.getAttribute('title'), 'Delegation task: Codex (codex)')
      assert.equal(user.querySelector('[data-message-attachments]'), attachments)
      assert.equal(attachments.querySelector('img'), image)
      for (const excluded of [caption, code, pre, assistantBubble]) assert.equal(excluded.textContent, raw)
    }
  } finally {
    controller.dispose()
  }
  assert.equal(dom.querySelectorAll(`[${DELEGATE_TIMELINE_CARD_ATTRIBUTE}]`).length, 0)
  for (const { bubble, originalText, attachments, image } of rows) {
    assert.ok(bubble.childNodes.at(-1) === originalText, 'dispose restores the original text node')
    assert.equal(originalText.textContent, raw)
    assert.equal(attachments.querySelector('img'), image)
  }
})

test('界面增强对不认识的菜单结构完全静默，停用后移除全部插件节点', async () => {
  const dom = new FakeDocument()
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })
  await nextTurn()
  // 没有菜单/弹层时不产生任何节点。
  assert.equal(dom.body.children.length, 0)

  const { listbox, delegateRow } = slashMenu(dom)
  controller.refresh()
  await nextTurn()
  const proxy = listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)
  assert.notEqual(proxy, null)

  controller.dispose()
  assert.equal(delegateRow.hasAttribute(DELEGATE_MENU_ROW_ATTRIBUTE), false, '停用后必须恢复真实行')
  assert.equal(listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`), null)
  assert.equal(dom.querySelector(`style[data-plugin-css="${DELEGATE_UI_STYLE_ID}"]`), null, '样式属于 head，不在 body 中')
  assert.equal(dom.head.querySelector(`style[data-plugin-css="${DELEGATE_UI_STYLE_ID}"]`), null)
})

test('输入过滤词后菜单没有分类标题，委派入口必须保持可见', async () => {
  const dom = new FakeDocument()
  // rankByName 路径：只有扁平候选行，没有 sectionTitle。
  const listbox = element(dom, 'div', { role: 'listbox' })
  const viewport = element(dom, 'div')
  listbox.appendChild(viewport)
  const delegateRow = menuRow(dom, 'dsh-slash-option-command-99', '委派')
  viewport.appendChild(delegateRow)
  dom.body.appendChild(listbox)

  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })
  await nextTurn()
  try {
    // 无法放置代理行时绝不能隐藏真实行，否则委派入口会凭空消失。
    assert.equal(delegateRow.hasAttribute(DELEGATE_MENU_ROW_ATTRIBUTE), false)
    assert.equal(listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`), null)
  } finally {
    controller.dispose()
  }
})

test('菜单重新打开后代理行会跟随新的真实行重建', async () => {
  const dom = new FakeDocument()
  const first = slashMenu(dom)
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })
  await nextTurn()
  try {
    const proxyBefore = first.listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)
    assert.notEqual(proxyBefore, null)

    // 模拟 DSH 关闭并重开菜单：旧 DOM 整体被替换，行节点是全新的。
    first.listbox.remove()
    const second = slashMenu(dom)
    controller.refresh()
    await nextTurn()

    const proxyAfter = second.listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)
    assert.notEqual(proxyAfter, null, '新菜单必须重新注入代理行')
    assert.equal(second.delegateRow.hasAttribute(DELEGATE_MENU_ROW_ATTRIBUTE), true)
  } finally {
    controller.dispose()
  }
})

test('代理行不能被插件自己的隐藏规则命中，否则委派入口会整个消失', async () => {
  const dom = new FakeDocument()
  const { listbox } = slashMenu(dom)
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })
  await nextTurn()
  try {
    const proxy = listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)!
    // 克隆会复制真实行的标记；代理行若带着它，就会被 display:none 一起隐藏。
    assert.equal(
      proxy.hasAttribute(DELEGATE_MENU_ROW_ATTRIBUTE),
      false,
      '代理行不能继承隐藏真实行的标记',
    )
    // 隐藏规则本身也必须排除代理行，作为第二道保险。
    const css = dom.head.querySelector('style')?.textContent ?? ''
    assert.ok(css.includes(`:not([${DELEGATE_MENU_PROXY_ATTRIBUTE}])`), '隐藏规则必须排除代理行')
  } finally {
    controller.dispose()
  }
})

test('克隆行不能继承原生高亮类，高亮只由 data-active 驱动', async () => {
  const dom = new FakeDocument()
  const listbox = element(dom, 'div', { role: 'listbox' })
  const viewport = element(dom, 'div')
  listbox.appendChild(viewport)
  viewport.appendChild(element(dom, 'div', { class: 'x_sectionTitle' })).textContent = '添加'
  viewport.appendChild(menuRow(dom, 'dsh-slash-option-command-0', '文件'))
  viewport.appendChild(element(dom, 'div', { class: 'x_sectionTitle' })).textContent = '指令'
  // 真实行此刻正被高亮（CSS Modules 哈希类名），克隆会把它一起复制过来。
  const delegateRow = menuRow(dom, 'dsh-slash-option-command-99', '委派')
  delegateRow.setAttribute('class', '_3e4SsG_item _3e4SsG_active')
  delegateRow.setAttribute('aria-selected', 'true')
  viewport.appendChild(delegateRow)
  dom.body.appendChild(listbox)

  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })
  await nextTurn()
  try {
    const proxy = listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)!
    // 克隆时真实行是激活的，但克隆行必须从「未激活」开始，靠同步逻辑驱动。
    assert.equal(proxy.getAttribute('data-active'), 'true', '当前激活状态应立即同步')
    assert.equal(
      (proxy.getAttribute('class') ?? '').includes('_active'),
      false,
      '克隆行不能带原生高亮类，否则取消高亮后仍会保持高亮',
    )
  } finally {
    controller.dispose()
  }
})

test('鼠标移到菜单行不会触发观察器自激循环（回归：/ 菜单卡死）', async () => {
  const dom = new FakeDocument()
  const { listbox, delegateRow } = slashMenu(dom)
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })
  await nextTurn()
  try {
    const proxy = listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)!
    // 菜单刚打开时真实行未高亮；此时同步逻辑不得写 aria-selected，
    // 否则每次属性写入都会再触发一次观察器回调。
    assert.equal(proxy.hasAttribute('aria-selected'), false)
    const baseline = dom.mutations

    // 模拟鼠标移到委派行：DSH 把该行标记为 aria-selected="true"。
    // 修复前这里会「写克隆行 aria-selected → 触发观察器 → 再扫描 → 再写」无限循环。
    delegateRow.setAttribute('aria-selected', 'true')
    dom.observer?.trigger()
    await nextTurn()
    assert.equal(proxy.getAttribute('aria-selected'), 'true', '克隆行必须同步高亮')

    // 高亮期间重复触发（真实场景里悬停会持续产生记录）不得放大写入次数。
    const afterHover = dom.mutations
    dom.observer?.trigger()
    await nextTurn()
    assert.ok(
      dom.mutations - afterHover <= 2,
      `一次重扫不应产生连锁写入，实际新增 ${dom.mutations - afterHover} 次`,
    )
    assert.ok(dom.mutations - baseline < 100, '属性写入次数必须保持有界')
  } finally {
    controller.dispose()
  }
})

test('流式更新不查询文档，菜单变更按需批量扫描，refresh 保留全量扫描', async () => {
  const dom = new FakeDocument()
  const { listbox, delegateRow } = slashMenu(dom)
  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
    iconUrlForAdapter: (adapterId) => ICONS[adapterId],
  })
  await nextTurn()
  try {
    const queries: string[] = []
    const queryAll = dom.querySelectorAll.bind(dom)
    dom.querySelectorAll = (selector) => { queries.push(selector); return queryAll(selector) }
    const unrelated = element(dom, 'div')
    dom.body.appendChild(unrelated)
    let subtreeQueries = 0
    const chunk = element(dom, 'span')
    chunk.querySelector = () => { subtreeQueries++; return null }
    for (const attrs of [{ 'data-chat-flow-kind': 'assistant' }, { class: 'dsh_assistantRow' }, { role: 'tree' }, { 'data-sidebar-list-area': '' }]) {
      const parent = element(dom, 'div', attrs)
      dom.observer!.trigger([{ type: 'childList', target: { nodeType: 3, parentElement: parent }, addedNodes: [chunk], removedNodes: [chunk] }])
    }
    dom.observer!.trigger([{ type: 'attributes', target: element(dom, 'div', { role: 'treeitem' }), attributeName: 'aria-selected' }])
    await nextTurn()
    assert.deepEqual([subtreeQueries, queries.length], [0, 0])
    const user = element(dom, 'div', { 'data-chat-flow-kind': 'user' })
    dom.observer!.trigger([{ type: 'childList', target: user, addedNodes: [element(dom, 'span')], removedNodes: [] }])
    await nextTurn()
    assert.equal(queries.length, 1)
    assert.ok(queries[0].includes('userRow'))
    queries.length = 0
    for (let index = 0; index < 3; index++) {
      dom.observer!.trigger([{ type: 'childList', target: unrelated, addedNodes: [element(dom, 'span')], removedNodes: [] }])
    }
    await nextTurn()
    assert.deepEqual(queries, [], 'assistant streaming must not schedule a document scan even with an active proxy')

    delegateRow.setAttribute('aria-selected', 'true')
    delegateRow.setAttribute('aria-selected', 'true')
    await nextTurn()
    assert.deepEqual(queries, ['[role="listbox"]'], 'menu updates coalesce without scanning chips')
    assert.equal(listbox.querySelector(`[${DELEGATE_MENU_PROXY_ATTRIBUTE}]`)?.getAttribute('data-active'), 'true')
    queries.length = 0

    setDelegatePopupOptions([{ id: 'codex', label: 'Codex' }])
    await nextTurn()
    queries.length = 0
    const chip = element(dom, 'span', { 'data-composer-chip': 'codingns-delegate' })
    chip.textContent = 'Codex'
    dom.body.appendChild(chip)
    dom.observer!.trigger([{ type: 'childList', target: dom.body, addedNodes: [chip], removedNodes: [] }])
    await nextTurn()
    assert.deepEqual(queries, ['[data-composer-chip="codingns-delegate"]'])
    assert.equal(chip.querySelector(`[${DELEGATE_CHIP_LOGO_ATTRIBUTE}]`)?.getAttribute('src'), ICONS.codex)
    queries.length = 0

    controller.refresh()
    await nextTurn()
    assert.ok(queries.includes('[role="listbox"]'), 'refresh keeps a full scan')
    queries.length = 0
    dom.observer!.trigger()
    controller.dispose()
    queries.length = 0
    await nextTurn()
    assert.deepEqual(queries, [], 'dispose cancels a queued scan')
  } finally {
    controller.dispose()
  }
})

test('the # delegation popup renders roles with agent-sized avatar/name on line 1 and single-line truncated description on line 2', async (testContext) => {
  installProviderIcons(ICONS)
  testContext.after(() => installProviderIcons({}))
  const dom = new FakeDocument()
  const events = new FakeElement('document', dom)
  const view = new FakeElement('window', dom)
  Object.assign(dom, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: () => undefined,
  })
  const preferences = new Map<string, string>()
  Object.assign(view, { localStorage: { getItem: preferences.get.bind(preferences), setItem: preferences.set.bind(preferences) } })
  Object.assign(view, { innerWidth: 800, innerHeight: 600, getSelection: () => null, removeEventListener: () => undefined })
  for (const [name, value] of Object.entries({ document: dom, window: view, Element: FakeElement, HTMLElement: FakeElement })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    testContext.after(() => {
      if (previous === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, previous)
    })
  }
  const conversation = dom.body.appendChild(element(dom, 'div', { 'data-conversation-session': 'session-roles' }))
  const editor = conversation.appendChild(element(dom, 'div', { contenteditable: 'true' }))
  let inserted: { ref: string; label: string } | undefined
  let serialize!: (ref: string) => Promise<string>
  let select!: (option: { id: string; label: string; supportsEffort?: boolean }, session: { sessionId: string }) => Promise<void>
  let listOptions!: (session: { sessionId: string }, signal: AbortSignal) => Promise<Parameters<typeof select>[0][]>
  let supportsEffort = true
  let draft = '#'
  let draftRev = 1
  let span: { start: number; end: number; draftRev: number } | undefined
  const notices: string[] = []
  const input = {
    insertReference(value: { ref: string; label: string }, token: typeof span) {
      span = token
      inserted = value
      return true
    },
    state: { getSnapshot: () => ({ draft, draftRev, phase: 'plain' }) },
    caretSpan: () => ({ start: draft.length, end: draft.length, draftRev }),
    notify: (_level: string, text: string) => notices.push(text),
  }
  const ctx = new Context()
  ctx.provide('commandUi', { register: (command: { ui: { onSelect: typeof select; options: typeof listOptions } }) => {
    select = command.ui.onSelect
    listOptions = command.ui.options
    return () => undefined
  } })
  ctx.provide('inputTriggers', { registerSource: (source: { codec: { serialize: typeof serialize } }) => { serialize = source.codec.serialize; return () => undefined } })
  ctx.provide('conversation', { input: { for: () => input, shell: () => input } })
  const dispose = registerDelegateCommand(ctx, {
    rpc: {
      call: async (_channel, action) => {
        if (action === 'cli/delegate/capability') {
          return { ok: true, value: { supported: true, ...(supportsEffort ? { supportsEffort } : {}), code: 'OK', message: '' } }
        }
        if (action === 'cli/models') {
          const model = { id: 'hl/sol', name: 'Sol', efforts: ['low', 'max'], effortLabels: { max: 'Maximum' } }
          return { ok: true, value: { groups: [{ id: 'hl', name: 'HL', models: [model, { id: 'provider-default', name: 'Auto', efforts: ['default'] }, { id: 'basic', name: 'Basic', efforts: [] }] }] } }
        }
        if (action === 'cli/catalog') {
          return {
            ok: true,
            value: [
              { id: 'codex', name: 'Codex', installed: true, enabled: true, version: '0.159.2', command: 'codex' },
            ],
          }
        }
        if (action === 'roles/list') {
          return {
            ok: true,
            value: {
              roles: [
                {
                  slug: 'researcher',
                  name: 'Architecture Researcher',
                  description: 'Read-only codebase investigation\nand design trade-off analysis backed by concrete file citations.',
                  avatar: 'builtin:researcher',
                  accentColor: 'aqua',
                  adapterId: 'codex',
                  instructions: '# Researcher',
                  updatedAt: '2026-12-12T00:00:00.000Z',
                },
              ],
              diagnostics: [],
              directory: '/tmp/roles',
              revision: 1,
            },
          }
        }
        throw new Error(`Unexpected RPC action: ${action}`)
      },
    },
    locale: {
      bind: () => (key: string) => key,
      getSnapshot: () => ({ active: 'zh-CN' }),
    } as never,
    dshVersion: '0.2.3-alpha.4',
  })
  try {
    await nextTurn()
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    await nextTurn()
    const popup = dom.querySelector('[data-codingns-delegate-hash-popup]')
    assert.ok(popup !== null)
    assert.equal(popup.style.overflowX, 'hidden')
    const options = popup.querySelectorAll('[role="option"]')
    assert.ok(options.length >= 2)

    const roleRow = options[0]!
    assert.equal(roleRow.dataset.value, 'role:researcher')
    assert.equal(roleRow.style.flexDirection, 'column')
    assert.equal(roleRow.children.length, 2)

    const roleHeader = roleRow.children[0]!
    assert.equal(roleHeader.style.display, 'flex')
    assert.equal(roleHeader.style.alignItems, 'center')
    const roleAvatar = roleHeader.querySelector(`[${DELEGATE_POPUP_LOGO_ATTRIBUTE}]`)!
    assert.equal(roleAvatar.style.width, '16px')
    assert.equal(roleAvatar.style.height, '16px')
    assert.equal(roleAvatar.style.borderRadius, '3px')
    assert.equal(roleAvatar.style.objectFit, 'cover')
    const roleName = roleHeader.children[1]!
    assert.equal(roleName.textContent, 'Architecture Researcher')
    assert.equal(roleName.style.whiteSpace, 'nowrap')
    assert.equal(roleName.style.textOverflow, 'ellipsis')

    const roleDescription = roleRow.children[1]!
    assert.equal(roleDescription.hasAttribute('data-codingns-delegate-role-description'), true)
    assert.equal(roleDescription.textContent, 'Read-only codebase investigation and design trade-off analysis backed by concrete file citations.')
    assert.equal(roleDescription.getAttribute('title'), roleDescription.textContent)
    assert.equal(roleDescription.style.whiteSpace, 'nowrap')
    assert.equal(roleDescription.style.overflow, 'hidden')
    assert.equal(roleDescription.style.textOverflow, 'ellipsis')

    const agentRow = options.find((row) => row.dataset.value === 'codex')!
    assert.equal(agentRow.style.flexDirection, undefined)
    const agentIcon = agentRow.querySelector(`[${DELEGATE_POPUP_LOGO_ATTRIBUTE}]`)!
    assert.equal(agentIcon.style.width, '16px')
    assert.equal(agentIcon.style.height, '16px')
    assert.equal(agentIcon.style.borderRadius, '3px')
    assert.equal(agentRow.children.at(-1)?.textContent, '0.159.2')
    agentRow.dispatchEvent({ type: 'click' })
    await nextTurn()
    assert.doesNotMatch(popup.textContent, /cli.defaultEffort|delegate.agentOnly/u)
    assert.equal(popup.querySelector('[data-codingns-delegate-recent]'), null)
    const back = popup.querySelector('[aria-label="delegate.backToAgents"]')
    assert.ok(back)
    back.dispatchEvent({ type: 'click' })
    await nextTurn()
    assert.equal(inserted, undefined)
    const codex = popup.querySelectorAll('[role="option"]').find(row => row.dataset.value === 'codex')
    assert.ok(codex)
    codex.dispatchEvent({ type: 'click' })
    await nextTurn()
    const modelTitle = popup.querySelectorAll('span').find(node => node.textContent === 'Sol')
    assert.ok(modelTitle)
    modelTitle.parent!.dispatchEvent({ type: 'click' })
    assert.equal(inserted, undefined)
    const max = popup.querySelector('[aria-label="Sol · Maximum"]')
    assert.ok(max)
    max.dispatchEvent({ type: 'click' })
    assert.equal(inserted?.label, 'Codex · Sol · Maximum')
    assert.equal(await serialize(inserted!.ref), '@Codex<!--codingns:delegate:v4:max:codex:hl%2Fsol:Codex-->')
    await select({ id: 'codex', label: 'Codex', supportsEffort: true }, { sessionId: 'session-roles' })
    await nextTurn()
    const recent = dom.querySelector('[data-codingns-delegate-recent]')
    assert.ok(recent)
    assert.match(recent.textContent, /Sol · Maximum/u)
    inserted = undefined
    recent.dispatchEvent({ type: 'click' })
    assert.equal(await serialize(inserted!.ref), '@Codex<!--codingns:delegate:v4:max:codex:hl%2Fsol:Codex-->')
    await select({ id: 'codex', label: 'Codex', supportsEffort: true }, { sessionId: 'session-roles' })
    await nextTurn()
    const low = dom.querySelector('[aria-label="Sol · low"]')
    assert.ok(low)
    low.dispatchEvent({ type: 'click' })
    assert.equal(await serialize(inserted!.ref), '@Codex<!--codingns:delegate:v4:low:codex:hl%2Fsol:Codex-->')

    const session = { sessionId: 'session-roles' }
    const adapter = (await listOptions(session, new AbortController().signal)).find(item => item.id === 'codex')!
    assert.equal(adapter.supportsEffort, true)
    draft = '/delegate'
    draftRev++
    await select(adapter, session)
    await nextTurn()
    draft = ' '
    draftRev++
    dom.querySelector('[aria-label="Sol · Maximum"]')!.dispatchEvent({ type: 'click' })
    assert.deepEqual(span, { start: 0, end: 0, draftRev })
    assert.deepEqual(notices, [])
    await select(adapter, session)
    await nextTurn()
    draft = 'new draft'
    draftRev++
    dom.querySelector('[aria-label="Sol · low"]')!.dispatchEvent({ type: 'click' })
    assert.deepEqual(notices, ['delegate.draftChanged'])
    for (const id of ['provider-default', 'basic']) {
      await select(adapter, session)
      await nextTurn()
      const row = dom.querySelectorAll('[role="option"]').find(item => item.dataset.value === id)
      assert.ok(row)
      row.dispatchEvent({ type: 'click' })
      assert.equal(await serialize(inserted!.ref), `@Codex<!--codingns:delegate:v2:codex:${id}:Codex-->`)
    }
    supportsEffort = false
    const legacy = (await listOptions(session, new AbortController().signal)).find(item => item.id === 'codex')!
    await select(legacy, session)
    await nextTurn()
    assert.equal(dom.querySelector('[aria-label="Sol · Maximum"]'), null)
    dom.querySelectorAll('[role="option"]').find(item => item.dataset.value === 'hl/sol')!.dispatchEvent({ type: 'click' })
    assert.equal(await serialize(inserted!.ref), '@Codex<!--codingns:delegate:v2:codex:hl%2Fsol:Codex-->')
    await select({ id: 'role:researcher', label: 'Researcher' }, session)
    assert.equal(inserted!.ref, 'role:researcher')
    conversation.remove()
    await select(adapter, session)
    assert.equal(inserted!.ref, 'codex')
  } finally {
    dispose()
    await nextTurn()
  }
})

test('委派和凭据共享方向键监听，按可见顺序切换并在最后一次释放后解绑', (context) => {
  const dom = new FakeDocument()
  for (const [name, value] of Object.entries({ Element: FakeElement, MouseEvent: FakeMouseEvent })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    context.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const listeners = new Set<(event: KeyboardEvent) => void>()
  Object.assign(dom, {
    addEventListener: (_type: string, listener: (event: KeyboardEvent) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: KeyboardEvent) => void) => listeners.delete(listener),
  })
  const menu = dom.body.appendChild(element(dom, 'div', { role: 'listbox' }))
  const target = dom.body.appendChild(element(dom, 'textarea', {}))
  const row = (id: string) => menu.appendChild(element(dom, 'div', { role: 'option', id: `dsh-slash-option-${id}` }))
  const first = row('first')
  const delegateProxy = row('delegate-proxy')
  const credentialProxy = row('credential-proxy')
  const last = row('last')
  const credential = row('credential')
  const delegate = row('delegate')
  slashProxySources.set(delegateProxy as never, delegate as never)
  slashProxySources.set(credentialProxy as never, credential as never)
  let active = first
  first.setAttribute('aria-selected', 'true')
  for (const option of [first, delegate, credential, last]) {
    option.addEventListener('mousemove', () => {
      active.setAttribute('aria-selected', 'false')
      active = option
      active.setAttribute('aria-selected', 'true')
    })
  }
  const releaseDelegate = watchSlashMenuOrder(dom as never)
  const releaseCredential = watchSlashMenuOrder(dom as never)
  assert.equal(listeners.size, 1)
  const press = (key: string) => {
    for (const listener of listeners) listener({ key, target, preventDefault() {}, stopPropagation() {} } as never)
  }
  press('ArrowDown')
  assert.equal(active, delegate)
  releaseDelegate()
  releaseDelegate()
  press('ArrowDown')
  assert.equal(active, credential)
  press('ArrowUp')
  assert.equal(active, delegate)
  releaseCredential()
  assert.equal(listeners.size, 0)
})

test('the # adapter list loads once per opening, filters locally while typing, and reopens from cache', async (testContext) => {
  const dom = new FakeDocument()
  const events = new FakeElement('document', dom)
  const view = new FakeElement('window', dom)
  Object.assign(dom, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: () => undefined,
  })
  Object.assign(view, { innerWidth: 800, innerHeight: 600, getSelection: () => null, removeEventListener: () => undefined })
  for (const [name, value] of Object.entries({ document: dom, window: view, Element: FakeElement, HTMLElement: FakeElement })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    testContext.after(() => {
      if (previous === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, previous)
    })
  }
  const conversation = dom.body.appendChild(element(dom, 'div', { 'data-conversation-session': 'session-cache' }))
  const editor = conversation.appendChild(element(dom, 'div', { contenteditable: 'true' }))
  let draft = '#'
  let draftRev = 1
  const input = {
    state: { getSnapshot: () => ({ draft, draftRev, phase: 'plain' }) },
    caretSpan: () => ({ start: draft.length, end: draft.length, draftRev }),
    notify: () => undefined,
  }
  const ctx = new Context()
  ctx.provide('commandUi', { register: () => () => undefined })
  ctx.provide('inputTriggers', { registerSource: () => () => undefined })
  ctx.provide('conversation', { input: { for: () => input, shell: () => input } })
  const calls: string[] = []
  let holdCatalog: Promise<void> | undefined
  const dispose = registerDelegateCommand(ctx, {
    rpc: {
      call: async (_channel, action) => {
        calls.push(action)
        if (action === 'cli/delegate/capability') return { ok: true, value: { supported: true, supportsEffort: true, code: 'OK', message: '' } }
        if (action === 'cli/catalog') {
          await holdCatalog
          return { ok: true, value: [
            { id: 'codex', name: 'Codex', installed: true, enabled: true, version: '0.159.2', command: 'codex' },
            { id: 'claude-code', name: 'Claude Code', installed: true, enabled: true, version: '2.1.4', command: 'claude' },
          ] }
        }
        if (action === 'roles/list') return { ok: true, value: { roles: [], diagnostics: [], directory: '/tmp/roles', revision: 1 } }
        throw new Error(`Unexpected RPC action: ${action}`)
      },
    },
    locale: { bind: () => (key: string) => key, getSnapshot: () => ({ active: 'zh-CN' }) } as never,
    dshVersion: '0.2.3-alpha.4',
  })
  const optionIds = (): string[] => dom.querySelector('[data-codingns-delegate-hash-popup]')?.querySelectorAll('[role="option"]').map(row => row.dataset.value ?? '') ?? []
  const count = (action: string): number => calls.filter(item => item === action).length
  try {
    await nextTurn()
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    await nextTurn()
    assert.deepEqual(optionIds().sort(), ['claude-code', 'codex', 'dsh'])
    assert.equal(count('cli/catalog'), 1)

    // 继续输入过滤词：只在本地筛选，不重发请求，也不会中止上一轮。
    draft = '#claude'
    draftRev++
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(optionIds(), ['claude-code'])
    assert.equal(count('cli/catalog'), 1)
    assert.equal(count('cli/delegate/capability'), 1)

    // 关闭后再次打开：先用缓存显示，再后台刷新；已知支持委派时三个请求同时发出。
    events.dispatchEvent({ type: 'keydown', key: 'Escape' } as never)
    const release = Promise.withResolvers<void>()
    holdCatalog = release.promise
    draft = '#'
    draftRev++
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    assert.deepEqual(optionIds().sort(), ['claude-code', 'codex', 'dsh'])
    assert.equal(count('cli/delegate/capability'), 2)
    assert.equal(count('cli/catalog'), 2)
    assert.equal(count('roles/list'), 2)
    release.resolve()
    await nextTurn()
    assert.deepEqual(optionIds().sort(), ['claude-code', 'codex', 'dsh'])
  } finally {
    dispose()
    await nextTurn()
  }
})

test('the # level-1 list supports ArrowUp/ArrowDown/Enter/Escape and passes through IME, modifiers, and empty-match Enter', async (testContext) => {
  const dom = new FakeDocument()
  const events = new FakeElement('document', dom)
  const view = new FakeElement('window', dom)
  Object.assign(dom, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: () => undefined,
    onFocus: (target: FakeElement) => {
      events.dispatchEvent({ type: 'focusin', target } as never)
    },
  })
  const preferences = new Map<string, string>()
  Object.assign(view, {
    innerWidth: 1280,
    innerHeight: 800,
    navigator: { maxTouchPoints: 0 },
    localStorage: { getItem: preferences.get.bind(preferences), setItem: preferences.set.bind(preferences) },
    getSelection: () => null,
    removeEventListener: () => undefined,
  })
  for (const [name, value] of Object.entries({ document: dom, window: view, Element: FakeElement, HTMLElement: FakeElement })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    testContext.after(() => {
      if (previous === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, previous)
    })
  }
  const conversation = dom.body.appendChild(element(dom, 'div', { 'data-conversation-session': 'session-kb-level1' }))
  const editor = conversation.appendChild(element(dom, 'div', { contenteditable: 'true' }))
  let inserted: { ref: string; label: string } | undefined
  let draft = '#'
  let draftRev = 1
  const input = {
    insertReference(value: { ref: string; label: string }) {
      inserted = value
      draft = ''
      draftRev += 1
      return true
    },
    state: { getSnapshot: () => ({ draft, draftRev, phase: 'plain' }) },
    caretSpan: () => ({ start: draft.length, end: draft.length, draftRev }),
    notify: () => undefined,
  }
  const ctx = new Context()
  ctx.provide('commandUi', { register: () => () => undefined })
  ctx.provide('inputTriggers', { registerSource: () => () => undefined })
  ctx.provide('conversation', { input: { for: () => input, shell: () => input } })
  const dispose = registerDelegateCommand(ctx, {
    rpc: {
      call: async (_channel, action) => {
        if (action === 'cli/delegate/capability') return { ok: true, value: { supported: true, supportsEffort: true, code: 'OK', message: '' } }
        if (action === 'cli/catalog') {
          return {
            ok: true,
            value: [
              { id: 'codex', name: 'Codex', installed: true, enabled: true, version: '0.159.2', command: 'codex' },
              { id: 'antigravity', name: 'Antigravity', installed: true, enabled: true, version: '1.0.0', command: 'agy' },
            ],
          }
        }
        if (action === 'cli/models') {
          return {
            ok: true,
            value: {
              groups: [{
                id: 'google',
                name: 'Google',
                models: [{ id: 'gemini-neon', name: 'Gemini Neon', efforts: ['low', 'high'] }],
              }],
            },
          }
        }
        if (action === 'roles/list') {
          return {
            ok: true,
            value: {
              roles: [{
                slug: 'reviewer',
                name: 'Code Reviewer',
                description: 'Reviews diffs.',
                avatar: 'builtin:reviewer',
                accentColor: 'aqua',
                adapterId: 'codex',
                instructions: '# Reviewer',
                updatedAt: '2026-12-12T00:00:00.000Z',
              }],
              diagnostics: [],
              directory: '/tmp/roles',
              revision: 1,
            },
          }
        }
        throw new Error(`Unexpected RPC action: ${action}`)
      },
    },
    locale: { bind: () => (key: string) => key, getSnapshot: () => ({ active: 'zh-CN' }) } as never,
    dshVersion: '0.2.3-alpha.4',
  })
  const press = (key: string, extra: Record<string, unknown> = {}) => {
    let prevented = false
    let stopped = false
    events.dispatchEvent({
      type: 'keydown',
      key,
      target: editor,
      preventDefault: () => { prevented = true },
      stopPropagation: () => { stopped = true },
      ...extra,
    } as never)
    return { prevented, stopped }
  }
  const activeOptionId = (): string | undefined => dom
    .querySelector('[data-codingns-delegate-hash-popup]')
    ?.querySelectorAll('[role="option"]')
    .find(item => item.getAttribute('data-active') === 'true')
    ?.dataset.value

  try {
    await nextTurn()
    editor.focus()
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    await nextTurn()

    const popup = dom.querySelector('[data-codingns-delegate-hash-popup]')!
    assert.ok(popup !== null)
    const ids = popup.querySelectorAll('[role="option"]').map(item => item.dataset.value)
    assert.equal(ids[0], 'role:reviewer')
    assert.equal(activeOptionId(), 'role:reviewer')

    // 输入法组合态和修饰键不拦截。
    assert.equal(press('ArrowDown', { isComposing: true }).prevented, false)
    assert.equal(press('ArrowDown', { keyCode: 229 }).prevented, false)
    assert.equal(press('ArrowDown', { ctrlKey: true }).prevented, false)
    assert.equal(press('Enter', { shiftKey: true }).prevented, false)
    assert.equal(activeOptionId(), 'role:reviewer')

    // 一级列表左右键保留给输入框光标移动。
    assert.equal(press('ArrowLeft').prevented, false)
    assert.equal(press('ArrowRight').prevented, false)

    // 上下方向键循环移动高亮并滚入视野。
    const down1 = press('ArrowDown')
    assert.deepEqual(down1, { prevented: true, stopped: true })
    assert.equal(activeOptionId(), ids[1])
    assert.equal(popup.querySelectorAll('[role="option"]')[1]!.scrolledIntoView, 1)

    const up1 = press('ArrowUp')
    assert.deepEqual(up1, { prevented: true, stopped: true })
    assert.equal(activeOptionId(), 'role:reviewer')
    const wrapUp = press('ArrowUp')
    assert.deepEqual(wrapUp, { prevented: true, stopped: true })
    assert.equal(activeOptionId(), ids.at(-1))
    const wrapDown = press('ArrowDown')
    assert.deepEqual(wrapDown, { prevented: true, stopped: true })
    assert.equal(activeOptionId(), 'role:reviewer')

    // 回车选中当前高亮的角色并关闭弹层。
    const confirmRole = press('Enter')
    assert.deepEqual(confirmRole, { prevented: true, stopped: true })
    assert.equal(inserted?.ref, 'role:reviewer')
    assert.equal(dom.querySelector('[data-codingns-delegate-hash-popup]'), null)

    // 再次打开后用方向键定位到 Agent 并按 Enter 进入模型与思考强度页；长按重复 Enter 不误触发二级选择。
    inserted = undefined
    draft = '#'
    draftRev += 1
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    await nextTurn()
    while (activeOptionId() !== 'antigravity') press('ArrowDown')
    assert.deepEqual(press('Enter'), { prevented: true, stopped: true })
    await nextTurn()
    assert.ok(dom.querySelector('[aria-label="Gemini Neon · low"]') !== null)
    assert.deepEqual(press('Enter', { repeat: true }), { prevented: true, stopped: true })
    assert.equal(inserted, undefined)

    // 回到一级列表并过滤为空：普通输入框内的 Enter 不拦截（避免阻断发送如 `#123` 的消息）。
    dom.querySelector('[aria-label="delegate.backToAgents"]')!.dispatchEvent({ type: 'click' })
    await nextTurn()
    draft = '#unknown-target'
    draftRev += 1
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    assert.equal(activeOptionId(), undefined)
    assert.equal(press('Enter').prevented, false)
    assert.deepEqual(press('Escape'), { prevented: true, stopped: true })
    assert.equal(dom.querySelector('[data-codingns-delegate-hash-popup]'), null)
  } finally {
    dispose()
    await nextTurn()
  }
})

test('the model and effort popup supports 2D keyboard navigation, always switches effort on Left/Right even while searching, and restores focus', async (testContext) => {
  const dom = new FakeDocument()
  const events = new FakeElement('document', dom)
  const view = new FakeElement('window', dom)
  Object.assign(dom, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: () => undefined,
    onFocus: (target: FakeElement) => {
      events.dispatchEvent({ type: 'focusin', target } as never)
    },
  })
  const preferences = new Map<string, string>()
  const navigatorStub = { maxTouchPoints: 0 }
  Object.assign(view, {
    innerWidth: 1280,
    innerHeight: 800,
    navigator: navigatorStub,
    localStorage: { getItem: preferences.get.bind(preferences), setItem: preferences.set.bind(preferences) },
    getSelection: () => null,
    removeEventListener: () => undefined,
  })
  for (const [name, value] of Object.entries({ document: dom, window: view, Element: FakeElement, HTMLElement: FakeElement })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    testContext.after(() => {
      if (previous === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, previous)
    })
  }
  const conversation = dom.body.appendChild(element(dom, 'div', { 'data-conversation-session': 'session-kb-model' }))
  const editor = conversation.appendChild(element(dom, 'div', { contenteditable: 'true' }))
  const outsideInput = dom.body.appendChild(element(dom, 'input', { type: 'text' }))
  let inserted: { ref: string; label: string } | undefined
  let selectCommand!: (option: { id: string; label: string; supportsEffort?: boolean }, session: { sessionId: string }) => Promise<void>
  let draft = '#'
  let draftRev = 1
  let inputFocusCount = 0
  const input = {
    insertReference(value: { ref: string; label: string }) {
      inserted = value
      return true
    },
    focus() {
      inputFocusCount += 1
      editor.focus()
    },
    state: { getSnapshot: () => ({ draft, draftRev, phase: 'plain' }) },
    caretSpan: () => ({ start: draft.length, end: draft.length, draftRev }),
    notify: () => undefined,
  }
  const ctx = new Context()
  ctx.provide('commandUi', {
    register: (command: { ui: { onSelect: typeof selectCommand } }) => {
      selectCommand = command.ui.onSelect
      return () => undefined
    },
  })
  ctx.provide('inputTriggers', { registerSource: () => () => undefined })
  ctx.provide('conversation', { input: { for: () => input, shell: () => input } })
  const dispose = registerDelegateCommand(ctx, {
    rpc: {
      call: async (_channel, action) => {
        if (action === 'cli/delegate/capability') return { ok: true, value: { supported: true, supportsEffort: true, code: 'OK', message: '' } }
        if (action === 'cli/catalog') {
          return {
            ok: true,
            value: [{ id: 'antigravity', name: 'Antigravity', installed: true, enabled: true, version: '1.0.0', command: 'agy' }],
          }
        }
        if (action === 'roles/list') return { ok: true, value: { roles: [], diagnostics: [], directory: '/tmp/roles', revision: 1 } }
        if (action === 'cli/models') {
          return {
            ok: true,
            value: {
              groups: [{
                id: 'google',
                name: 'Google',
                models: [
                  { id: 'default-model', name: '跟随 Antigravity 默认模型', efforts: [] },
                  { id: 'gemini-neon', name: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
                  { id: 'gemini-carbon', name: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] },
                  { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
                  { id: 'gemini-hydrogen', name: 'Gemini Hydrogen', efforts: ['low', 'high'] },
                  { id: 'gemini-lithium', name: 'Gemini Lithium', efforts: ['low', 'medium'] },
                ],
              }],
            },
          }
        }
        throw new Error(`Unexpected RPC action: ${action}`)
      },
    },
    locale: { bind: () => (key: string) => key, getSnapshot: () => ({ active: 'zh-CN' }) } as never,
    dshVersion: '0.2.3-alpha.4',
  })

  const press = (key: string, target: FakeElement | null = dom.activeElement ?? editor, extra: Record<string, unknown> = {}) => {
    let prevented = false
    let stopped = false
    events.dispatchEvent({
      type: 'keydown',
      key,
      target,
      preventDefault: () => { prevented = true },
      stopPropagation: () => { stopped = true },
      ...extra,
    } as never)
    return { prevented, stopped }
  }
  const activeLevelLabel = (): string | null | undefined => dom
    .querySelector('[data-codingns-delegate-hash-popup]')
    ?.querySelectorAll('button')
    .find(btn => btn.getAttribute('data-active') === 'true')
    ?.getAttribute('aria-label')
  const searchBox = (): FakeElement | null => dom.querySelector('[data-codingns-delegate-hash-popup]')?.querySelector('input') ?? null

  try {
    await nextTurn()
    // 预设上次选择为 Gemini Neon · high。
    preferences.set('codingns.delegate.last:local:antigravity', JSON.stringify(['gemini-neon', 'high']))
    const session = { sessionId: 'session-kb-model' }
    const adapter = { id: 'antigravity', label: 'Antigravity', supportsEffort: true }

    // 1. 桌面端打开（>5 模型）：自动聚焦搜索框，默认高亮「上次选择」，Enter 直接复用并恢复输入框焦点。
    draft = '/delegate'
    draftRev += 1
    editor.focus()
    await selectCommand(adapter, session)
    await nextTurn()
    const firstSearch = searchBox()!
    assert.ok(firstSearch !== null)
    assert.equal(dom.activeElement, firstSearch)
    const recentBtn = dom.querySelector('[data-codingns-delegate-recent]')!
    assert.equal(recentBtn.getAttribute('data-active'), 'true')
    // 无关输入框上的按键不受影响。
    assert.equal(press('ArrowDown', outsideInput).prevented, false)
    const focusBeforeEnter = inputFocusCount
    assert.deepEqual(press('Enter'), { prevented: true, stopped: true })
    assert.equal(inserted?.label, 'Antigravity · Gemini Neon · high')
    assert.equal(dom.querySelector('[data-codingns-delegate-hash-popup]'), null)
    assert.equal(inputFocusCount, focusBeforeEnter + 1)
    assert.equal(dom.activeElement, editor)

    // 2. 再次打开：↓ 依次经过无思考强度模型、Gemini Neon（默认停在上次选中的 high 档）、左右循环切档。
    inserted = undefined
    await selectCommand(adapter, session)
    await nextTurn()
    const defaultRow = dom.querySelectorAll('[role="option"]').find(row => row.dataset.value === 'default-model')!
    assert.equal(defaultRow.parent?.getAttribute('data-simple'), 'true')
    assert.deepEqual(press('ArrowDown'), { prevented: true, stopped: true })
    assert.equal(defaultRow.getAttribute('data-active'), 'true')
    // 无思考强度行上左右键不拦截。
    assert.equal(press('ArrowRight').prevented, false)

    // 再按 ↓ 落到 Gemini Neon：默认高亮上次选中的 high，同时保留 data-selected="true"。
    assert.deepEqual(press('ArrowDown'), { prevented: true, stopped: true })
    assert.equal(activeLevelLabel(), 'Gemini Neon · high')
    assert.equal(dom.querySelector('[aria-label="Gemini Neon · high"]')!.getAttribute('data-selected'), 'true')
    // → 切到 xhigh，再 → 循环回 low，← 循环回 xhigh。
    assert.deepEqual(press('ArrowRight'), { prevented: true, stopped: true })
    assert.equal(activeLevelLabel(), 'Gemini Neon · xhigh')
    assert.equal(dom.querySelector('[aria-label="Gemini Neon · high"]')!.getAttribute('data-selected'), 'true')
    assert.deepEqual(press('ArrowRight'), { prevented: true, stopped: true })
    assert.equal(activeLevelLabel(), 'Gemini Neon · low')
    assert.deepEqual(press('ArrowLeft'), { prevented: true, stopped: true })
    assert.equal(activeLevelLabel(), 'Gemini Neon · xhigh')

    // 鼠标移到 Gemini Carbon · medium 同步高亮；随后按 ↓ 切到 Gemini Helium，同坐标 mousemove 不抢回焦点。
    const carbonMedium = dom.querySelector('[aria-label="Gemini Carbon · medium"]')!
    carbonMedium.dispatchEvent({ type: 'mousemove', clientX: 120, clientY: 200 } as never)
    assert.equal(activeLevelLabel(), 'Gemini Carbon · medium')
    assert.deepEqual(press('ArrowDown'), { prevented: true, stopped: true })
    assert.equal(activeLevelLabel(), 'Gemini Helium · low')
    carbonMedium.dispatchEvent({ type: 'mousemove', clientX: 120, clientY: 200 } as never)
    assert.equal(activeLevelLabel(), 'Gemini Helium · low')

    // 返回按钮聚焦时按 Enter 不拦截。
    const backBtn = dom.querySelector('[aria-label="delegate.backToAgents"]')!
    assert.equal(press('Enter', backBtn).prevented, false)

    // 3. 在搜索框输入文字后：过滤列表、重置高亮到首项，且 ←/→ 仍始终直接切换思考强度。
    const search = searchBox()!
    search.focus()
    search.value = 'carbon'
    search.dispatchEvent({ type: 'input', target: search } as never)
    assert.equal(dom.querySelector('[data-codingns-delegate-recent]')!.hidden, true)
    assert.equal(activeLevelLabel(), 'Gemini Carbon · medium')
    const leftWhileSearching = press('ArrowLeft', search)
    assert.deepEqual(leftWhileSearching, { prevented: true, stopped: true })
    assert.equal(activeLevelLabel(), 'Gemini Carbon · low')
    const rightWhileSearching = press('ArrowRight', search)
    assert.deepEqual(rightWhileSearching, { prevented: true, stopped: true })
    assert.equal(activeLevelLabel(), 'Gemini Carbon · medium')
    const rightAgain = press('ArrowRight', search)
    assert.deepEqual(rightAgain, { prevented: true, stopped: true })
    assert.equal(activeLevelLabel(), 'Gemini Carbon · high')
    const focusBeforeSearchEnter = inputFocusCount
    assert.deepEqual(press('Enter', search), { prevented: true, stopped: true })
    assert.equal(inserted?.label, 'Antigravity · Gemini Carbon · high')
    assert.equal(inputFocusCount, focusBeforeSearchEnter + 1)
    assert.equal(dom.activeElement, editor)

    // 4. 通过 `#` 进入模型页，搜索框无匹配时按 Enter 拦截不插入；
    // 模型页按 Escape 回退到 Agent 选择页并高亮刚退出的 Agent，再按一次 Escape 才关闭并恢复焦点但不重弹 `#`。
    inserted = undefined
    draft = '#'
    draftRev += 1
    editor.focus()
    events.dispatchEvent({ type: 'input', target: editor } as never)
    await nextTurn()
    await nextTurn()
    // 选中 Antigravity 进入模型页。
    while (dom.querySelector('[data-codingns-delegate-hash-popup]')?.querySelectorAll('[role="option"]').find(row => row.getAttribute('data-active') === 'true')?.dataset.value !== 'antigravity') {
      press('ArrowDown', editor)
    }
    press('Enter', editor)
    await nextTurn()
    const hashSearch = searchBox()!
    assert.equal(dom.activeElement, hashSearch)
    hashSearch.value = 'no-such-model'
    hashSearch.dispatchEvent({ type: 'input', target: hashSearch } as never)
    assert.equal(activeLevelLabel(), undefined)
    assert.deepEqual(press('Enter', hashSearch), { prevented: true, stopped: true })
    assert.equal(inserted, undefined)
    assert.deepEqual(press('Escape', hashSearch), { prevented: true, stopped: true })
    await nextTurn()
    const backPopup = dom.querySelector('[data-codingns-delegate-hash-popup]')
    assert.ok(backPopup !== null, '模型页按 Escape 应回到 Agent 选择页而不是直接关闭')
    assert.equal(backPopup.querySelectorAll('[role="option"]').find(row => row.getAttribute('data-active') === 'true')?.dataset.value, 'antigravity')
    // 在 Agent 选择页再按一次 Escape 才关闭弹层并调用 input.focus() 恢复光标。
    const focusBeforeEscClose = inputFocusCount
    assert.deepEqual(press('Escape', dom.body), { prevented: true, stopped: true })
    assert.equal(dom.querySelector('[data-codingns-delegate-hash-popup]'), null)
    assert.equal(inputFocusCount, focusBeforeEscClose + 1)
    assert.equal(dom.activeElement, editor)
    // 等待 focusin 后的 microtask 与延迟重试，确认 Escape 恢复焦点不会把 `#` 弹层重新弹开。
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(dom.querySelector('[data-codingns-delegate-hash-popup]'), null)

    // 5. 触摸设备窗口下进入模型页不自动聚焦搜索框（避免弹出软键盘）；连续两次 Escape 依次退回 Agent 页与关闭。
    navigatorStub.maxTouchPoints = 5
    Object.assign(view, { innerWidth: 390 })
    editor.focus()
    await selectCommand(adapter, session)
    await nextTurn()
    assert.notEqual(dom.activeElement, searchBox())
    press('Escape', editor)
    await nextTurn()
    assert.ok(dom.querySelector('[data-codingns-delegate-hash-popup]') !== null)
    press('Escape', editor)
    assert.equal(dom.querySelector('[data-codingns-delegate-hash-popup]'), null)

    // 6. 样式表包含键盘激活态样式。
    assert.match(DELEGATE_POPUP_CSS, /button\.codingns-dlg-item\[data-active=true\]/u)
    assert.match(DELEGATE_POPUP_CSS, /\.codingns-dlg-recent\[data-active=true\]/u)
    assert.match(DELEGATE_POPUP_CSS, /\.codingns-dlg-model\[data-active=true\]/u)
    assert.match(DELEGATE_POPUP_CSS, /\.codingns-dlg-level\[data-active=true\]/u)
  } finally {
    dispose()
    await nextTurn()
  }
})

test('/委派 Agent 弹层未聚焦搜索框时仍转发 ArrowDown/ArrowUp/Enter/Escape，聚焦内部时不重复触发且销毁后解绑', (testContext) => {
  const dom = new FakeDocument()
  const listeners = new Set<(event: KeyboardEvent) => void>()
  class FakeKeyboardEvent {
    type: string
    key: string
    constructor(type: string, init?: { key?: string }) {
      this.type = type
      this.key = init?.key ?? ''
    }
    preventDefault(): void {}
    stopPropagation(): void {}
  }
  Object.assign(dom, {
    addEventListener: (_type: string, listener: (event: KeyboardEvent) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: KeyboardEvent) => void) => listeners.delete(listener),
    defaultView: { MouseEvent: FakeMouseEvent, KeyboardEvent: FakeKeyboardEvent },
  })
  for (const [name, value] of Object.entries({ Element: FakeElement, HTMLElement: FakeElement })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    testContext.after(() => {
      if (previous === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, previous)
    })
  }
  const composerCard = dom.body.appendChild(element(dom, 'div', { 'data-composer-card': '' }))
  const overlay = composerCard.appendChild(element(dom, 'div', { 'data-composer-overlay': '' }))
  const popupCard = overlay.appendChild(element(dom, 'div', {}))
  const search = popupCard.appendChild(element(dom, 'input', { placeholder: '搜索外部 Agent' }))
  const composerEditor = composerCard.appendChild(element(dom, 'div', { contenteditable: 'true' }))
  const outsideInput = dom.body.appendChild(element(dom, 'input', { type: 'text' }))

  const forwarded: string[] = []
  search.addEventListener('keydown', (event: unknown) => {
    forwarded.push((event as { key: string }).key)
  })

  const controller = startDelegateUiDom({
    document: dom as never,
    MutationObserver: FakeObserver as never,
    menuLabel: () => '委派',
    popupPlaceholder: () => '搜索外部 Agent',
  })

  const fire = (key: string, target: unknown, extra: Record<string, unknown> = {}) => {
    let prevented = false
    let stopped = false
    for (const listener of [...listeners]) {
      listener({
        key,
        target,
        preventDefault: () => { prevented = true },
        stopPropagation: () => { stopped = true },
        ...extra,
      } as never)
    }
    return { prevented, stopped }
  }

  try {
    // 焦点掉到 body 或停在输入框（例如窄屏触控保护或列表仍在加载）：方向键、Enter 与 Escape 均转发给弹层。
    assert.deepEqual(fire('ArrowDown', dom.body), { prevented: true, stopped: true })
    assert.deepEqual(fire('ArrowUp', composerEditor), { prevented: true, stopped: true })
    assert.deepEqual(fire('Enter', dom.body), { prevented: true, stopped: true })
    assert.deepEqual(fire('Enter', dom.body, { repeat: true }), { prevented: true, stopped: true })
    assert.deepEqual(fire('Escape', dom.body), { prevented: true, stopped: true })
    assert.deepEqual(forwarded, ['ArrowDown', 'ArrowUp', 'Enter', 'Escape'])

    // 焦点已在弹层搜索框内部：交由 DSH 原生 onKeyDown，不拦截也不重复转发。
    forwarded.length = 0
    assert.deepEqual(fire('ArrowDown', search), { prevented: false, stopped: false })
    assert.deepEqual(fire('Escape', search), { prevented: false, stopped: false })
    assert.deepEqual(forwarded, [])

    // 输入法、修饰键、无关输入框不劫持；但 Escape 仍能退出弹层。
    assert.deepEqual(fire('ArrowDown', dom.body, { isComposing: true }), { prevented: false, stopped: false })
    assert.deepEqual(fire('ArrowDown', dom.body, { keyCode: 229 }), { prevented: false, stopped: false })
    assert.deepEqual(fire('ArrowDown', dom.body, { ctrlKey: true }), { prevented: false, stopped: false })
    assert.deepEqual(fire('ArrowDown', outsideInput), { prevented: false, stopped: false })
    assert.deepEqual(forwarded, [])

    // 二级模型弹层打开时，桥接让位给模型弹层本身。
    const hashPopup = dom.body.appendChild(element(dom, 'div', { 'data-codingns-delegate-hash-popup': '' }))
    assert.deepEqual(fire('ArrowDown', dom.body), { prevented: false, stopped: false })
    assert.deepEqual(fire('Escape', dom.body), { prevented: false, stopped: false })
    hashPopup.remove()
  } finally {
    controller.dispose()
  }

  // 停用后监听彻底解绑。
  assert.deepEqual(fire('ArrowDown', dom.body), { prevented: false, stopped: false })
  assert.deepEqual(forwarded, [])
})
