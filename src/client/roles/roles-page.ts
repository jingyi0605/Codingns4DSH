import { createElement, useEffect, useMemo, useState } from 'react'
import type { ChangeEvent, ReactElement } from 'react'
import {
  BUILTIN_ROLE_AVATAR_IDS,
  ROLE_ACCENT_COLORS,
  type AgentRole,
} from '../../shared/contracts/agent-role.js'
import type { CodingNsCliAdapterDescriptor } from '../../shared/contracts/cli-adapter.js'
import type { CodingNsRpcClient } from '../features/types.js'
import { adapterCatalogWithDsh, callCliRpc } from '../cli-catalog.js'
import { useCodingNsTranslator, type CodingNsLocale, type CodingNsTranslator } from '../locale.js'
import * as agentRolesDictionary from '../locales/agentRoles.js'
import { providerIconUrl } from '../provider-icons.js'
import {
  dshSettingsPageStyle,
  dshSettingsPrimaryButtonStyle,
  dshSettingsTitleStyle,
  dshThemeColor,
} from '../theme.js'
import { uiFontSize } from '../font-scale.js'
import { deleteRoleRpc, saveRoleRpc } from './api.js'
import { FolderIcon, PlusIcon, RefreshIcon, RoleBadgeNavIcon, SearchIcon, SparklesIcon } from './icons.js'
import { RoleBadgeCard } from './role-badge-card.js'
import { RoleEditorDrawer } from './role-editor-drawer.js'
import { refreshAgentRoles, useAgentRoles } from './store.js'

const ROLES_STYLE_ID = 'codingns4dsh-roles-style'

function ensureRolesStyles(): void {
  if (typeof document === 'undefined') return
  const existing = document.querySelector(`style[data-plugin-css="${ROLES_STYLE_ID}"]`)
  const css = [
    '.codingns-role-card:not(.codingns-role-card-preview):hover{transform:translateY(-2px);box-shadow:0 12px 28px rgba(15,23,42,.10)!important}',
    '.codingns-role-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(99,102,241,.10))!important;color:var(--dsw-alias-label-primary,inherit)!important}',
    '.codingns-role-icon-btn-danger:hover:not(:disabled){background:color-mix(in srgb,#e11d48 12%,transparent)!important;color:#e11d48!important}',
    '.codingns-role-avatar-tile{transition:transform 140ms ease,box-shadow 140ms ease,border-color 140ms ease}',
    '.codingns-role-avatar-tile:hover{transform:translateY(-1px) scale(1.04)}',
    '.codingns-role-swatch{transition:transform 140ms ease,box-shadow 140ms ease}',
    '.codingns-role-swatch:hover{transform:scale(1.12)}',
    '.codingns-role-input:focus,.codingns-role-input:focus-within{outline:none;border-color:#4f46e5!important;box-shadow:0 0 0 3px color-mix(in srgb,#4f46e5 16%,transparent)!important}',
    '.codingns-role-primary-btn{transition:transform 140ms ease,box-shadow 140ms ease,filter 140ms ease}',
    '.codingns-role-primary-btn:hover:not(:disabled){filter:brightness(1.05);transform:translateY(-1px)}',
    '.codingns-role-primary-btn:disabled{opacity:.52;cursor:not-allowed}',
  ].join('')
  if (existing !== null) {
    existing.textContent = css
    return
  }
  const style = document.createElement('style')
  style.dataset.plugin = 'codingns4dsh'
  style.dataset.pluginCss = ROLES_STYLE_ID
  style.textContent = css
  document.head.appendChild(style)
}

export interface RolesPageProps {
  readonly rpc: CodingNsRpcClient
  readonly locale: CodingNsLocale
  readonly enabled?: boolean
}

export function RolesPage(props: RolesPageProps): ReactElement {
  const t = useCodingNsTranslator(props.locale)
  const localeCode = props.locale.getSnapshot().active
  const enabled = props.enabled !== false
  const state = useAgentRoles(props.rpc, localeCode)
  const [adapters, setAdapters] = useState<readonly CodingNsCliAdapterDescriptor[]>([
    { id: 'dsh', name: 'DeepSeek Harness', installed: true, enabled: true, version: null, command: null },
  ])
  const [query, setQuery] = useState('')
  const [adapterFilter, setAdapterFilter] = useState<string>('all')
  const [editingRole, setEditingRole] = useState<AgentRole | null | undefined>(undefined)
  const [notice, setNotice] = useState<{ readonly kind: 'info' | 'error'; readonly text: string } | null>(null)

  useEffect(() => {
    ensureRolesStyles()
  }, [])

  useEffect(() => {
    if (!enabled) return
    let active = true
    void callCliRpc<readonly CodingNsCliAdapterDescriptor[]>(props.rpc, 'catalog', {})
      .then((catalog) => {
        if (active) setAdapters(adapterCatalogWithDsh(catalog))
      })
      .catch(() => undefined)
    return () => { active = false }
  }, [props.rpc, enabled])

  const adapterNameMap = useMemo(
    () => new Map(adapters.map((item) => [item.id, item.name])),
    [adapters],
  )

  const usedAdapters = useMemo(() => {
    const ids = new Set<string>()
    for (const role of state.roles) ids.add(role.adapterId)
    return [...ids]
  }, [state.roles])

  const filteredRoles = useMemo(() => {
    const q = query.trim().toLowerCase()
    return state.roles.filter((role) => {
      if (adapterFilter !== 'all' && role.adapterId !== adapterFilter) return false
      if (q === '') return true
      return role.name.toLowerCase().includes(q)
        || role.slug.toLowerCase().includes(q)
        || role.description.toLowerCase().includes(q)
        || role.adapterId.toLowerCase().includes(q)
        || (adapterNameMap.get(role.adapterId)?.toLowerCase().includes(q) ?? false)
    })
  }, [state.roles, query, adapterFilter, adapterNameMap])

  const copyText = async (text: string, successMessage: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setNotice({ kind: 'info', text: successMessage })
    } catch {
      setNotice({ kind: 'error', text: t('roles.copyFailed') })
    }
  }

  const handleDuplicate = async (role: AgentRole): Promise<void> => {
    try {
      const saved = await saveRoleRpc(props.rpc, {
        name: t('roles.copyName', { name: role.name }),
        description: role.description,
        avatar: role.avatar,
        accentColor: role.accentColor,
        adapterId: role.adapterId,
        ...(role.providerId ? { providerId: role.providerId } : {}),
        ...(role.modelId ? { modelId: role.modelId } : {}),
        ...(role.effortId ? { effortId: role.effortId } : {}),
        ...(role.serviceTierId ? { serviceTierId: role.serviceTierId } : {}),
        instructions: role.instructions,
      })
      await refreshAgentRoles(props.rpc, { force: true, locale: localeCode })
      setNotice({ kind: 'info', text: t('roles.saved', { name: saved.role.name }) })
    } catch (error) {
      setNotice({
        kind: 'error',
        text: t('roles.saveFailed', { error: error instanceof Error ? error.message : String(error) }),
      })
    }
  }

  const handleDelete = async (role: AgentRole): Promise<void> => {
    if (typeof globalThis.confirm === 'function' && !globalThis.confirm(t('roles.deleteConfirm', { name: role.name }))) {
      return
    }
    try {
      await deleteRoleRpc(props.rpc, role.slug)
      await refreshAgentRoles(props.rpc, { force: true, locale: localeCode })
      setNotice({ kind: 'info', text: t('roles.deleted', { name: role.name }) })
    } catch (error) {
      setNotice({
        kind: 'error',
        text: t('roles.deleteFailed', { error: error instanceof Error ? error.message : String(error) }),
      })
    }
  }

  return createElement('section', {
    'data-codingns-roles-page': '',
    style: { ...dshSettingsPageStyle, display: 'flex', flexDirection: 'column', gap: 16 },
  },
    // Clean Studio Header Card (solid surface + solid jewel accent)
    createElement('header', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 14,
        padding: '15px 18px',
        borderRadius: 16,
        border: `1px solid ${dshThemeColor.border}`,
        background: dshThemeColor.menuBackground,
        boxShadow: '0 2px 10px rgba(15,23,42,0.04)',
      },
    },
      createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 } },
        createElement('span', {
          'aria-hidden': true,
          style: {
            width: 38,
            height: 38,
            borderRadius: 11,
            flex: '0 0 38px',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: '#4f46e5',
            color: '#ffffff',
            boxShadow: '0 2px 8px rgba(79,70,229,0.24)',
          },
        }, createElement(RoleBadgeNavIcon, { size: 19 })),
        createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            createElement('h1', { style: { ...dshSettingsTitleStyle, margin: 0, letterSpacing: '-0.015em' } }, t('roles.pageTitle')),
            createElement('span', {
              style: {
                padding: '2px 8px',
                borderRadius: 999,
                fontSize: uiFontSize(11),
                fontWeight: 650,
                background: 'color-mix(in srgb, #4f46e5 14%, transparent)',
                border: '1px solid color-mix(in srgb, #4f46e5 26%, transparent)',
                color: `color-mix(in srgb, #4f46e5 85%, ${dshThemeColor.labelPrimary})`,
              },
            }, String(state.roles.length)),
          ),
          createElement('span', {
            style: {
              fontSize: uiFontSize(12.2),
              color: dshThemeColor.labelSecondary,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          }, t('roles.pageSubtitleCompact')),
        ),
      ),

      createElement('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 7, flex: 'none' } },
        state.directory
          ? createElement('button', {
              type: 'button',
              className: 'codingns-role-icon-btn',
              disabled: !enabled,
              title: t('roles.directoryCopyTitle', { path: state.directory }),
              'aria-label': t('roles.directoryCopyTitle', { path: state.directory }),
              onClick: () => { void copyText(state.directory, t('roles.directoryCopied')) },
              style: toolbarIconBtnStyle,
            }, createElement(FolderIcon, { size: 15 }))
          : null,
        createElement('button', {
          type: 'button',
          className: 'codingns-role-icon-btn',
          disabled: !enabled,
          title: t('roles.copyAiCreatePrompt'),
          'aria-label': t('roles.copyAiCreatePrompt'),
          onClick: () => { void copyText(buildAiCreateRolePrompt(state.directory, localeCode, t), t('roles.aiPromptCopied')) },
          style: toolbarIconBtnStyle,
        }, createElement(SparklesIcon, { size: 15 })),
        createElement('button', {
          type: 'button',
          className: 'codingns-role-icon-btn',
          disabled: !enabled,
          title: t('roles.refresh'),
          'aria-label': t('roles.refresh'),
          onClick: () => { void refreshAgentRoles(props.rpc, { force: true, locale: localeCode }) },
          style: toolbarIconBtnStyle,
        }, createElement(RefreshIcon, { size: 15 })),
        createElement('button', {
          type: 'button',
          className: 'codingns-role-primary-btn',
          disabled: !enabled,
          onClick: () => setEditingRole(null),
          style: {
            ...dshSettingsPrimaryButtonStyle,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            padding: '7px 14px',
            borderRadius: 10,
            border: 'none',
            background: '#4f46e5',
            color: '#ffffff',
            fontWeight: 600,
            boxShadow: '0 2px 8px rgba(79,70,229,0.24)',
            whiteSpace: 'nowrap',
          },
        },
          createElement(PlusIcon, { size: 14 }),
          createElement('span', null, t('roles.newRoleShort')),
        ),
      ),
    ),

    // Disabled state
    !enabled
      ? createElement('div', {
          role: 'status',
          style: {
            padding: 20,
            borderRadius: 10,
            border: `1px solid ${dshThemeColor.border}`,
            fontSize: uiFontSize(13),
            color: dshThemeColor.labelSecondary,
          },
        }, t('roles.disabledHint'))
      : null,

    // Sleek search + Provider-logo filter toolbar
    enabled
      ? createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
          createElement('div', { className: 'codingns-role-input', style: searchBoxStyle },
            createElement('span', { style: { color: dshThemeColor.labelTertiary, display: 'inline-flex', flex: 'none' } },
              createElement(SearchIcon, { size: 14 })),
            createElement('input', {
              type: 'search',
              value: query,
              placeholder: t('roles.searchPlaceholder'),
              onChange: (event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value),
              style: searchInputStyle,
            }),
          ),
          usedAdapters.length > 1
            ? createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                createElement('button', {
                  type: 'button',
                  onClick: () => setAdapterFilter('all'),
                  style: filterPillStyle(adapterFilter === 'all'),
                }, t('roles.filterAll')),
                ...usedAdapters.map((id) => {
                  const logo = providerIconUrl(id)
                  return createElement('button', {
                    key: id,
                    type: 'button',
                    onClick: () => setAdapterFilter(id),
                    style: filterPillStyle(adapterFilter === id),
                  },
                    logo
                      ? createElement('img', {
                          src: logo,
                          alt: '',
                          'aria-hidden': true,
                          style: { width: 13, height: 13, objectFit: 'contain', display: 'block' },
                        })
                      : null,
                    createElement('span', null, adapterNameMap.get(id) ?? id),
                  )
                }),
              )
            : null,
        )
      : null,

    // Compact Diagnostics / Error / Status banner
    enabled && state.diagnostics.length > 0
      ? createElement('div', {
          role: 'alert',
          style: {
            padding: '7px 11px',
            borderRadius: 8,
            border: `1px solid ${dshThemeColor.error}`,
            fontSize: uiFontSize(12),
            color: dshThemeColor.error,
          },
        }, t('roles.diagnosticsWarning', {
          count: state.diagnostics.length,
          details: state.diagnostics.map((item) => `${item.file}: ${item.reason}`).join('; '),
        }))
      : null,
    enabled && state.error
      ? createElement('div', { role: 'alert', style: { fontSize: uiFontSize(12.5), color: dshThemeColor.error } },
          t('roles.loadFailed', { error: state.error }))
      : null,
    enabled && notice
      ? createElement('div', {
          role: notice.kind === 'error' ? 'alert' : 'status',
          style: {
            padding: '7px 11px',
            borderRadius: 8,
            border: `1px solid ${notice.kind === 'error' ? dshThemeColor.error : dshThemeColor.success}`,
            fontSize: uiFontSize(12),
            color: notice.kind === 'error' ? dshThemeColor.error : dshThemeColor.labelPrimary,
          },
        }, notice.text)
      : null,

    // Gallery Grid
    enabled
      ? (!state.loaded
          ? createElement('div', { role: 'status', style: emptyContainerStyle }, t('roles.loading'))
          : filteredRoles.length === 0
            ? createElement('div', { style: emptyContainerStyle },
                createElement('strong', { style: { fontSize: uiFontSize(14), color: dshThemeColor.labelPrimary } },
                  state.roles.length === 0 ? t('roles.emptyTitle') : t('roles.emptySearchTitle')),
                createElement('span', { style: { fontSize: uiFontSize(12), color: dshThemeColor.labelSecondary } },
                  state.roles.length === 0 ? t('roles.emptyHint') : t('roles.emptySearchHint')),
              )
            : createElement('div', {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(248px, 1fr))',
                  gap: 12,
                },
              },
                ...filteredRoles.map((role) => createElement(RoleBadgeCard, {
                  key: role.slug,
                  role: {
                    ...role,
                    adapterLabel: adapterNameMap.get(role.adapterId) ?? role.adapterId,
                  },
                  labels: {
                    untitled: t('roles.untitledRole'),
                    emptyDescription: t('roles.emptyDescription'),
                    avatarAlt: t('roles.avatarAlt'),
                    fastShort: t('roles.tierFastShort'),
                    edit: t('roles.edit'),
                    duplicate: t('roles.duplicate'),
                    delete: t('roles.delete'),
                  },
                  onEdit: () => setEditingRole(role),
                  onDuplicate: () => { void handleDuplicate(role) },
                  onDelete: () => { void handleDelete(role) },
                })),
              ))
      : null,

    // Live-preview Editor Modal (portaled to document.body)
    enabled && editingRole !== undefined
      ? createElement(RoleEditorDrawer, {
          rpc: props.rpc,
          locale: props.locale,
          adapters,
          initialRole: editingRole,
          directory: state.directory,
          onClose: () => setEditingRole(undefined),
          onSaved: (savedRole) => {
            setEditingRole(undefined)
            void refreshAgentRoles(props.rpc, { force: true, locale: localeCode })
            setNotice({ kind: 'info', text: t('roles.saved', { name: savedRole.name }) })
          },
          onCopyOptimizePrompt: ({ name, slug }) => {
            void copyText(buildAiOptimizeRolePrompt(state.directory, name, slug, localeCode, t), t('roles.aiPromptCopied'))
          },
        })
      : null,
  )
}

const toolbarIconBtnStyle = {
  width: 32,
  height: 32,
  padding: 0,
  borderRadius: 9,
  border: `1px solid color-mix(in srgb, #4f46e5 14%, ${dshThemeColor.border})`,
  background: dshThemeColor.menuBackground,
  color: dshThemeColor.labelSecondary,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: 'pointer',
  transition: 'background 140ms ease, color 140ms ease, border-color 140ms ease',
} as const

const searchBoxStyle = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flex: '1 1 220px',
  maxWidth: 340,
  height: 35,
  padding: '0 12px',
  borderRadius: 11,
  border: `1px solid ${dshThemeColor.border}`,
  background: dshThemeColor.menuBackground,
  boxSizing: 'border-box' as const,
  transition: 'border-color 140ms ease, box-shadow 140ms ease',
}

const searchInputStyle = {
  flex: '1 1 auto',
  minWidth: 0,
  border: 'none',
  outline: 'none',
  background: 'transparent',
  color: dshThemeColor.labelPrimary,
  fontSize: uiFontSize(12.5),
  padding: 0,
}

function filterPillStyle(active: boolean) {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    padding: '5px 11px',
    borderRadius: 999,
    border: `1px solid ${active ? 'color-mix(in srgb, #4f46e5 44%, transparent)' : dshThemeColor.border}`,
    background: active ? 'color-mix(in srgb, #4f46e5 12%, transparent)' : dshThemeColor.menuBackground,
    color: active ? `color-mix(in srgb, #4f46e5 88%, ${dshThemeColor.labelPrimary})` : dshThemeColor.labelSecondary,
    fontSize: uiFontSize(12),
    fontWeight: active ? 600 : 500,
    cursor: 'pointer',
    transition: 'background 140ms ease, border-color 140ms ease, color 140ms ease',
  } as const
}

const emptyContainerStyle = {
  padding: 28,
  borderRadius: 12,
  border: `1px dashed ${dshThemeColor.border}`,
  textAlign: 'center' as const,
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 6,
  alignItems: 'center',
  color: dshThemeColor.labelSecondary,
}

function translatePrompt(
  locale: string,
  t: CodingNsTranslator | undefined,
  key: 'roles.aiCreatePromptTemplate' | 'roles.aiOptimizePromptTemplate',
  params: Record<string, string>,
): string {
  if (t !== undefined) return t(key, params)
  const dict = locale.toLowerCase().startsWith('zh') ? agentRolesDictionary.zh : agentRolesDictionary.en
  const template = dict[key] ?? key
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => (name in params ? params[name]! : match))
}

export function buildAiCreateRolePrompt(directory: string, locale = 'zh', t?: CodingNsTranslator): string {
  const dir = directory || '~/.config/codingns4dsh/roles'
  const separator = ', '
  return translatePrompt(locale, t, 'roles.aiCreatePromptTemplate', {
    dir,
    defaultAvatar: BUILTIN_ROLE_AVATAR_IDS[0],
    defaultAccent: ROLE_ACCENT_COLORS[2],
    avatars: BUILTIN_ROLE_AVATAR_IDS.map((id) => `builtin:${id}`).join(separator),
    accents: ROLE_ACCENT_COLORS.join(separator),
  })
}

export function buildAiOptimizeRolePrompt(
  directory: string,
  name: string,
  slug: string,
  locale = 'zh',
  t?: CodingNsTranslator,
): string {
  const filePath = `${directory || '~/.config/codingns4dsh/roles'}/${slug || '<slug>'}.md`
  return translatePrompt(locale, t, 'roles.aiOptimizePromptTemplate', { filePath, name })
}
