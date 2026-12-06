import { randomUUID } from 'node:crypto'
import type {
  WorkspacePendingQuestion,
  WorkspacePendingQuestionsAdapter,
} from '../../dsh-capabilities/host/workspace-pending-questions-adapter.js'
import type { CodingNsHostServices } from '../features/types.js'

const ASK_USER_QUESTION_TOOL = 'ask_user_question'

interface LiveQuestionAnswer {
  readonly answers: readonly {
    readonly id: string
    readonly selected: readonly string[]
    readonly custom?: string
  }[]
}

interface LiveQuestionEntry {
  readonly callId: string
  readonly questions: WorkspacePendingQuestion['questions']
  readonly resolve: (answer: {
    answers: { id: string; selected: string[]; custom?: string }[]
  }) => void
}

export interface LiveWorkspacePendingQuestionsAdapter extends WorkspacePendingQuestionsAdapter {
  dispose(): void
}

/**
 * Wraps the timed-projection pending-questions adapter with a non-intrusive
 * Cordis waterfall observer on `user-questions/request` so blocking (legacy)
 * questions and timed foreground waits share one consistent view across
 * `session_list`, `session_questions`, `session_answer`, and webhooks.
 */
export function createLiveWorkspacePendingQuestions(
  services: CodingNsHostServices,
  base: WorkspacePendingQuestionsAdapter,
): LiveWorkspacePendingQuestionsAdapter {
  const liveBySession = new Map<string, Map<string, LiveQuestionEntry>>()
  let disposed = false

  const removeEntry = (sessionId: string, callId: string, entry: LiveQuestionEntry): void => {
    const bucket = liveBySession.get(sessionId)
    if (bucket?.get(callId) !== entry) return
    bucket.delete(callId)
    if (bucket.size === 0) liveBySession.delete(sessionId)
  }

  const listener = (...args: unknown[]): unknown => {
    const next = typeof args.at(-1) === 'function' ? args.at(-1) as () => unknown : undefined
    const payload = args.length > 0 && args[0] !== next ? asRecord(args[0]) : null
    if (next === undefined) return undefined
    if (disposed || payload === null) return next()

    const parsed = parseLiveQuestionRequest(payload)
    if (parsed === null) return next()

    let resolveExternal!: LiveQuestionEntry['resolve']
    const externalPromise = new Promise<{
      answers: { id: string; selected: string[]; custom?: string }[]
    }>((resolve) => {
      resolveExternal = resolve
    })

    const entry: LiveQuestionEntry = {
      callId: parsed.callId,
      questions: parsed.questions,
      resolve: resolveExternal,
    }
    const bucket = liveBySession.get(parsed.sessionId) ?? new Map<string, LiveQuestionEntry>()
    bucket.set(parsed.callId, entry)
    liveBySession.set(parsed.sessionId, bucket)

    let downstream: Promise<unknown>
    try {
      downstream = Promise.resolve(next())
    } catch (error) {
      removeEntry(parsed.sessionId, parsed.callId, entry)
      throw error
    }

    const onAbort = (): void => {
      removeEntry(parsed.sessionId, parsed.callId, entry)
    }
    const signal = parsed.signal
    if (signal?.aborted === true) {
      onAbort()
    } else {
      signal?.addEventListener('abort', onAbort, { once: true })
    }

    // Prevent an unhandled rejection if an external MCP answer resolves the race
    // before the downstream UI/remote promise rejects or aborts.
    downstream.catch(() => undefined)

    return Promise.race([downstream, externalPromise]).finally(() => {
      signal?.removeEventListener('abort', onAbort)
      removeEntry(parsed.sessionId, parsed.callId, entry)
    })
  }

  const disposeListener = typeof services.events?.on === 'function'
    ? services.events.on('user-questions/request', listener, { global: true, prepend: true })
    : undefined

  return {
    list(sessionId) {
      const projected = base.list(sessionId)
      const liveBucket = liveBySession.get(sessionId)
      if (liveBucket === undefined || liveBucket.size === 0) return projected
      const merged: WorkspacePendingQuestion[] = projected === null ? [] : [...projected]
      const seen = new Set(merged.map((item) => item.callId))
      for (const entry of liveBucket.values()) {
        if (seen.has(entry.callId)) continue
        seen.add(entry.callId)
        merged.push({ callId: entry.callId, state: 'open', questions: entry.questions })
      }
      return merged
    },
    answer(sessionId, callId, answer: LiveQuestionAnswer) {
      const live = liveBySession.get(sessionId)?.get(callId)
      if (live !== undefined) {
        removeEntry(sessionId, callId, live)
        live.resolve({
          answers: answer.answers.map((item) => ({
            id: item.id,
            selected: [...item.selected],
            ...(item.custom === undefined ? {} : { custom: item.custom }),
          })),
        })
        return true
      }
      return base.answer(sessionId, callId, answer)
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (typeof disposeListener === 'function') (disposeListener as () => void)()
      liveBySession.clear()
    },
  }
}

function parseLiveQuestionRequest(payload: Record<string, unknown>): {
  readonly sessionId: string
  readonly callId: string
  readonly questions: WorkspacePendingQuestion['questions']
  readonly signal?: AbortSignal
} | null {
  const agent = asRecord(payload.agent)
  const session = asRecord(agent?.session) ?? asRecord(payload.session)
  const header = asRecord(session?.header)
  if (header?.origin === 'subagent') return null

  const sessionId = readSafeId(session?.id ?? header?.id ?? payload.sessionId)
  if (sessionId === null) return null

  if (!Array.isArray(payload.questions) || payload.questions.length === 0) return null
  // Approval prompts routed through userQuestions are owner-only security gates,
  // never generic questions answerable via MCP.
  if (payload.questions.some((raw) => asRecord(asRecord(raw)?.intent)?.kind === 'approval')) return null

  const questions = payload.questions.flatMap((raw): WorkspacePendingQuestion['questions'][number][] => {
    const item = asRecord(raw)
    if (typeof item?.id !== 'string' || typeof item.question !== 'string') return []
    const options = Array.isArray(item.options)
      ? item.options.flatMap((opt) => {
        const option = asRecord(opt)
        if (typeof option?.label !== 'string') return []
        return [{
          label: option.label,
          ...(typeof option.description === 'string' ? { description: option.description } : {}),
        }]
      })
      : undefined
    return [{
      id: item.id,
      question: item.question,
      ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
      ...(typeof item.header === 'string' ? { header: item.header } : {}),
      ...(options === undefined ? {} : { options }),
      ...(typeof item.multiSelect === 'boolean' ? { multiSelect: item.multiSelect } : {}),
    }]
  })
  if (questions.length === 0) return null

  const wait = asRecord(payload.wait)
  const callId = readSafeId(wait?.callId)
    ?? readSafeId(payload.callId)
    ?? readOpenQuestionCallIdFromSession(session)
    ?? `live-question-${randomUUID()}`

  const signal = isAbortSignal(payload.signal) ? payload.signal : undefined
  return { sessionId, callId, questions, ...(signal === undefined ? {} : { signal }) }
}

function readOpenQuestionCallIdFromSession(session: Record<string, unknown> | null): string | null {
  if (session === null || typeof session.snapshotEvents !== 'function') return null
  let events: unknown
  try {
    events = (session.snapshotEvents as () => unknown).call(session)
  } catch {
    return null
  }
  if (!Array.isArray(events)) return null
  const settledCallIds = new Set<string>()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = asRecord(events[index])
    const data = asRecord(event?.data)
    if (event?.type === 'tool/result') {
      const message = asRecord(data?.message)
      const toolCallId = readSafeId(message?.toolCallId)
      if (toolCallId !== null) settledCallIds.add(toolCallId)
      continue
    }
    if (event?.type === 'tool/call' && data?.name === ASK_USER_QUESTION_TOOL) {
      const callId = readSafeId(data.callId)
      if (callId !== null && !settledCallIds.has(callId)) return callId
    }
  }
  return null
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object'
    && value !== null
    && typeof (value as AbortSignal).aborted === 'boolean'
    && typeof (value as AbortSignal).addEventListener === 'function'
    && typeof (value as AbortSignal).removeEventListener === 'function'
}

function readSafeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(trimmed) ? trimmed : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}
