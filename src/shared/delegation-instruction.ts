/**
 * Host-generated delegation instruction format.
 *
 * The instruction is sent to the current Agent and persisted as a user message.
 * Generation and parsing stay in one module so the client can recognize both
 * current and legacy instructions without duplicating protocol details.
 */
export const DELEGATION_INSTRUCTION_MARKER = '[CodingNS delegation instructions]'
export const DELEGATION_ATTACHMENT_NOTICE = 'Attachments from this message are automatically forwarded with the first task message to each authorized child session.'

const ATTACHMENT_NOTICES = new Set([
  DELEGATION_ATTACHMENT_NOTICE,
  'Attachments from this message are automatically included in the initial prompt of each authorized child session.',
  '这条消息的附件会自动随首条任务消息发送给每个已授权的子会话。',
])

export interface DelegationAssignmentTarget {
  readonly assignmentIds?: readonly string[]
  readonly adapterId: string
  readonly roleSlug?: string
}

export function delegationAssignmentLines(targets: readonly DelegationAssignmentTarget[], started?: ReadonlySet<string>): string[] {
  return targets.flatMap(target => (target.assignmentIds ?? []).map(id => ({ id, target })))
    .filter(({ id }) => !started?.has(id))
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
    .map(({ id, target }) =>
      `assignment_id="${id}" agent="${target.adapterId}"${target.roleSlug ? ` role="${target.roleSlug}"` : ''}`)
}

export interface DelegationInstructionTarget extends DelegationAssignmentTarget {
  readonly label: string
  readonly modelId?: string
  readonly effortId?: string
  readonly roleDescription?: string
}

export interface DelegationInstruction {
  readonly task: string
  readonly targets: readonly DelegationInstructionTarget[]
}

/** Inline code keeps the selected identifier intact during input translation. */
export function delegationMention(adapterId: string, roleSlug?: string): string {
  return '`@' + (roleSlug === undefined ? 'agent:' + adapterId : 'role:' + roleSlug) + '`'
}

export function delegationTaskParts({ task, targets }: DelegationInstruction) {
  const references = new Map(targets.map(target => [delegationMention(target.adapterId, target.roleSlug), target]))
  const remaining = new Set(targets)
  const parts: (string | DelegationInstructionTarget)[] = []
  let cursor = 0
  for (const match of task.matchAll(/`@[^\s`]+`/gu)) {
    const target = references.get(match[0])
    if (!target) continue
    parts.push(task.slice(cursor, match.index), target)
    remaining.delete(target)
    cursor = match.index + match[0].length
  }
  parts.push(task.slice(cursor))
  return { parts, remaining: [...remaining] }
}

export interface DelegationInstructionDetails extends DelegationInstruction {
  readonly targetLines: readonly string[]
  readonly withTask: (task: string) => string
}

interface InstructionFormat {
  readonly marker: string
  readonly taskPrefix: string
  readonly agentsHeader: string
  readonly defaultModel: string
  readonly targetLine: RegExp
}

const CURRENT_FORMAT: InstructionFormat = {
  marker: DELEGATION_INSTRUCTION_MARKER,
  taskPrefix: 'Task: ',
  agentsHeader: 'Allowed external Agents:',
  defaultModel: 'adapter default',
  targetLine: /^- (\S+) \((.+?)(?:, role: ([^,)]+))?(?:, model: (.+?))?(?:, effort: ([^,]+))?, capabilities: .*\)$/u,
}

const LEGACY_FORMAT: InstructionFormat = {
  marker: '[CodingNS 委派指令]',
  taskPrefix: '任务：',
  agentsHeader: '允许使用的外部 Agent：',
  defaultModel: '适配器默认',
  targetLine: /^- (\S+?)（(.+?)(?:，模型：(.+?))?，能力：.*）$/u,
}

export function buildDelegationInstruction(
  task: string,
  targets: readonly (DelegationInstructionTarget & { readonly capabilities: readonly string[] })[],
  attachmentNotice?: string,
): string {
  const hasRoles = targets.some((target) => target.roleSlug !== undefined)
  const assignments = delegationAssignmentLines(targets)
  const allowed = targets.map((target) => {
    const rolePart = target.roleSlug === undefined ? '' : `, role: ${target.roleSlug}`
    const summaryPart = target.roleDescription?.trim() ? `; role summary: ${target.roleDescription.trim().replace(/\s+/gu, ' ')}` : ''
    return `- ${target.adapterId} (${target.label}${rolePart}, model: ${target.modelId ?? CURRENT_FORMAT.defaultModel}${target.effortId ? `, effort: ${target.effortId}` : ''}, capabilities: ${target.capabilities.length === 0 ? 'none declared' : target.capabilities.join(', ')}${summaryPart})`
  }).join('\n')
  return [
    CURRENT_FORMAT.marker,
    `${CURRENT_FORMAT.taskPrefix}${task}`,
    ...(attachmentNotice === undefined ? [] : [attachmentNotice]),
    CURRENT_FORMAT.agentsHeader,
    allowed,
    ...(assignments.length ? [
      'A1, A2, ... identify the selected Agent mentions in Task order. Decide how many steps the work needs from the user request. Map each step to its original assignment before starting. If one Agent owns all implementation, every implementation step inherits that assignment_id, even across multiple children.',
      'For every start, pass the matching assignment_id and target below. For send, pass the same assignment_id as the child. Do not reassign work or reuse another assignment to bypass a rejection.',
      'When one assignment finishes and others have not started, use their own IDs for the remaining work. For additional work within the finished assignment, send a follow-up to its existing child.',
      ...assignments,
    ] : []),
    'First create a short role and step plan from the task semantics. Specify the target Agent, responsibility, and dependsOn for every step. Honor the requested order and explicit assignments. For @agent:<id> use agent="<id>" and for @role:<slug> use role="<slug>". Assign only unspecified responsibilities yourself.',
    hasRoles
      ? 'Then use the existing agent_subagent tool to delegate. When delegating to a listed custom role, pass role="<slug>" (along with its adapterId if needed) so the Host injects that role\'s full Markdown instructions into the child session automatically. Every subtask must use one of the stable adapterIds/roles listed above and run in an independent child session. A dependent step must wait/read its prerequisite child session until it is completed. A failed subagent must be inspected with read/wait before it is recreated or taken over with send. The current Agent must report creation, running, completion, and failure states to the user; creating a child session does not mean the task is complete.'
      : 'Then use the existing agent_subagent tool to delegate. Every subtask must use one of the stable adapterIds listed above and run in an independent child session. A dependent step must wait/read its prerequisite child session until it is completed. A failed subagent must be inspected with read/wait before it is recreated or taken over with send. The current Agent must report creation, running, completion, and failure states to the user; creating a child session does not mean the task is complete.',
  ].join('\n')
}

/** Read current and legacy instructions from durable user messages. */
export function parseDelegationInstruction(value: string): DelegationInstruction | undefined {
  const details = parseDelegationInstructionDetails(value)
  return details === undefined ? undefined : { task: details.task, targets: details.targets }
}

/** Read instruction details needed when rewriting or projecting the stored protocol text. */
export function parseDelegationInstructionDetails(value: string): DelegationInstructionDetails | undefined {
  const text = value.trimStart()
  const leadingOffset = value.length - text.length
  const format = [CURRENT_FORMAT, LEGACY_FORMAT].find((item) => text.startsWith(`${item.marker}\n${item.taskPrefix}`)
    || text.startsWith(`${item.marker}\r\n${item.taskPrefix}`))
  if (format === undefined) return undefined

  const lineEnding = text.startsWith(`${format.marker}\r\n`) ? '\r\n' : '\n'
  const prefix = `${format.marker}${lineEnding}${format.taskPrefix}`
  const headerPattern = new RegExp(`\\r?\\n${format.agentsHeader}\\r?\\n`, 'gu')
  let headerStart = -1
  let headerLength = 0
  for (const match of text.matchAll(headerPattern)) {
    headerStart = match.index ?? -1
    headerLength = match[0]?.length ?? 0
  }
  if (headerStart < 0 || headerLength === 0) return undefined

  const taskBody = text.slice(prefix.length, headerStart)
  const taskLines = taskBody.split(/\r?\n/u)
  const lastTaskLine = taskLines.at(-1)?.trim() ?? ''
  const hasAttachmentNotice = ATTACHMENT_NOTICES.has(lastTaskLine)
  const taskText = (hasAttachmentNotice ? taskLines.slice(0, -1) : taskLines).join('\n')
  const task = taskText.trim().replace(/^\/\s+/u, '').replaceAll('\r\n', '\n').trim()

  const targetLines: string[] = []
  const targets: DelegationInstructionTarget[] = []
  for (const line of text.slice(headerStart + headerLength).split(/\r?\n/u)) {
    if (!line.startsWith('- ')) break
    targetLines.push(line)
    const match = format.targetLine.exec(line.trim())
    if (match === null) continue
    const adapterId = match[1] ?? ''
    const label = match[2] ?? ''
    const roleSlug = format === CURRENT_FORMAT ? match[3] : undefined
    const modelId = format === CURRENT_FORMAT ? match[4] : match[3]
    if (targets.some((item) => item.adapterId === adapterId && item.roleSlug === roleSlug)) continue
    targets.push({
      adapterId,
      label,
      ...(roleSlug === undefined ? {} : { roleSlug }),
      ...(format === CURRENT_FORMAT && match[5] ? { effortId: match[5] } : {}),
      ...(modelId === undefined || modelId === format.defaultModel ? {} : { modelId }),
    })
  }
  if (targets.length === 0 || (task === '' && !hasAttachmentNotice)) return undefined

  const taskStart = leadingOffset + prefix.length
  const taskEnd = hasAttachmentNotice
    ? leadingOffset + prefix.length + taskBody.lastIndexOf(taskLines.at(-1) ?? '') - (taskBody.includes('\r\n') ? 2 : 1)
    : leadingOffset + headerStart
  return {
    task,
    targets,
    targetLines,
    withTask: translated => value.slice(0, taskStart) + translated + value.slice(taskEnd),
  }
}

export function delegationTaskTitle(value: string, original?: string): string | undefined {
  const instruction = parseDelegationInstruction(value)
  if (!instruction) return undefined
  const source = original === undefined ? instruction : parseDelegationInstruction(original) ?? { ...instruction, task: original }
  return delegationTaskParts(source).parts.map(part => typeof part === 'string' ? part : '@' + part.label).join('')
}

/** Return the user task when the value is a complete instruction or title-like protocol text. */
export function extractDelegationTitle(value: string): string | undefined {
  const task = delegationTaskTitle(value)
  if (task !== undefined) return task
  const marker = /^\s*\[CodingNS (?:delegation instructions|委派指令)\](?=\s|\.{3}|…|$)/u.exec(value)
  if (marker === null) return undefined
  const taskLabel = /^\s*(?:Task:|任务：)\s*/u.exec(value.slice(marker[0].length))
  if (taskLabel === null) return ''
  const title = value.slice(marker[0].length + taskLabel[0].length).trim().replace(/\s+/gu, ' ')
    .replace(/`@(?:agent|role):([^\s`]+)`/gu, '@$1')
  const protocolLines = ['Allowed external Agents:', '允许使用的外部 Agent：', ...ATTACHMENT_NOTICES]
  for (const boundary of title.matchAll(/(?:^| )(?=Allowed |允许使用|Attachments |这条消息)/gu)) {
    const rest = title.slice(boundary.index + boundary[0].length)
    const fragment = rest.replace(/(?:\.{3}|…)$/u, '').trimEnd()
    if (protocolLines.some(line => rest.startsWith(line) || line.startsWith(fragment))) {
      return title.slice(0, boundary.index).trimEnd()
    }
  }
  return title
}
