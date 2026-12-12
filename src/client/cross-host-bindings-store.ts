import type {
  CrossHostAgentHostOption,
  CrossHostSessionBinding,
} from '../shared/contracts/cross-host-agent.js'
import {
  createVirtualSessionId,
  createVirtualWorkspaceId,
} from '../shared/contracts/peer-host.js'

let bindingsSnapshot: readonly CrossHostSessionBinding[] = []
let bindingsByUiSessionId = new Map<string, CrossHostSessionBinding>()
let hiddenScratchWorkspaceIds = new Set<string>()
let hiddenAnchorSessionIds = new Set<string>()
const bindingListeners = new Set<() => void>()

let agentHostsSnapshot: readonly CrossHostAgentHostOption[] = []
const agentHostListeners = new Set<() => void>()

function rebuildIndexes(next: readonly CrossHostSessionBinding[]): void {
  bindingsSnapshot = next
  const nextByUi = new Map<string, CrossHostSessionBinding>()
  const nextScratch = new Set<string>()
  const nextAnchors = new Set<string>()
  for (const binding of next) {
    nextByUi.set(binding.uiSessionId, binding)
    if (binding.agentScratchWorkspaceId !== '') {
      nextScratch.add(
        binding.agentHostId === 'local'
          ? binding.agentScratchWorkspaceId
          : createVirtualWorkspaceId(binding.agentHostId, binding.agentScratchWorkspaceId),
      )
      nextScratch.add(binding.agentScratchWorkspaceId)
    }
    if (binding.workspaceAnchorSessionId !== '') {
      nextAnchors.add(
        binding.workspaceHostId === 'local'
          ? binding.workspaceAnchorSessionId
          : createVirtualSessionId(binding.workspaceHostId, binding.workspaceAnchorSessionId),
      )
      nextAnchors.add(binding.workspaceAnchorSessionId)
    }
  }
  bindingsByUiSessionId = nextByUi
  hiddenScratchWorkspaceIds = nextScratch
  hiddenAnchorSessionIds = nextAnchors
}

function sameBindingList(left: readonly CrossHostSessionBinding[], right: readonly CrossHostSessionBinding[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (
      a.bindingId !== b.bindingId
      || a.uiSessionId !== b.uiSessionId
      || a.workspaceHostId !== b.workspaceHostId
      || a.workspaceId !== b.workspaceId
      || a.workspaceAnchorSessionId !== b.workspaceAnchorSessionId
      || a.agentHostId !== b.agentHostId
      || a.agentSessionId !== b.agentSessionId
      || a.archived !== b.archived
      || a.updatedAt !== b.updatedAt
    ) {
      return false
    }
  }
  return true
}

function sameAgentHosts(left: readonly CrossHostAgentHostOption[], right: readonly CrossHostAgentHostOption[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (
      a.hostId !== b.hostId
      || a.displayName !== b.displayName
      || a.color !== b.color
      || a.status !== b.status
      || a.supportsCrossHost !== b.supportsCrossHost
      || a.dshVersion !== b.dshVersion
    ) {
      return false
    }
  }
  return true
}

function notifyBindings(): void {
  for (const listener of [...bindingListeners]) {
    try { listener() } catch { /* listener error must not break store updates */ }
  }
}

export function setCrossHostBindings(next: readonly CrossHostSessionBinding[]): boolean {
  if (sameBindingList(bindingsSnapshot, next)) return false
  rebuildIndexes([...next])
  notifyBindings()
  return true
}

export function upsertCrossHostBinding(binding: CrossHostSessionBinding): void {
  const next = bindingsSnapshot.filter((item) => item.bindingId !== binding.bindingId && item.uiSessionId !== binding.uiSessionId)
  next.push(binding)
  rebuildIndexes(next)
  notifyBindings()
}

export function removeCrossHostBindingByUiSessionId(uiSessionId: string): boolean {
  if (!bindingsByUiSessionId.has(uiSessionId)) return false
  rebuildIndexes(bindingsSnapshot.filter((item) => item.uiSessionId !== uiSessionId))
  notifyBindings()
  return true
}

export function getCrossHostBindings(): readonly CrossHostSessionBinding[] {
  return bindingsSnapshot
}

export function getCrossHostBinding(uiSessionId: string): CrossHostSessionBinding | undefined {
  return bindingsByUiSessionId.get(uiSessionId)
}

export function isHiddenCrossHostScratchWorkspace(workspaceId: string): boolean {
  return hiddenScratchWorkspaceIds.has(workspaceId)
}

export function isHiddenWorkspaceAnchorSession(sessionId: string): boolean {
  return hiddenAnchorSessionIds.has(sessionId)
}

export function subscribeCrossHostBindings(listener: () => void): () => void {
  bindingListeners.add(listener)
  return () => {
    bindingListeners.delete(listener)
  }
}

export function setCrossHostAgentHosts(next: readonly CrossHostAgentHostOption[]): boolean {
  if (sameAgentHosts(agentHostsSnapshot, next)) return false
  agentHostsSnapshot = [...next]
  for (const listener of [...agentHostListeners]) {
    try { listener() } catch { /* ignore */ }
  }
  return true
}

export function getCrossHostAgentHosts(): readonly CrossHostAgentHostOption[] {
  return agentHostsSnapshot
}

export function subscribeCrossHostAgentHosts(listener: () => void): () => void {
  agentHostListeners.add(listener)
  return () => {
    agentHostListeners.delete(listener)
  }
}

/** Reset global client cross-host caches (for tests and feature deactivation). */
export function resetCrossHostClientStores(): void {
  rebuildIndexes([])
  agentHostsSnapshot = []
  notifyBindings()
  for (const listener of [...agentHostListeners]) {
    try { listener() } catch { /* ignore */ }
  }
}

/** Find the first CrossHostSessionBinding referenced by any session ID field in a request payload. */
export function findCrossHostBindingInPayload(
  value: unknown,
  lookup: (uiSessionId: string) => CrossHostSessionBinding | undefined = getCrossHostBinding,
  depth = 0,
): CrossHostSessionBinding | undefined {
  if (depth > 6 || value === null || value === undefined) return undefined
  if (typeof value === 'string') return lookup(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findCrossHostBindingInPayload(item, lookup, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof value !== 'object') return undefined
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (typeof child === 'string') {
      if (isSessionIdentityKey(key)) {
        const found = lookup(child)
        if (found !== undefined) return found
      }
      continue
    }
    if (key === 'args' || key === 'request' || key === 'payload' || isSessionIdentityKey(key)) {
      const found = findCrossHostBindingInPayload(child, lookup, depth + 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/**
 * Rewrite a Workspace-Plane request payload from `binding.uiSessionId` to the target
 * Workspace Host's anchor session ID (and workspace ID) so DSH native lookups succeed on W.
 */
export function rewriteCrossHostWorkspacePayload(
  value: unknown,
  binding: CrossHostSessionBinding,
): unknown {
  const targetSessionId = binding.workspaceHostId === 'local'
    ? binding.workspaceAnchorSessionId
    : createVirtualSessionId(binding.workspaceHostId, binding.workspaceAnchorSessionId)
  const targetWorkspaceId = binding.workspaceHostId === 'local'
    ? binding.workspaceId
    : createVirtualWorkspaceId(binding.workspaceHostId, binding.workspaceId)
  return mapObjectStrings(value, (key, current) => {
    if (current === binding.uiSessionId && isSessionIdentityKey(key)) {
      return targetSessionId
    }
    if (key === 'workspaceId' && (current === binding.agentScratchWorkspaceId || current === binding.workspaceId || current === targetWorkspaceId)) {
      return targetWorkspaceId
    }
    return current
  })
}

/**
 * Restore a Workspace-Plane response payload from Workspace Host W's anchor session ID
 * back to `binding.uiSessionId` so DSH Client stores associate terminals/files with the active session.
 */
export function restoreCrossHostWorkspaceResponse(
  value: unknown,
  binding: CrossHostSessionBinding,
): unknown {
  const remoteAnchorVirtual = binding.workspaceHostId === 'local'
    ? binding.workspaceAnchorSessionId
    : createVirtualSessionId(binding.workspaceHostId, binding.workspaceAnchorSessionId)
  return mapObjectStrings(value, (key, current) => {
    if ((current === binding.workspaceAnchorSessionId || current === remoteAnchorVirtual) && isSessionIdentityKey(key)) {
      return binding.uiSessionId
    }
    return current
  })
}

function isSessionIdentityKey(key: string): boolean {
  return key === 'sessionId'
    || key === 'dshSessionId'
    || key === 'agentId'
    || key === 'workspaceFileScopeId'
    || key === 'sessionIds'
    || key === 'parentSessionId'
}

function mapObjectStrings(
  value: unknown,
  mapper: (key: string, current: string) => string,
  key = '',
): unknown {
  if (value instanceof Uint8Array) return value
  if (typeof value === 'string') return mapper(key, value)
  if (Array.isArray(value)) return value.map((item) => mapObjectStrings(item, mapper, key))
  if (typeof value !== 'object' || value === null) return value
  let changed = false
  const entries = Object.entries(value as Record<string, unknown>)
  const out: Record<string, unknown> = {}
  for (const [childKey, childValue] of entries) {
    const next = mapObjectStrings(childValue, mapper, childKey)
    if (next !== childValue) changed = true
    out[childKey] = next
  }
  return changed ? out : value
}
