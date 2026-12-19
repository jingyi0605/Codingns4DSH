import type {
  SessionCleanupExternalSupport,
  SessionTrashExternalManifest,
} from '../../../shared/contracts/session-cleanup.js'

export interface ExternalCleanupEnv {
  readonly homeDir?: string
  readonly claudeConfigDir?: string
  readonly codexHome?: string
  readonly grokHome?: string
  readonly geminiHome?: string
  readonly piSessionRoots?: readonly string[]
  readonly minimaxHome?: string
  readonly commandCodeHome?: string
  readonly antigravityHome?: string
  readonly cursorChatsRoot?: string
  readonly activeWindowMs?: number
  readonly runOpenCodeDelete?: (providerSessionId: string, signal?: AbortSignal) => Promise<void>
}

export interface ExternalSessionTarget {
  readonly adapterId: string
  readonly providerSessionId: string
  readonly rawStoreRef?: string
  readonly cwd?: string
}

export interface ExternalSessionInspectResult {
  readonly support: SessionCleanupExternalSupport
  readonly action: 'move-to-trash' | 'cli-on-purge' | 'dsh-only' | 'missing' | 'none'
  readonly bytes: number
  readonly active: boolean
  readonly activeReasons: readonly string[]
  readonly paths: readonly string[]
  readonly reason?: string
}

export interface ExternalMoveToTrashInput {
  readonly target: ExternalSessionTarget
  /** Dedicated directory `<trashEntryDir>/external` for moved files. */
  readonly externalTrashDir: string
  /** Parent `<trashEntryDir>` for sidecar index backups (e.g. `grok_search.json`). */
  readonly trashEntryDir: string
  readonly now: number
  readonly env: ExternalCleanupEnv
  readonly signal?: AbortSignal
}

export interface ExternalRestoreInput {
  readonly manifest: SessionTrashExternalManifest
  readonly externalTrashDir: string
  readonly trashEntryDir: string
  readonly env: ExternalCleanupEnv
  readonly signal?: AbortSignal
}

export interface ExternalPurgeInput {
  readonly manifest: SessionTrashExternalManifest
  readonly env: ExternalCleanupEnv
  readonly signal?: AbortSignal
}

export interface ExternalSessionCleanupHandler {
  readonly adapterIds: readonly string[]
  readonly support: SessionCleanupExternalSupport
  readonly unsupportedReason?: string
  inspect(
    target: ExternalSessionTarget,
    options: { readonly now: number; readonly env: ExternalCleanupEnv; readonly signal?: AbortSignal },
  ): Promise<ExternalSessionInspectResult>
  moveToTrash(input: ExternalMoveToTrashInput): Promise<SessionTrashExternalManifest>
  restoreFromTrash(input: ExternalRestoreInput): Promise<void>
  purgePermanent?(input: ExternalPurgeInput): Promise<{ readonly deleted: boolean; readonly warning?: string }>
}
