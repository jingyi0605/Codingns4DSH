import { useEffect, useSyncExternalStore } from 'react'
import type { AgentRole, RoleFileDiagnostic } from '../../shared/contracts/agent-role.js'
import type { CodingNsRpcClient } from '../features/types.js'
import { listRolesRpc } from './api.js'

export interface ClientRolesState {
  readonly roles: readonly AgentRole[]
  readonly diagnostics: readonly RoleFileDiagnostic[]
  readonly directory: string
  readonly revision: number
  readonly loaded: boolean
  readonly error: string | null
}

const INITIAL_STATE: ClientRolesState = {
  roles: [],
  diagnostics: [],
  directory: '',
  revision: 0,
  loaded: false,
  error: null,
}

let state: ClientRolesState = INITIAL_STATE
let inFlight: Promise<ClientRolesState> | null = null
let generation = 0
let featureEnabled = true
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

export function getAgentRolesState(): ClientRolesState {
  return state
}

export function getCachedRole(slug: string): AgentRole | undefined {
  return state.roles.find((role) => role.slug === slug)
}

export function subscribeAgentRoles(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function isAgentRolesFeatureEnabled(): boolean {
  return featureEnabled
}

export function setAgentRolesFeatureEnabled(enabled: boolean): void {
  if (featureEnabled === enabled) return
  featureEnabled = enabled
  generation += 1
  state = INITIAL_STATE
  inFlight = null
  emit()
}

export function clearAgentRolesCache(): void {
  generation += 1
  state = INITIAL_STATE
  inFlight = null
  emit()
}

export async function refreshAgentRoles(
  rpc: CodingNsRpcClient,
  options: { readonly force?: boolean; readonly locale?: string; readonly signal?: AbortSignal } = {},
): Promise<ClientRolesState> {
  if (!featureEnabled) return state
  if (!options.force && inFlight !== null) return inFlight
  const requestGeneration = generation
  const task = listRolesRpc(rpc, options.locale, options.signal)
    .then((result): ClientRolesState => {
      if (requestGeneration !== generation || !featureEnabled) return state
      state = {
        roles: result.roles,
        diagnostics: result.diagnostics,
        directory: result.directory,
        revision: result.revision,
        loaded: true,
        error: null,
      }
      emit()
      return state
    })
    .catch((error: unknown): ClientRolesState => {
      if (options.signal?.aborted || requestGeneration !== generation || !featureEnabled) return state
      const message = error instanceof Error ? error.message : String(error)
      state = { ...state, loaded: true, error: message }
      emit()
      return state
    })
    .finally(() => {
      if (inFlight === task) inFlight = null
    })
  inFlight = task
  return task
}

export function useAgentRoles(rpc: CodingNsRpcClient, locale?: string, enabled = true): ClientRolesState {
  const snapshot = useSyncExternalStore(subscribeAgentRoles, getAgentRolesState, getAgentRolesState)
  useEffect(() => {
    if (!enabled || !featureEnabled) return
    if (!snapshot.loaded) {
      void refreshAgentRoles(rpc, locale === undefined ? {} : { locale })
    }
  }, [rpc, locale, enabled, snapshot.loaded])
  return snapshot
}
