import {
  CLOUD_COMPUTER_DEFAULT_PORT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH,
  CLOUD_COMPUTER_RESOLUTION_PRESETS,
  type CloudComputerClientRecord,
  type CloudComputerScheme,
} from '../../../shared/contracts/cloud-computer.js'
import type { CloudComputerManagementApi } from '../../cloud-computer-api.js'
import type { CodingNsTranslator } from '../../locale.js'
import { checkboxRow, createClientPairingCode, errorText, h, labeledInput, styledButton } from '../ui.js'
import { createDialogError, createDialogShell } from './dialog-shell.js'
import { createRemoteDeployHelper } from './remote-deploy-helper.js'

const MIN_WIDTH = 640
const MAX_WIDTH = 3840
const MIN_HEIGHT = 480
const MAX_HEIGHT = 2160

export interface ComputerDialogParams {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly api: CloudComputerManagementApi
  readonly t: CodingNsTranslator
  /** 传入已有云电脑时是“编辑”，否则是“配对新电脑”。 */
  readonly existing: CloudComputerClientRecord | undefined
  readonly initialResolution?: { readonly width: number; readonly height: number }
  readonly onDone: (saved: CloudComputerClientRecord | undefined, meta?: { readonly resolutionChanged?: boolean }) => void
  readonly onRestart?: (
    record: CloudComputerClientRecord,
    resolution: { readonly screenWidth: number; readonly screenHeight: number },
  ) => Promise<CloudComputerClientRecord>
  readonly onRequestDelete?: (record: CloudComputerClientRecord) => void
}

/** 配对新云电脑 / 编辑已有云电脑的表单弹窗。 */
export function openComputerDialog(params: ComputerDialogParams): void {
  const { dom, overlay, api, t, existing, initialResolution, onDone, onRestart, onRequestDelete } = params
  const isEdit = existing !== undefined
  const shell = createDialogShell(dom, overlay, { attribute: 'data-codingns-cc-form-dialog', width: 520 })
  const errorBox = createDialogError(dom, 'data-codingns-cc-form-error')

  const form = h(dom, 'form', 'cc-form')
  form.setAttribute('data-codingns-cc-pair-form', '')

  const initialGeneratedCode = isEdit ? '' : createClientPairingCode()
  const nameField = labeledInput(dom, t('cloudComputer.nameLabel'), 'text', 'data-codingns-cc-field-name', existing?.displayName ?? '')
  const hostField = labeledInput(dom, t('cloudComputer.hostLabel'), 'text', 'data-codingns-cc-field-host', existing?.host ?? '127.0.0.1')
  const portField = labeledInput(dom, t('cloudComputer.portLabel'), 'number', 'data-codingns-cc-field-port', String(existing?.port ?? CLOUD_COMPUTER_DEFAULT_PORT))
  const codeField = labeledInput(
    dom,
    isEdit ? t('cloudComputer.pairingCodeOptionalLabel') : t('cloudComputer.pairingCodeLabel'),
    isEdit ? 'password' : 'text',
    'data-codingns-cc-field-code',
    initialGeneratedCode,
  )
  codeField.input.required = !isEdit

  const startWidth = initialResolution?.width ?? existing?.screenWidth ?? CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH
  const startHeight = initialResolution?.height ?? existing?.screenHeight ?? CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT
  const resolution = isEdit ? createResolutionControls(dom, t, startWidth, startHeight) : undefined

  const readValidatedResolution = (): { readonly screenWidth: number; readonly screenHeight: number } => {
    const w = Number.parseInt(resolution?.widthInput.value.trim() ?? '', 10)
    const h2 = Number.parseInt(resolution?.heightInput.value.trim() ?? '', 10)
    return {
      screenWidth: Number.isInteger(w) && w >= MIN_WIDTH && w <= MAX_WIDTH ? w : startWidth,
      screenHeight: Number.isInteger(h2) && h2 >= MIN_HEIGHT && h2 <= MAX_HEIGHT ? h2 : startHeight,
    }
  }

  const defaultField = checkboxRow(dom, t('cloudComputer.defaultCheckbox'), 'data-codingns-cc-field-default', existing?.isDefault ?? true)

  const hostPortRow = h(dom, 'div', 'cc-grid-host-port')
  hostPortRow.append(hostField.wrapper, portField.wrapper)
  form.append(nameField.wrapper, hostPortRow, codeField.wrapper)
  if (resolution !== undefined) form.append(resolution.block)
  form.append(defaultField.wrapper)
  if (!isEdit) {
    form.append(createRemoteDeployHelper({ dom, t, portInput: portField.input, codeInput: codeField.input, initialCode: initialGeneratedCode }))
  }

  // ── 底部按钮 ──
  const footer = h(dom, 'div', 'cc-dialog-footer')
  if (isEdit) footer.setAttribute('data-justify', 'between')
  const cancelBtn = styledButton(dom, t('cloudComputer.close'), () => shell.remove())
  const submitBtn = styledButton(dom, isEdit ? t('cloudComputer.saveButton') : t('cloudComputer.pairButton'), () => undefined, { primary: true })
  submitBtn.type = 'submit'
  submitBtn.setAttribute('data-codingns-cc-form-submit', '')

  let restartActionBtn: HTMLButtonElement | undefined
  const setControlsDisabled = (disabled: boolean): void => {
    submitBtn.disabled = disabled
    cancelBtn.disabled = disabled
    if (restartActionBtn !== undefined) restartActionBtn.disabled = disabled
  }

  if (isEdit) {
    const leftButtons = h(dom, 'div', 'cc-row')
    if (onRequestDelete !== undefined) {
      const deleteBtn = styledButton(dom, t('cloudComputer.removeComputer'), () => {
        shell.remove()
        onRequestDelete(existing)
      }, { danger: true })
      deleteBtn.setAttribute('data-codingns-cc-edit-delete-btn', '')
      leftButtons.append(deleteBtn)
    }
    if (onRestart !== undefined) {
      const restartBtn = styledButton(dom, t('cloudComputer.restartComputer'), () => {
        errorBox.hidden = true
        const nextResolution = readValidatedResolution()
        setControlsDisabled(true)
        restartBtn.textContent = t('cloudComputer.restartingComputer')

        // 先保存当前表单，再关闭弹窗，让用户直接在主画布上看到重启动画。
        void api.update({
          computerId: existing.id,
          ...(nameField.input.value.trim() !== '' ? { displayName: nameField.input.value.trim() } : {}),
          host: hostField.input.value.trim(),
          port: Number.parseInt(portField.input.value.trim(), 10) || CLOUD_COMPUTER_DEFAULT_PORT,
          scheme: existing.scheme ?? 'http',
          isDefault: defaultField.input.checked,
          screenWidth: nextResolution.screenWidth,
          screenHeight: nextResolution.screenHeight,
        }).then((updated) => {
          shell.remove()
          return onRestart(updated, nextResolution)
        }).catch((error) => {
          if (!shell.root.isConnected) return
          errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
          errorBox.hidden = false
          setControlsDisabled(false)
          restartBtn.textContent = t('cloudComputer.restartComputer')
        })
      })
      restartBtn.setAttribute('data-codingns-cc-edit-restart-btn', '')
      restartActionBtn = restartBtn
      leftButtons.append(restartBtn)
    }
    footer.append(leftButtons)
  }
  const rightButtons = h(dom, 'div', 'cc-row')
  rightButtons.append(cancelBtn, submitBtn)
  footer.append(rightButtons)
  form.append(footer)

  shell.box.append(h(dom, 'h3', 'cc-dialog-title', isEdit ? t('cloudComputer.editTitle') : t('cloudComputer.pairTitle')), errorBox, form)
  shell.mount()

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const host = hostField.input.value.trim()
    const port = Number.parseInt(portField.input.value.trim(), 10) || CLOUD_COMPUTER_DEFAULT_PORT
    const displayName = nameField.input.value.trim()
    const pairingCode = codeField.input.value.trim()
    const scheme: CloudComputerScheme = existing?.scheme ?? 'http'
    const nextResolution = isEdit ? readValidatedResolution() : undefined
    const resolutionChanged =
      nextResolution !== undefined &&
      (nextResolution.screenWidth !== startWidth || nextResolution.screenHeight !== startHeight)
    submitBtn.disabled = true
    if (restartActionBtn) restartActionBtn.disabled = true
    submitBtn.textContent = t('cloudComputer.saving')

    const pair = (): Promise<CloudComputerClientRecord> => api.pair({
      ...(displayName !== '' ? { displayName } : {}),
      host,
      port,
      scheme,
      pairingCode,
      isDefault: defaultField.input.checked,
    })
    const action = isEdit
      ? api.update({
        computerId: existing.id,
        ...(displayName !== '' ? { displayName } : {}),
        host,
        port,
        scheme,
        isDefault: defaultField.input.checked,
        ...(nextResolution !== undefined
          ? { screenWidth: nextResolution.screenWidth, screenHeight: nextResolution.screenHeight }
          : {}),
        // 编辑时填了新配对码，等于重新配对。
      }).then((updated) => (pairingCode !== '' ? pair() : updated))
      : pair()

    void action.then((saved) => {
      shell.remove()
      onDone(saved, { resolutionChanged })
    }).catch((error) => {
      errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
      errorBox.hidden = false
      submitBtn.disabled = false
      if (restartActionBtn) restartActionBtn.disabled = false
      submitBtn.textContent = isEdit ? t('cloudComputer.saveButton') : t('cloudComputer.pairButton')
    })
  })
}

/** 编辑时的分辨率区：预设下拉 + 自定义宽高，两者保持同步。 */
function createResolutionControls(
  dom: Document,
  t: CodingNsTranslator,
  startWidth: number,
  startHeight: number,
): { readonly block: HTMLElement; readonly widthInput: HTMLInputElement; readonly heightInput: HTMLInputElement } {
  const block = h(dom, 'div', 'cc-field')
  const row = h(dom, 'div', 'cc-row')
  row.setAttribute('data-wrap', '')

  const presetSelect = h(dom, 'select', 'cc-select')
  presetSelect.setAttribute('data-codingns-cc-field-resolution', '')
  presetSelect.style.flex = '1 1 150px'
  presetSelect.style.width = 'auto'
  for (const preset of CLOUD_COMPUTER_RESOLUTION_PRESETS) {
    const option = dom.createElement('option') as HTMLOptionElement
    option.value = `${preset.width}x${preset.height}`
    option.textContent = preset.label
    presetSelect.append(option)
  }
  const customOption = dom.createElement('option') as HTMLOptionElement
  customOption.value = 'custom'
  customOption.textContent = t('cloudComputer.resolutionCustom')
  presetSelect.append(customOption)

  const widthInput = h(dom, 'input', 'cc-input')
  widthInput.type = 'number'
  widthInput.min = String(MIN_WIDTH)
  widthInput.max = String(MAX_WIDTH)
  widthInput.value = String(startWidth)
  widthInput.placeholder = t('cloudComputer.resolutionWidthPlaceholder')
  widthInput.setAttribute('data-codingns-cc-field-width', '')
  widthInput.setAttribute('data-width', 'xs')

  const heightInput = h(dom, 'input', 'cc-input')
  heightInput.type = 'number'
  heightInput.min = String(MIN_HEIGHT)
  heightInput.max = String(MAX_HEIGHT)
  heightInput.value = String(startHeight)
  heightInput.placeholder = t('cloudComputer.resolutionHeightPlaceholder')
  heightInput.setAttribute('data-codingns-cc-field-height', '')
  heightInput.setAttribute('data-width', 'xs')

  const syncPresetFromInputs = (): void => {
    const key = `${widthInput.value.trim()}x${heightInput.value.trim()}`
    const matched = CLOUD_COMPUTER_RESOLUTION_PRESETS.some((preset) => `${preset.width}x${preset.height}` === key)
    presetSelect.value = matched ? key : 'custom'
  }
  syncPresetFromInputs()
  presetSelect.addEventListener('change', () => {
    if (presetSelect.value === 'custom') return
    const [w, h2] = presetSelect.value.split('x')
    if (w && h2) {
      widthInput.value = w
      heightInput.value = h2
    }
  })
  widthInput.addEventListener('input', syncPresetFromInputs)
  heightInput.addEventListener('input', syncPresetFromInputs)

  row.append(presetSelect, widthInput, h(dom, 'span', 'cc-sep', '×'), heightInput)
  block.append(h(dom, 'span', undefined, t('cloudComputer.resolutionLabel')), row, h(dom, 'p', 'cc-hint', t('cloudComputer.resolutionHint')))
  return { block, widthInput, heightInput }
}
