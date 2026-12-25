import type { CodingNsCliMessage } from '../../shared/contracts/cli-adapter.js'

function sourceRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Match the Host control identity, not the visible text a human can also send. */
export function isInjectedStepNotice(message: CodingNsCliMessage): boolean {
  if (message.role !== 'user' || !sourceRecord(message.source) || message.source.form !== 'notice') return false
  return message.source.kind === 'model-selection' && message.id?.startsWith('codingns-external-step-') === true
    || message.source.kind === 'plugin' && message.source.plugin === 'codingns4dsh'
}

export function isHumanUserMessage(message: CodingNsCliMessage): boolean {
  if (message.role !== 'user') return false
  if (message.source === undefined) return true
  return sourceRecord(message.source) && (message.source.kind === undefined || message.source.kind === 'user')
}

/** DSH uses the same source for passive change notices and actionable reminders. */
export function isScheduleChange(message: CodingNsCliMessage): boolean {
  if (message.role !== 'user' || message.source?.kind !== 'schedule') return false
  const first = Array.isArray(message.content) ? message.content[0]?.text : message.content
  return typeof first === 'string' && /^\[SCHEDULE CHANGE\](?:\r?\n|$)/u.test(first)
}

export function isScheduledDelivery(message: CodingNsCliMessage): boolean {
  if (message.role !== 'user' || message.source?.kind !== 'schedule') return false
  const first = Array.isArray(message.content) ? message.content[0]?.text : message.content
  return typeof first === 'string' && first.trim() !== '' && !isScheduleChange(message)
}

/** After consuming the inbox, an edit notice or an already handled delivery cannot start new work. */
export function onlyScheduleMessages(messages: readonly CodingNsCliMessage[]): boolean {
  let found = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role === 'assistant') break
    if (message.role !== 'user' || message.source?.kind === 'runtime-context') continue
    if (message.source?.kind !== 'schedule') return false
    found = true
  }
  return found
}

/** Later context injections cannot replace a notice; a new human message can. */
export function hasNativeStepNoticeInput(
  messages: readonly CodingNsCliMessage[],
  idPrefix?: string,
): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (isInjectedStepNotice(message)) return idPrefix === undefined || message.id?.startsWith(idPrefix) === true
    if (isHumanUserMessage(message) || isScheduledDelivery(message)) return false
  }
  return false
}
