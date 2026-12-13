import type { CloudComputerClientRecord } from '../../../shared/contracts/cloud-computer.js'
import type { CodingNsTranslator } from '../../locale.js'
import { checkboxRow, h, styledButton } from '../ui.js'
import { createDialogShell } from './dialog-shell.js'

export interface DeleteDialogParams {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly record: CloudComputerClientRecord
  readonly t: CodingNsTranslator
}

export interface DeleteChoice {
  readonly removeContainer: boolean
  readonly removeVolumes: boolean
}

/** 移除云电脑的确认框；本机 Docker 创建的云电脑可以同时删除容器和数据卷。取消返回 null。 */
export function openDeleteComputerDialog(params: DeleteDialogParams): Promise<DeleteChoice | null> {
  return new Promise((resolve) => {
    const { dom, overlay, record, t } = params
    const shell = createDialogShell(dom, overlay, {
      attribute: 'data-codingns-cc-confirm-dialog',
      width: 420,
      layer: 'confirm',
    })
    shell.box.append(
      h(dom, 'h3', 'cc-dialog-title', t('cloudComputer.removeComputer')),
      h(dom, 'p', 'cc-dialog-subtitle', t('cloudComputer.confirmRemove', { name: record.displayName })),
    )

    let removeContainerCheckbox: HTMLInputElement | undefined
    let removeVolumesCheckbox: HTMLInputElement | undefined
    if (record.localDocker) {
      const container = checkboxRow(
        dom,
        t('cloudComputer.confirmRemoveContainerOption', { container: record.localDocker.containerName }),
        'data-codingns-cc-delete-container',
        true,
      )
      const volumes = checkboxRow(dom, t('cloudComputer.confirmRemoveVolumesOption'), 'data-codingns-cc-delete-volumes', false, true)
      removeContainerCheckbox = container.input
      removeVolumesCheckbox = volumes.input
      container.input.addEventListener('change', () => {
        volumes.input.disabled = !container.input.checked
        if (!container.input.checked) volumes.input.checked = false
      })
      shell.box.append(container.wrapper, volumes.wrapper)
    } else {
      shell.box.append(h(dom, 'p', 'cc-hint', t('cloudComputer.confirmRemoveRemoteNote')))
    }

    const settle = (accepted: boolean): void => {
      shell.remove()
      if (!accepted) {
        resolve(null)
        return
      }
      resolve({
        removeContainer: removeContainerCheckbox?.checked === true,
        removeVolumes: removeContainerCheckbox?.checked === true && removeVolumesCheckbox?.checked === true,
      })
    }
    const cancelBtn = styledButton(dom, t('cloudComputer.close'), () => settle(false))
    cancelBtn.setAttribute('data-codingns-cc-confirm-cancel', '')
    const acceptBtn = styledButton(dom, t('cloudComputer.removeComputer'), () => settle(true), { danger: true })
    acceptBtn.setAttribute('data-codingns-cc-confirm-accept', '')
    const footer = h(dom, 'div', 'cc-dialog-footer')
    footer.append(cancelBtn, acceptBtn)
    shell.box.append(footer)
    shell.mount()
  })
}
