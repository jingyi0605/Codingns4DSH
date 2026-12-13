import {
  CLOUD_COMPUTER_DEFAULT_CPUS,
  CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT,
  CLOUD_COMPUTER_DEFAULT_PORT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT,
  CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH,
  buildCloudComputerDockerRunCommand,
} from '../../../shared/contracts/cloud-computer.js'
import type { CodingNsTranslator } from '../../locale.js'
import { codeBlock, copyTextWithFeedback, createClientPairingCode, h, labeledInput, labeledSelect, setDisplay, styledButton } from '../ui.js'
import {
  PIDS_SELECT_OPTIONS,
  RESOLUTION_SELECT_OPTIONS,
  SHM_SELECT_OPTIONS,
  cpuSelectOptions,
  memorySelectOptions,
  parseResolutionValue,
} from './resource-options.js'

const DEFAULT_CONTAINER_NAME = 'dsh-cloud-computer'

export interface RemoteDeployHelperParams {
  readonly dom: Document
  readonly t: CodingNsTranslator
  /** 表单里的端口输入框；改端口会联动默认容器名和命令。 */
  readonly portInput: HTMLInputElement
  /** 表单里的配对码输入框；改配对码会联动命令。 */
  readonly codeInput: HTMLInputElement
  readonly initialCode: string
}

/** 配对新电脑时的“在远程服务器上部署”折叠区：选参数，生成并复制 docker run 命令。 */
export function createRemoteDeployHelper(params: RemoteDeployHelperParams): HTMLElement {
  const { dom, t, portInput, codeInput, initialCode } = params
  const helper = h(dom, 'div', 'cc-card-block')
  helper.setAttribute('data-codingns-cc-remote-deploy', '')

  const toggleBtn = styledButton(dom, t('cloudComputer.remoteDeployToggle'), () => {
    const expanded = toggleBtn.getAttribute('aria-expanded') !== 'true'
    toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
    setDisplay(body, expanded)
  }, { variant: 'link' })
  toggleBtn.setAttribute('data-codingns-cc-remote-toggle', '')
  toggleBtn.setAttribute('aria-expanded', 'false')
  toggleBtn.style.alignSelf = 'flex-start'

  const body = h(dom, 'div', 'cc-stack')
  body.setAttribute('data-codingns-cc-remote-body', '')
  setDisplay(body, false)

  const paramsGrid = h(dom, 'div', 'cc-grid-2')
  paramsGrid.setAttribute('data-codingns-cc-remote-params', '')
  const memory = labeledSelect(dom, t('cloudComputer.installLocalMemoryLabel'), 'data-codingns-cc-remote-memory', memorySelectOptions(t, true), CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT)
  const cpus = labeledSelect(dom, t('cloudComputer.installLocalCpusLabel'), 'data-codingns-cc-remote-cpus', cpuSelectOptions(t), CLOUD_COMPUTER_DEFAULT_CPUS)
  const resolution = labeledSelect(
    dom,
    t('cloudComputer.installLocalResolutionLabel'),
    'data-codingns-cc-remote-resolution',
    RESOLUTION_SELECT_OPTIONS,
    `${CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH}x${CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT}`,
  )
  const container = labeledInput(dom, t('cloudComputer.remoteDeployContainerNameLabel'), 'text', 'data-codingns-cc-remote-container', DEFAULT_CONTAINER_NAME)
  const shm = labeledSelect(dom, t('cloudComputer.remoteDeployShmLabel'), 'data-codingns-cc-remote-shm', SHM_SELECT_OPTIONS, '512m')
  const pids = labeledSelect(dom, t('cloudComputer.remoteDeployPidsLabel'), 'data-codingns-cc-remote-pids', PIDS_SELECT_OPTIONS, '1024')
  paramsGrid.append(memory.wrapper, cpus.wrapper, resolution.wrapper, container.wrapper, shm.wrapper, pids.wrapper)

  const command = codeBlock(dom, 'data-codingns-cc-remote-cmd')

  const readPort = (): number => {
    const parsed = Number.parseInt(portInput.value.trim(), 10)
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : CLOUD_COMPUTER_DEFAULT_PORT
  }

  const updateCommand = (): void => {
    const size = parseResolutionValue(resolution.select.value, CLOUD_COMPUTER_DEFAULT_SCREEN_WIDTH, CLOUD_COMPUTER_DEFAULT_SCREEN_HEIGHT)
    command.textContent = buildCloudComputerDockerRunCommand({
      port: readPort(),
      pairingCode: codeInput.value.trim() || initialCode,
      memoryLimit: memory.select.value || CLOUD_COMPUTER_DEFAULT_MEMORY_LIMIT,
      cpus: cpus.select.value || CLOUD_COMPUTER_DEFAULT_CPUS,
      shmSize: shm.select.value || '512m',
      pidsLimit: Number.parseInt(pids.select.value, 10) || 1024,
      screenWidth: size.screenWidth,
      screenHeight: size.screenHeight,
      containerName: container.input.value.trim() || DEFAULT_CONTAINER_NAME,
    })
  }

  // 用户手动改过 shm / pids / 容器名后，不再被内存档位或端口联动覆盖。
  let shmEdited = false
  let pidsEdited = false
  let containerEdited = false
  memory.select.addEventListener('change', () => {
    const memGb = Number.parseInt(memory.select.value, 10) || 3
    if (!shmEdited) shm.select.value = memGb >= 6 ? '1g' : memGb <= 2 ? '256m' : '512m'
    if (!pidsEdited) pids.select.value = memGb >= 6 ? '2048' : '1024'
    updateCommand()
  })
  cpus.select.addEventListener('change', updateCommand)
  resolution.select.addEventListener('change', updateCommand)
  shm.select.addEventListener('change', () => {
    shmEdited = true
    updateCommand()
  })
  pids.select.addEventListener('change', () => {
    pidsEdited = true
    updateCommand()
  })
  container.input.addEventListener('input', () => {
    containerEdited = true
    updateCommand()
  })
  portInput.addEventListener('input', () => {
    if (!containerEdited) {
      const parsed = Number.parseInt(portInput.value.trim(), 10)
      container.input.value =
        Number.isInteger(parsed) && parsed >= 1 && parsed !== CLOUD_COMPUTER_DEFAULT_PORT
          ? `${DEFAULT_CONTAINER_NAME}-${parsed}`
          : DEFAULT_CONTAINER_NAME
    }
    updateCommand()
  })
  codeInput.addEventListener('input', updateCommand)
  updateCommand()

  const copyBtn = styledButton(dom, t('cloudComputer.remoteDeployCopy'), () => {
    copyTextWithFeedback(dom, command.textContent ?? '', copyBtn, {
      done: t('cloudComputer.remoteDeployCopied'),
      idle: t('cloudComputer.remoteDeployCopy'),
    })
  })
  copyBtn.setAttribute('data-codingns-cc-remote-copy', '')
  const regenBtn = styledButton(dom, t('cloudComputer.remoteDeployRegenerate'), () => {
    codeInput.value = createClientPairingCode()
    updateCommand()
  })
  regenBtn.setAttribute('data-codingns-cc-remote-regen', '')
  const actions = h(dom, 'div', 'cc-row')
  actions.append(copyBtn, regenBtn)

  body.append(h(dom, 'p', 'cc-hint', t('cloudComputer.remoteDeployHint')), paramsGrid, command, actions)
  helper.append(toggleBtn, body)
  return helper
}
