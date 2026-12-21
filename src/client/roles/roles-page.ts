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
  dshSettingsHeaderStyle,
  dshSettingsPageStyle,
  dshSettingsSubtitleStyle,
  dshSettingsTitleStyle,
  dshThemeColor,
} from '../theme.js'
import { uiFontSize } from '../font-scale.js'
import { deleteRoleRpc, saveRoleRpc } from './api.js'
import { FolderIcon, PlusIcon, RefreshIcon, SearchIcon, SparklesIcon } from './icons.js'
import { RoleBadgeCard } from './role-badge-card.js'
import { RoleEditorDrawer } from './role-editor-drawer.js'
import { ensureRolesStyles } from './roles-styles.js'
import { refreshAgentRoles, useAgentRoles } from './store.js'

export interface RolesPageProps {
  readonly rpc: CodingNsRpcClient
  readonly locale: CodingNsLocale
  readonly enabled?: boolean
}

export function RolesPage(props: RolesPageProps): ReactElement {
  const t = useCodingNsTranslator(props.locale)
  const localeCode = props.locale.getSnapshot().active
  const enabled = props.enabled !== false
  const state = useAgentRoles(props.rpc, localeCode, enabled)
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

  const iconButton = (key: string, label: string, onClick: () => void, icon: ReactElement): ReactElement => createElement('button', {
    key,
    type: 'button',
    className: 'codingns-role-icon-btn',
    disabled: !enabled,
    title: label,
    'aria-label': label,
    onClick,
  }, icon)

  return createElement('section', {
    'data-codingns-roles-page': '',
    style: { ...dshSettingsPageStyle, gap: 16 },
  },
    // 页头：与凭据管理等设置页一致，标题 + 说明在左，操作在右，下方一条细分隔线。
    createElement('header', { style: headerStyle },
      createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
        createElement('h1', { style: dshSettingsTitleStyle }, t('roles.pageTitle')),
        createElement('p', { style: { ...dshSettingsSubtitleStyle, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          t('roles.pageSubtitleCompact')),
      ),
      createElement('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none' } },
        state.directory
          ? iconButton('folder', t('roles.directoryCopyTitle', { path: state.directory }),
              () => { void copyText(state.directory, t('roles.directoryCopied')) },
              createElement(FolderIcon, { size: 16 }))
          : null,
        iconButton('ai', t('roles.copyAiCreatePrompt'),
          () => { void copyText(buildAiCreateRolePrompt(state.directory, localeCode, t), t('roles.aiPromptCopied')) },
          createElement(SparklesIcon, { size: 16 })),
        iconButton('refresh', t('roles.refresh'),
          () => { void refreshAgentRoles(props.rpc, { force: true, locale: localeCode }) },
          createElement(RefreshIcon, { size: 16 })),
        createElement('button', {
          type: 'button',
          className: 'codingns-role-btn',
          'data-variant': 'primary',
          disabled: !enabled,
          onClick: () => setEditingRole(null),
          style: { marginLeft: 8 },
        },
          createElement(PlusIcon, { size: 14 }),
          createElement('span', null, t('roles.newRoleShort')),
        ),
      ),
    ),

    !enabled
      ? createElement('div', { role: 'status', className: 'codingns-role-note' }, t('roles.disabledHint'))
      : null,

    // 工具条：搜索 + 按 Agent 筛选
    enabled
      ? createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
          createElement('label', { className: 'codingns-role-search' },
            createElement(SearchIcon, { size: 14 }),
            createElement('input', {
              type: 'search',
              value: query,
              placeholder: t('roles.searchPlaceholder'),
              'aria-label': t('roles.searchPlaceholder'),
              onChange: (event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value),
            }),
          ),
          usedAdapters.length > 1
            ? createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
                createElement('button', {
                  type: 'button',
                  className: 'codingns-role-pill',
                  'aria-pressed': adapterFilter === 'all',
                  onClick: () => setAdapterFilter('all'),
                }, t('roles.filterAll')),
                ...usedAdapters.map((id) => {
                  const logo = providerIconUrl(id)
                  return createElement('button', {
                    key: id,
                    type: 'button',
                    className: 'codingns-role-pill',
                    'aria-pressed': adapterFilter === id,
                    onClick: () => setAdapterFilter(id),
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
          state.loaded && state.roles.length > 0
            ? createElement('span', { className: 'codingns-role-hint', style: { marginLeft: 'auto' } },
                filteredRoles.length === state.roles.length
                  ? t('roles.countTotal', { total: state.roles.length })
                  : t('roles.countFiltered', { count: filteredRoles.length, total: state.roles.length }))
            : null,
        )
      : null,

    enabled && state.diagnostics.length > 0
      ? createElement('div', { role: 'alert', className: 'codingns-role-note', 'data-tone': 'error' },
          t('roles.diagnosticsWarning', {
            count: state.diagnostics.length,
            details: state.diagnostics.map((item) => `${item.file}: ${item.reason}`).join('; '),
          }))
      : null,
    enabled && state.error
      ? createElement('div', { role: 'alert', className: 'codingns-role-note', 'data-tone': 'error' },
          t('roles.loadFailed', { error: state.error }))
      : null,
    enabled && notice
      ? createElement('div', {
          role: notice.kind === 'error' ? 'alert' : 'status',
          className: 'codingns-role-note',
          'data-tone': notice.kind === 'error' ? 'error' : 'success',
        }, notice.text)
      : null,

    // 角色卡片网格
    enabled
      ? (!state.loaded
          ? createElement('div', { role: 'status', className: 'codingns-role-empty' },
              createElement('span', { className: 'codingns-role-hint' }, t('roles.loading')))
          : filteredRoles.length === 0
            ? createElement('div', { className: 'codingns-role-empty' },
                createElement('strong', { style: { fontSize: uiFontSize(14), fontWeight: 500, color: dshThemeColor.labelPrimary } },
                  state.roles.length === 0 ? t('roles.emptyTitle') : t('roles.emptySearchTitle')),
                createElement('span', { style: { fontSize: uiFontSize(13), color: dshThemeColor.labelSecondary } },
                  state.roles.length === 0 ? t('roles.emptyHint') : t('roles.emptySearchHint')),
                state.roles.length === 0
                  ? createElement('button', {
                      type: 'button',
                      className: 'codingns-role-btn',
                      'data-variant': 'outline',
                      onClick: () => setEditingRole(null),
                      style: { marginTop: 10 },
                    },
                      createElement(PlusIcon, { size: 14 }),
                      createElement('span', null, t('roles.newRoleShort')),
                    )
                  : null,
              )
            : createElement('div', { className: 'codingns-role-grid' },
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

const headerStyle = {
  ...dshSettingsHeaderStyle,
  flexDirection: 'row' as const,
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 16,
  paddingBottom: 16,
  borderBottom: `0.5px solid var(--dsw-alias-border-l2, ${dshThemeColor.border})`,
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
