export const DELEGATION_INSTRUCTION_MARKER = '[CodingNS delegation instructions]'
export const DELEGATION_ATTACHMENT_NOTICE = 'Attachments from this message are automatically forwarded with the first task message to each authorized child session.'

const ATTACHMENT_NOTICES = new Set([
  DELEGATION_ATTACHMENT_NOTICE,
  'Attachments from this message are automatically included in the initial prompt of each authorized child session.',
  '这条消息的附件会自动随首条任务消息发送给每个已授权的子会话。',
])
const ENGLISH_INSTRUCTION = /^\s*\[CodingNS delegation instructions\][ \t]*\r?\nTask:[ \t]*([\s\S]*?)\r?\nAllowed external Agents:[ \t]*\r?\n/du
const CHINESE_INSTRUCTION = /^\s*\[CodingNS 委派指令\][ \t]*\r?\n任务：[ \t]*([\s\S]*?)\r?\n允许使用的外部 Agent：[ \t]*\r?\n/du
const TITLE_MARKER = /^\s*\[CodingNS (?:delegation instructions|委派指令)\](?=\s|\.{3}|…|$)/u
const TITLE_PROTOCOL_LINES = ['Allowed external Agents:', '允许使用的外部 Agent：', ...ATTACHMENT_NOTICES]

/** Read current and legacy instructions from durable user messages. */
export function parseDelegationInstruction(value: string): {
  readonly task: string
  readonly targetLines: readonly string[]
  withTask(task: string): string
} | undefined {
  const match = ENGLISH_INSTRUCTION.exec(value) ?? CHINESE_INSTRUCTION.exec(value)
  if (match === null) return undefined
  const body = match[1]!.trimEnd()
  const lastBreak = body.lastIndexOf('\n')
  const taskText = ATTACHMENT_NOTICES.has(body.slice(lastBreak + 1).trim()) ? body.slice(0, Math.max(0, lastBreak)).trimEnd() : body
  const task = taskText.trim().replace(/^\/\s+/u, '').replaceAll('\r\n', '\n').trim()
  const targetLines: string[] = []
  for (const line of value.slice(match[0].length).split(/\r?\n/u)) {
    if (!line.startsWith('- ')) break
    targetLines.push(line)
  }
  if (task === '' || targetLines.length === 0) return undefined
  const start = match.indices![1]![0]
  return { task, targetLines, withTask: translated => value.slice(0, start) + translated + value.slice(start + taskText.length) }
}

/** An empty result means the stored title contains only delegation protocol text. */
export function extractDelegationTitle(value: string): string | undefined {
  const instruction = parseDelegationInstruction(value)
  if (instruction !== undefined) return instruction.task
  const marker = TITLE_MARKER.exec(value)
  if (marker === null) return undefined
  const taskLabel = /^\s*(?:Task:|任务：)\s*/u.exec(value.slice(marker[0].length))
  if (taskLabel === null) return ''
  const title = value.slice(marker[0].length + taskLabel[0].length).trim().replace(/\s+/gu, ' ')
  for (const boundary of title.matchAll(/(?:^| )(?=Allowed |允许使用|Attachments |这条消息)/gu)) {
    const rest = title.slice(boundary.index + boundary[0].length)
    const fragment = rest.replace(/(?:\.{3}|…)$/u, '').trimEnd()
    if (TITLE_PROTOCOL_LINES.some(line => rest.startsWith(line) || line.startsWith(fragment))) {
      return title.slice(0, boundary.index).trimEnd()
    }
  }
  return title
}
