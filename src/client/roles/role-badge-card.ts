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
 * 角色卡片：紧凑的两行列表项——头像 + 名称/运行环境 + 一行简介。
 *
 * 外观对齐 DSH 设置页的模块卡片：无描边、无阴影、浅灰填充，悬停只加深底色。
 * 编辑 / 复制 / 删除平时隐藏，悬停或键盘聚焦卡片时出现（触屏设备常显）。
 * 角色主题色只用名称前的小圆点表达。
 */
export function RoleBadgeCard(props: RoleBadgeCardProps): ReactElement {
  const { role, labels, preview = false } = props
  const palette = ROLE_ACCENT_PALETTE[role.accentColor] ?? ROLE_ACCENT_PALETTE.mist
  const avatarSrc = roleAvatarUrl(role.avatar)
  const providerLogo = providerIconUrl(role.adapterId)
  const adapterName = role.adapterLabel || role.adapterId
  const runtimeTitle = [adapterName, role.modelId, role.modelId ? role.effortId : undefined].filter(Boolean).join(' · ')
  // 有 Agent 图标时，图标已经说明是哪个 Agent，这一行只写模型，避免在卡片宽度内被截断。
  const runtimeLabel = providerLogo && role.modelId
    ? [role.modelId, role.effortId].filter(Boolean).join(' · ')
    : runtimeTitle
  const isFast = role.serviceTierId === 'priority'
  const interactive = !preview && props.onEdit !== undefined
  const showActions = !preview && Boolean(props.onEdit || props.onDuplicate || props.onDelete)
  const description = role.description.trim()

  const stopAnd = (handler?: () => void) => (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    handler?.()
  }

  const action = (
    key: string,
    label: string | undefined,
    handler: (() => void) | undefined,
    icon: ReactElement,
    danger = false,
  ): ReactElement | null => (handler && label
    ? createElement('button', {
        key,
        type: 'button',
        className: 'codingns-role-icon-btn',
        'data-size': 'sm',
        ...(danger ? { 'data-tone': 'danger' } : {}),
        title: label,
        'aria-label': label,
        onClick: stopAnd(handler),
      }, icon)
    : null)

  return createElement('article', {
    className: preview ? 'codingns-role-card codingns-role-card-preview' : 'codingns-role-card',
    'data-codingns-role-card': role.slug || 'draft',
    ...(interactive ? { 'data-interactive': '' } : {}),
    onClick: interactive ? props.onEdit : undefined,
  },
    createElement('img', {
      src: avatarSrc,
      alt: role.name.trim() || labels.avatarAlt,
      style: {
        width: 40,
        height: 40,
        flex: '0 0 40px',
        borderRadius: 'var(--dsw-radius-sm, 8px)',
        objectFit: 'cover',
        display: 'block',
        background: dshThemeColor.cardBackground,
      },
    }),

    createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 auto' } },
      // 第一行：主题色圆点 + 名称 + 运行环境；空间不够时先截断运行环境，名称尽量完整。
      createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
        createElement('span', {
          'aria-hidden': true,
          style: { width: 7, height: 7, flex: '0 0 7px', borderRadius: '50%', background: palette.accent },
        }),
        createElement('strong', {
          title: role.slug ? `${role.name.trim() || labels.untitled} (@${role.slug})` : undefined,
          style: {
            flex: '0 1 auto',
            minWidth: 0,
            fontSize: uiFontSize(14),
            lineHeight: '20px',
            fontWeight: 600,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        }, role.name.trim() || labels.untitled),
        createElement('span', {
          title: runtimeTitle,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            flex: '0 100 auto',
            minWidth: 0,
            marginLeft: 4,
            fontSize: uiFontSize(12),
            lineHeight: '18px',
            color: dshThemeColor.labelTertiary,
          },
        },
          providerLogo
            ? createElement('img', {
                src: providerLogo,
                alt: '',
                'aria-hidden': true,
                style: { width: 12, height: 12, flex: '0 0 12px', objectFit: 'contain', display: 'block' },
              })
            : null,
          createElement('span', {
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
          }, runtimeLabel),
          isFast
            ? createElement('span', {
                title: labels.fastShort,
                'aria-label': labels.fastShort,
                style: { display: 'inline-flex', alignItems: 'center', flex: 'none' },
              }, createElement(BoltIcon, { size: 11 }))
            : null,
        ),
      ),
      // 第二行：简介只显示一行，超出截断，完整内容放在悬停提示里。
      createElement('p', {
        title: description || undefined,
        style: {
          margin: 0,
          fontSize: uiFontSize(13),
          lineHeight: '20px',
          color: description ? dshThemeColor.labelSecondary : dshThemeColor.labelTertiary,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        },
      }, description || labels.emptyDescription),
    ),

    showActions
      ? createElement('div', { className: 'codingns-role-card-actions' },
          action('edit', labels.edit, props.onEdit, createElement(EditIcon, { size: 14 })),
          action('duplicate', labels.duplicate, props.onDuplicate, createElement(CopyIcon, { size: 14 })),
          action('delete', labels.delete, props.onDelete, createElement(TrashIcon, { size: 14 }), true),
        )
      : null,
  )
}
