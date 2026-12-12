import { createElement } from 'react'
import type { MouseEvent, ReactElement } from 'react'
import {
  ROLE_ACCENT_PALETTE,
  roleAvatarUrl,
  type RoleAccentColor,
  type RoleAvatar,
} from '../../shared/contracts/agent-role.js'
import { providerIconUrl } from '../provider-icons.js'
import { dshThemeColor } from '../theme.js'
import { uiFontSize } from '../font-scale.js'
import { BoltIcon, CopyIcon, EditIcon, TrashIcon } from './icons.js'

export interface RoleBadgeCardData {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly avatar: RoleAvatar
  readonly accentColor: RoleAccentColor
  readonly adapterId: string
  readonly adapterLabel?: string
  readonly modelId?: string
  readonly effortId?: string
  readonly serviceTierId?: string
}

export interface RoleBadgeCardLabels {
  readonly untitled: string
  readonly emptyDescription: string
  readonly avatarAlt: string
  readonly fastShort: string
  readonly edit?: string
  readonly duplicate?: string
  readonly delete?: string
}

export interface RoleBadgeCardProps {
  readonly role: RoleBadgeCardData
  readonly labels: RoleBadgeCardLabels
  readonly preview?: boolean
  readonly onEdit?: () => void
  readonly onDuplicate?: () => void
  readonly onDelete?: () => void
}

/**
 * Elevated studio role card with dual-stop accent banner, soft ambient corner glow,
 * framed avatar + Agent brand corner badge, concise 2-line summary, and compact action bar.
 */
export function RoleBadgeCard(props: RoleBadgeCardProps): ReactElement {
  const { role, labels, preview = false } = props
  const palette = ROLE_ACCENT_PALETTE[role.accentColor] ?? ROLE_ACCENT_PALETTE.mist
  const avatarSrc = roleAvatarUrl(role.avatar)
  const providerLogo = providerIconUrl(role.adapterId)
  const adapterName = role.adapterLabel || role.adapterId
  const runtimeLabel = role.modelId
    ? `${role.modelId}${role.effortId ? ` · ${role.effortId}` : ''}`
    : adapterName
  const isFast = role.serviceTierId === 'priority'

  const stopAnd = (handler?: () => void) => (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    handler?.()
  }

  return createElement('article', {
    className: preview ? 'codingns-role-card codingns-role-card-preview' : 'codingns-role-card',
    'data-codingns-role-card': role.slug || 'draft',
    onClick: !preview ? props.onEdit : undefined,
    style: {
      position: 'relative',
      display: 'flex',
      flexDirection: 'column',
      gap: 11,
      padding: '18px 15px 13px',
      borderRadius: 15,
      border: `1px solid color-mix(in srgb, ${palette.accent} 22%, ${dshThemeColor.border})`,
      background: dshThemeColor.menuBackground,
      color: dshThemeColor.labelPrimary,
      minWidth: 0,
      boxSizing: 'border-box',
      overflow: 'hidden',
      boxShadow: preview
        ? '0 6px 18px rgba(15,23,42,0.06)'
        : '0 2px 8px rgba(15,23,42,0.04)',
      cursor: !preview && props.onEdit ? 'pointer' : 'default',
      transition: 'transform 160ms ease, box-shadow 160ms ease, border-color 160ms ease',
    },
  },
    // Clean solid top accent bar
    createElement('div', {
      'aria-hidden': true,
      style: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        height: 3.5,
        background: palette.accent,
      },
    }),

    // Header: elevated avatar (with Agent corner brand ring) + role title
    createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 } },
      createElement('div', { style: { position: 'relative', width: 50, height: 50, flex: '0 0 50px' } },
        createElement('div', {
          style: {
            width: 50,
            height: 50,
            borderRadius: 14,
            overflow: 'hidden',
            border: `1.5px solid color-mix(in srgb, ${palette.accent} 28%, ${dshThemeColor.border})`,
            background: dshThemeColor.surfaceSubtle,
            boxShadow: '0 2px 8px rgba(15,23,42,0.07)',
          },
        }, createElement('img', {
          src: avatarSrc,
          alt: role.name.trim() || labels.avatarAlt,
          style: { width: '100%', height: '100%', objectFit: 'cover', display: 'block' },
        })),
        providerLogo
          ? createElement('span', {
              title: adapterName,
              style: {
                position: 'absolute',
                right: -4,
                bottom: -4,
                width: 21,
                height: 21,
                borderRadius: '50%',
                background: dshThemeColor.menuBackground,
                border: `1.5px solid color-mix(in srgb, ${palette.accent} 32%, ${dshThemeColor.border})`,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 2px 6px rgba(15,23,42,0.16)',
              },
            }, createElement('img', {
              src: providerLogo,
              alt: '',
              'aria-hidden': true,
              style: { width: 13, height: 13, objectFit: 'contain', display: 'block' },
            }))
          : null,
      ),
      createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 auto' } },
        createElement('strong', {
          title: role.slug ? `${role.name.trim() || labels.untitled} (@${role.slug})` : undefined,
          style: {
            fontSize: uiFontSize(15),
            lineHeight: '21px',
            fontWeight: 650,
            letterSpacing: '-0.01em',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        }, role.name.trim() || labels.untitled),
        createElement('span', {
          style: {
            width: 24,
            height: 2.5,
            borderRadius: 999,
            background: palette.accent,
            opacity: 0.72,
          },
        }),
      ),
    ),

    // Description (clean 2-line clamp)
    createElement('p', {
      style: {
        margin: 0,
        fontSize: uiFontSize(12.2),
        lineHeight: '18px',
        color: dshThemeColor.labelSecondary,
        minHeight: 36,
        display: '-webkit-box',
        WebkitLineClamp: 2,
        WebkitBoxOrient: 'vertical',
        overflow: 'hidden',
      },
    }, role.description.trim() || labels.emptyDescription),

    // Single-row compact footer: luminous tinted runtime pill on left, sleek icon actions on right
    createElement('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        paddingTop: 10,
        borderTop: `1px solid color-mix(in srgb, ${palette.accent} 14%, ${dshThemeColor.border})`,
        minWidth: 0,
      },
    },
      createElement('span', {
        title: `${adapterName}${role.modelId ? ` · ${role.modelId}` : ''}`,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          minWidth: 0,
          maxWidth: '100%',
          padding: '3px 9px 3px 6px',
          borderRadius: 999,
          fontSize: uiFontSize(11.2),
          fontWeight: 600,
          background: `color-mix(in srgb, ${palette.accent} 12%, transparent)`,
          border: `1px solid color-mix(in srgb, ${palette.accent} 24%, transparent)`,
          color: `color-mix(in srgb, ${palette.accent} 86%, ${dshThemeColor.labelPrimary})`,
        },
      },
        providerLogo
          ? createElement('img', {
              src: providerLogo,
              alt: '',
              'aria-hidden': true,
              style: { width: 13.5, height: 13.5, flex: '0 0 13.5px', objectFit: 'contain', display: 'block' },
            })
          : null,
        createElement('span', {
          style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
        }, runtimeLabel),
        isFast
          ? createElement('span', {
              title: labels.fastShort,
              style: { display: 'inline-flex', alignItems: 'center', flex: 'none' },
            }, createElement(BoltIcon, { size: 11 }))
          : null,
      ),

      !preview && (props.onEdit || props.onDuplicate || props.onDelete)
        ? createElement('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 3, flex: 'none' } },
            props.onEdit && labels.edit
              ? createElement('button', {
                  type: 'button',
                  className: 'codingns-role-icon-btn',
                  title: labels.edit,
                  'aria-label': labels.edit,
                  onClick: stopAnd(props.onEdit),
                  style: cardIconBtnStyle,
                }, createElement(EditIcon, { size: 13.5 }))
              : null,
            props.onDuplicate && labels.duplicate
              ? createElement('button', {
                  type: 'button',
                  className: 'codingns-role-icon-btn',
                  title: labels.duplicate,
                  'aria-label': labels.duplicate,
                  onClick: stopAnd(props.onDuplicate),
                  style: cardIconBtnStyle,
                }, createElement(CopyIcon, { size: 13.5 }))
              : null,
            props.onDelete && labels.delete
              ? createElement('button', {
                  type: 'button',
                  className: 'codingns-role-icon-btn codingns-role-icon-btn-danger',
                  title: labels.delete,
                  'aria-label': labels.delete,
                  onClick: stopAnd(props.onDelete),
                  style: cardIconBtnStyle,
                }, createElement(TrashIcon, { size: 13.5 }))
              : null,
          )
        : null,
    ),
  )
}

const cardIconBtnStyle = {
  width: 28,
  height: 28,
  padding: 0,
  borderRadius: 8,
  border: 'none',
  background: 'transparent',
  color: dshThemeColor.labelSecondary,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: 'pointer',
  transition: 'background 140ms ease, color 140ms ease, transform 140ms ease',
} as const
