/** DSH 宿主能力的稳定标识。业务模块只依赖这些标识，不直接依赖 DSH 版本。 */
export type DshCapabilityId =
  | 'plugin.update.inspect'
  | 'plugin.update.apply'
  | 'plugin.host.activation-status'
  | 'plugin.client.reload-status'
  | 'settings.store'
  | 'llm.text'
  | 'session.title'
  | 'session.external-performance'
  | 'session.external-connectors'
  | 'session.external-schedule'
  | 'session.external-computer-use'
  | 'session.activation'
  | 'workspace.session-control'
  | 'workspace.pending-questions'
  | 'workspace.approval'
  | 'session.external-model-selection'
  | 'session.external-compaction'
  | 'session.external-compaction-pressure'
  | 'session.prompt-assembly'
  | 'session.working-directory'
  | 'connection.rpc'
  | 'web.browser-entry-url'
  | 'connection.peer'
  | 'connection.attachment'
  | 'connection.uplink'
  | 'ui.icon.plus'
  | 'ui.icon.chevron'
  | 'locale.runtime'
  | 'theme.runtime'
  | 'theme.font-scale'
  | 'conversation.tool-call'
  | 'conversation.draft-share'
  | 'conversation.interaction-translation'
  | 'conversation.message-presentation'
  | 'conversation.user-text'
  | 'session.panel-activities'
  | 'sidebar.right'
  | 'sidebar.global-panel'
  | 'ui.context-menu'
  | 'typert.remote'
  | 'typert.context'
  | 'typert.stream'
  | 'session.format-v4'
  | 'subagent.continuable'
  | 'agent-team.native'
  | 'agent-team.external-member'
  | 'agent-team.external-lead'
  | 'client.boot-graph'
  | 'web.index-inject'
  | 'web.index-tap'
  | 'layout.columns'
  | 'sidebar.right.expand'
  | 'peer-host.store'
  | 'peer-host.handshake'
  | 'peer-host.http-proxy'
  | 'peer-host.ws-proxy'
  | 'peer-host.aggregate'
  | 'peer-host.aggregated-transport'
  | 'peer-host.client-preboot-transport'
  | 'peer-host.target-capabilities'
  | 'peer-host.local-plugin-baseline'
  | 'peer-host.relay-route'
  | 'peer-host.native-navigation'
  | 'peer-host.remote-web-context-fallback'
  | 'session.deletion.persistence-location'
  | 'session.deletion.immediate'
  | 'session.deletion.restart-replay'
  | 'session.deletion.workspace-cleanup'
  | 'session.deletion.projection-cleanup'
  | 'session.deletion.spill-cleanup'
  | 'session.deletion.search-reconcile'
  | 'session.deletion.ui-refresh'
  | 'session.cleanup.attachments'

export type DshCapabilityRuntime = 'host' | 'client'
export type DshCapabilityRouteStatus = 'supported' | 'deprecated'
export type DshCapabilityResolutionStatus = 'ready' | 'degraded' | 'unavailable'

export interface DshCapabilityDiagnostic {
  readonly code: string
  readonly capability: DshCapabilityId
  readonly routeId?: string
  readonly dshVersion: string
  readonly message: string
  readonly replacement?: DshCapabilityId
  readonly featureNames?: readonly string[]
}

export interface DshCapabilityRoute<T> {
  readonly id: string
  readonly capability: DshCapabilityId
  readonly supportedDsh: string
  readonly runtime: DshCapabilityRuntime
  readonly priority: number
  readonly detect: (context: unknown) => boolean
  readonly create: (context: unknown) => T
  readonly status: DshCapabilityRouteStatus
  readonly introducedIn: string
  readonly removableAfter?: string
  readonly replacement?: DshCapabilityId
}

export interface DshCapabilityResolution<T = unknown> {
  readonly capability: DshCapabilityId
  readonly routeId?: string
  readonly dshVersion: string
  readonly status: DshCapabilityResolutionStatus
  readonly value?: T
  readonly reason?: string
  readonly replacement?: DshCapabilityId
}

export interface DshCapabilityProfile {
  readonly dshVersion: string
  readonly runtime: DshCapabilityRuntime
  readonly capabilities: ReadonlyMap<DshCapabilityId, DshCapabilityResolution>
  readonly diagnostics: readonly DshCapabilityDiagnostic[]
  readonly frozenAt: number
}

export interface FeatureCapabilityRequirement {
  readonly capability: DshCapabilityId
  readonly required: boolean
  readonly fallback?: 'disable' | 'degrade' | 'error'
}

export function createCapabilityProfile(
  dshVersion: string,
  runtime: DshCapabilityRuntime,
  capabilities: ReadonlyMap<DshCapabilityId, DshCapabilityResolution>,
  diagnostics: readonly DshCapabilityDiagnostic[],
): DshCapabilityProfile {
  return Object.freeze({
    dshVersion,
    runtime,
    capabilities: freezeMap(capabilities),
    diagnostics: Object.freeze([...diagnostics]),
    frozenAt: Date.now(),
  })
}

/** Map 的只读视图，避免 Object.freeze(Map) 仍可通过 set() 修改。 */
function freezeMap<K, V>(source: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
  const map = new Map(source)
  const view = new Proxy(map, {
    get(target, property, receiver) {
      if (property === 'set' || property === 'delete' || property === 'clear') return undefined
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return Object.freeze(view) as unknown as ReadonlyMap<K, V>
}
