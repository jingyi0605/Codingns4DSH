/**
 * Minimal, strict YAML frontmatter parser and serializer for `<slug>.md` role files.
 *
 * Only flat `key: scalar` fields are allowed in role frontmatter; the Markdown body
 * after the closing `---` fence is preserved verbatim.
 */

export interface ParsedRoleMarkdown {
  readonly frontmatter: Readonly<Record<string, string>>
  readonly body: string
}

export function parseRoleMarkdown(source: string): ParsedRoleMarkdown {
  const normalized = source.replace(/\r\n/gu, '\n')
  if (!normalized.startsWith('---\n')) {
    throw new Error('Role Markdown file must start with a YAML frontmatter block (`---`).')
  }
  const endMarkerIndex = normalized.indexOf('\n---', 4)
  if (endMarkerIndex < 0) {
    throw new Error('Role Markdown frontmatter is missing its closing `---` delimiter.')
  }
  const afterClose = endMarkerIndex + 4
  if (afterClose < normalized.length && normalized[afterClose] !== '\n') {
    throw new Error('Role Markdown frontmatter closing `---` must occupy its own line.')
  }
  const headerBlock = normalized.slice(4, endMarkerIndex)
  const rawBody = normalized.slice(afterClose + (normalized[afterClose] === '\n' ? 1 : 0))
  const body = rawBody.startsWith('\n') ? rawBody.slice(1) : rawBody

  const frontmatter: Record<string, string> = {}
  for (const rawLine of headerBlock.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const colon = line.indexOf(':')
    if (colon <= 0) {
      throw new Error(`Invalid frontmatter line: ${line.slice(0, 64)}`)
    }
    const key = line.slice(0, colon).trim()
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/u.test(key)) {
      throw new Error(`Invalid frontmatter key: ${key}`)
    }
    const rawValue = line.slice(colon + 1).trim()
    frontmatter[key] = decodeYamlScalar(rawValue)
  }
  return { frontmatter, body }
}

export function stringifyRoleMarkdown(
  frontmatter: Readonly<Record<string, string | undefined>>,
  body: string,
): string {
  const lines = ['---']
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value === undefined || value === '') continue
    lines.push(`${key}: ${encodeYamlScalar(value)}`)
  }
  lines.push('---', '')
  const trimmedBody = body.replace(/\r\n/gu, '\n')
  return `${lines.join('\n')}${trimmedBody}${trimmedBody.endsWith('\n') || trimmedBody === '' ? '' : '\n'}`
}

function decodeYamlScalar(raw: string): string {
  if (raw === '' || raw === '~' || raw === 'null') return ''
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      const parsed = JSON.parse(raw)
      return typeof parsed === 'string' ? parsed : raw.slice(1, -1)
    } catch {
      return raw.slice(1, -1)
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1).replaceAll("''", "'")
  }
  return raw
}

function encodeYamlScalar(value: string): string {
  const singleLine = value.replace(/[\r\n]+/gu, ' ').trim()
  if (
    singleLine === ''
    || /^[-?:,[\]{}#&*!|>'"%@`]/u.test(singleLine)
    || /[:#]\s|\s#$/u.test(singleLine)
    || /^(?:true|false|null|yes|no|on|off|~)$/iu.test(singleLine)
    || /^\s|\s$/u.test(singleLine)
  ) {
    return JSON.stringify(singleLine)
  }
  return singleLine
}
