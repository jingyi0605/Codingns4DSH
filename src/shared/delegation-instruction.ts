/**
 * Host 改写出的委派指令格式。
 *
 * 这段文本既发给当前 Agent，也会作为用户消息存进会话历史；Client 要从里面认出任务和
 * 目标 Agent，画成卡片。生成和解析必须放在同一个文件：以前两边各写一份，Host 改成
 * 英文后 Client 仍在找中文标记，整段内部提示词就直接显示给用户了。
 */
export interface DelegationInstructionTarget {
  readonly adapterId: string
  readonly label: string
  readonly modelId?: string
}

export interface DelegationInstruction {
  readonly task: string
  readonly targets: readonly DelegationInstructionTarget[]
}

interface InstructionFormat {
  readonly marker: string
  readonly taskPrefix: string
  readonly agentsHeader: string
  readonly defaultModel: string
  readonly targetLine: RegExp
}

const CURRENT_FORMAT: InstructionFormat = {
  marker: '[CodingNS delegation instructions]',
  taskPrefix: 'Task: ',
  agentsHeader: 'Allowed external Agents:',
  defaultModel: 'adapter default',
  targetLine: /^- (\S+) \((.+?)(?:, model: (.+?))?, capabilities: .*\)$/u,
}

/** 早期版本写进会话历史的中文指令；只用于解析旧消息，不再生成。 */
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
): string {
  const allowed = targets.map((target) => `- ${target.adapterId} (${target.label}, model: ${target.modelId ?? CURRENT_FORMAT.defaultModel}, capabilities: ${target.capabilities.length === 0 ? 'none declared' : target.capabilities.join(', ')})`).join('\n')
  return [
    CURRENT_FORMAT.marker,
    `${CURRENT_FORMAT.taskPrefix}${task}`,
    CURRENT_FORMAT.agentsHeader,
    allowed,
    'First create a short role and step plan from the task semantics. Specify the target Agent, responsibility, and dependsOn for every step. The current Agent assigns implementation, testing, and review roles after understanding the task; the Host does not guess them.',
    'Then use the existing agent_subagent tool to delegate. Every subtask must use one of the stable adapterIds listed above and run in an independent child session. A dependent step must wait/read its prerequisite child session until it is completed. A failed subagent must be inspected with read/wait before it is recreated or taken over with send. The current Agent must report creation, running, completion, and failure states to the user; creating a child session does not mean the task is complete.',
  ].join('\n')
}

/** 只认以协议标记开头的整条消息；用户在正文里引用这段文字时保持原样。 */
export function parseDelegationInstruction(value: string): DelegationInstruction | undefined {
  const text = value.trimStart()
  const format = [CURRENT_FORMAT, LEGACY_FORMAT].find((item) => text.startsWith(`${item.marker}\n${item.taskPrefix}`))
  if (format === undefined) return undefined
  const header = `\n${format.agentsHeader}\n`
  // 任务是用户原文，可能多行；取最后一个标题行，避免任务里引用同样的标题时被截断。
  const headerStart = text.lastIndexOf(header)
  if (headerStart < 0) return undefined
  // 旧版 slash 命令会在任务前留下一个 `/`，它不是用户写的任务内容。
  const task = text.slice(format.marker.length + 1 + format.taskPrefix.length, headerStart).trim().replace(/^\/\s+/u, '')
  const targets: DelegationInstructionTarget[] = []
  for (const line of text.slice(headerStart + header.length).split('\n')) {
    const match = format.targetLine.exec(line.trim())
    if (match === null) break
    const adapterId = match[1] ?? ''
    const label = match[2] ?? ''
    const modelId = match[3]
    if (targets.some((item) => item.adapterId === adapterId)) continue
    targets.push({ adapterId, label, ...(modelId === undefined || modelId === format.defaultModel ? {} : { modelId }) })
  }
  return task === '' || targets.length === 0 ? undefined : { task, targets }
}
