import type { SessionCleanupExternalSupport } from '../../../shared/contracts/session-cleanup.js'
import { antigravityCleanupHandler } from './antigravity.js'
import { claudeCleanupHandler } from './claude.js'
import { codexCleanupHandler } from './codex.js'
import {
  codebuddyCleanupHandler,
  commandCodeCleanupHandler,
  createUnsupportedExternalHandler,
  cursorCliCleanupHandler,
  geminiCleanupHandler,
  mcodeCleanupHandler,
  piCleanupHandler,
  qoderCleanupHandler,
} from './generic-file-handlers.js'
import { grokCleanupHandler } from './grok.js'
import { opencodeCleanupHandler } from './opencode.js'
import type { ExternalSessionCleanupHandler } from './types.js'

const TIER3_UNSUPPORTED_HANDLERS: readonly ExternalSessionCleanupHandler[] = [
  createUnsupportedExternalHandler(
    'kimi',
    'Kimi CLI tracks sessions in a shared session_index.jsonl; only the DSH session is removed to avoid index corruption',
  ),
  createUnsupportedExternalHandler(
    'zcode',
    'ZCode stores sessions in a shared SQLite database held by ZCode App Server without a public delete RPC; only the DSH session is removed',
  ),
  createUnsupportedExternalHandler(
    'kiro-cli',
    'Kiro CLI does not expose a documented local session deletion layout; only the DSH session is removed',
  ),
  createUnsupportedExternalHandler(
    'doubao',
    'Doubao App sessions are cloud/app-managed and cannot be safely deleted from local disk; only the DSH session is removed',
  ),
]

const ALL_BUILTIN_HANDLERS: readonly ExternalSessionCleanupHandler[] = [
  claudeCleanupHandler,
  codexCleanupHandler,
  antigravityCleanupHandler,
  grokCleanupHandler,
  piCleanupHandler,
  codebuddyCleanupHandler,
  commandCodeCleanupHandler,
  geminiCleanupHandler,
  mcodeCleanupHandler,
  qoderCleanupHandler,
  cursorCliCleanupHandler,
  opencodeCleanupHandler,
  ...TIER3_UNSUPPORTED_HANDLERS,
]

export class ExternalSessionCleanupRegistry {
  private readonly handlers = new Map<string, ExternalSessionCleanupHandler>()

  constructor(handlers: readonly ExternalSessionCleanupHandler[] = ALL_BUILTIN_HANDLERS) {
    for (const handler of handlers) {
      for (const adapterId of handler.adapterIds) {
        this.handlers.set(adapterId, handler)
      }
    }
  }

  get(adapterId: string): ExternalSessionCleanupHandler | undefined {
    return this.handlers.get(normalizeCleanupAdapterId(adapterId))
  }

  supportFor(adapterId: string): { readonly support: SessionCleanupExternalSupport; readonly reason?: string } {
    const normalized = normalizeCleanupAdapterId(adapterId)
    if (normalized === 'dsh') return { support: 'none' }
    const handler = this.handlers.get(normalized)
    if (handler === undefined) {
      return {
        support: 'unsupported',
        reason: `External adapter "${adapterId}" does not have a registered native cleanup handler; only the DSH session will be removed`,
      }
    }
    return {
      support: handler.support,
      ...(handler.unsupportedReason === undefined ? {} : { reason: handler.unsupportedReason }),
    }
  }

  registeredAdapterIds(): readonly string[] {
    return [...this.handlers.keys()].sort()
  }
}

export function normalizeCleanupAdapterId(adapterId: string): string {
  return adapterId === 'codebuddy-cn' ? 'codebuddy' : adapterId
}
