/**
 * 委派目标在草稿中的稳定载体。
 *
 * 载体同时保留用户可见的 `@Agent` 文本和稳定 adapterId。HTML 注释部分在
 * DSH 的富文本渲染中不可见，但仍会随普通草稿序列化，Host 提交时会完整消费。
 */
import { delegationMention } from './delegation-instruction.js'

export interface DelegationCarrier {
  readonly version: 1 | 2 | 3 | 4
  readonly adapterId: string
  readonly label: string
  /** 用户明确选择的目标模型；v1 carrier 没有该字段。 */
  readonly modelId?: string
  readonly effortId?: string
  /** Custom CodingNS role slug selected via v3 role carrier. */
  readonly roleSlug?: string
}

const CARRIER_PREFIX = '<!--codingns:delegate:v1:'
const CARRIER_V2_PREFIX = '<!--codingns:delegate:v2:'
const CARRIER_V3_ROLE_PREFIX = '<!--codingns:delegate:v3:role:'
const CARRIER_V1_PATTERN = /<!--codingns:delegate:v1:([^:>]+):([^>]+)-->/gu
const MODEL_CARRIER_PATTERN = /<!--codingns:delegate:(?:v2:|v4:([^:>]+):)([^:>]+):([^:>]+):([^>]+)-->/gu
const CARRIER_V3_ROLE_PATTERN = /<!--codingns:delegate:v3:role:([^:>]+):([^>]+)-->/gu
const MALFORMED_CARRIER_PATTERN = /<!--codingns:delegate:[^>]*-->/gu

export interface ParsedDelegationCarriers {
  readonly carriers: readonly DelegationCarrier[]
  readonly text: string
  readonly inlineTask?: string
  readonly inlineMentions?: readonly string[]
  readonly errors: readonly string[]
  readonly found: boolean
}

export function encodeDelegationCarrier(adapterId: string, label: string, modelId?: string, effortId?: string): string {
  const normalizedId = adapterId.trim()
  const normalizedLabel = label.trim() || normalizedId
  const normalizedModel = modelId?.trim() || ''
  if (normalizedId === '') throw new Error('The delegation carrier adapterId cannot be empty.')
  if (normalizedModel !== '') {
    const prefix = effortId?.trim() ? `<!--codingns:delegate:v4:${encodeURIComponent(effortId.trim())}:` : CARRIER_V2_PREFIX
    return `@${normalizedLabel}${prefix}${encodeURIComponent(normalizedId)}:${encodeURIComponent(normalizedModel)}:${encodeURIComponent(normalizedLabel)}-->`
  }
  return `@${normalizedLabel}${CARRIER_PREFIX}${encodeURIComponent(normalizedId)}:${encodeURIComponent(normalizedLabel)}-->`
}

export function encodeRoleDelegationCarrier(roleSlug: string, label: string): string {
  const normalizedSlug = roleSlug.trim()
  const normalizedLabel = label.trim() || normalizedSlug
  if (normalizedSlug === '') throw new Error('The delegation carrier roleSlug cannot be empty.')
  return `@${normalizedLabel}${CARRIER_V3_ROLE_PREFIX}${encodeURIComponent(normalizedSlug)}:${encodeURIComponent(normalizedLabel)}-->`
}

export function insertDelegationCarrier(draft: string, adapterId: string, label: string, modelId?: string): string {
  const parsed = parseDelegationCarriers(draft)
  if (parsed.carriers.some((item) => item.roleSlug === undefined && item.adapterId === adapterId.trim())) return draft
  const carrier = encodeDelegationCarrier(adapterId, label, modelId)
  const trimmed = draft.trimEnd()
  return trimmed === '' ? carrier : `${trimmed} ${carrier}`
}

export function insertRoleDelegationCarrier(draft: string, roleSlug: string, label: string): string {
  const parsed = parseDelegationCarriers(draft)
  if (parsed.carriers.some((item) => item.roleSlug === roleSlug.trim())) return draft
  const carrier = encodeRoleDelegationCarrier(roleSlug, label)
  const trimmed = draft.trimEnd()
  return trimmed === '' ? carrier : `${trimmed} ${carrier}`
}

/** 解析并移除草稿中的全部委派 carrier；不依据显示名称猜测目标。 */
export function parseDelegationCarriers(input: string): ParsedDelegationCarriers {
  const text = typeof input === 'string' ? input : ''
  const carriers: DelegationCarrier[] = []
  const errors: string[] = []
  const ranges: Array<readonly [number, number, string?]> = []
  let found = false

  for (const match of text.matchAll(MODEL_CARRIER_PATTERN)) {
    found = true
    const effortId = decodePart(match[1])
    if (match[1] !== undefined && !effortId) errors.push('DELEGATE_CARRIER_INVALID: invalid effort')
    const rawId = match[2] ?? ''
    const rawModel = match[3] ?? ''
    const rawLabel = match[4] ?? ''
    const index = match.index ?? -1
    if (index < 0) continue
    let adapterId = ''
    let modelId = ''
    let label = ''
    try {
      adapterId = decodeURIComponent(rawId).trim()
      modelId = decodeURIComponent(rawModel).trim()
      label = decodeURIComponent(rawLabel).trim()
    } catch {
      errors.push('DELEGATE_CARRIER_INVALID: carrier encoding is corrupted')
    }
    if (adapterId === '' || modelId === '' || label === '') errors.push('DELEGATE_CARRIER_INVALID: carrier is missing a target identifier')
    const mention = label === '' ? '' : `@${label}`
    const start = mention !== '' && text.slice(Math.max(0, index - mention.length), index) === mention
      ? index - mention.length
      : index
    ranges.push([start, index + match[0].length, delegationMention(adapterId)])
    if (adapterId !== '' && modelId !== '' && label !== '' && !carriers.some((item) => item.adapterId === adapterId)) {
      carriers.push(effortId ? { version: 4, adapterId, label, modelId, effortId } : { version: 2, adapterId, label, modelId })
    }
  }

  for (const match of text.matchAll(CARRIER_V1_PATTERN)) {
    found = true
    const rawId = match[1] ?? ''
    const rawLabel = match[2] ?? ''
    const index = match.index ?? -1
    if (index < 0) continue
    let adapterId = ''
    let label = ''
    try {
      adapterId = decodeURIComponent(rawId).trim()
      label = decodeURIComponent(rawLabel).trim()
    } catch {
      errors.push('DELEGATE_CARRIER_INVALID: carrier encoding is corrupted')
    }
    if (adapterId === '' || label === '') errors.push('DELEGATE_CARRIER_INVALID: carrier is missing a target identifier')
    const mention = label === '' ? '' : `@${label}`
    const start = mention !== '' && text.slice(Math.max(0, index - mention.length), index) === mention
      ? index - mention.length
      : index
    ranges.push([start, index + match[0].length, delegationMention(adapterId)])
    if (adapterId !== '' && label !== '' && !carriers.some((item) => item.adapterId === adapterId)) {
      carriers.push({ version: 1, adapterId, label })
    }
  }

  for (const match of text.matchAll(CARRIER_V3_ROLE_PATTERN)) {
    found = true
    const rawSlug = match[1] ?? ''
    const rawLabel = match[2] ?? ''
    const index = match.index ?? -1
    if (index < 0) continue
    let roleSlug = ''
    let label = ''
    try {
      roleSlug = decodeURIComponent(rawSlug).trim()
      label = decodeURIComponent(rawLabel).trim()
    } catch {
      errors.push('DELEGATE_CARRIER_INVALID: carrier encoding is corrupted')
    }
    if (roleSlug === '' || label === '') errors.push('DELEGATE_CARRIER_INVALID: carrier is missing a target identifier')
    const mention = label === '' ? '' : `@${label}`
    const start = mention !== '' && text.slice(Math.max(0, index - mention.length), index) === mention
      ? index - mention.length
      : index
    ranges.push([start, index + match[0].length, delegationMention('', roleSlug)])
    if (roleSlug !== '' && label !== '' && !carriers.some((item) => item.roleSlug === roleSlug)) {
      carriers.push({ version: 3, adapterId: '', roleSlug, label })
    }
  }

  for (const match of text.matchAll(MALFORMED_CARRIER_PATTERN)) {
    const index = match.index ?? -1
    if (index < 0
      || /^<!--codingns:delegate:v1:[^:>]+:[^>]+-->$/u.test(match[0])
      || /^<!--codingns:delegate:(?:v2:|v4:[^:>]+:)[^:>]+:[^:>]+:[^>]+-->$/u.test(match[0])
      || /^<!--codingns:delegate:v3:role:[^:>]+:[^>]+-->$/u.test(match[0])) continue
    found = true
    errors.push('DELEGATE_CARRIER_INVALID: carrier format is not supported')
    ranges.push([index, index + match[0].length])
  }

  if (ranges.length === 0) return { carriers: [], text, errors, found }
  ranges.sort((a, b) => a[0] - b[0])
  let clean = ''
  let inline = ''
  const mentions: string[] = []
  let separated = false
  let cursor = 0
  for (const [start, end, mention] of ranges) {
    if (start < cursor) continue
    const gap = text.slice(cursor, start)
    // A contiguous group selects shared targets. Keep intervening instructions in place.
    if (cursor > 0 && gap.trim() !== '') separated = true
    clean += gap
    inline += gap + (mention ?? '')
    if (mention !== undefined) mentions.push(mention)
    cursor = end
  }
  clean += text.slice(cursor)
  return {
    carriers, text: clean.replace(/[ \t]{2,}/gu, ' ').trim(), errors, found,
    ...(separated ? { inlineTask: (inline + text.slice(cursor)).trim(), inlineMentions: mentions } : {}),
  }
}

export interface FoundDelegationCarrier {
  readonly start: number
  readonly end: number
  readonly adapterId: string
  readonly label: string
  readonly roleSlug?: string
}

function decodePart(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  try {
    const decoded = decodeURIComponent(value).trim()
    return decoded === '' ? undefined : decoded
  } catch {
    return undefined
  }
}

/**
 * 在已提交的消息文本里找下一个有效 carrier（含前面的 `@名称`），供时间线显示成 Agent chip。
 * 编码损坏的 carrier 不算，原样保留，避免误删用户内容。
 */
export function findDelegationCarrier(text: string, from: number): FoundDelegationCarrier | undefined {
  let best: FoundDelegationCarrier | undefined
  const collect = (pattern: RegExp, labelGroup: number, adapterGroup = 1): void => {
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? -1
      const adapterId = decodePart(match[adapterGroup])
      const label = decodePart(match[labelGroup])
      if (index < 0 || adapterId === undefined || label === undefined) continue
      const mention = `@${label}`
      const withMention = index >= mention.length && text.slice(index - mention.length, index) === mention
      const start = withMention && index - mention.length >= from ? index - mention.length : index
      if (start < from || (best !== undefined && best.start <= start)) continue
      best = { start, end: index + match[0].length, adapterId, label }
    }
  }
  const collectRole = (pattern: RegExp): void => {
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? -1
      const roleSlug = decodePart(match[1])
      const label = decodePart(match[2])
      if (index < 0 || roleSlug === undefined || label === undefined) continue
      const mention = `@${label}`
      const withMention = index >= mention.length && text.slice(index - mention.length, index) === mention
      const start = withMention && index - mention.length >= from ? index - mention.length : index
      if (start < from || (best !== undefined && best.start <= start)) continue
      best = { start, end: index + match[0].length, adapterId: '', roleSlug, label }
    }
  }
  collect(CARRIER_V1_PATTERN, 2)
  collect(MODEL_CARRIER_PATTERN, 4, 2)
  collectRole(CARRIER_V3_ROLE_PATTERN)
  return best
}
