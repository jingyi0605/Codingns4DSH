import {
  CLOUD_COMPUTER_DEFAULT_CPUS,
  CLOUD_COMPUTER_DEFAULT_IMAGE,
  CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT,
  CLOUD_COMPUTER_DEFAULT_PORT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH,
  type CloudComputerClientRecord,
  type CloudComputerLocalDockerEnv,
} from '../../../shared/contracts/cloud-computer.js'
import type { CloudComputerManagementApi } from '../../cloud-computer-api.js'
import type { CodingNsTranslator } from '../../locale.js'
import { errorText, h, labeledInput, labeledSelect, setDisplay, styledButton } from '../ui.js'
import { createDialogError, createDialogShell } from './dialog-shell.js'
import { RESOLUTION_SELECT_OPTIONS, cpuSelectOptions, memorySelectOptions, parseResolutionValue } from './resource-options.js'

export interface InstallDialogParams {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly api: CloudComputerManagementApi
  readonly t: CodingNsTranslator
  readonly existingCount: number
  readonly onSwitchRemote: () => void
  readonly onDone: (created: CloudComputerClientRecord) => void
}

const STATUS_POLL_INTERVAL_MS = 600

/** 在本机用 Docker 一键创建云电脑：先检测 Docker，可用时显示参数表单并轮询安装进度。 */
export function openLocalInstallDialog(params: InstallDialogParams): void {
  const { dom, overlay, api, t, existingCount, onSwitchRemote, onDone } = params
  const shell = createDialogShell(dom, overlay, { attribute: 'data-codingns-cc-install-dialog', width: 480 })

  const envBanner = h(dom, 'div', 'cc-note', t('cloudComputer.installLocalChecking'))
  envBanner.setAttribute('data-codingns-cc-install-env', '')
  const errorBox = createDialogError(dom, 'data-codingns-cc-install-error')
  const progressBox = h(dom, 'div', 'cc-note')
  progressBox.setAttribute('data-codingns-cc-install-progress', '')
  progressBox.setAttribute('data-tone', 'accent')
  progressBox.hidden = true

  let closed = false
  let statusTimer: ReturnType<typeof setInterval> | undefined
  const stopStatusTimer = (): void => {
    if (statusTimer !== undefined) {
      clearInterval(statusTimer)
      statusTimer = undefined
    }
  }
  const cleanup = (): void => {
    closed = true
    stopStatusTimer()
    shell.remove()
  }

  // Docker 不可用时的操作区
  const unavailableActions = h(dom, 'div', 'cc-row')
  unavailableActions.setAttribute('data-wrap', '')
  const retryDetectBtn = styledButton(dom, t('cloudComputer.installLocalRetryDetect'), () => {
    void detectEnvironment()
  })
  retryDetectBtn.setAttribute('data-codingns-cc-install-retry', '')
  const switchRemoteBtn = styledButton(dom, t('cloudComputer.installLocalSwitchRemote'), () => {
    cleanup()
    onSwitchRemote()
  })
  switchRemoteBtn.setAttribute('data-codingns-cc-install-switch-remote', '')
  unavailableActions.append(retryDetectBtn, switchRemoteBtn)
  setDisplay(unavailableActions, false)

  // 参数表单
  const form = h(dom, 'form', 'cc-form')
  form.setAttribute('data-codingns-cc-install-form', '')
  setDisplay(form, false)

  const nameField = labeledInput(dom, t('cloudComputer.nameLabel'), 'text', 'data-codingns-cc-install-name', `${t('cloudComputer.localBadge')} ${existingCount + 1}`)
  const portField = labeledInput(dom, t('cloudComputer.portLabel'), 'number', 'data-codingns-cc-install-port', String(CLOUD_COMPUTER_DEFAULT_PORT))
  const memoryField = labeledSelect(dom, t('cloudComputer.installLocalMemoryLabel'), 'data-codingns-cc-install-memory', memorySelectOptions(t, false), CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT)
  const cpusField = labeledSelect(dom, t('cloudComputer.installLocalCpusLabel'), 'data-codingns-cc-install-cpus', cpuSelectOptions(t), CLOUD_COMPUTER_DEFAULT_CPUS)
  const resolutionField = labeledSelect(
    dom,
    t('cloudComputer.installLocalResolutionLabel'),
    'data-codingns-cc-install-resolution',
    RESOLUTION_SELECT_OPTIONS,
    `${CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH}x${CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT}`,
  )
  const grid = h(dom, 'div', 'cc-grid-2')
  grid.append(nameField.wrapper, portField.wrapper, memoryField.wrapper, cpusField.wrapper)

  const imageField = labeledInput(dom, t('cloudComputer.installLocalImageLabel'), 'text', 'data-codingns-cc-install-image', CLOUD_COMPUTER_DEFAULT_IMAGE)
  setDisplay(imageField.wrapper, false)
  const advancedToggle = styledButton(dom, t('cloudComputer.installLocalAdvanced'), () => {
    setDisplay(imageField.wrapper, imageField.wrapper.hidden)
  }, { variant: 'link', muted: true })
  advancedToggle.style.alignSelf = 'flex-start'

  const cancelBtn = styledButton(dom, t('cloudComputer.close'), cleanup)
  const submitBtn = styledButton(dom, t('cloudComputer.installLocalButton'), () => undefined, { primary: true })
  submitBtn.type = 'submit'
  submitBtn.setAttribute('data-codingns-cc-install-submit', '')
  const formFooter = h(dom, 'div', 'cc-dialog-footer')
  formFooter.append(cancelBtn, submitBtn)
  form.append(grid, resolutionField.wrapper, advancedToggle, imageField.wrapper, formFooter)

  // Docker 不可用时只留一个“关闭”
  const closeOnlyFooter = h(dom, 'div', 'cc-dialog-footer')
  closeOnlyFooter.append(styledButton(dom, t('cloudComputer.close'), cleanup))

  shell.box.append(
    h(dom, 'h3', 'cc-dialog-title', t('cloudComputer.installLocalTitle')),
    h(dom, 'p', 'cc-dialog-subtitle', t('cloudComputer.installLocalSubtitle')),
    envBanner,
    errorBox,
    progressBox,
    unavailableActions,
    form,
    closeOnlyFooter,
  )
  shell.mount()

  const applyEnv = (env: CloudComputerLocalDockerEnv): void => {
    if (closed) return
    const ready = env.available && env.daemonRunning
    if (ready) {
      envBanner.textContent = t('cloudComputer.installLocalDockerReady', { version: env.dockerVersion ?? '' })
      portField.input.value = String(env.suggestedPort)
      imageField.input.value = env.defaultImage || CLOUD_COMPUTER_DEFAULT_IMAGE
    } else {
      envBanner.textContent = !env.available
        ? t('cloudComputer.installLocalDockerMissing')
        : t('cloudComputer.installLocalDockerStopped', { detail: env.error ?? 'stopped' })
    }
    envBanner.setAttribute('data-tone', ready ? 'success' : 'error')
    setDisplay(form, ready)
    setDisplay(unavailableActions, !ready)
    setDisplay(closeOnlyFooter, !ready)
  }

  const detectEnvironment = async (): Promise<void> => {
    errorBox.hidden = true
    envBanner.textContent = t('cloudComputer.installLocalChecking')
    envBanner.removeAttribute('data-tone')
    try {
      applyEnv(await api.getLocalDockerEnv())
    } catch (error) {
      if (closed) return
      applyEnv({
        available: false,
        daemonRunning: false,
        defaultImage: CLOUD_COMPUTER_DEFAULT_IMAGE,
        suggestedPort: CLOUD_COMPUTER_DEFAULT_PORT,
        error: errorText(error),
      })
    }
  }

  const formatStageText = (stage: string, fallback: string): string => {
    switch (stage) {
      case 'pulling':
        return t('cloudComputer.installStagePulling')
      case 'creating':
        return t('cloudComputer.installStageCreating')
      case 'waiting':
        return t('cloudComputer.installStageWaiting')
      case 'pairing':
        return t('cloudComputer.installStagePairing')
      default:
        return fallback || t('cloudComputer.installLocalRunning')
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    errorBox.hidden = true
    submitBtn.disabled = true
    cancelBtn.disabled = true
    submitBtn.textContent = t('cloudComputer.installLocalRunning')
    progressBox.hidden = false
    progressBox.textContent = t('cloudComputer.installStagePulling')

    const parsedPort = Number.parseInt(portField.input.value.trim(), 10)
    const displayName = nameField.input.value.trim()
    const size = parseResolutionValue(resolutionField.select.value, CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH, CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT)

    statusTimer = setInterval(() => {
      if (closed) return
      void api.getLocalInstallStatus().then((status) => {
        if (closed) return
        if (status.stage !== 'idle' && status.stage !== 'error') {
          progressBox.textContent = formatStageText(status.stage, status.message)
        }
      }).catch(() => undefined)
    }, STATUS_POLL_INTERVAL_MS)

    void api.installLocal({
      ...(displayName !== '' ? { displayName } : {}),
      ...(Number.isInteger(parsedPort) && parsedPort >= 1024 ? { port: parsedPort } : {}),
      memoryLimit: memoryField.select.value || CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT,
      cpus: cpusField.select.value || CLOUD_COMPUTER_DEFAULT_CPUS,
      screenWidth: size.screenWidth,
      screenHeight: size.screenHeight,
      image: imageField.input.value.trim() || CLOUD_COMPUTER_DEFAULT_IMAGE,
      isDefault: existingCount === 0,
    }).then((created) => {
      if (closed) return
      cleanup()
      onDone(created)
    }).catch((error) => {
      if (closed) return
      stopStatusTimer()
      progressBox.hidden = true
      errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
      errorBox.hidden = false
      submitBtn.disabled = false
      cancelBtn.disabled = false
      submitBtn.textContent = t('cloudComputer.installLocalButton')
    })
  })

  void detectEnvironment()
}
