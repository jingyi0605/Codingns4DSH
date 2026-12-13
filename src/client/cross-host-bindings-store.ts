import type {
  CrossHostAgentHostOption,
  CrossHostLocalHiddenResources,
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
let localHiddenSessionIds = new Set<string>()
let localHiddenWorkspaceIds = new Set<string>()
let localHiddenWorkspacePaths = new Set<string>()
let localHiddenVersion = 0
let blankCrossHostSessionIds = new Set<string>()
let bindingsMutationVersion = 0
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
      || a.sessionTitle !== b.sessionTitle
      || a.sessionUpdatedAt !== b.sessionUpdatedAt
      || a.sessionRunning !== b.sessionRunning
      || a.sessionBlank !== b.sessionBlank
      || a.sessionAdapterId !== b.sessionAdapterId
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
  const nextIds = new Set(next.map((item) => item.uiSessionId))
  for (const id of [...blankCrossHostSessionIds]) {
    if (!nextIds.has(id)) blankCrossHostSessionIds.delete(id)
  }
  rebuildIndexes([...next])
  notifyBindings()
  return true
}

export function upsertCrossHostBinding(
  binding: CrossHostSessionBinding,
  options?: { readonly blank?: boolean },
): void {
  const next = bindingsSnapshot.filter((item) => item.bindingId !== binding.bindingId && item.uiSessionId !== binding.uiSessionId)
  next.push(binding)
  if (options?.blank === true) blankCrossHostSessionIds.add(binding.uiSessionId)
  else if (options?.blank === false) blankCrossHostSessionIds.delete(binding.uiSessionId)
  bindingsMutationVersion += 1
  rebuildIndexes(next)
  notifyBindings()
}

export function removeCrossHostBindingByUiSessionId(uiSessionId: string): boolean {
  if (!bindingsByUiSessionId.has(uiSessionId)) return false
  blankCrossHostSessionIds.delete(uiSessionId)
  bindingsMutationVersion += 1
  rebuildIndexes(bindingsSnapshot.filter((item) => item.uiSessionId !== uiSessionId))
  notifyBindings()
  return true
}

/** Monotonic version incremented on local upsert/remove so stale poll responses cannot overwrite fresh mutations. */
export function getCrossHostBindingsMutationVersion(): number {
  return bindingsMutationVersion
}

/** Whether a cross-host session was freshly created in this client and has not yet sent a prompt. */
export function isCrossHostBlankSession(uiSessionId: string): boolean {
  return blankCrossHostSessionIds.has(uiSessionId)
}

/** Clear the provisional blank state once the user sends a prompt on this cross-host session. */
export function markCrossHostSessionEngaged(uiSessionId: string): void {
  blankCrossHostSessionIds.delete(uiSessionId)
}

export function getCrossHostBindings(): readonly CrossHostSessionBinding[] {
  return bindingsSnapshot
}

export function getCrossHostBinding(uiSessionId: string): CrossHostSessionBinding | undefined {
  return bindingsByUiSessionId.get(uiSessionId)
}

export function isHiddenCrossHostScratchWorkspace(workspaceId: string, workspacePath?: string): boolean {
  if (hiddenScratchWorkspaceIds.has(workspaceId) || localHiddenWorkspaceIds.has(workspaceId)) return true
  if (typeof workspacePath === 'string' && workspacePath.trim() !== '') {
    if (/[\\/]cross-host-cwd[\\/]/iu.test(workspacePath)) return true
    return localHiddenWorkspacePaths.has(normalizeComparablePath(workspacePath))
  }
  return false
}

export function isHiddenWorkspaceAnchorSession(sessionId: string): boolean {
  return hiddenAnchorSessionIds.has(sessionId)
}

export function isHiddenCrossHostLocalSession(sessionId: string): boolean {
  return hiddenAnchorSessionIds.has(sessionId) || localHiddenSessionIds.has(sessionId)
}

export function hasHiddenCrossHostLocalResources(): boolean {
  return localHiddenSessionIds.size > 0 || localHiddenWorkspaceIds.size > 0 || localHiddenWorkspacePaths.size > 0
}

export function getCrossHostLocalHiddenVersion(): number {
  return localHiddenVersion
}

export function setCrossHostLocalHiddenResources(next: CrossHostLocalHiddenResources): boolean {
  const nextSessions = new Set(next.sessionIds.map((id) => id.trim()).filter((id) => id !== ''))
  const nextWorkspaceIds = new Set(next.workspaceIds.map((id) => id.trim()).filter((id) => id !== ''))
  const nextWorkspacePaths = new Set(
    next.workspacePaths.map((item) => item.trim()).filter((item) => item !== '').map(normalizeComparablePath),
  )
  if (
    sameStringSet(localHiddenSessionIds, nextSessions)
    && sameStringSet(localHiddenWorkspaceIds, nextWorkspaceIds)
    && sameStringSet(localHiddenWorkspacePaths, nextWorkspacePaths)
  ) {
    return false
  }
  localHiddenSessionIds = nextSessions
  localHiddenWorkspaceIds = nextWorkspaceIds
  localHiddenWorkspacePaths = nextWorkspacePaths
  localHiddenVersion += 1
  notifyBindings()
  return true
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const item of left) {
    if (!right.has(item)) return false
  }
  return true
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

const CROSS_HOST_ACTIVE_SESSION_STORAGE_KEY = 'codingns4dsh:cross-host:active-session'

/** Remember the active cross-host session ID in sessionStorage so page reload can restore it after bindings hydrate. */
export function rememberActiveCrossHostSession(uiSessionId: string): void {
  const trimmed = uiSessionId.trim()
  if (trimmed === '') return
  try {
    globalThis.sessionStorage?.setItem(CROSS_HOST_ACTIVE_SESSION_STORAGE_KEY, trimmed)
  } catch { /* ignore storage restrictions */ }
}

/** Read the remembered active cross-host session ID from sessionStorage, if any. */
export function readRememberedActiveCrossHostSession(): string | undefined {
  try {
    const raw = globalThis.sessionStorage?.getItem(CROSS_HOST_ACTIVE_SESSION_STORAGE_KEY)?.trim()
    return raw !== undefined && raw !== '' ? raw : undefined
  } catch {
    return undefined
  }
}

/** Clear the remembered active cross-host session ID once the user navigates away or the binding is removed. */
export function clearRememberedActiveCrossHostSession(): void {
  try {
    globalThis.sessionStorage?.removeItem(CROSS_HOST_ACTIVE_SESSION_STORAGE_KEY)
  } catch { /* ignore storage restrictions */ }
}

/** Reset global client cross-host caches (for tests and feature deactivation). */
export function resetCrossHostClientStores(): void {
  blankCrossHostSessionIds = new Set<string>()
  localHiddenSessionIds = new Set<string>()
  localHiddenWorkspaceIds = new Set<string>()
  localHiddenWorkspacePaths = new Set<string>()
  localHiddenVersion = 0
  bindingsMutationVersion = 0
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
    if (key === 'args' || key === 'request' || key === 'payload' || key === 'address' || key === 'target' || isSessionIdentityKey(key)) {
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
  const normalizedScratch = binding.agentScratchCwd.trim() === ''
    ? ''
    : normalizeComparablePath(binding.agentScratchCwd)
  return mapObjectStrings(value, (key, current) => {
    if (current === binding.uiSessionId && isSessionIdentityKey(key)) {
      return targetSessionId
    }
    if (key === 'workspaceId' && (current === binding.agentScratchWorkspaceId || current === binding.workspaceId || current === targetWorkspaceId)) {
      return targetWorkspaceId
    }
    if (normalizedScratch !== '' && (key === 'path' || key === 'cwd') && normalizeComparablePath(current) === normalizedScratch) {
      return binding.workspacePath
    }
    return current
  })
}

/**
 * Rewrite Agent-Plane session directory metadata (`header.cwd`, `workingDirectory` projections)
 * from the Agent Host's internal scratch cwd to the bound workspace's real path so DSH's
 * Files sidebar, Environment card, and relative path resolvers target the real workspace.
 */
export function rewriteCrossHostAgentSessionDirectory(
  value: unknown,
  binding: CrossHostSessionBinding,
): unknown {
  const scratch = binding.agentScratchCwd.trim()
  const target = binding.workspacePath.trim()
  if (target === '') return value
  const normalizedScratch = scratch === '' ? '' : normalizeComparablePath(scratch)
  if (normalizedScratch !== '' && normalizedScratch === normalizeComparablePath(target)) {
    return value
  }
  const scratchSuffix = binding.bindingId.trim() === '' ? '' : `/cross-host-cwd/${binding.bindingId.trim().toLowerCase()}`
  if (normalizedScratch === '' && scratchSuffix === '') return value
  return rewriteSessionDirectoryNode(value, normalizedScratch, scratchSuffix, target, '')
}

function matchesCrossHostScratchPath(candidate: string, normalizedScratch: string, scratchSuffix: string): boolean {
  const normalized = normalizeComparablePath(candidate)
  if (normalizedScratch !== '' && normalized === normalizedScratch) return true
  if (scratchSuffix !== '' && normalized.toLowerCase().endsWith(scratchSuffix)) return true
  return false
}

function rewriteSessionDirectoryNode(
  value: unknown,
  normalizedScratch: string,
  scratchSuffix: string,
  target: string,
  key: string,
): unknown {
  if (value instanceof Uint8Array) return value
  if (typeof value === 'string') {
    if ((key === 'cwd' || key === 'workingDirectory') && matchesCrossHostScratchPath(value, normalizedScratch, scratchSuffix)) {
      return target
    }
    return value
  }
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const next = rewriteSessionDirectoryNode(item, normalizedScratch, scratchSuffix, target, key)
      if (next !== item) changed = true
      return next
    })
    return changed ? out : value
  }
  if (typeof value !== 'object' || value === null) return value
  const record = value as Record<string, unknown>
  const isWorkingDirPatch = record.key === 'workingDirectory'
    && typeof record.value === 'string'
    && matchesCrossHostScratchPath(record.value, normalizedScratch, scratchSuffix)
  let changed = isWorkingDirPatch
  const out: Record<string, unknown> = {}
  for (const [childKey, childValue] of Object.entries(record)) {
    if (isWorkingDirPatch && childKey === 'value') {
      out[childKey] = target
      continue
    }
    const next = rewriteSessionDirectoryNode(childValue, normalizedScratch, scratchSuffix, target, childKey)
    if (next !== childValue) changed = true
    out[childKey] = next
  }
  return changed ? out : value
}

function normalizeComparablePath(value: string): string {
  const unified = value.trim().replace(/\\/gu, '/').replace(/\/+$/u, '')
  return /^[a-z]:\//iu.test(unified) ? unified.toLowerCase() : unified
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
