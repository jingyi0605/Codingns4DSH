/**
 * Resolve a workspace directory from DSH `workspaceRegistry`.
 *
 * PeerHost Git runs on the target Host without a terminal session, so it cannot
 * use the terminal-filled `workspaceRoots` cache. Lookup must work from the live
 * registry: DSH 0.4.0+ entities store a `defaultEnvironmentId` resolved through
 * `registry.environments.mainDirectory(id)`, while 0.3.x entities expose `path`
 * and follow views use `workspaceId` / `key` and `cwd`.
 */

const WORKSPACE_ID_KEYS = ['id', 'workspaceId', 'key'] as const
const WORKSPACE_PATH_KEYS = ['path', 'rootPath', 'cwd', 'directory', 'root'] as const

export interface WorkspaceRootContext {
  get(name: string): unknown
}

interface WorkspaceEnvironmentsLike {
  readonly mainDirectory?: (id: string) => unknown
}

interface WorkspaceRegistryLike {
  readonly get?: (id: string) => unknown
  readonly list?: () => unknown
  readonly environments?: WorkspaceEnvironmentsLike
}

export function resolveWorkspaceRoot(ctx: WorkspaceRootContext, workspaceId: string): string | null {
  const id = workspaceId.trim()
  if (id === '') return null
  const registry = readWorkspaceRegistry(ctx)
  if (registry === undefined) return null
  const fromGet = readWorkspaceEntityPath(callRegistryGet(registry, id), registry)
  if (fromGet !== null) return fromGet
  return readWorkspaceEntityPath(findListedWorkspace(registry, id), registry)
}

export function listWorkspaceRoots(ctx: WorkspaceRootContext): readonly string[] {
  const registry = readWorkspaceRegistry(ctx)
  if (registry === undefined || typeof registry.list !== 'function') return []
  try {
    const listed = registry.list()
    if (!Array.isArray(listed)) return []
    const roots: string[] = []
    for (const entry of listed) {
      const path = readWorkspaceEntityPath(entry, registry)
      if (path !== null) roots.push(path)
    }
    return roots
  } catch {
    return []
  }
}

/**
 * Read a workspace entity's main directory across DSH 0.4.0+ (`environments.mainDirectory`)
 * and 0.3.x (`entity.path`) shapes.
 */
export function readWorkspaceEntityPath(value: unknown, registry?: unknown): string | null {
  if (value === null || value === undefined || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const environmentId = record.defaultEnvironmentId
  if (typeof environmentId === 'string' && environmentId.trim() !== '' && registry !== null && typeof registry === 'object') {
    const environments = (registry as WorkspaceRegistryLike).environments
    if (typeof environments?.mainDirectory === 'function') {
      try {
        const candidate = environments.mainDirectory(environmentId.trim())
        if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
      } catch {
        // Fall through to legacy path fields if environment lookup throws.
      }
    }
  }
  return readPath(record)
}

function readWorkspaceRegistry(ctx: WorkspaceRootContext): WorkspaceRegistryLike | undefined {
  try {
    const value = ctx.get('workspaceRegistry')
    if (value === null || typeof value !== 'object') return undefined
    return value as WorkspaceRegistryLike
  } catch {
    return undefined
  }
}

function callRegistryGet(registry: WorkspaceRegistryLike, workspaceId: string): unknown {
  if (typeof registry.get !== 'function') return undefined
  try {
    return registry.get(workspaceId)
  } catch {
    return undefined
  }
}

function findListedWorkspace(registry: WorkspaceRegistryLike, workspaceId: string): unknown {
  if (typeof registry.list !== 'function') return undefined
  try {
    const listed = registry.list()
    if (!Array.isArray(listed)) return undefined
    return listed.find((candidate) => workspaceEntryId(candidate) === workspaceId)
  } catch {
    return undefined
  }
}

function workspaceEntryId(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  for (const key of WORKSPACE_ID_KEYS) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return undefined
}

function readPath(value: unknown): string | null {
  if (value === null || value === undefined || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  for (const key of WORKSPACE_PATH_KEYS) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return null
}
