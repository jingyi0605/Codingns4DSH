const HISTORY_KEY = 'codingnsMobileSidebarBack'

interface SidebarHistoryEntry {
  readonly key: string
  readonly url: string
  readonly kind: 'base' | 'guard'
}

interface MobileSidebarBackOptions {
  readonly isMobile: () => boolean
  readonly readLeftCollapsed: () => boolean | undefined
  readonly openLeft: () => void
  /** Close the right sidebar if it is open, and report whether Back was handled. */
  readonly closeRight: () => boolean
}

/** Give the mobile remote shell one same-URL Back step before leaving the chat. */
export function startMobileSidebarBack(options: MobileSidebarBackOptions): () => void {
  let armed: SidebarHistoryEntry | undefined
  let disposed = false

  function arm(): void {
    if (disposed || !options.isMobile() || options.readLeftCollapsed() !== true) return
    const url = location.href
    const state = history.state
    const current = readEntry(state)
    if (current?.url === url && current.kind === 'guard') {
      armed = current
      return
    }
    // Preserve the router's state on both entries. A refreshed guard can be reused.
    const key = Math.random().toString(36).slice(2)
    const base = { key, url, kind: 'base' } satisfies SidebarHistoryEntry
    const guard = { ...base, kind: 'guard' } satisfies SidebarHistoryEntry
    try {
      history.replaceState({ ...state, [HISTORY_KEY]: base }, '')
      history.pushState({ ...state, [HISTORY_KEY]: guard }, '')
      armed = guard
    } catch {
      // Some browsers limit History API writes. Keep regular Back available.
    }
  }

  function onPopState(event: PopStateEvent): void {
    if (!event.isTrusted) return
    const entry = readEntry(event.state)
    if (entry?.kind !== 'base' || entry.key !== armed?.key || entry.url !== location.href) {
      armed = entry?.kind === 'guard' && entry.url === location.href ? entry : undefined
      return
    }
    armed = undefined
    if (options.isMobile()) {
      if (options.closeRight()) {
        arm()
        return
      }
      if (options.readLeftCollapsed() === true) {
        options.openLeft()
        return
      }
    }
    // The left sidebar is already open (or the viewport is no longer mobile).
    // Skip the duplicate entry so the same Back press can leave.
    history.back()
  }

  function afterClick(event: MouseEvent): void {
    if (event.isTrusted) queueMicrotask(arm)
  }

  const observer = new MutationObserver(arm)
  observer.observe(document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: ['data-sidebar-collapsed'],
  })
  window.addEventListener('popstate', onPopState)
  window.addEventListener('resize', arm)
  window.addEventListener('click', afterClick)
  arm()
  return () => {
    disposed = true
    observer.disconnect()
    window.removeEventListener('popstate', onPopState)
    window.removeEventListener('resize', arm)
    window.removeEventListener('click', afterClick)
  }
}

function readEntry(state: unknown): SidebarHistoryEntry | undefined {
  return (state as { [HISTORY_KEY]?: SidebarHistoryEntry } | null)?.[HISTORY_KEY]
}
