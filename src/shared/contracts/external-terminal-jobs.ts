/**
 * Wire contracts for external Agent terminal/shell processes shown in DSH's
 * Session panel ("Background jobs" activity section). Host filesystem paths
 * (such as Claude Code's task output_file) stay strictly inside the Host.
 */

export type ExternalTerminalJobStatus = 'running' | 'stopping' | 'detached' | 'completed' | 'killed' | 'failed'

export interface ExternalTerminalJobView {
  readonly id: string
  readonly sessionId: string
  readonly adapterId: string
  /** Normalized job kind such as `bash`, `pwsh`, or `monitor`. */
  readonly kind: string
  /** Primary one-line display text (typically the shell command). */
  readonly label: string
  /** Optional concise description shown in hover details when distinct from `label`. */
  readonly description?: string
  readonly status: ExternalTerminalJobStatus
  readonly progress?: string
  readonly detail?: string
  readonly exitCode?: number
  readonly startedAt: number
  readonly finishedAt?: number
  /** True for backgrounded processes that outlive their creating tool result or turn. */
  readonly background: boolean
  /** True when the Host exposes a real, safe stop control for this job. */
  readonly stoppable: boolean
  /** True when the expandable output drawer can read live or retained output. */
  readonly observable: boolean
}

export interface ExternalTerminalJobListResponse {
  readonly revision: number
  readonly jobs: readonly ExternalTerminalJobView[]
}

export interface ExternalTerminalJobOutputResponse {
  readonly id: string
  readonly text: string
  readonly truncated: boolean
  readonly status: ExternalTerminalJobStatus
  readonly detail?: string
  readonly exitCode?: number
}

export interface ExternalTerminalJobStopResponse {
  readonly ok: boolean
  readonly status?: ExternalTerminalJobStatus
  readonly reason?: string
}
