import { h, styledButton } from '../ui.js'
import { createDialogShell } from './dialog-shell.js'

export interface ConfirmDialogParams {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly title: string
  readonly message: string
  readonly confirmLabel: string
  readonly cancelLabel: string
}

/** 通用二次确认；确认返回 true，取消返回 false。 */
export function openConfirmDialog(params: ConfirmDialogParams): Promise<boolean> {
  return new Promise((resolve) => {
    const { dom, overlay, title, message, confirmLabel, cancelLabel } = params
    const shell = createDialogShell(dom, overlay, {
      attribute: 'data-codingns-cc-confirm-dialog',
      width: 400,
      layer: 'confirm',
    })

    const settle = (accepted: boolean): void => {
      shell.remove()
      resolve(accepted)
    }
    const cancelBtn = styledButton(dom, cancelLabel, () => settle(false))
    cancelBtn.setAttribute('data-codingns-cc-confirm-cancel', '')
    const acceptBtn = styledButton(dom, confirmLabel, () => settle(true), { primary: true })
    acceptBtn.setAttribute('data-codingns-cc-confirm-accept', '')

    const footer = h(dom, 'div', 'cc-dialog-footer')
    footer.append(cancelBtn, acceptBtn)
    shell.box.append(h(dom, 'h3', 'cc-dialog-title', title), h(dom, 'p', 'cc-dialog-subtitle', message), footer)
    shell.mount()
  })
}
