/**
 * Shared contracts for spec024: PeerHost N-to-M Cross-Host Agent Invocation.
 *
 * Defines the dual-plane routing model (Agent Plane vs. Workspace Plane),
 * cross-host session bindings, remote workspace tool schemas, and stable error codes.
 */

export const CROSS_HOST_CAPABILITY_ID = 'peer-host.cross-host-agent' as const

export const CROSS_HOST_ERROR_CODES = {
  UNSUPPORTED: 'PEER_HOST_CROSS_HOST_UNSUPPORTED',
  WORKSPACE_NOT_FOUND: 'PEER_HOST_WORKSPACE_NOT_FOUND',
  PATH_OUT_OF_BOUNDS: 'PEER_HOST_PATH_OUT_OF_BOUNDS',
  TOOL_BRIDGE_UNAVAILABLE: 'PEER_HOST_TOOL_BRIDGE_UNAVAILABLE',
  TOOL_TIMEOUT: 'PEER_HOST_TOOL_TIMEOUT',
  TOOL_ABORTED: 'PEER_HOST_TOOL_ABORTED',
  AGENT_HOST_LOCKED: 'PEER_HOST_AGENT_HOST_LOCKED',
  ADAPTER_UNSUPPORTED: 'PEER_HOST_ADAPTER_CROSS_HOST_UNSUPPORTED',
} as const

export type CrossHostErrorCode = typeof CROSS_HOST_ERROR_CODES[keyof typeof CROSS_HOST_ERROR_CODES]

/** External adapters whose protocol cannot inject remote workspace tools (same boundary as spec022). */
export const CROSS_HOST_UNSUPPORTED_ADAPTER_IDS = Object.freeze(['doubao'] as const)

export function supportsCrossHostAdapter(adapterId: string): boolean {
  const normalized = adapterId.trim().toLowerCase()
  if (normalized === '') return false
  return !(CROSS_HOST_UNSUPPORTED_ADAPTER_IDS as readonly string[]).includes(normalized)
}

/** Stable Host identifier: `'local'` represents the Hub Host; any other non-empty string is a PeerHost ID. */
export type CrossHostEndpointId = 'local' | (string & {})

export type CrossHostWorkspacePlatform = 'darwin' | 'linux' | 'win32' | 'unknown'

export type CrossHostRelayMode = 'hub-direct' | 'hub-relay'

/** Hub-owned persistent binding linking an Agent Host session to a Workspace Host workspace. */
export interface CrossHostSessionBinding {
  readonly bindingId: string
  /** Host running the Agent and owning conversation storage. */
  readonly agentHostId: CrossHostEndpointId
  /** Real DSH session ID on Agent Host. */
  readonly agentSessionId: string
  /** Hidden scratch workspace ID on Agent Host (filtered out of sidebar). */
  readonly agentScratchWorkspaceId: string
  /** Isolated empty working directory on Agent Host. */
  readonly agentScratchCwd: string
  /**
   * Unified session ID used by DSH Client UI:
   * - `agentSessionId` when `agentHostId === 'local'`
   * - `createVirtualSessionId(agentHostId, agentSessionId)` otherwise
   */
  readonly uiSessionId: string
  /** Host owning the codebase, files, git, terminal, and debug runtime. */
  readonly workspaceHostId: CrossHostEndpointId
  /** Real workspace ID on Workspace Host. */
  readonly workspaceId: string
  /** Real filesystem path of the workspace on Workspace Host. */
  readonly workspacePath: string
  /** Operating system platform of Workspace Host. */
  readonly workspacePlatform: CrossHostWorkspacePlatform
  /** Hidden archived anchor session ID on Workspace Host for DSH native file/terminal lookups. */
  readonly workspaceAnchorSessionId: string
  /** Mirrored archive state for sidebar projection. */
  readonly archived?: boolean
  /** Optional live summary metadata hydrated from Agent Host A on list queries (not persisted). */
  readonly sessionTitle?: string | null
  readonly sessionUpdatedAt?: number
  readonly sessionRunning?: boolean
  readonly sessionBlank?: boolean
  readonly sessionAdapterId?: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** Internal cross-host helper resources hosted on the current machine that should be hidden in its own UI. */
export interface CrossHostLocalHiddenResources {
  readonly sessionIds: readonly string[]
  readonly workspaceIds: readonly string[]
  readonly workspacePaths: readonly string[]
}

/** Agent-Host-local metadata identifying a local session as cross-host bound. */
export interface CrossHostAgentSessionMeta {
  readonly bindingId: string
  readonly sessionId: string
  readonly scratchWorkspaceId: string
  readonly scratchCwd: string
  readonly workspaceHostId: string
  readonly workspaceHostLabel: string
  readonly workspaceId: string
  readonly workspacePath: string
  readonly workspacePlatform: CrossHostWorkspacePlatform
  readonly relayMode: CrossHostRelayMode
  readonly createdAt: number
}

/** Client-visible summary of a candidate Agent Execution Host. */
export interface CrossHostAgentHostOption {
  readonly hostId: CrossHostEndpointId
  readonly displayName: string
  readonly color?: string | null
  readonly status: string
  readonly supportsCrossHost: boolean
  readonly dshVersion?: string | null
}

/** Remote workspace tools exposed to DSH Native Agent and bridged external CLI Agents. */
export const PEER_WORKSPACE_TOOL_NAMES = {
  INFO: 'peer_workspace_info',
  LIST: 'peer_workspace_list',
  READ: 'peer_workspace_read',
  WRITE: 'peer_workspace_write',
  EDIT: 'peer_workspace_edit',
  SEARCH: 'peer_workspace_search',
  GIT: 'peer_workspace_git',
  EXEC: 'peer_workspace_exec',
} as const

export type PeerWorkspaceToolName = typeof PEER_WORKSPACE_TOOL_NAMES[keyof typeof PEER_WORKSPACE_TOOL_NAMES]

export const ALL_PEER_WORKSPACE_TOOL_NAMES: readonly PeerWorkspaceToolName[] = Object.freeze([
  PEER_WORKSPACE_TOOL_NAMES.INFO,
  PEER_WORKSPACE_TOOL_NAMES.LIST,
  PEER_WORKSPACE_TOOL_NAMES.READ,
  PEER_WORKSPACE_TOOL_NAMES.WRITE,
  PEER_WORKSPACE_TOOL_NAMES.EDIT,
  PEER_WORKSPACE_TOOL_NAMES.SEARCH,
  PEER_WORKSPACE_TOOL_NAMES.GIT,
  PEER_WORKSPACE_TOOL_NAMES.EXEC,
])

const PEER_WORKSPACE_TOOL_SET = new Set<string>(ALL_PEER_WORKSPACE_TOOL_NAMES)

export function isPeerWorkspaceToolName(value: string): value is PeerWorkspaceToolName {
  return PEER_WORKSPACE_TOOL_SET.has(value)
}

export interface PeerWorkspaceToolSchemaDescriptor {
  readonly name: PeerWorkspaceToolName
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export const PEER_WORKSPACE_TOOL_SCHEMAS: readonly PeerWorkspaceToolSchemaDescriptor[] = Object.freeze([
  {
    name: PEER_WORKSPACE_TOOL_NAMES.INFO,
    description: 'Return metadata about the bound remote workspace (root path, OS platform, hostname, and host label).',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: PEER_WORKSPACE_TOOL_NAMES.LIST,
    description: 'List files and directories inside the bound remote workspace. Paths are relative to workspace root (default ".").',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative directory path (defaults to ".").' },
        maxDepth: { type: 'number', description: 'Maximum traversal depth (1-6, default 2).' },
        maxEntries: { type: 'number', description: 'Maximum entries to return (1-500, default 200).' },
        includeHidden: { type: 'boolean', description: 'Include dot-files/directories (default false; .git is always skipped unless explicitly targeted).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: PEER_WORKSPACE_TOOL_NAMES.READ,
    description: 'Read a UTF-8 text file inside the bound remote workspace with optional 1-based line range.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        startLine: { type: 'number', description: 'Optional 1-based inclusive start line.' },
        endLine: { type: 'number', description: 'Optional 1-based inclusive end line.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: PEER_WORKSPACE_TOOL_NAMES.WRITE,
    description: 'Create or overwrite a UTF-8 file inside the bound remote workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        content: { type: 'string', description: 'Complete UTF-8 file content to write.' },
        createParents: { type: 'boolean', description: 'Create missing parent directories (default true).' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: PEER_WORKSPACE_TOOL_NAMES.EDIT,
    description: 'Apply exact snippet replacements to a UTF-8 file inside the bound remote workspace. Atomic: if any edit does not uniquely match (unless replaceAll is true), no changes are written.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        edits: {
          type: 'array',
          description: 'Ordered list of exact text replacements.',
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string', description: 'Exact text to find.' },
              newText: { type: 'string', description: 'Replacement text.' },
              replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
            },
            required: ['oldText', 'newText'],
            additionalProperties: false,
          },
        },
      },
      required: ['path', 'edits'],
      additionalProperties: false,
    },
  },
  {
    name: PEER_WORKSPACE_TOOL_NAMES.SEARCH,
    description: 'Search text or regex matches across files inside the bound remote workspace.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search text or regular expression pattern.' },
        path: { type: 'string', description: 'Optional workspace-relative subdirectory or file to scope search.' },
        isRegex: { type: 'boolean', description: 'Treat query as regular expression (default false).' },
        caseSensitive: { type: 'boolean', description: 'Case-sensitive matching (default false).' },
        glob: { type: 'string', description: 'Optional file name glob filter (e.g. "*.ts").' },
        maxResults: { type: 'number', description: 'Maximum matches to return (1-300, default 100).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: PEER_WORKSPACE_TOOL_NAMES.GIT,
    description: 'Run read-only Git inspection commands (status, diff, log, branch) inside the bound remote workspace.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log', 'branch'] },
        path: { type: 'string', description: 'Optional workspace-relative path filter.' },
        staged: { type: 'boolean', description: 'For diff: inspect staged changes (--cached).' },
        limit: { type: 'number', description: 'For log: maximum commits (1-100, default 20).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: PEER_WORKSPACE_TOOL_NAMES.EXEC,
    description: 'Execute a non-interactive shell command inside the bound remote workspace on the Workspace Host.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute on the Workspace Host.' },
        subPath: { type: 'string', description: 'Optional workspace-relative working subdirectory.' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (1000-300000, default 60000).' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
])

export interface PeerWorkspaceToolResult {
  readonly ok: boolean
  readonly data?: Record<string, unknown>
  readonly errorCode?: string
  readonly message?: string
}

/** Queued tool call pulled by the Hub Host from a remote Agent Host via Reverse Tool Relay. */
export interface PeerWorkspaceToolRelayCall {
  readonly callId: string
  readonly bindingId: string
  readonly toolName: PeerWorkspaceToolName
  readonly args: Record<string, unknown>
  readonly timeoutMs?: number
}

/**
 * Dual-plane classification for every DSH native Remote method and CodingNS plugin RPC.
 *
 * - `'workspace'`: Must route to Workspace Host W (rewriting session ID -> workspaceAnchorSessionId).
 * - `'agent'`: Must route to Agent Host A (retaining agentSessionId).
 * - `'shared'`: Host/workspace lifecycle methods handled by Hub/projection orchestration.
 */
export type PeerHostRoutingPlane = 'agent' | 'workspace' | 'shared'

export const WORKSPACE_PLANE_NATIVE_METHODS = Object.freeze([
  'desktopFiles/applications',
  'desktopFiles/canOpen',
  'desktopFiles/open',
  'fileReferences/list',
  'officeToPdf/generation',
  'officeToPdf/render',
  'session/canOpenWorkspacePath',
  'session/openWorkspacePath',
  'session/workspacePathApplications',
  'workspaceFiles/changes',
  'workspaceFiles/list',
  'workspaceFiles/read',
  'workspaceFiles/readBytes',
  'workspaceFiles/search',
  'workspaceFiles/stat',
  'terminal/close',
  'terminal/create',
  'terminal/environment',
  'terminal/follow',
  'terminal/list',
  'terminal/rename',
  'terminal/resize',
  'terminal/retain',
  'terminal/shells',
  'terminal/write',
  'codingnsTerminal/close',
  'codingnsTerminal/create',
  'codingnsTerminal/environment',
  'codingnsTerminal/follow',
  'codingnsTerminal/list',
  'codingnsTerminal/rename',
  'codingnsTerminal/resize',
  'codingnsTerminal/retain',
  'codingnsTerminal/shells',
  'codingnsTerminal/write',
] as const)

export const AGENT_PLANE_NATIVE_METHODS = Object.freeze([
  '$events',
  '$events/result',
  'userQuestions/answer',
  'userQuestions/attachWait',
  'userQuestions/watchTimeout',
  'userQuestions/holdTimeout',
  'models/catalog',
  'models/initializeDefaultModel',
  'permissionPresets/catalog',
  'permissionPresets/set',
  'agentPresets/composed',
  'agentPresets/list',
  'agentPresets/read',
  'agentPresets/select',
  'session/attachment',
  'session/cancel',
  'session/control',
  'session/create',
  'session/events',
  'session/follow',
  'session/fork',
  'session/initializeDefaultModel',
  'session/list',
  'session/modelCatalog',
  'session/observeEvent',
  'session/observeProjections',
  'session/observeState',
  'session/page',
  'session/projections',
  'session/prompt',
  'session/rename',
  'session/resumeQueue',
  'session/search',
  'session/searchStream',
  'session/selectModel',
  'session/state',
  'session/updateQueue',
  'session/wait',
  'sessionReferenceResolver/candidates',
  'messageFeedback/list',
  'messageFeedback/put',
  'messageFeedback/delete',
  'sessionFeedback/record',
  'subagents/prompt',
  'subagents/interruptByParent',
  'subagents/interruptByUser',
  'subagents/selectModelByUser',
  'goals/clear',
  'goals/complete',
  'goals/create',
  'goals/edit',
  'goals/get',
  'goals/pause',
  'goals/resume',
  'actionCards/act',
  'toolResults/watch',
  'job/follow',
  'job/kill',
  'job/list',
  'commands/list',
  'commands/execute',
  'fileUploads/upload',
  'skills/list',
] as const)

export const SHARED_PLANE_NATIVE_METHODS = Object.freeze([
  'workspace/archiveAllSessions',
  'workspace/archiveSession',
  'workspace/checkResources',
  'workspace/create',
  'workspace/delete',
  'workspace/follow',
  'workspace/initializeDefault',
  'workspace/insertBefore',
  'workspace/insertSessionBefore',
  'workspace/pinSession',
  'workspace/rename',
  'workspace/unarchiveSession',
  'workspace/unpinSession',
  'workspace/updateEnvironment',
] as const)

const WORKSPACE_PLANE_SET = new Set<string>(WORKSPACE_PLANE_NATIVE_METHODS)
const AGENT_PLANE_SET = new Set<string>(AGENT_PLANE_NATIVE_METHODS)
const SHARED_PLANE_SET = new Set<string>(SHARED_PLANE_NATIVE_METHODS)

/**
 * Classify a DSH native Remote method or CodingNS plugin endpoint into its routing plane.
 * Returns `null` if the method is unknown/unclassified.
 */
export function classifyPeerHostPlane(channel: '/api' | '/codingns', method: string): PeerHostRoutingPlane | null {
  const normalized = channel === '/api' && method.startsWith('codingns/')
    ? method.slice('codingns/'.length)
    : method
  const isPlugin = channel === '/codingns' || (channel === '/api' && method.startsWith('codingns/'))
  if (isPlugin) {
    if (
      normalized.startsWith('fileManagement/')
      || normalized.startsWith('git/')
      || normalized.startsWith('debug/')
      || normalized === 'terminal/status'
    ) {
      return 'workspace'
    }
    if (normalized.startsWith('cli/')) {
      return 'agent'
    }
    return null
  }
  if (WORKSPACE_PLANE_SET.has(method)) return 'workspace'
  if (AGENT_PLANE_SET.has(method)) return 'agent'
  if (SHARED_PLANE_SET.has(method)) return 'shared'
  return null
}

/**
 * Local filesystem/shell tool names in DSH Native Agent that must be filtered out
 * during cross-host sessions so the Agent cannot accidentally mutate the Agent Host.
 */
export const DSH_LOCAL_WORKSPACE_TOOL_NAMES = Object.freeze([
  'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'LS', 'Bash', 'Shell',
  'read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep', 'search_files',
  'bash', 'shell', 'run_command', 'execute_command', 'working_directory', 'apply_patch',
] as const)

/** Claude Code built-in local workspace tools blocked when running a cross-host session. */
export const CLAUDE_LOCAL_WORKSPACE_DISALLOWED_TOOLS = Object.freeze([
  'Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'NotebookEdit',
] as const)

/** Canonical system prompt section injected on Agent Host for cross-host sessions. */
export function buildCrossHostSystemPrompt(meta: Pick<CrossHostAgentSessionMeta, 'workspaceHostLabel' | 'workspacePath' | 'workspacePlatform'>): string {
  return [
    'CROSS-HOST REMOTE WORKSPACE SESSION:',
    `You are operating on a remote workspace hosted on "${meta.workspaceHostLabel}" (OS platform: ${meta.workspacePlatform}, workspace root: ${meta.workspacePath}).`,
    'Your current local working directory is ONLY an empty scratch placeholder on the Agent Host and does NOT contain the user project.',
    'You MUST use the `peer_workspace_*` tools (`peer_workspace_info`, `peer_workspace_list`, `peer_workspace_read`, `peer_workspace_write`, `peer_workspace_edit`, `peer_workspace_search`, `peer_workspace_git`, `peer_workspace_exec`) for ALL file inspection, editing, searching, git queries, and shell commands.',
    'NEVER inspect, modify, or run project commands against local filesystem paths on the Agent Host. Always pass workspace-relative paths to `peer_workspace_*` tools.',
  ].join(' ')
}
