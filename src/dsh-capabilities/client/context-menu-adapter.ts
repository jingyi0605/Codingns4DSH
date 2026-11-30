import { followPresentationEntry, mirrorPresentationSlot, type PresentationSlots, type RenderElement } from './slot-presentation-mirror.js'

/** CodingNS's stable view of DSH alpha.3's shared context-menu service. */
export interface DshContextMenuAdapter {
  register(input: DshContextMenuContribution): () => void
  notify(text: string, success?: boolean): void
  routeFileDownload?(handle: (target: unknown) => boolean, element: RenderElement): () => void
}

export interface DshContextMenuContribution {
  readonly id: string
  readonly target: string
  readonly order: number
  readonly resolve: (target: unknown, signal: AbortSignal) => readonly DshContextMenuAction[] | Promise<readonly DshContextMenuAction[]>
}

export interface DshContextMenuAction {
  readonly id: string
  readonly label: string
  readonly icon?: { readonly key: string; readonly src?: string }
  readonly disabled?: boolean
  readonly danger?: boolean
  readonly separatorBefore?: boolean
  readonly run?: () => void | Promise<void>
}

interface NativeContextMenus {
  register(input: unknown): () => void
  notify(text: string, success?: boolean): void
  readonly active?: { getSnapshot(): NativeMenuTarget | null }
  close?(): void
}

interface NativeMenuTarget {
  readonly kind: string
  readonly value: unknown
}

function selectMenuTarget(state: { target: NativeMenuTarget | null }): NativeMenuTarget | null {
  return state.target
}

export function readContextMenus(context: unknown): DshContextMenuAdapter | undefined {
  const native = readService(context, 'contextMenus') as NativeContextMenus | undefined
  if (!isNativeContextMenus(native)) return undefined
  const slots = readService(context, 'slots') as PresentationSlots | undefined
  return {
    register(input) {
      return native.register(input)
    },
    notify(text, success = false) {
      native.notify(text, success)
    },
    routeFileDownload(handle, element) {
      if (slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function'
        || typeof slots.entries !== 'function' || typeof slots.subscribe !== 'function'
        || typeof native.active?.getSnapshot !== 'function' || typeof native.close !== 'function') return () => undefined
      return routeNativeFileDownload(slots, native, handle, element)
    },
  }
}

function routeNativeFileDownload(
  slots: PresentationSlots,
  menus: NativeContextMenus,
  handle: (target: unknown) => boolean,
  element: RenderElement,
): () => void {
  return followPresentationEntry(slots, 'shell.overlay',
    entry => entry.options.id === 'context-menu' && entry.children?.['contextMenu.icon'] !== undefined,
    native => {
      const names = Object.fromEntries(Object.keys(native.children ?? {}).map(name => [name, `codingns.file-download.${name}`]))
      const removeOverlay = slots.register({
        name: 'shell.overlay', ...native.options,
        priority: (native.options.priority ?? 0) - 1,
        locale: native.locale, inject: native.inject, store: native.store,
        children: Object.fromEntries(Object.entries(native.children ?? {}).map(([name, spec]) => [names[name], spec])),
      }, props => {
        const target = props.useStore(selectMenuTarget) as NativeMenuTarget | null
        return element(native.component, {
          ...props,
          renderSlot: (name: string, ...args: unknown[]) => props.renderSlot(names[name] ?? name, ...args),
          select: (id: string) => {
            if (id === 'file-actions.file/download' && target?.kind === 'file') {
              if (target !== menus.active?.getSnapshot()) return
              if (handle(target.value)) { menus.close?.(); return }
            }
            props.select(id)
          },
        })
      })
      const removers: (() => void)[] = []
      try {
        for (const [source, target] of Object.entries(names)) removers.push(mirrorPresentationSlot(slots, source, target, element))
      } catch (error) {
        for (const remove of removers.reverse()) remove()
        removeOverlay()
        throw error
      }
      return () => { for (const remove of removers.reverse()) remove(); removeOverlay() }
    })
}

export function supportsContextMenus(context: unknown): boolean {
  return isNativeContextMenus(readService(context, 'contextMenus') as NativeContextMenus | undefined)
}

function isNativeContextMenus(value: NativeContextMenus | undefined): value is NativeContextMenus {
  return typeof value?.register === 'function' && typeof value.notify === 'function'
}

function readService(context: unknown, name: string): unknown {
  if (typeof context !== 'object' || context === null) return undefined
  try {
    const getter = Reflect.get(context, 'get')
    if (typeof getter === 'function') return getter.call(context, name)
    return Reflect.get(context, name)
  } catch {
    return undefined
  }
}
