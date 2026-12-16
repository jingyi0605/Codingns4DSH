/**
 * 只把长按后的单指拖拽交给 DSH 的排序处理器。工作区顺序、会话分组、
 * 手动排序偏好和写入权限仍由原生 WorkspaceBrowser 决定。
 */
const ROW = '[role="treeitem"][draggable="true"]'
const WORKSPACE = ROW + '[data-row-key^="workspace:"][aria-expanded]'
const SESSION = ROW + '[data-row-key^="session:"][aria-selected]'
const CONTROL = 'button, a, input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=button], [role=menu]'
const LONG_PRESS = 380
const SLOP = 9

type Point = Pick<Touch, 'clientX' | 'clientY'>
interface Destination {
  row: HTMLElement
  block: HTMLElement
  after: boolean
}

function pinned(row: Element) {
  return row.querySelector('[role=img] svg[data-icon^="dsw-icon-pin-"]') !== null
}

/** HoverCard 开启时会在行外包一层 span，未开启时行直接属于列表。 */
function container(row: HTMLElement) {
  const parent = row.parentElement
  return parent?.tagName === 'SPAN' ? parent.parentElement : parent
}

function destination(source: HTMLElement, point: Point): Destination | undefined {
  const hit = document.elementFromPoint(point.clientX, point.clientY)
  if (!hit || source.contains(hit) || !hit.closest('[data-sidebar-list-area] [role=tree]')) return
  if (hit.closest('[role=treeitem]')) return targetAt(source, hit, point.clientY)
  // DSH 行间有 2–4px 留白，手指恰好对准分隔线时也应能投放。
  for (const offset of [0, 4, -4]) {
    const near = offset ? document.elementFromPoint(point.clientX, point.clientY + offset) : hit
    if (!near || source.contains(near)) continue
    const target = targetAt(source, near, point.clientY)
    if (target) return target
  }
}

function targetAt(source: HTMLElement, hit: Element, y: number): Destination | undefined {
  let row: HTMLElement | null
  let block: HTMLElement
  if (source.matches(WORKSPACE)) {
    // 每个工作区是一整段（标题、子工作区和会话）。只在同级区域之间插入。
    const group = container(source)
    const siblings = group?.parentElement
    if (!siblings?.contains(hit) || siblings === hit) return
    let section: Element | null = hit
    while (section && section.parentElement !== siblings) section = section.parentElement
    if (!(section instanceof HTMLElement) || section === group) return
    block = section
    row = block.querySelector<HTMLElement>(WORKSPACE)
    if (!row || container(row) !== block) return
  } else {
    row = hit.closest<HTMLElement>(SESSION)
    if (!row || container(row) !== container(source) || pinned(source) !== pinned(row)) return
    block = row
  }
  const rect = row.getBoundingClientRect()
  // 正好压在标题中间时，顺着移动方向交换两行。
  const offset = y - rect.top - rect.height / 2
  const after = Math.abs(offset) <= 4
    ? (source.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    : offset > 0
  return { row, block, after }
}

function scrollStep(scroller: HTMLElement, { clientX, clientY }: Point) {
  const { top, bottom, left, right } = scroller.getBoundingClientRect()
  if (clientX < left || clientX >= right || clientY < top || clientY >= bottom) return 0
  const edge = Math.min(48, scroller.clientHeight / 4)
  if (clientY < top + edge) return -Math.ceil((top + edge - clientY) / 5)
  if (clientY > bottom - edge) return Math.ceil((clientY - bottom + edge) / 5)
  return 0
}

/** 外层滚动收起全局面板后，DSH 会让内层列表接管滚动，不能固定使用起手时的滚动容器。 */
function scrollEdge(row: HTMLElement, point: Point) {
  for (let el = row.parentElement; el && el !== document.body; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight || !/^(auto|scroll|overlay)$/u.test(getComputedStyle(el).overflowY)) continue
    const step = scrollStep(el, point)
    if (!step) continue
    const old = el.scrollTop
    el.scrollTop += step
    if (old !== el.scrollTop) return true
  }
  return false
}

/** 宿主在 dragend 也会提交最后一次 hover，因此移动时只画指示线，松手才启动原生拖放。 */
function commit(source: HTMLElement, target: Destination, signal: AbortSignal) {
  const dataTransfer = new DataTransfer()
  const key = source.dataset.rowKey
  const targetKey = target.row.dataset.rowKey
  const group = container(source)
  const fire = (node: HTMLElement, type: string, clientY = 0) => node.dispatchEvent(new DragEvent(type, {
    bubbles: true, cancelable: true, dataTransfer, view: window, clientY,
  }))
  if (!fire(source, 'dragstart')) return
  // 等待 React 的 dragstart 状态生效。期间热重载、换组或行消失时放弃提交。
  requestAnimationFrame(() => {
    try {
      if (signal.aborted || document.hidden || !source.isConnected || !target.row.isConnected || !target.block.isConnected
        || container(source) !== group || source.dataset.rowKey !== key
        || target.row.dataset.rowKey !== targetKey || !source.draggable || !target.row.draggable) return
      if (source.matches(SESSION) && (container(target.row) !== group || pinned(source) !== pinned(target.row))) return
      if (source.matches(WORKSPACE) && (container(target.row) !== target.block || target.block.parentElement !== group?.parentElement)) return
      const rect = target.block.getBoundingClientRect()
      if (rect.height > 0) fire(target.row, 'drop', rect.top + rect.height * (target.after ? 0.75 : 0.25))
    } finally {
      fire(source, 'dragend')
    }
  })
}

function begin(source: HTMLElement, touch: Touch, signal: AbortSignal) {
  const controller = new AbortController()
  const capture = { capture: true, passive: false, signal: controller.signal }
  const key = source.dataset.rowKey
  let held = false
  let moved = false
  let point: Point = touch
  let marked: HTMLElement | undefined
  let label: HTMLElement | undefined
  let frame = 0
  const timer = setTimeout(() => {
    if (!valid()) return cancel()
    held = true
    source.dataset.codingnsSort = 'held'
  }, LONG_PRESS)
  const valid = () => source.isConnected && source.draggable && source.dataset.rowKey === key
  function cancel() {
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    controller.abort()
    label?.remove()
    delete source.dataset.codingnsSort
    if (marked) delete marked.dataset.codingnsInsert
  }
  function preview() {
    if (!valid()) return cancel()
    const target = destination(source, point)
    if (marked && marked !== target?.block) delete marked.dataset.codingnsInsert
    marked = target?.block
    if (marked) marked.dataset.codingnsInsert = target?.after ? 'after' : 'before'
    if (label) {
      const x = Math.max(8, Math.min(point.clientX - 32, window.innerWidth - label.offsetWidth - 8))
      const y = point.clientY > 80 ? point.clientY - 66 : point.clientY + 32
      label.style.transform = `translate(${x}px, ${y}px)`
    }
    if (scrollEdge(source, point)) frame = requestAnimationFrame(preview)
  }
  function move(event: TouchEvent) {
    const next = event.touches[0]
    if (event.touches.length !== 1 || next?.identifier !== touch.identifier || !event.cancelable) return cancel()
    const distance = Math.hypot(next.clientX - touch.clientX, next.clientY - touch.clientY)
    if (!held) {
      if (distance > SLOP) cancel()
      return
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    if (!moved && distance < SLOP) return
    if (!moved) {
      // 复制纯标题，避免把宿主的按钮、事件和 DOM 标识一起带出侧栏。
      const title = source.querySelector('span[class*="title"]')?.textContent
      if (title) {
        label = document.createElement('div')
        label.setAttribute('aria-hidden', 'true')
        label.dataset.codingnsSortPreview = ''
        label.textContent = title
        document.body.append(label)
      }
    }
    moved = true
    point = next
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(preview)
  }
  function end(event: TouchEvent) {
    cancel()
    if (!held) return
    if (event.cancelable) event.preventDefault()
    event.stopImmediatePropagation()
    const last = event.changedTouches[0]
    if (!moved || !valid() || event.touches.length || last?.identifier !== touch.identifier) return
    const target = destination(source, last)
    if (target) commit(source, target, signal)
  }
  function preventNative(event: Event) {
    if (event.target instanceof Node && source.contains(event.target)) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }
  source.dataset.codingnsSort = 'waiting'
  window.addEventListener('touchmove', move, capture)
  window.addEventListener('touchend', end, capture)
  window.addEventListener('touchcancel', cancel, capture)
  window.addEventListener('touchstart', cancel, capture)
  window.addEventListener('dragstart', preventNative, capture)
  window.addEventListener('contextmenu', preventNative, capture)
  window.addEventListener('blur', cancel, capture)
  window.addEventListener('pagehide', cancel, capture)
  document.addEventListener('visibilitychange', cancel, capture)
  window.addEventListener('keydown', event => { if (event.key === 'Escape') cancel() }, capture)
  signal.addEventListener('abort', cancel, { signal: controller.signal })
}

export function startMobileSidebarSort(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined'
    || typeof DragEvent !== 'function' || typeof DataTransfer !== 'function' || !window.TouchEvent) return () => {}
  const controller = new AbortController()
  const style = document.createElement('style')
  style.textContent = `
    [data-codingns-sort], [data-codingns-sort] * {
      -webkit-touch-callout:none; -webkit-user-drag:none; user-select:none;
    }
    [data-codingns-sort=held] {
      outline:1px solid var(--dsw-alias-state-business-primary, #709ff5); outline-offset:-1px;
      background-color:color-mix(in srgb, var(--dsw-alias-state-business-primary, #709ff5) 12%, transparent);
    }
    [data-codingns-insert] { position:relative; }
    [data-codingns-insert]::after {
      content:''; position:absolute; height:2px; left:4px; right:4px; border-radius:1px; pointer-events:none;
      background:var(--dsw-alias-state-business-primary, #709ff5);
    }
    [data-codingns-insert=before]::after { top:-1px; }
    [data-codingns-insert=after]::after { bottom:-1px; }
    [data-codingns-sort-preview] {
      position:fixed; left:0; top:0; transform:translateY(-120%); z-index:2147483646; pointer-events:none;
      box-sizing:border-box; padding:7px 12px; max-width:min(240px, 75vw); white-space:nowrap;
      overflow:hidden; text-overflow:ellipsis; font-size:14px; line-height:20px;
      border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-bg-layer-3, Canvas);
      color:var(--dsw-alias-label-primary, CanvasText); border:1px solid var(--dsw-alias-border-l4, #8886);
      box-shadow:0 3px 12px #0002;
    }
  `
  document.head.append(style)
  window.addEventListener('touchstart', event => {
    if (event.touches.length !== 1 || event.defaultPrevented || !(event.target instanceof Element)
      || event.target.closest(CONTROL)) return
    const source = event.target.closest<HTMLElement>(WORKSPACE + ', ' + SESSION)
    if (!source?.closest('[data-sidebar-list-area] [role=tree]')) return
    begin(source, event.touches[0]!, controller.signal)
  }, { capture: true, passive: true, signal: controller.signal })
  return () => {
    controller.abort()
    style.remove()
  }
}
