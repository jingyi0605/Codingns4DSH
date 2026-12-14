/** Slash rows moved into Add still have their original indices in DSH's menu store. */
export const slashProxySources = new WeakMap<Element, Element>()

const watchers = new WeakMap<Document, { count: number; dispose: () => void }>()

export function watchSlashMenuOrder(dom: Document): () => void {
  const watcher = watchers.get(dom) ?? { count: 0, dispose: listen(dom) }
  watchers.set(dom, watcher)
  watcher.count++
  let released = false
  return () => {
    if (released) return
    released = true
    if (--watcher.count === 0) {
      watcher.dispose()
      watchers.delete(dom)
    }
  }
}

function listen(dom: Document): () => void {
  const onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    if (!(event.target instanceof Element) || !event.target.closest('[contenteditable="true"],textarea,[role="textbox"]')) return
    const active = dom.querySelector('[id^="dsh-slash-option-"][aria-selected="true"]')
    const menu = active?.closest('[role="listbox"]')
    if (!active || !menu) return
    const options = [...menu.querySelectorAll('[role="option"]')]
    const sources = new Set(options.map(row => slashProxySources.get(row)).filter(row => row !== undefined))
    if (!sources.size) return
    const native = options.filter(row => !slashProxySources.has(row))
    const visible = options.filter(row => !sources.has(row))
    const index = visible.findIndex(row => (slashProxySources.get(row) ?? row) === active)
    if (index < 0) return
    const step = event.key === 'ArrowDown' ? 1 : -1
    const next = visible[(index + step + visible.length) % visible.length]
    if (!next) return
    const target = slashProxySources.get(next) ?? next
    const nativeNext = native[(native.indexOf(active) + step + native.length) % native.length]
    if (target === nativeNext) return
    // Let the native hover handler update selection so Enter still activates the real command.
    event.preventDefault()
    event.stopPropagation()
    target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))
    next.scrollIntoView?.({ block: 'nearest' })
  }
  dom.addEventListener?.('keydown', onKey, true)
  return () => dom.removeEventListener?.('keydown', onKey, true)
}
