import { createElement } from 'react'
import type { ReactElement } from 'react'
import type { CodingNsClientFeatureModule, FeaturePanelProps } from './types.js'
import { resolveCodingNsTranslator, useCodingNsTranslator } from '../locale.js'
import { refreshAgentRoles, setAgentRolesFeatureEnabled } from '../roles/store.js'
import { mountRoleApprovalModalHost } from '../roles/role-approval-modal.js'
import { dshSettingsNoteStyle } from '../theme.js'

const fallbackT = resolveCodingNsTranslator()

export const AGENT_ROLES_SETTINGS_SECTION_ID = 'codingns-agent-roles'

/**
 * Custom Agent Roles client feature.
 *
 * Role management is hosted in the dedicated Settings section ("角色管理" / "Role Management")
 * directly below Credentials so it does not consume vertical space in the main sidebar.
 */
export const agentRolesFeature: CodingNsClientFeatureModule = {
  descriptor: {
    name: 'agentRoles',
    version: '0.1.0',
    enabledByDefault: true,
    dependencies: ['cliAdapters'],
    runtime: 'client',
    ui: {
      label: fallbackT('feature.agentRoles.label'),
      description: fallbackT('feature.agentRoles.description'),
      labelKey: 'feature.agentRoles.label',
      descriptionKey: 'feature.agentRoles.description',
      order: 32,
      defaultOpen: false,
    },
  },
  start(context) {
    const { rpc, locale, uiContext } = context.services
    setAgentRolesFeatureEnabled(true)
    void refreshAgentRoles(rpc, { force: true, locale: locale.getSnapshot().active })

    const onEvent = (uiContext as { on?: (name: string, listener: () => void) => unknown } | undefined)?.on
    if (typeof onEvent === 'function') {
      const disposeEvent = onEvent.call(uiContext, 'codingns/roles-changed', () => {
        void refreshAgentRoles(rpc, { force: true, locale: locale.getSnapshot().active })
      })
      if (typeof disposeEvent === 'function') context.resources.add(disposeEvent as () => void)
    }

    const approvalHost = mountRoleApprovalModalHost({ rpc, locale, uiContext })
    context.resources.add(() => approvalHost.dispose())

    context.resources.add(() => setAgentRolesFeatureEnabled(false))
  },
  settingsPanel: AgentRolesSettingsPanel,
}

function AgentRolesSettingsPanel({ services }: FeaturePanelProps): ReactElement {
  const t = useCodingNsTranslator(services.locale)
  return createElement('p', { style: dshSettingsNoteStyle }, t('roles.settingsHint'))
}
