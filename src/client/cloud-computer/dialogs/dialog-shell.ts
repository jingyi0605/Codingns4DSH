import { h } from '../ui.js'

export interface DialogShellOptions {
  /** 稳定钩子属性名，例如 `data-codingns-cc-form-dialog`。 */
  readonly attribute: string
  readonly attributeValue?: string
  /** 弹窗宽度（px），超出屏幕时自动收窄。 */
  readonly width: number
  /** 层级：form < confirm < upgrade，保证确认框总在表单之上。 */
  readonly layer?: 'form' | 'confirm' | 'upgrade'
  /** 弹窗根节点用 `section` 还是 `div`（沿用原有语义）。 */
  readonly boxTag?: 'section' | 'div'
}

export interface DialogShell {
  readonly root: HTMLElement
  readonly box: HTMLElement
  /** 把弹窗挂到主窗口遮罩层下。 */
  mount(): void
  remove(): void
}

/** 所有弹窗共用的外壳：遮罩 + 圆角面板，外观全部由样式表决定。 */
export function createDialogShell(dom: Document, overlay: HTMLElement, options: DialogShellOptions): DialogShell {
  const root = h(dom, 'div', 'cc-dialog-root')
  root.setAttribute(options.attribute, options.attributeValue ?? '')
  root.setAttribute('role', 'dialog')
  root.setAttribute('aria-modal', 'true')
  if (options.layer !== undefined && options.layer !== 'form') root.setAttribute('data-layer', options.layer)

  const box = h(dom, options.boxTag ?? 'section', 'cc-dialog')
  box.style.width = `min(${options.width}px, 100%)`
  root.append(box)

  return {
    root,
    box,
    mount: () => overlay.append(root),
    remove: () => root.remove(),
  }
}

/** 弹窗内的错误提示框，默认隐藏。 */
export function createDialogError(dom: Document, attribute: string): HTMLElement {
  const box = h(dom, 'div', 'cc-error')
  box.setAttribute(attribute, '')
  box.hidden = true
  return box
}
