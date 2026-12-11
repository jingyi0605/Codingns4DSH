import { createElement, type ReactElement } from 'react'
import { startCloudComputerManagementPanel } from '../cloud-computer-management-tab.js'
import { startCloudComputerSessionPreview } from '../cloud-computer-session-preview.js'
import { startCloudComputerSidebarEntry } from '../cloud-computer-sidebar-entry.js'
import { useCodingNsTranslator } from '../locale.js'
import { dshSettingsNoteStyle, dshThemeColor } from '../theme.js'
import type { CodingNsClientFeatureModule, FeaturePanelProps } from './types.js'

/** Client-side Cloud Computer management module (opt-in, disabled by default). */
export const cloudComputerFeature: CodingNsClientFeatureModule = {
  descriptor: {
    name: 'cloudComputer',
    version: '0.1.0',
    enabledByDefault: false,
    dependencies: [],
    runtime: 'client',
    ui: {
      label: 'Cloud Computer Container & Agent Control',
      labelKey: 'feature.cloudComputer.label',
      description: 'Pair isolated Linux cloud computer containers, inspect or take over live desktop streams, and expose desktop/browser/terminal tools to agents.',
      descriptionKey: 'feature.cloudComputer.description',
      order: 65,
      defaultOpen: false,
    },
  },
  settingsPanel: CloudComputerSettingsPanel,
  async start(context) {
    const panel = startCloudComputerManagementPanel({
      rpc: context.services.rpc,
      locale: context.services.locale,
    })
    const sidebarEntry = startCloudComputerSidebarEntry({
      locale: context.services.locale,
    })
    const sessionPreview = startCloudComputerSessionPreview({
      rpc: context.services.rpc,
      locale: context.services.locale,
    })
    context.resources.add(() => {
      sessionPreview.dispose()
      sidebarEntry.dispose()
      panel.dispose()
    })
  },
}

function CloudComputerSettingsPanel({ services, enabled }: FeaturePanelProps): ReactElement {
  const t = useCodingNsTranslator(services.locale)
  return createElement('div', {
    role: 'status',
    'aria-disabled': !enabled,
    style: {
      ...dshSettingsNoteStyle,
      color: dshThemeColor.labelSecondary,
      opacity: enabled ? 1 : 0.65,
    },
  }, enabled ? t('cloudComputer.settingsNoteReady') : t('cloudComputer.settingsNoteDisabled'))
}
