import { ROLE_SVG_AVATAR_MAX_BYTES } from '../../shared/contracts/agent-role.js'

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'circle',
  'ellipse',
  'rect',
  'polygon',
  'polyline',
  'line',
  'defs',
  'lineargradient',
  'radialgradient',
  'stop',
  'clippath',
  'title',
])

const ALLOWED_SVG_ATTRS = new Set([
  'xmlns',
  'viewbox',
  'width',
  'height',
  'id',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'opacity',
  'transform',
  'd',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'fx',
  'fy',
  'points',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientunits',
  'gradienttransform',
  'clip-path',
  'clip-rule',
])

const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /<!doctype/iu,
  /<!entity/iu,
  /<\?xml-stylesheet/iu,
  /<\s*(?:script|foreignobject|iframe|object|embed|image|use|style|animate|animatetransform|animatemotion|set|mpath|handler|audio|video|link|meta)\b/iu,
  /\bon[a-z0-9_-]+\s*=/iu,
  /\b(?:javascript|vbscript|data)\s*:/iu,
  /expression\s*\(/iu,
  /@import/iu,
]

export type SvgSanitizeResult =
  | { readonly ok: true; readonly svg: string }
  | { readonly ok: false; readonly reason: string }

/**
 * Extract and strictly validate a static vector SVG avatar from untrusted LLM or file text.
 *
 * Only geometric primitives and local gradients/clipPaths are permitted. Any active content,
 * external references, or disallowed tags/attributes cause immediate rejection.
 */
export function sanitizeRoleAvatarSvg(raw: string): SvgSanitizeResult {
  const stripped = raw
    .trim()
    .replace(/^```(?:svg|xml|html)?\s*\n?/iu, '')
    .replace(/\n?```\s*$/u, '')
    .trim()

  const start = stripped.search(/<svg\b/iu)
  const endMatch = /<\/svg\s*>/iu.exec(stripped)
  if (start < 0 || endMatch === null) {
    return { ok: false, reason: 'No complete <svg>...</svg> element was found.' }
  }
  const candidate = stripped.slice(start, endMatch.index + endMatch[0].length)
  if (Buffer.byteLength(candidate, 'utf8') > ROLE_SVG_AVATAR_MAX_BYTES) {
    return { ok: false, reason: `SVG exceeds the ${ROLE_SVG_AVATAR_MAX_BYTES} byte limit.` }
  }
  if (candidate.includes('\0')) {
    return { ok: false, reason: 'SVG contains NUL bytes.' }
  }
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(candidate)) {
      return { ok: false, reason: 'SVG contains forbidden active or external content.' }
    }
  }

  // Strip XML comments before strict tag/attribute validation.
  const withoutComments = candidate.replace(/<!--[\s\S]*?-->/gu, '')
  const tagPattern = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/gu
  let tagCount = 0
  let match: RegExpExecArray | null
  while ((match = tagPattern.exec(withoutComments)) !== null) {
    tagCount += 1
    if (tagCount > 256) {
      return { ok: false, reason: 'SVG exceeds the maximum element count (256).' }
    }
    const full = match[0]
    const tagName = (match[1] ?? '').toLowerCase()
    const rawAttrs = match[2] ?? ''
    if (!ALLOWED_SVG_TAGS.has(tagName)) {
      return { ok: false, reason: `Disallowed SVG tag <${tagName}>.` }
    }
    if (full.startsWith('</')) continue
    const attrCheck = validateAttributes(rawAttrs)
    if (!attrCheck.ok) return attrCheck
  }
  if (tagCount === 0) {
    return { ok: false, reason: 'SVG contains no valid elements.' }
  }

  let normalized = withoutComments
  if (!/\bxmlns\s*=/iu.test(normalized)) {
    normalized = normalized.replace(/<svg\b/iu, '<svg xmlns="http://www.w3.org/2000/svg"')
  }
  if (!/\bviewBox\s*=/iu.test(normalized)) {
    normalized = normalized.replace(/<svg\b/iu, '<svg viewBox="0 0 128 128"')
  }
  return { ok: true, svg: `${normalized}\n` }
}

function validateAttributes(rawAttrs: string): SvgSanitizeResult {
  const cleaned = rawAttrs.replace(/\/\s*$/u, '').trim()
  if (cleaned === '') return { ok: true, svg: '' }
  const attrPattern = /([a-zA-Z][a-zA-Z0-9:_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu
  let consumed = ''
  let match: RegExpExecArray | null
  while ((match = attrPattern.exec(cleaned)) !== null) {
    consumed += match[0]
    const name = (match[1] ?? '').toLowerCase()
    const value = (match[2] ?? match[3] ?? '').trim()
    if (!ALLOWED_SVG_ATTRS.has(name)) {
      return { ok: false, reason: `Disallowed SVG attribute "${name}".` }
    }
    if (name === 'xmlns') {
      if (value !== 'http://www.w3.org/2000/svg') {
        return { ok: false, reason: 'SVG xmlns must be http://www.w3.org/2000/svg.' }
      }
      continue
    }
    if (/https?:\/\//iu.test(value)) {
      return { ok: false, reason: `External URL is forbidden in attribute "${name}".` }
    }
    if (/url\s*\(/iu.test(value) && !/^url\(\s*#[a-zA-Z0-9_-]+\s*\)$/u.test(value)) {
      return { ok: false, reason: `Disallowed url() reference in attribute "${name}".` }
    }
  }
  if (cleaned.replace(attrPattern, '').trim() !== '') {
    return { ok: false, reason: 'Malformed SVG attributes.' }
  }
  return { ok: true, svg: consumed }
}
