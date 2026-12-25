import type { CodingNsCliAdapterDescriptor, CodingNsCliMessage } from '../../shared/contracts/cli-adapter.js'
import type { AgentRole } from '../../shared/contracts/agent-role.js'
import type { NativeAttachment } from '../../shared/attachments.js'
import { parseDelegationCarriers } from '../../shared/delegation-carrier.js'
import { buildDelegationInstruction, delegationMention, DELEGATION_ATTACHMENT_NOTICE } from '../../shared/delegation-instruction.js'
import { hostBrowserText, type HostLocale } from '../browser-text.js'
import { isHumanUserMessage, isInjectedStepNotice, isScheduledDelivery } from './native-step-input.js'

export interface DelegationRewriteTarget {
  readonly assignmentIds?: readonly string[]
  readonly adapterId: string
  readonly label: string
  readonly capabilities: readonly string[]
  /** carrier v2 中用户明确选择的模型；旧 v1 carrier 不带此字段。 */
  readonly modelId?: string
  /** Custom CodingNS role slug selected via v3 role carrier. */
  readonly roleSlug?: string
  /** Concise role description injected into parent delegation instructions. */
  readonly roleDescription?: string
  readonly effortId?: string
  readonly serviceTierId?: string
}

export type DelegationRoleResolver = (slug: string) => AgentRole | undefined

export interface DelegationRewriteResult {
  readonly messages: readonly CodingNsCliMessage[]
  readonly targets: readonly DelegationRewriteTarget[]
  readonly task: string
  readonly instruction: string
  readonly attachments: readonly NativeAttachment[]
}

export interface DelegationRewriteError {
  readonly code: 'DELEGATE_CARRIER_INVALID' | 'DELEGATE_TARGET_UNAVAILABLE' | 'DELEGATE_TASK_EMPTY'
  readonly message: string
  readonly adapterIds: readonly string[]
}

export type DelegationRewriteOutcome =
  | { readonly kind: 'none'; readonly messages: readonly CodingNsCliMessage[] }
  | { readonly kind: 'rewritten'; readonly value: DelegationRewriteResult }
  | { readonly kind: 'error'; readonly error: DelegationRewriteError }

/** 判断当前提交是否含有委派 carrier，避免普通对话每轮读取完整 Agent 目录。 */
export function containsDelegationCarrier(messages: readonly CodingNsCliMessage[]): boolean {
  const message = messages[findLatestHumanMessage(messages)]
  return message !== undefined && extractText(message.content).includes('<!--codingns:delegate:')
}

/** 首轮检测尚未完成时，只等待本次委派明确选择的适配器。 */
export function delegationAdapterIds(
  messages: readonly CodingNsCliMessage[],
  resolveRole?: DelegationRoleResolver,
): string[] {
  const message = messages[findLatestHumanMessage(messages)]
  if (message === undefined) return []
  const ids: string[] = []
  for (const carrier of parseDelegationCarriers(extractText(message.content)).carriers) {
    const adapterId = carrier.roleSlug !== undefined
      ? resolveRole?.(carrier.roleSlug)?.adapterId
      : carrier.adapterId
    if (adapterId && !ids.includes(adapterId)) ids.push(adapterId)
  }
  return ids
}

/** 在普通对话进入当前 Agent 前消费 carrier；不使用历史消息填充空任务。 */
export function rewriteDelegationMessages(
  messages: readonly CodingNsCliMessage[],
  catalog: readonly CodingNsCliAdapterDescriptor[],
  locale: HostLocale = 'en',
  resolveRole?: DelegationRoleResolver,
): DelegationRewriteOutcome {
  const index = findLatestHumanMessage(messages)
  if (index < 0) return { kind: 'none', messages }
  const message = messages[index]
  if (message === undefined) return { kind: 'none', messages }
  const sourceText = extractText(message.content)
  const parsed = parseDelegationCarriers(sourceText)
  if (!parsed.found) return { kind: 'none', messages }
  if (parsed.errors.length > 0) {
    return { kind: 'error', error: { code: 'DELEGATE_CARRIER_INVALID', message: parsed.errors[0] ?? 'The delegation carrier is invalid.', adapterIds: [] } }
  }
  const unavailable: string[] = []
  const targets: DelegationRewriteTarget[] = []
  for (const carrier of parsed.carriers) {
    if (carrier.roleSlug !== undefined) {
      const role = resolveRole?.(carrier.roleSlug)
      if (role === undefined) {
        unavailable.push(`role:${carrier.roleSlug}`)
        continue
      }
      const descriptor = role.adapterId === 'dsh'
        ? { id: 'dsh', name: 'DeepSeek Harness', installed: true, enabled: true, capabilities: ['continuable', 'reasoning'] as const }
        : catalog.find((item) => item.id === role.adapterId)
      if (descriptor === undefined || !descriptor.installed || !descriptor.enabled) {
        unavailable.push(`${role.slug} (${role.adapterId})`)
        continue
      }
      targets.push({
        adapterId: descriptor.id,
        label: role.name || carrier.label || descriptor.name,
        capabilities: descriptor.capabilities ?? [],
        roleSlug: role.slug,
        ...(role.description.trim() === '' ? {} : { roleDescription: role.description.trim() }),
        ...(role.modelId === undefined ? {} : { modelId: role.modelId }),
        ...(role.effortId === undefined ? {} : { effortId: role.effortId }),
        ...(role.serviceTierId === undefined ? {} : { serviceTierId: role.serviceTierId }),
      })
      continue
    }
    const descriptor = carrier.adapterId === 'dsh'
      ? { id: 'dsh', name: 'DeepSeek Harness', installed: true, enabled: true, capabilities: ['continuable', 'reasoning'] as const }
      : catalog.find((item) => item.id === carrier.adapterId)
    if (descriptor === undefined || !descriptor.installed || !descriptor.enabled) unavailable.push(carrier.adapterId)
    if (descriptor !== undefined) targets.push({
      adapterId: descriptor.id,
      label: carrier.label || descriptor.name,
      capabilities: descriptor.capabilities ?? [],
      ...(carrier.effortId === undefined ? {} : { effortId: carrier.effortId }),
      ...(carrier.modelId === undefined ? {} : { modelId: carrier.modelId }),
    })
  }
  if (unavailable.length > 0) {
    return {
      kind: 'error',
      error: {
        code: 'DELEGATE_TARGET_UNAVAILABLE',
        message: `Delegation targets are not installed or enabled: ${unavailable.join(', ')}`,
        adapterIds: unavailable,
      },
    }
  }
  const task = (parsed.inlineTask ?? parsed.text).replace(/^\/(?:delegate|委派)?(?=\s|$)\s*/u, '').trim()
  const attachments = delegationAttachments(message.content)
  if (targets.length === 0 || (task === '' && attachments.length === 0)) {
    return {
      kind: 'error',
      error: {
        code: 'DELEGATE_TASK_EMPTY',
        message: 'The delegation task description cannot be empty. Add a task after the Agent mention.',
        adapterIds: targets.map((target) => target.adapterId),
      },
    }
  }
  // Only validated carriers establish assignments. Literal mentions in user text grant nothing.
  const mentions = parsed.inlineMentions
  const boundTargets = mentions && targets.length > 1 ? targets.map(target => {
    const key = delegationMention(target.adapterId, target.roleSlug)
    return { ...target, assignmentIds: mentions.flatMap((mention, index) => mention === key ? [`A${index + 1}`] : []) }
  }) : targets
  const instruction = buildDelegationInstruction(
    task || hostBrowserText(locale, 'delegate.attachmentTask'),
    boundTargets,
    attachments.length > 0 ? DELEGATION_ATTACHMENT_NOTICE : undefined,
  )
  const rewrittenMessage = replaceDelegationText(message, instruction)
  const rewritten = [...messages]
  rewritten[index] = rewrittenMessage
  return {
    kind: 'rewritten',
    value: { messages: rewritten, targets: boundTargets, task, instruction, attachments },
  }
}

function findLatestHumanMessage(messages: readonly CodingNsCliMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined) continue
    if (message.role === 'assistant' || isInjectedStepNotice(message) || isScheduledDelivery(message)) return -1
    if (isHumanUserMessage(message)) return index
  }
  return -1
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(isTextBlock).map(part => part.text).join('\n')
}

/** Read references already admitted by DSH in a user message. */
function delegationAttachments(content: unknown): readonly NativeAttachment[] {
  return Array.isArray(content) ? content.filter((part): part is NativeAttachment =>
    isRecord(part) && (part.type === 'image' || part.type === 'file')
    && isRecord(part.attachment) && typeof part.attachment.attachmentId === 'string'
    && part.attachment.attachmentId !== '') : []
}

function replaceDelegationText(message: CodingNsCliMessage, text: string): CodingNsCliMessage {
  if (!Array.isArray(message.content)) return { ...message, content: text }
  let replaced = false
  const content = message.content.flatMap((part) => {
    if (!isTextBlock(part)) return [part]
    if (replaced) return []
    replaced = true
    return [{ ...part, text }]
  })
  return { ...message, content: replaced ? content : [{ type: 'text', text }, ...content] }
}

function isTextBlock(part: unknown): part is { readonly text: string } {
  return isRecord(part) && (part.type === 'text' || part.type === undefined) && typeof part.text === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
