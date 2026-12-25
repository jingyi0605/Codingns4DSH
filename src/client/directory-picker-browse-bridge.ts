import type { ReactNode } from 'react'

/**
 * DSH >=0.2.3-alpha.4 网页目录选择器桥接器。
 *
 * 在 DSH 0.2.3-alpha.4 中，`@deepseek-ai/dsh-client-ui-directory-picker-browse`
 * 变为常驻包，只注册 `directory.browser.web` 与 `directory.browser.dialog` 两个
 * Slot Factory，不再直接占据工作区 `directoryFlow` 插槽；原本的占槽职责移交给了
 * `dsh-host-directory-picker-auto` 的浏览器半部。
 *
 * Codingns4DSH 通过 `dsh.bundle.patch` 停用了 `directory-picker-auto` 以把本机
 * 选择器固定在网页浏览框（保留 PeerHost 远程 HOST 标签页）。因此这里在浏览器侧做
 * 纯结构探测：只要 `directory.browser.web` Factory 存在且尚无其他插件注册统一的
 * `directory.browser` Factory，就注册 `directory.browser` 并占据三个工作区
 * `directoryFlow` 插槽，把选择流程转发给 `directory.browser.web`。
 *
 * 在 DSH <=0.2.3-alpha.3 上，`ui-directory-picker-browse` 不注册
 * `directory.browser.web` Factory，且直接占据三个插槽，本桥接器自动不介入。
 */

const WEB_FACTORY_NAME = 'directory.browser.web'
const UNIFIED_FACTORY_NAME = 'directory.browser'
const DIRECTORY_FLOW_SLOTS = [
  'conversation.hero.workspace.directoryFlow',
  'sidebar.workspaces.directoryFlow',
  'workspace.picker.directoryFlow',
  'workspace.dialogs.directoryFlow',
] as const

interface DirectoryFlowProps {
  readonly open?: unknown
  readonly busy?: unknown
  readonly onPicked?: unknown
  readonly onCancel?: unknown
  readonly onError?: unknown
  readonly renderFactorySlot?: (
    name: string,
    props: Record<string, unknown>,
    options?: { readonly fallback?: ReactNode },
  ) => ReactNode
}

export interface DirectoryPickerSlotsLike {
  /** 底层 SlotCore 才有；真实的 `ctx.slots`（SlotRegistry）没有暴露。 */
  factory?(name: string): unknown
  /** 同上，只在底层 SlotCore 或测试替身上存在。 */
  subscribeFactory?(name: string, listener: () => void): () => void
  /** SlotRegistry 公开的只读接口；`factory:<name>` 命中时返回该 Factory 节点。 */
  snapshot?(root?: string): readonly unknown[]
  registerFactory?(options: { readonly name: string; readonly scope: 'root' }, component: (props: DirectoryFlowProps) => ReactNode): () => void
  inject?(slotName: string, callback: () => () => void): () => void
  register?(options: { readonly name: string }, component: (props: DirectoryFlowProps) => ReactNode): () => void
}

/** 轮询间隔与上限：真实 SlotRegistry 不提供 Factory 变更通知，只能短时间轮询等官方浏览面注册。 */
export const FACTORY_POLL_INTERVAL_MS = 250
export const FACTORY_POLL_LIMIT_MS = 30_000

/**
 * 判断 Factory 是否已注册。优先用公开的 `snapshot('factory:<name>')`；
 * 只有底层 SlotCore 或测试替身才有 `factory()`。
 */
function hasFactory(slots: DirectoryPickerSlotsLike, name: string): boolean {
  if (typeof slots.snapshot === 'function') return slots.snapshot(`factory:${name}`).length > 0
  return slots.factory?.(name) !== undefined
}

function forwardProps(props: DirectoryFlowProps): Record<string, unknown> {
  return {
    open: props.open,
    busy: props.busy,
    onPicked: props.onPicked,
    onCancel: props.onCancel,
    onError: props.onError,
  }
}

function UnifiedBrowseDirectoryFlow(props: DirectoryFlowProps): ReactNode {
  return props.renderFactorySlot?.(WEB_FACTORY_NAME, forwardProps(props), { fallback: null }) ?? null
}

function BrowseDirectoryFlowOutlet(props: DirectoryFlowProps): ReactNode {
  return props.renderFactorySlot?.(UNIFIED_FACTORY_NAME, forwardProps(props), { fallback: null }) ?? null
}

/**
 * 安装 0.2.3-alpha.4+ 目录选择器桥接器；旧版 DSH 上返回空清理函数。
 */
export function installDirectoryPickerBrowseBridge(rawSlots: unknown): () => void {
  const slots = rawSlots as DirectoryPickerSlotsLike | undefined
  if (
    (typeof slots?.snapshot !== 'function' && typeof slots?.factory !== 'function')
    || typeof slots.registerFactory !== 'function'
    || typeof slots.inject !== 'function'
    || typeof slots.register !== 'function'
  ) {
    return () => undefined
  }

  let disposed = false
  let mounted: (() => void)[] | null = null

  const unmount = (): void => {
    if (mounted === null) return
    const removers = mounted
    mounted = null
    for (const remove of [...removers].reverse()) {
      try { remove() } catch { /* ignore teardown race */ }
    }
  }

  const sync = (): void => {
    if (disposed) return
    const hasWebFactory = hasFactory(slots, WEB_FACTORY_NAME)
    if (!hasWebFactory) {
      unmount()
      return
    }
    if (mounted !== null) return
    // 若官方 directory-picker-auto 或其他插件已注册统一 Factory，不重复抢占。
    if (hasFactory(slots, UNIFIED_FACTORY_NAME)) return

    const removers: (() => void)[] = []
    try {
      removers.push(slots.registerFactory!({ name: UNIFIED_FACTORY_NAME, scope: 'root' }, UnifiedBrowseDirectoryFlow))
      for (const slotName of DIRECTORY_FLOW_SLOTS) {
        removers.push(slots.inject!(slotName, () => slots.register!({ name: slotName }, BrowseDirectoryFlowOutlet)))
      }
      mounted = removers
    } catch {
      for (const remove of [...removers].reverse()) {
        try { remove() } catch { /* ignore rollback error */ }
      }
    }
  }

  sync()
  const subscriptions: (() => void)[] = []
  let timer: ReturnType<typeof setInterval> | undefined
  if (typeof slots.subscribeFactory === 'function') {
    subscriptions.push(slots.subscribeFactory(WEB_FACTORY_NAME, sync))
    subscriptions.push(slots.subscribeFactory(UNIFIED_FACTORY_NAME, sync))
  } else if (mounted === null) {
    // 官方浏览面可能晚于本插件注册；挂上后立即停止轮询。
    const startedAt = Date.now()
    timer = setInterval(() => {
      sync()
      if (mounted !== null || disposed || Date.now() - startedAt >= FACTORY_POLL_LIMIT_MS) {
        clearInterval(timer)
        timer = undefined
      }
    }, FACTORY_POLL_INTERVAL_MS)
  }

  return () => {
    disposed = true
    if (timer !== undefined) clearInterval(timer)
    for (const unsubscribe of subscriptions) {
      try { unsubscribe() } catch { /* ignore */ }
    }
    unmount()
  }
}
