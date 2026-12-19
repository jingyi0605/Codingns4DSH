import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { SessionTrashExternalManifest } from '../../../shared/contracts/session-cleanup.js'
import { isSafeProviderSessionId } from './fs-utils.js'
import type {
  ExternalSessionCleanupHandler,
  ExternalSessionInspectResult,
} from './types.js'

const execFileAsync = promisify(execFile)
const OPENCODE_DELETE_TIMEOUT_MS = 30_000

async function defaultRunOpenCodeDelete(providerSessionId: string, signal?: AbortSignal): Promise<void> {
  await execFileAsync('opencode', ['session', 'delete', providerSessionId], {
    timeout: OPENCODE_DELETE_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  })
}

export const opencodeCleanupHandler: ExternalSessionCleanupHandler = {
  adapterIds: ['opencode'],
  support: 'cli-on-purge',

  async inspect(target): Promise<ExternalSessionInspectResult> {
    if (!isSafeProviderSessionId(target.providerSessionId)) {
      return {
        support: 'unsupported',
        action: 'dsh-only',
        bytes: 0,
        active: false,
        activeReasons: [],
        paths: [],
        reason: 'Invalid OpenCode session ID',
      }
    }
    return {
      support: 'cli-on-purge',
      action: 'cli-on-purge',
      bytes: 0,
      active: false,
      activeReasons: [],
      paths: [],
      reason: 'OpenCode stores sessions in opencode.db; it will remain restorable in Trash and run `opencode session delete` when emptied',
    }
  },

  async moveToTrash(input): Promise<SessionTrashExternalManifest> {
    if (!isSafeProviderSessionId(input.target.providerSessionId)) {
      return {
        adapterId: input.target.adapterId,
        providerSessionId: input.target.providerSessionId,
        mode: 'dsh-only',
        reason: 'Invalid OpenCode session ID',
        movedItems: [],
        bytes: 0,
      }
    }
    // Deferred until permanent purge so trash restoration remains completely lossless.
    return {
      adapterId: input.target.adapterId,
      providerSessionId: input.target.providerSessionId,
      mode: 'cli-pending',
      reason: 'OpenCode native session will be permanently deleted via `opencode session delete` when Trash is emptied',
      movedItems: [],
      bytes: 0,
      cliDeleteTarget: {
        command: 'opencode',
        providerSessionId: input.target.providerSessionId,
      },
    }
  },

  async restoreFromTrash(): Promise<void> {
    // OpenCode native session was preserved while in Trash, so nothing needs to be restored.
  },

  async purgePermanent(input): Promise<{ readonly deleted: boolean; readonly warning?: string }> {
    const target = input.manifest.cliDeleteTarget
    if (target === undefined || target.command !== 'opencode' || !isSafeProviderSessionId(target.providerSessionId)) {
      return { deleted: false }
    }
    const runner = input.env.runOpenCodeDelete ?? defaultRunOpenCodeDelete
    try {
      await runner(target.providerSessionId, input.signal)
      return { deleted: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        deleted: false,
        warning: `opencode session delete failed for "${target.providerSessionId}": ${message}`,
      }
    }
  },
}
