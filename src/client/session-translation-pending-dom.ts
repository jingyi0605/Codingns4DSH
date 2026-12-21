export interface PendingTranslationTarget {
  readonly key: number
  readonly container: HTMLElement
  readonly original: string
}

/** Pending DSH bubbles and queue previews have no renderer slot. */
export function watchPendingTranslationTargets(
  anchor: HTMLElement,
  onChange: (targets: readonly PendingTranslationTarget[]) => void,
): () => void {
  const root = anchor.closest<HTMLElement>('[data-conversation-session]')
  const Observer = anchor.ownerDocument.defaultView?.MutationObserver
  if (root === null || Observer === undefined) return () => undefined
  const targets = new Map<HTMLElement, PendingTranslationTarget>()
  let nextKey = 0
  let disposed = false
  let scanQueued = false
  const scan = (): void => {
    if (disposed) return
    observer.disconnect()
    let changed = false
    const rows = new Set(root.querySelectorAll<HTMLElement>('[data-submission-echo]'))
    for (const [row, target] of targets) {
      if (rows.has(row) && root.contains(target.container)) continue
      target.container.remove()
      targets.delete(row)
      changed = true
    }
    for (const row of rows) {
      if (row.closest('[data-conversation-session]') !== root) continue
      const original = (row.querySelector<HTMLElement>('[class*="bubble"]') ?? row.querySelector<HTMLElement>('[class*="preview"]'))?.textContent ?? ''
      const actions = row.querySelector<HTMLElement>('[data-clock="start"]') ?? row.querySelector<HTMLElement>('[class*="actions"]') ?? row
      if (original.trim() === '') continue
      const existing = targets.get(row)
      if (existing !== undefined) {
        if (existing.original !== original) {
          targets.set(row, { ...existing, original })
          changed = true
        }
        continue
      }
      const container = anchor.ownerDocument.createElement('span')
      container.dataset.codingnsPendingTranslation = ''
      container.style.display = 'inline-flex'
      let before: HTMLElement | null = actions.querySelector('button')
      while (before !== null && before.parentElement !== actions) before = before.parentElement
      actions.insertBefore(container, before)
      targets.set(row, { key: nextKey++, container, original })
      changed = true
    }
    if (changed) onChange([...targets.values()])
    if (!disposed) {
      // 仅在根容器观察 childList，characterData 局部挂到待翻译提交行，
      // 避免助手流式输出每个文本增量都向 JS 投递 MutationRecord。
      observer.observe(root, { childList: true, subtree: true })
      for (const row of rows) {
        if (row.closest('[data-conversation-session]') !== root) continue
        observer.observe(row, { characterData: true, subtree: true })
      }
    }
  }
  const observer = new Observer((records) => {
    if (disposed || scanQueued) return
    if (records.length > 0 && !records.some((record) =>
      touchesPendingTranslationRow(record.target, true)
      || [...(record.addedNodes ?? []), ...(record.removedNodes ?? [])].some((node) => touchesPendingTranslationRow(node, false)))
      && ![...targets].some(([row, target]) => !root.contains(row) || !root.contains(target.container))) return
    scanQueued = true
    queueMicrotask(() => {
      scanQueued = false
      if (!disposed) scan()
    })
  })
  scan()
  return () => {
    if (disposed) return
    disposed = true
    observer.disconnect()
    for (const target of targets.values()) target.container.remove()
    targets.clear()
  }
}

function touchesPendingTranslationRow(node: Node, ancestors: boolean): boolean {
  const selector = '[data-submission-echo]'
  let element = node as Element | null
  while (element !== null) {
    if (typeof element.matches === 'function' && element.matches(selector)) return true
    if (typeof element.closest === 'function' && element.closest(selector) !== null) return true
    if (!ancestors) return typeof element.querySelector === 'function' && element.querySelector(selector) !== null
    if (typeof element.closest === 'function') return false
    element = element.parentElement ?? (element.parentNode as Element | null) ?? null
  }
  return false
}
