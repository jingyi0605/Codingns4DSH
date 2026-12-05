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
  factory?(name: string): unknown
  subscribeFactory?(name: string, listener: () => void): () => void
  registerFactory?(options: { readonly name: string; readonly scope: 'root' }, component: (props: DirectoryFlowProps) => ReactNode): () => void
  inject?(slotName: string, callback: () => () => void): () => void
  register?(options: { readonly name: string }, component: (props: DirectoryFlowProps) => ReactNode): () => void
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
    typeof slots?.factory !== 'function'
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
    const hasWebFactory = slots.factory!(WEB_FACTORY_NAME) !== undefined
    if (!hasWebFactory) {
      unmount()
      return
    }
    if (mounted !== null) return
    // 若官方 directory-picker-auto 或其他插件已注册统一 Factory，不重复抢占。
    if (slots.factory!(UNIFIED_FACTORY_NAME) !== undefined) return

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
  if (typeof slots.subscribeFactory === 'function') {
    subscriptions.push(slots.subscribeFactory(WEB_FACTORY_NAME, sync))
    subscriptions.push(slots.subscribeFactory(UNIFIED_FACTORY_NAME, sync))
  }

  return () => {
    disposed = true
    for (const unsubscribe of subscriptions) {
      try { unsubscribe() } catch { /* ignore */ }
    }
    unmount()
  }
}
