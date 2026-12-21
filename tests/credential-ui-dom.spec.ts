import assert from 'node:assert/strict'
import test from 'node:test'
import { startCredentialUiDom } from '../src/client/credential-ui-dom.js'

class FakeElement {
  readonly attributes = new Map<string, string>()
  readonly children: FakeElement[] = []
  parentElement: FakeElement | null = null
  textContent = ''
  readonly tagName: string
  constructor(tagName: string) { this.tagName = tagName }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  appendChild(child: FakeElement) { child.parentElement = this; this.children.push(child); return child }
  matches(selector: string): boolean {
    if (selector === 'input') return this.tagName === 'INPUT'
    const role = /^\[role="([^"]+)"\]$/u.exec(selector)
    return role !== null && this.getAttribute('role') === role[1]
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)])
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null }
  remove() {
    if (this.parentElement !== null) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1)
    this.parentElement = null
  }
}

test('credential observer ignores streaming and batches input/menu changes with safe fake DOM handling', async () => {
  let callback: (records: unknown[]) => void = () => undefined
  const body = new FakeElement('BODY')
  const queries: string[] = []
  const document = {
    documentElement: body,
    head: new FakeElement('HEAD'),
    createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: (selector: string) => { queries.push(selector); return body.querySelectorAll(selector) },
  }
  const stop = startCredentialUiDom({ document: document as never, MutationObserver: class {
    constructor(cb: typeof callback) { callback = cb }
    observe() {}
    disconnect() {}
  } as never, menuLabel: () => 'Credential', popupPlaceholder: () => 'Search credentials' })
  assert.deepEqual(queries, ['input', '[role="listbox"]'], 'initial scan is synchronous')
  queries.length = 0
  const assistant = new FakeElement('DIV')
  let subtreeQueries = 0
  const chunk = { nodeType: 1, querySelector: () => { subtreeQueries++; return null } }
  for (const marker of ['[class*="assistantRow"]', '[class*="userRow"]', '[data-chat-flow-kind]', '[role="tree"]', '[data-sidebar-list-area]', '[data-sidebar-right-panel]', '.workbench-auxiliary']) {
    const parent = { closest: (selector: string) => selector.includes(marker) ? body : null }
    callback([{ type: 'childList', target: { nodeType: 3, parentElement: parent }, addedNodes: [chunk], removedNodes: [chunk] }])
  }
  const treeItem = { matches: (selector: string) => selector.includes('[role="treeitem"]') }
  callback([{ type: 'attributes', target: treeItem, attributeName: 'aria-selected' }])
  await Promise.resolve()
  assert.deepEqual([subtreeQueries, queries.length], [0, 0])
  const stream = [{ type: 'childList', target: assistant, addedNodes: [new FakeElement('SPAN')], removedNodes: [] }]
  callback(stream)
  callback([{ type: 'childList', target: body, addedNodes: [assistant], removedNodes: [] }])
  callback([{ type: 'childList', target: {}, addedNodes: [{}], removedNodes: [] }])
  await Promise.resolve()
  assert.deepEqual(queries, [])
  const input = new FakeElement('INPUT')
  input.setAttribute('placeholder', 'Search credentials')
  const wrapper = new FakeElement('DIV')
  wrapper.appendChild(input)
  body.appendChild(wrapper)
  callback([{ type: 'childList', target: body, addedNodes: [wrapper], removedNodes: [] }])
  callback([{ type: 'attributes', target: input, attributeName: 'aria-selected' }])
  assert.deepEqual(queries, [], 'scans are deferred')
  await Promise.resolve()
  assert.deepEqual(queries, ['input', '[role="listbox"]'])
  assert.equal(input.getAttribute('data-1password-ignore'), 'true')
  assert.equal(input.getAttribute('autocomplete'), 'off')
  const option = new FakeElement('DIV')
  option.setAttribute('role', 'option')
  const text = new FakeElement('SPAN')
  option.appendChild(text)
  for (const record of [
    { type: 'childList', target: text, addedNodes: [], removedNodes: [] },
    { type: 'childList', target: body, addedNodes: [], removedNodes: [wrapper] },
    { type: 'attributes', target: {}, attributeName: 'aria-selected' },
    { type: 'attributes', target: input, attributeName: 'aria-selected' },
  ]) {
    queries.length = 0
    callback([record])
    await Promise.resolve()
    assert.deepEqual(queries, ['input', '[role="listbox"]'])
  }
  queries.length = 0
  callback([])
  await Promise.resolve()
  assert.deepEqual(queries, ['input', '[role="listbox"]'])
  queries.length = 0
  callback([])
  stop()
  queries.length = 0
  await Promise.resolve()
  assert.deepEqual(queries, [])
})

test('credential proxy insertion is stable without delegate proxy and never loops', async () => {
  let callback: (records: unknown[]) => void = () => undefined
  let insertCalls = 0
  class RichElement {
    readonly attributes = new Map<string, string>()
    readonly children: RichElement[] = []
    parentElement: RichElement | null = null
    textContent = ''
    readonly tagName: string
    constructor(tagName: string) { this.tagName = tagName }
    get parentNode() { return this.parentElement }
    get previousElementSibling(): RichElement | null {
      if (this.parentElement === null) return null
      const index = this.parentElement.children.indexOf(this)
      return index > 0 ? this.parentElement.children[index - 1]! : null
    }
    get nextElementSibling(): RichElement | null {
      if (this.parentElement === null) return null
      const index = this.parentElement.children.indexOf(this)
      return index >= 0 && index + 1 < this.parentElement.children.length ? this.parentElement.children[index + 1]! : null
    }
    get nextSibling() { return this.nextElementSibling }
    getAttribute(name: string) { return this.attributes.get(name) ?? null }
    setAttribute(name: string, value: string) { this.attributes.set(name, value) }
    hasAttribute(name: string) { return this.attributes.has(name) }
    removeAttribute(name: string) { this.attributes.delete(name) }
    addEventListener() {}
    cloneNode(): RichElement {
      const clone = new RichElement(this.tagName)
      for (const [key, value] of this.attributes) clone.setAttribute(key, value)
      clone.textContent = this.textContent
      return clone
    }
    appendChild(child: RichElement) {
      child.remove()
      child.parentElement = this
      this.children.push(child)
      return child
    }
    insertBefore(child: RichElement, before: RichElement | null) {
      insertCalls += 1
      child.remove()
      child.parentElement = this
      const index = before === null ? -1 : this.children.indexOf(before)
      if (index < 0) this.children.push(child)
      else this.children.splice(index, 0, child)
      callback([{ type: 'childList', target: this, addedNodes: [child], removedNodes: [] }])
      return child
    }
    remove() {
      if (this.parentElement !== null) {
        const index = this.parentElement.children.indexOf(this)
        if (index >= 0) this.parentElement.children.splice(index, 1)
      }
      this.parentElement = null
    }
    matches(selector: string): boolean {
      if (selector === 'input') return this.tagName === 'INPUT'
      if (selector === '[role="listbox"]') return this.getAttribute('role') === 'listbox'
      if (selector === '[role="option"]') return this.getAttribute('role') === 'option'
      if (selector === '[id^="dsh-slash-option-"]') return this.getAttribute('id')?.startsWith('dsh-slash-option-') === true
      if (selector === '[class*="sectionTitle"]') return this.getAttribute('class')?.includes('sectionTitle') === true
      if (selector === '[class*="itemName"]') return this.getAttribute('class')?.includes('itemName') === true
      const attr = /^\[([^=\]]+)\]$/u.exec(selector)
      return attr !== null && this.hasAttribute(attr[1]!)
    }
    querySelectorAll(selector: string): RichElement[] {
      return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)])
    }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null }
  }

  const body = new RichElement('BODY')
  const listbox = new RichElement('DIV')
  listbox.setAttribute('role', 'listbox')
  const addSection = new RichElement('DIV')
  addSection.setAttribute('class', 'sectionTitle')
  const fileOption = new RichElement('BUTTON')
  fileOption.setAttribute('role', 'option')
  fileOption.setAttribute('id', 'dsh-slash-option-file')
  const cmdSection = new RichElement('DIV')
  cmdSection.setAttribute('class', 'sectionTitle')
  const credOption = new RichElement('BUTTON')
  credOption.setAttribute('role', 'option')
  credOption.setAttribute('id', 'dsh-slash-option-cred')
  const credLabel = new RichElement('SPAN')
  credLabel.setAttribute('class', 'itemName')
  credLabel.textContent = 'Credential'
  credOption.appendChild(credLabel)
  listbox.appendChild(addSection)
  listbox.appendChild(fileOption)
  listbox.appendChild(cmdSection)
  listbox.appendChild(credOption)
  body.appendChild(listbox)

  const document = {
    documentElement: body,
    head: new RichElement('HEAD'),
    createElement: (tag: string) => new RichElement(tag.toUpperCase()),
    addEventListener() {},
    removeEventListener() {},
    querySelector: (selector: string) => body.querySelector(selector),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
  }

  const stop = startCredentialUiDom({
    document: document as never,
    MutationObserver: class {
      constructor(cb: typeof callback) { callback = cb }
      observe() {}
      disconnect() {}
    } as never,
    menuLabel: () => 'Credential',
    popupPlaceholder: () => 'Search credentials',
  })

  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  assert.equal(insertCalls, 1, 'proxy must be inserted once without self-triggering moves')
  assert.equal(listbox.querySelectorAll('[data-codingns-credential-proxy]').length, 1)
  stop()
})
