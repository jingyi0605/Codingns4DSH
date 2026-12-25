import type { CodingNsCliMessage } from '../../shared/contracts/cli-adapter.js'
import { isHumanUserMessage, isScheduleChange, isScheduledDelivery } from './native-step-input.js'

export function isTeamPeerMessage(message: CodingNsCliMessage): boolean {
  return message.role === 'user' && (message.source?.kind === 'team-message'
    || message.source?.kind === 'agent-message' && message.source.form === 'relay')
}

/** Native completion notices carry a child's final result or failure. */
export function isTeamInputMessage(message: CodingNsCliMessage): boolean {
  return isTeamPeerMessage(message) || message.role === 'user' && message.source?.kind === 'subagent-settled'
    && message.source.form === 'notice' && typeof message.source.senderSessionId === 'string'
}

/** Both kinds of Host delivery must survive batching without replaying an earlier user turn. */
export function isInboxDelivery(message: CodingNsCliMessage): boolean {
  return isTeamInputMessage(message) || isScheduledDelivery(message)
}

function isInboxInput(message: CodingNsCliMessage): boolean {
  return isInboxDelivery(message) || isHumanUserMessage(message)
}

/** Manual LLM consumers have no inbox hook: only consider input after the last assistant. */
function currentStep(messages: readonly CodingNsCliMessage[]): readonly CodingNsCliMessage[] {
  let boundary = messages.length - 1
  while (boundary >= 0 && messages[boundary]?.role !== 'assistant') boundary -= 1
  return messages.slice(boundary + 1)
}

export function pendingPeerInput(messages: readonly CodingNsCliMessage[]): readonly CodingNsCliMessage[] {
  const tail = currentStep(messages)
  if (!tail.some(isInboxDelivery)) return []
  return tail.filter(isInboxInput)
}

/** Tracks accepted Team and Schedule messages separately from passive Schedule context. */
export class TeamInputTracker {
  private readonly pending = new Map<string, readonly CodingNsCliMessage[]>()
  private readonly changes = new Map<string, CodingNsCliMessage[]>()
  private readonly observed = new Set<string>()
  private readonly consumed = new Map<string, Set<string>>()

  accept(sessionId: string, messages: readonly CodingNsCliMessage[]): void {
    if (!sessionId) return
    this.observed.add(sessionId)
    const combined = [...this.pending.get(sessionId) ?? []]
    const changes = this.changes.get(sessionId) ?? []
    for (const message of messages) {
      const change = isScheduleChange(message)
      if (!change && !isInboxInput(message)) continue
      if (message.id && (change || isScheduledDelivery(message)) && this.consumed.get(sessionId)?.has(message.id)) continue
      const target = change ? changes : combined
      if (!target.some(item => item === message || item.id !== undefined && item.id === message.id)) target.push(message)
    }
    if (changes.length > 0) this.changes.set(sessionId, changes)
    if (combined.length > 0) this.pending.set(sessionId, combined)
  }

  /** A segmented continuation resumes a running provider. Wait for the next real prompt. */
  takeChanges(sessionId: string, history: readonly CodingNsCliMessage[]): readonly CodingNsCliMessage[] {
    const notices = this.observed.has(sessionId)
      ? this.changes.get(sessionId) ?? []
      : currentStep(history).filter(message => isScheduleChange(message) && (!message.id || !this.consumed.get(sessionId)?.has(message.id)))
    this.changes.delete(sessionId)
    if (notices.length) this.remember(sessionId, notices)
    return notices
  }

  private remember(sessionId: string, messages: readonly CodingNsCliMessage[]): void {
    const consumed = this.consumed.get(sessionId) ?? new Set<string>()
    for (const message of messages) if (message.id) consumed.add(message.id)
    while (consumed.size > 2048) consumed.delete(consumed.values().next().value!)
    this.consumed.set(sessionId, consumed)
  }

  take(sessionId: string, history: readonly CodingNsCliMessage[]): readonly CodingNsCliMessage[] {
    const accepted = this.pending.get(sessionId)
    this.pending.delete(sessionId)
    if (accepted?.some(isInboxDelivery)) {
      this.remember(sessionId, accepted)
      return accepted
    }
    if (accepted?.length) return []
    if (this.observed.has(sessionId)) {
      const uncertain = pendingPeerInput(history).find(message => isInboxDelivery(message) && (!message.id || !this.consumed.get(sessionId)?.has(message.id)))
      if (uncertain && isScheduledDelivery(uncertain)) {
        throw Object.assign(new Error('Scheduled task delivery is uncertain. Check the conversation before running the task again.'), { code: 'SCHEDULE_DELIVERY_UNCERTAIN' })
      }
      if (uncertain) {
        throw Object.assign(new Error('A previous Team input has uncertain provider delivery. Inspect the session before explicitly resending it.'), { code: 'TEAM_DELIVERY_UNCERTAIN' })
      }
      return []
    }
    return pendingPeerInput(history)
  }

  release(sessionId: string): void { this.pending.delete(sessionId); this.changes.delete(sessionId); this.observed.delete(sessionId); this.consumed.delete(sessionId) }
  clear(): void { this.pending.clear(); this.changes.clear(); this.observed.clear(); this.consumed.clear() }
}
