import { createElement, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import type { CodingNsSettings } from '../../shared/contracts/config.js'
import type { FeatureDescriptor } from '../../shared/contracts/feature.js'
import { isFeatureEnabled } from '../../shared/contracts/config.js'
import type { CodingNsSettingsStore } from '../../dsh-capabilities/settings-store.js'
import type { CodingNsClientServices } from '../features/types.js'
import { RolesPage } from './roles-page.js'

export interface AgentRolesSettingsSectionProps {
  readonly settings: CodingNsSettingsStore<CodingNsSettings>
  readonly services: CodingNsClientServices
}

const AGENT_ROLES_DESCRIPTOR: FeatureDescriptor = {
  name: 'agentRoles',
  enabledByDefault: true,
  version: '0.1.0',
  dependencies: ['cliAdapters'],
  runtime: 'client',
}

/** Dedicated Settings section ("角色管理" / "Role Management") placed right below Credentials. */
export function AgentRolesSettingsSection({ settings, services }: AgentRolesSettingsSectionProps): ReactElement {
  const [enabled, setEnabled] = useState(() => isFeatureEnabled(AGENT_ROLES_DESCRIPTOR, settings.getSnapshot().value))

  useEffect(() => {
    const sync = (): void => setEnabled(isFeatureEnabled(AGENT_ROLES_DESCRIPTOR, settings.getSnapshot().value))
    sync()
    return settings.subscribe(sync)
  }, [settings])

  return createElement(RolesPage, {
    rpc: services.rpc,
    locale: services.locale,
    enabled,
  })
}
