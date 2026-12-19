import {
  ROLE_ACCENT_COLORS,
  ROLE_ACCENT_PALETTE,
  createRoleSnapshot,
  type AgentRole,
  type RoleAccentColor,
  type SessionRoleSnapshot,
} from '../../shared/contracts/agent-role.js'

export const ROLE_ACCENT_ATTR = 'data-codingns-role-accent'
export const ROLE_WORKING_ATTR = 'data-codingns-role-working'
export const ROLE_COMPOSER_PULSE_KEYFRAME = 'codingns4dsh-role-composer-pulse'

export interface RoleComposerSessionState {
  readonly running?: boolean | undefined
  readonly awaitingFirstTurn?: boolean | undefined
}

export interface ResolveRoleComposerInput {
  readonly selectionRoleSlug?: string | undefined
  readonly selectionRoleSnapshot?: SessionRoleSnapshot | undefined
  readonly cachedRoleSnapshot?: SessionRoleSnapshot | undefined
  readonly roles: readonly AgentRole[]
  readonly session?: RoleComposerSessionState | undefined
}

export interface RoleComposerState {
  readonly roleSlug?: string
  readonly roleSnapshot?: SessionRoleSnapshot
  readonly accentColor?: RoleAccentColor
  readonly working: boolean
}

export function isRoleSessionWorking(session: RoleComposerSessionState | undefined): boolean {
  return session?.running === true || session?.awaitingFirstTurn === true
}

/**
 * Resolve the visual role state for a session's composer card.
 *
 * Prefers the live role's `accentColor` from the roles store so color edits in
 * Role Management immediately reflect in open sessions, while falling back to
 * the immutable `roleSnapshot` if the role has since been deleted.
 */
export function resolveRoleComposerState(input: ResolveRoleComposerInput): RoleComposerState {
  const roleSlug = input.selectionRoleSlug || input.selectionRoleSnapshot?.slug || input.cachedRoleSnapshot?.slug
  const activeRole = roleSlug
    ? input.roles.find((role) => role.slug === roleSlug)
    : undefined
  const roleSnapshot = input.selectionRoleSnapshot
    ?? input.cachedRoleSnapshot
    ?? (activeRole ? createRoleSnapshot(activeRole) : undefined)
  const accentColor = activeRole?.accentColor ?? roleSnapshot?.accentColor
  const working = accentColor !== undefined && isRoleSessionWorking(input.session)

  return {
    ...(roleSlug ? { roleSlug } : {}),
    ...(roleSnapshot ? { roleSnapshot } : {}),
    ...(accentColor ? { accentColor } : {}),
    working,
  }
}

/**
 * Build CSS rules that link each role's accent palette to `[data-composer-card]`:
 * - Idle role session: subtle tinted border & ambient shadow.
 * - Working role session (`running` / `awaitingFirstTurn`): smooth pulsing border
 *   and glow alternating between the role's primary and secondary accent stops.
 */
export function buildRoleComposerAccentCss(): string {
  const cardSelector = `[data-composer-card]:not([class*="_cardWorkspaceTrigger"])`
  const hasAccent = `${cardSelector}:has([${ROLE_ACCENT_ATTR}])`
  const hasWorking = `${cardSelector}:has([${ROLE_ACCENT_ATTR}][${ROLE_WORKING_ATTR}="true"])`

  const paletteBindings = ROLE_ACCENT_COLORS.map((color) => {
    const palette = ROLE_ACCENT_PALETTE[color]
    return `${cardSelector}:has([${ROLE_ACCENT_ATTR}="${color}"]){--codingns-role-accent:${palette.accent};--codingns-role-accent-end:${palette.accentEnd}}`
  })

  return [
    ...paletteBindings,
    `${hasAccent}{`
      + '--codingns-role-idle-ring:color-mix(in srgb,var(--codingns-role-accent) 34%,var(--dsw-alias-border-l2));'
      + '--codingns-role-idle-glow:color-mix(in srgb,var(--codingns-role-accent) 8%,rgba(0,0,0,0.03));'
      + '--codingns-role-pulse-ring-low:color-mix(in srgb,var(--codingns-role-accent) 48%,var(--dsw-alias-border-l2));'
      + '--codingns-role-pulse-halo-low:color-mix(in srgb,var(--codingns-role-accent) 10%,transparent);'
      + '--codingns-role-pulse-glow-low:color-mix(in srgb,var(--codingns-role-accent) 14%,rgba(0,0,0,0.03));'
      + '--codingns-role-pulse-ring-high:color-mix(in srgb,var(--codingns-role-accent-end) 88%,var(--codingns-role-accent));'
      + '--codingns-role-pulse-halo-high:color-mix(in srgb,var(--codingns-role-accent) 24%,transparent);'
      + '--codingns-role-pulse-glow-high:color-mix(in srgb,var(--codingns-role-accent-end) 30%,transparent);'
      + '--dsw-elevation-stroke-color:var(--codingns-role-idle-ring);'
      + 'box-shadow:0 0 0 1px var(--codingns-role-idle-ring),0 4px 16px 0 var(--codingns-role-idle-glow),0 0 24px 0 rgba(0,0,0,0.03);'
      + 'transition:box-shadow 220ms ease'
      + '}',
    `body[data-ds-dark-theme] ${hasAccent}{`
      + '--codingns-role-idle-ring:color-mix(in srgb,var(--codingns-role-accent) 46%,var(--dsw-alias-border-l2));'
      + '--codingns-role-idle-glow:color-mix(in srgb,var(--codingns-role-accent) 14%,transparent);'
      + '--codingns-role-pulse-ring-low:color-mix(in srgb,var(--codingns-role-accent) 56%,var(--dsw-alias-border-l2));'
      + '--codingns-role-pulse-halo-low:color-mix(in srgb,var(--codingns-role-accent) 14%,transparent);'
      + '--codingns-role-pulse-glow-low:color-mix(in srgb,var(--codingns-role-accent) 18%,transparent);'
      + '--codingns-role-pulse-ring-high:color-mix(in srgb,var(--codingns-role-accent-end) 96%,var(--codingns-role-accent));'
      + '--codingns-role-pulse-halo-high:color-mix(in srgb,var(--codingns-role-accent) 32%,transparent);'
      + '--codingns-role-pulse-glow-high:color-mix(in srgb,var(--codingns-role-accent-end) 40%,transparent)'
      + '}',
    `@keyframes ${ROLE_COMPOSER_PULSE_KEYFRAME}{0%,100%{opacity:0}50%{opacity:1}}`,
    `${hasWorking}{position:relative;--dsw-elevation-stroke-color:var(--codingns-role-pulse-ring-high);`
      + 'box-shadow:0 0 0 1.25px var(--codingns-role-pulse-ring-low),0 0 0 3px var(--codingns-role-pulse-halo-low),0 4px 18px 0 var(--codingns-role-pulse-glow-low)}',
    `${hasWorking}::after{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;`
      + 'box-shadow:0 0 0 1.75px var(--codingns-role-pulse-ring-high),0 0 0 4.5px var(--codingns-role-pulse-halo-high),0 0 22px 2px var(--codingns-role-pulse-glow-high);'
      + `opacity:0;will-change:opacity;animation:${ROLE_COMPOSER_PULSE_KEYFRAME} 1.8s ease-in-out infinite}`,
    '@media (prefers-reduced-motion:reduce){'
      + `${hasWorking}{transition:none;box-shadow:0 0 0 1.5px var(--codingns-role-pulse-ring-high),0 0 0 3.5px var(--codingns-role-pulse-halo-high),0 4px 18px 0 var(--codingns-role-pulse-glow-low)}`
      + `${hasWorking}::after{animation:none;opacity:0;will-change:auto}}`,
  ].join('')
}
