/** 同一帧内的窗口、视口和元素尺寸通知共用一次布局测量。 */
export function createLayoutFrame(view: Window | null, update: () => void) {
  let pending = false
  let frame: number | undefined
  let disposed = false
  const run = (): void => {
    pending = false
    frame = undefined
    if (!disposed) update()
  }
  return {
    schedule(): void {
      if (disposed || pending) return
      pending = true
      if (typeof view?.requestAnimationFrame === 'function') frame = view.requestAnimationFrame(run)
      else queueMicrotask(run)
    },
    dispose(): void {
      disposed = true
      if (frame !== undefined) view?.cancelAnimationFrame?.(frame)
    },
  }
}

/** 只有锚点的滚动祖先会改变浮层位置。 */
export function watchAnchorLayout(anchor: () => Element | null, update: () => void, view: Window | null = window): () => void {
  const frame = createLayoutFrame(view, update)
  const onScroll = (event: Event): void => {
    const target = event.target as Node | null
    if (event.target === view || target === view?.document || target?.contains?.(anchor())) frame.schedule()
  }
  view?.addEventListener('resize', frame.schedule)
  view?.addEventListener('scroll', onScroll, { capture: true, passive: true })
  return () => {
    frame.dispose()
    view?.removeEventListener('resize', frame.schedule)
    view?.removeEventListener('scroll', onScroll, true)
  }
}
