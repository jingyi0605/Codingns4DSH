import type { CodingNsCliMessage } from '../../shared/contracts/cli-adapter.js'
import { isHumanUserMessage } from './native-step-input.js'
import { isTeamPeerMessage } from './team-input.js'

const DEFAULT_MAX_FORK_HISTORY_CHARS = 48_000
const MAX_SINGLE_MESSAGE_CHARS = 8_000
const MAX_OPENING_MESSAGE_CHARS = 2_000
const MAX_TOOL_ARGS_CHARS = 240
const MAX_TOOL_OUTPUT_CHARS = 400
const MAX_REFERENCE_CHARS = 1_500

const CONVERSATIONAL_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'turn/start',
  'turn/end',
  'tool/call',
  'tool/result',
])

export interface FormatForkHistoryOptions {
  readonly maxChars?: number
}

/**
 * Determine whether a DSH fork request captures the full parent conversation tip.
 *
 * Tip-only native provider forks (for example `pi --fork` or Codex `thread/fork`)
 * must only run on full-session forks; if `atSeq` points earlier than subsequent
 * conversational events, skip native tip-fork so the child inherits DSH's exact
 * truncated prefix on its first turn instead of leaking post-fork turns.
 */
export function isFullSessionFork(sourceSession: unknown, atSeq: number | undefined): boolean {
  if (atSeq === undefined) return true
  if (!Number.isFinite(atSeq)) return false
  const record = asRecord(sourceSession)
  const snapshotEvents = record?.snapshotEvents
  if (typeof snapshotEvents !== 'function') return false
  let events: unknown
  try {
    events = snapshotEvents.call(sourceSession)
  } catch {
    return false
  }
  if (!Array.isArray(events)) return false
  for (const rawEvent of events) {
    const event = asRecord(rawEvent)
    if (event === null) continue
    const seq = typeof event.seq === 'number' ? event.seq : undefined
    const type = typeof event.type === 'string' ? event.type : ''
    if (seq !== undefined && seq > atSeq && CONVERSATIONAL_EVENT_TYPES.has(type)) {
      return false
    }
  }
  return true
}

/**
 * Build a first-turn handoff prompt containing the pre-fork conversation history
 * for an external agent whose provider session has not been created yet.
 *
 * Returns `undefined` when there are no meaningful prior conversation entries.
 */
export function formatForkHistoryPrompt(
  priorMessages: readonly CodingNsCliMessage[],
  currentPrompt: string,
  options: FormatForkHistoryOptions = {},
): string | undefined {
  const entries: { readonly role: 'user' | 'assistant' | 'tool' | 'reference'; readonly block: string }[] = []
  for (const message of priorMessages) {
    const formatted = formatHistoryMessage(message)
    if (formatted !== null) entries.push(formatted)
  }
  if (entries.length === 0) return undefined

  const maxChars = Math.max(256, options.maxChars ?? DEFAULT_MAX_FORK_HISTORY_CHARS)
  const transcript = selectBudgetedTranscript(entries, maxChars)
  if (transcript === '') return undefined

  const header = [
    '<forked_session_history>',
    'This session was forked from an earlier conversation. Use the conversation history before the fork point below as prior context and continue seamlessly.',
    '',
    transcript,
    '</forked_session_history>',
  ].join('\n')

  if (currentPrompt.trim() === '') return header
  return [
    header,
    '',
    '<current_user_message>',
    currentPrompt,
    '</current_user_message>',
  ].join('\n')
}

function formatHistoryMessage(
  message: CodingNsCliMessage,
): { readonly role: 'user' | 'assistant' | 'tool' | 'reference'; readonly block: string } | null {
  if (message.role === 'system') return null
  if (isRecord(message.source) && message.source.form === 'notice') return null

  if (message.role === 'tool') {
    const summary = summarizeToolOutput(message.content)
    if (summary === '') return null
    const callId = firstNonEmpty(message.toolCallId, message.source?.callId)
    const label = callId === '' ? '[Tool Result]' : `[Tool Result (${callId})]`
    return { role: 'tool', block: `${label}\n${summary}` }
  }

  if (message.role === 'user') {
    if (isRecord(message.source) && message.source.kind === 'session-reference' && message.source.form === 'recall') {
      const text = extractPlainText(message.content)
      if (text === '') return null
      return { role: 'reference', block: `[Referenced Context]\n${truncateMiddle(text, MAX_REFERENCE_CHARS)}` }
    }
    if (!isHumanUserMessage(message) && !isTeamPeerMessage(message)) return null
    const text = formatUserContent(message.content)
    if (text === '') return null
    return { role: 'user', block: `[User]\n${truncateMiddle(text, MAX_SINGLE_MESSAGE_CHARS)}` }
  }

  if (message.role === 'assistant') {
    const text = formatAssistantContent(message.content)
    if (text === '') return null
    return { role: 'assistant', block: `[Assistant]\n${truncateMiddle(text, MAX_SINGLE_MESSAGE_CHARS)}` }
  }

  return null
}

function formatUserContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (typeof part.text === 'string' && part.text.trim() !== '') {
      parts.push(part.text.trim())
      continue
    }
    if (part.type === 'image') {
      const ref = isRecord(part.attachment) ? part.attachment : part
      const name = firstNonEmpty(ref.name)
      parts.push(name === '' ? '[Image attachment]' : `[Image attachment: ${name}]`)
      continue
    }
    if (part.type === 'file') {
      const ref = isRecord(part.attachment) ? part.attachment : part
      const name = firstNonEmpty(ref.name, ref.path)
      parts.push(name === '' ? '[File attachment]' : `[File attachment: ${name}]`)
    }
  }
  return parts.join('\n').trim()
}

function formatAssistantContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part.type === 'thinking' || part.type === 'reasoning') continue
    if (part.type === 'tool-call' || part.type === 'tool_use') {
      const name = firstNonEmpty(part.name, part.toolName) || 'tool'
      const args = compactStructuredValue(part.arguments ?? part.input, MAX_TOOL_ARGS_CHARS)
      parts.push(args === '' ? `[Tool call: ${name}]` : `[Tool call: ${name}(${args})]`)
      continue
    }
    if (part.type === 'tool-result' || part.type === 'tool_result') {
      const summary = summarizeToolOutput(part.content ?? part.output ?? part.result)
      if (summary !== '') parts.push(`[Tool result: ${summary}]`)
      continue
    }
    if (typeof part.text === 'string' && part.text.trim() !== '') {
      parts.push(part.text.trim())
    }
  }
  return parts.join('\n').trim()
}

function summarizeToolOutput(value: unknown): string {
  if (typeof value === 'string') return truncateEnd(collapseWhitespaceLines(value), MAX_TOOL_OUTPUT_CHARS)
  if (Array.isArray(value)) {
    const joined = value
      .map((item) => {
        if (typeof item === 'string') return item.trim()
        if (isRecord(item) && typeof item.text === 'string') return item.text.trim()
        return ''
      })
      .filter((item) => item !== '')
      .join('\n')
    if (joined !== '') return truncateEnd(collapseWhitespaceLines(joined), MAX_TOOL_OUTPUT_CHARS)
  }
  return compactStructuredValue(value, MAX_TOOL_OUTPUT_CHARS)
}

function selectBudgetedTranscript(
  entries: readonly { readonly role: 'user' | 'assistant' | 'tool' | 'reference'; readonly block: string }[],
  maxChars: number,
): string {
  const separator = '\n\n'
  const full = entries.map((entry) => entry.block).join(separator)
  if (full.length <= maxChars) return full

  // Preserve the opening user goal (when present) plus the most recent turns leading into the fork.
  const firstUserIndex = entries.findIndex((entry) => entry.role === 'user')
  const includeOpening = firstUserIndex === 0 && entries.length > 1
  const openingBlock = includeOpening
    ? truncateEnd(entries[0]!.block, Math.min(MAX_OPENING_MESSAGE_CHARS, Math.floor(maxChars * 0.25)))
    : undefined

  const startIndex = includeOpening ? 1 : 0
  const selectedTail: string[] = []
  const markerReserve = 64
  let remaining = maxChars - (openingBlock === undefined ? 0 : openingBlock.length + separator.length) - markerReserve

  for (let index = entries.length - 1; index >= startIndex; index -= 1) {
    const block = entries[index]!.block
    const cost = block.length + (selectedTail.length > 0 ? separator.length : 0)
    if (cost <= remaining) {
      selectedTail.push(block)
      remaining -= cost
      continue
    }
    if (selectedTail.length === 0) {
      const budget = Math.max(128, remaining)
      selectedTail.push(truncateTail(block, budget))
    }
    break
  }

  selectedTail.reverse()
  const omittedCount = entries.length - (includeOpening ? 1 : 0) - selectedTail.length
  const parts: string[] = []
  if (openingBlock !== undefined) parts.push(openingBlock)
  if (omittedCount > 0) parts.push(`[... ${omittedCount} earlier message(s) omitted due to length ...]`)
  parts.push(...selectedTail)
  return parts.join(separator)
}

function extractPlainText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter(isRecord)
    .map((part) => (typeof part.text === 'string' ? part.text.trim() : ''))
    .filter((part) => part !== '')
    .join('\n')
    .trim()
}

function compactStructuredValue(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return truncateEnd(collapseWhitespaceLines(value), maxChars)
  try {
    const serialized = JSON.stringify(value)
    if (!serialized || serialized === '{}' || serialized === '[]') return ''
    return truncateEnd(serialized, maxChars)
  } catch {
    return truncateEnd(String(value), maxChars)
  }
}

function collapseWhitespaceLines(text: string): string {
  return text.trim().replace(/\n{3,}/gu, '\n\n')
}

function truncateEnd(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const slice = Math.max(0, maxChars - 18)
  return `${text.slice(0, slice).trimEnd()} [... truncated]`
}

function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const slice = Math.max(0, maxChars - 18)
  return `[... truncated] ${text.slice(text.length - slice).trimStart()}`
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = '\n[... truncated ...]\n'
  const available = Math.max(32, maxChars - marker.length)
  const head = Math.floor(available * 0.45)
  const tail = available - head
  return `${text.slice(0, head).trimEnd()}${marker}${text.slice(text.length - tail).trimStart()}`
}

function firstNonEmpty(...values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
