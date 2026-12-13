import {
  CLOUD_COMPUTER_COMPOSE_UPGRADE_COMMAND,
  CLOUD_COMPUTER_DEFAULT_IMAGE,
  CLOUD_COMPUTER_DEFAULT_PORT,
  buildCloudComputerDockerUpgradeCommand,
  deriveCloudComputerVolumePrefix,
  type CloudComputerClientRecord,
  type CloudComputerVersionCheckResult,
} from '../../../shared/contracts/cloud-computer.js'
import type { CloudComputerManagementApi } from '../../cloud-computer-api.js'
import type { CodingNsTranslator } from '../../locale.js'
import { codeBlock, copyTextWithFeedback, errorText, h, labeledInput, styledButton } from '../ui.js'
import { createDialogError, createDialogShell } from './dialog-shell.js'

export interface UpgradeDialogParams {
  readonly dom: Document
  readonly overlay: HTMLElement
  readonly api: CloudComputerManagementApi
  readonly t: CodingNsTranslator
  readonly record: CloudComputerClientRecord
  readonly initialInfo?: CloudComputerVersionCheckResult | undefined
  readonly onVersionChecked: (info: CloudComputerVersionCheckResult) => void
  readonly onUpgraded: (upgraded: CloudComputerClientRecord) => void | Promise<void>
}

const STATUS_POLL_INTERVAL_MS = 600

type NoteTone = 'accent' | 'success' | 'muted' | undefined

/**
 * 云电脑版本检查与升级弹窗。
 * 本机 Docker 创建的云电脑可以一键升级；远程云电脑只给出可复制的升级命令。
 */
export function openUpgradeComputerDialog(params: UpgradeDialogParams): void {
  const { dom, overlay, api, t, record, initialInfo, onVersionChecked, onUpgraded } = params
  const shell = createDialogShell(dom, overlay, {
    attribute: 'data-codingns-cc-upgrade-dialog',
    attributeValue: record.id,
    width: 540,
    layer: 'upgrade',
    boxTag: 'div',
  })

  let activeInfo: CloudComputerVersionCheckResult | undefined = initialInfo
  let closed = false
  let busy = false
  let statusTimer: ReturnType<typeof setInterval> | undefined
  const stopStatusTimer = (): void => {
    if (statusTimer !== undefined) {
      clearInterval(statusTimer)
      statusTimer = undefined
    }
  }
  const cleanup = (): void => {
    if (closed) return
    closed = true
    stopStatusTimer()
    shell.remove()
  }

  // ── 版本摘要 ──
  const makeMetaLine = (label: string, attribute: string): { readonly row: HTMLElement; readonly valueEl: HTMLElement } => {
    const row = h(dom, 'div', 'cc-kv')
    const valueEl = h(dom, 'span')
    valueEl.setAttribute(attribute, '')
    row.append(h(dom, 'span', undefined, label), valueEl)
    return { row, valueEl }
  }
  const currentLine = makeMetaLine(t('cloudComputer.versionCurrentLabel'), 'data-codingns-cc-version-current')
  const latestLine = makeMetaLine(t('cloudComputer.versionLatestLabel'), 'data-codingns-cc-version-latest')
  const imageLine = makeMetaLine(t('cloudComputer.versionTargetImageLabel'), 'data-codingns-cc-version-image')

  const statusBanner = h(dom, 'div', 'cc-note')
  statusBanner.setAttribute('data-codingns-cc-version-status', '')
  const setStatus = (text: string, tone: NoteTone): void => {
    statusBanner.textContent = text
    if (tone === undefined) statusBanner.removeAttribute('data-tone')
    else statusBanner.setAttribute('data-tone', tone)
  }

  const releaseLinkRow = h(dom, 'div')
  releaseLinkRow.hidden = true
  const releaseLink = h(dom, 'a', 'cc-link', t('cloudComputer.upgradeReleaseLink'))
  releaseLink.setAttribute('data-codingns-cc-version-release-link', '')
  releaseLink.target = '_blank'
  releaseLink.rel = 'noopener noreferrer'
  releaseLinkRow.append(releaseLink)

  const summaryBox = h(dom, 'div', 'cc-card-block')
  summaryBox.setAttribute('data-codingns-cc-version-summary', '')
  summaryBox.append(currentLine.row, latestLine.row, imageLine.row, statusBanner, releaseLinkRow)

  const progressBox = h(dom, 'div', 'cc-note')
  progressBox.setAttribute('data-codingns-cc-upgrade-progress', '')
  progressBox.setAttribute('data-tone', 'accent')
  progressBox.hidden = true
  const errorBox = createDialogError(dom, 'data-codingns-cc-upgrade-error')

  // ── 手动升级命令 ──
  const defaultContainerName =
    record.localDocker?.containerName ||
    (record.port !== CLOUD_COMPUTER_DEFAULT_PORT ? `dsh-cloud-computer-${record.port}` : 'dsh-cloud-computer')
  const defaultVolumePrefix = record.localDocker?.volumePrefix || deriveCloudComputerVolumePrefix(defaultContainerName)

  const commandBlock = codeBlock(dom, 'data-codingns-cc-upgrade-command')
  const composeBlock = codeBlock(dom, 'data-codingns-cc-upgrade-compose-command')
  composeBlock.textContent = initialInfo?.composeUpgradeCommand || CLOUD_COMPUTER_COMPOSE_UPGRADE_COMMAND
  const containerNameField = labeledInput(dom, t('cloudComputer.upgradeRemoteContainerLabel'), 'text', 'data-codingns-cc-upgrade-container-name', defaultContainerName)
  const volumePrefixField = labeledInput(dom, t('cloudComputer.upgradeRemoteVolumePrefixLabel'), 'text', 'data-codingns-cc-upgrade-volume-prefix', defaultVolumePrefix)
  let volumePrefixManuallyEdited = false

  const refreshManualCommand = (): void => {
    const containerName = containerNameField.input.value.trim() || defaultContainerName
    commandBlock.textContent = buildCloudComputerDockerUpgradeCommand({
      image: activeInfo?.targetImage || CLOUD_COMPUTER_DEFAULT_IMAGE,
      containerName,
      volumePrefix: volumePrefixField.input.value.trim() || deriveCloudComputerVolumePrefix(containerName),
      port: record.localDocker?.port ?? record.port,
      ...(record.localDocker
        ? { memoryLimit: record.localDocker.memoryLimit, cpus: record.localDocker.cpus, bindHost: '127.0.0.1' }
        : {}),
      ...(record.screenWidth !== undefined ? { screenWidth: record.screenWidth } : {}),
      ...(record.screenHeight !== undefined ? { screenHeight: record.screenHeight } : {}),
    })
    composeBlock.textContent = activeInfo?.composeUpgradeCommand || CLOUD_COMPUTER_COMPOSE_UPGRADE_COMMAND
  }
  containerNameField.input.addEventListener('input', () => {
    if (!volumePrefixManuallyEdited) {
      volumePrefixField.input.value = deriveCloudComputerVolumePrefix(containerNameField.input.value.trim() || defaultContainerName)
    }
    refreshManualCommand()
  })
  volumePrefixField.input.addEventListener('input', () => {
    volumePrefixManuallyEdited = volumePrefixField.input.value.trim() !== ''
    refreshManualCommand()
  })

  const copyLabels = (idle: string) => ({ done: t('cloudComputer.remoteDeployCopied'), idle })
  const copyCmdBtn = styledButton(dom, t('cloudComputer.upgradeCopyCommand'), () => {
    copyTextWithFeedback(dom, commandBlock.textContent ?? '', copyCmdBtn, copyLabels(t('cloudComputer.upgradeCopyCommand')), () => closed)
  })
  copyCmdBtn.setAttribute('data-codingns-cc-upgrade-copy', '')
  const copyComposeBtn = styledButton(dom, t('cloudComputer.remoteDeployCopy'), () => {
    copyTextWithFeedback(dom, composeBlock.textContent ?? '', copyComposeBtn, copyLabels(t('cloudComputer.remoteDeployCopy')), () => closed)
  })
  copyComposeBtn.setAttribute('data-codingns-cc-upgrade-compose-copy', '')

  // ── 状态渲染与版本检查 ──
  let upgradeLocalBtn: HTMLButtonElement | undefined
  const upgradeButtonLabel = (info: CloudComputerVersionCheckResult | undefined): string =>
    info?.updateAvailable ? t('cloudComputer.upgradeLocalButton') : t('cloudComputer.upgradeLocalReinstallButton')

  const renderInfo = (info: CloudComputerVersionCheckResult | undefined): void => {
    activeInfo = info
    if (info === undefined) {
      currentLine.valueEl.textContent = record.daemonVersion ? `v${record.daemonVersion}` : t('cloudComputer.versionUnknown')
      latestLine.valueEl.textContent = '…'
      imageLine.valueEl.textContent = record.localDocker?.image || CLOUD_COMPUTER_DEFAULT_IMAGE
      setStatus(t('cloudComputer.versionChecking'), 'muted')
      releaseLinkRow.hidden = true
      refreshManualCommand()
      return
    }
    const shaSuffix = info.currentBuildSha ? ` (${info.currentBuildSha})` : ''
    currentLine.valueEl.textContent = info.currentVersion ? `v${info.currentVersion}${shaSuffix}` : t('cloudComputer.versionUnknown')
    const sourceLabel = info.latestSource === 'remote' ? t('cloudComputer.versionSourceRemote') : t('cloudComputer.versionSourceBundled')
    latestLine.valueEl.textContent = `v${info.latestVersion} (${sourceLabel})`
    imageLine.valueEl.textContent = info.targetImage

    if (info.status === 'update-available') {
      setStatus(t('cloudComputer.versionStatusUpdateAvailable', {
        current: info.currentVersion ?? t('cloudComputer.versionUnknown'),
        latest: info.latestVersion,
      }), 'accent')
    } else if (info.status === 'up-to-date') {
      setStatus(t('cloudComputer.versionStatusUpToDate', { current: info.currentVersion ?? info.latestVersion }), 'success')
    } else if (info.status === 'ahead') {
      setStatus(t('cloudComputer.versionStatusAhead', { current: info.currentVersion ?? '', latest: info.latestVersion }), undefined)
    } else {
      setStatus(t('cloudComputer.versionStatusUnknown'), 'muted')
    }

    if (info.releaseUrl) {
      releaseLink.href = info.releaseUrl
      releaseLinkRow.hidden = false
    } else {
      releaseLinkRow.hidden = true
    }
    if (upgradeLocalBtn !== undefined && !busy) upgradeLocalBtn.textContent = upgradeButtonLabel(info)
    refreshManualCommand()
  }

  const runVersionCheck = async (refreshRemote: boolean): Promise<void> => {
    if (typeof api.checkVersion !== 'function') return
    errorBox.hidden = true
    recheckBtn.disabled = true
    if (activeInfo === undefined || refreshRemote) setStatus(t('cloudComputer.versionChecking'), 'muted')
    try {
      const info = await api.checkVersion(record.id, { refreshRemote, probeLive: true })
      if (closed) return
      renderInfo(info)
      onVersionChecked(info)
    } catch (error) {
      if (closed) return
      errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
      errorBox.hidden = false
    } finally {
      if (!closed) recheckBtn.disabled = busy
    }
  }

  const recheckBtn = styledButton(dom, t('cloudComputer.versionRecheck'), () => {
    void runVersionCheck(true)
  })
  recheckBtn.setAttribute('data-codingns-cc-version-recheck', '')
  const closeBtn = styledButton(dom, t('cloudComputer.close'), () => {
    if (!busy) cleanup()
  })
  closeBtn.setAttribute('data-codingns-cc-upgrade-close', '')

  const formatUpgradeStage = (stage: string, fallback: string): string => {
    switch (stage) {
      case 'pulling':
        return t('cloudComputer.upgradeStagePulling')
      case 'stopping':
        return t('cloudComputer.upgradeStageStopping')
      case 'recreating':
        return t('cloudComputer.upgradeStageRecreating')
      case 'waiting':
        return t('cloudComputer.upgradeStageWaiting')
      case 'verifying':
        return t('cloudComputer.upgradeStageVerifying')
      case 'rolling_back':
        return t('cloudComputer.upgradeStageRollingBack')
      default:
        return fallback || t('cloudComputer.upgradeLocalRunning')
    }
  }

  // ── 组装 ──
  shell.box.append(
    h(dom, 'h3', 'cc-dialog-title', t('cloudComputer.versionDialogTitle')),
    h(dom, 'p', 'cc-dialog-subtitle', `${record.displayName} (${record.scheme}://${record.host}:${record.port})`),
    summaryBox,
    h(dom, 'p', 'cc-hint', t('cloudComputer.upgradePreservesDataHint')),
  )

  if (record.localDocker) {
    const manual = h(dom, 'details', 'cc-details')
    const manualBody = h(dom, 'div', 'cc-stack')
    manualBody.append(commandBlock, copyCmdBtn)
    manualBody.style.marginTop = '8px'
    manual.append(h(dom, 'summary', undefined, t('cloudComputer.upgradeManualToggle')), manualBody)
    shell.box.append(progressBox, errorBox, manual)

    upgradeLocalBtn = styledButton(dom, upgradeButtonLabel(initialInfo), () => {
      if (busy || typeof api.upgradeLocal !== 'function') return
      busy = true
      errorBox.hidden = true
      progressBox.hidden = false
      progressBox.textContent = t('cloudComputer.upgradeStagePulling')
      upgradeLocalBtn!.disabled = true
      upgradeLocalBtn!.textContent = t('cloudComputer.upgradeLocalRunning')
      recheckBtn.disabled = true
      closeBtn.disabled = true

      if (typeof api.getLocalUpgradeStatus === 'function') {
        statusTimer = setInterval(() => {
          if (closed) return
          void api.getLocalUpgradeStatus().then((status) => {
            if (closed) return
            if (status.stage !== 'idle' && status.stage !== 'error') {
              progressBox.textContent = formatUpgradeStage(status.stage, status.message)
            }
          }).catch(() => undefined)
        }, STATUS_POLL_INTERVAL_MS)
      }

      void api.upgradeLocal(record.id, {
        ...(activeInfo?.targetImage ? { image: activeInfo.targetImage } : {}),
        ...(activeInfo?.latestVersion ? { targetVersion: activeInfo.latestVersion } : {}),
      }).then(async (upgraded) => {
        if (closed) return
        cleanup()
        await onUpgraded(upgraded)
      }).catch((error) => {
        if (closed) return
        stopStatusTimer()
        busy = false
        progressBox.hidden = true
        errorBox.textContent = t('cloudComputer.saveFailed', { message: errorText(error) })
        errorBox.hidden = false
        upgradeLocalBtn!.disabled = false
        upgradeLocalBtn!.textContent = upgradeButtonLabel(activeInfo)
        recheckBtn.disabled = false
        closeBtn.disabled = false
      })
    }, { primary: true })
    upgradeLocalBtn.setAttribute('data-codingns-cc-upgrade-local-submit', '')
  } else {
    const remote = h(dom, 'div', 'cc-stack')
    remote.setAttribute('data-codingns-cc-upgrade-remote-section', '')
    const paramsRow = h(dom, 'div', 'cc-grid-2')
    paramsRow.append(containerNameField.wrapper, volumePrefixField.wrapper)
    remote.append(
      h(dom, 'strong', 'cc-strong', t('cloudComputer.upgradeRemoteHeading')),
      h(dom, 'p', 'cc-hint', t('cloudComputer.upgradeRemoteHint')),
      paramsRow,
      commandBlock,
      copyCmdBtn,
      h(dom, 'strong', 'cc-strong', t('cloudComputer.upgradeComposeHeading')),
      composeBlock,
      copyComposeBtn,
    )
    shell.box.append(errorBox, remote)
  }
  // 复制按钮放在纵向排列的容器里，别被拉成整行宽。
  copyCmdBtn.style.alignSelf = 'flex-start'
  copyComposeBtn.style.alignSelf = 'flex-start'

  const footer = h(dom, 'div', 'cc-dialog-footer')
  footer.setAttribute('data-justify', 'between')
  const footerRight = h(dom, 'div', 'cc-row')
  footerRight.append(closeBtn)
  if (upgradeLocalBtn !== undefined) footerRight.append(upgradeLocalBtn)
  footer.append(recheckBtn, footerRight)
  shell.box.append(footer)

  shell.root.addEventListener('click', (event) => {
    if (event.target === shell.root && !busy) cleanup()
  })
  shell.mount()

  renderInfo(initialInfo)
  void runVersionCheck(false)
}
