import { createElement, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ChangeEvent, CSSProperties, ReactElement } from 'react'
import {
  BUILTIN_ROLE_AVATAR_IDS,
  BUILTIN_ROLE_EMBLEM_AVATAR_IDS,
  BUILTIN_ROLE_PORTRAIT_AVATAR_IDS,
  ROLE_ACCENT_COLORS,
  ROLE_ACCENT_PALETTE,
  ROLE_AVATAR_IMAGE_ADAPTER_IDS,
  ROLE_AVATAR_MAX_BYTES,
  roleAvatarUrl,
  type AgentRole,
  type BuiltinRoleAvatarId,
  type RoleAccentColor,
  type RoleAvatar,
  type SaveAgentRoleInput,
} from '../../shared/contracts/agent-role.js'
import type { CodingNsCliAdapterDescriptor, CodingNsCliModelCatalog } from '../../shared/contracts/cli-adapter.js'
import type { CodingNsRpcClient } from '../features/types.js'
import { useCodingNsTranslator, type CodingNsLocale } from '../locale.js'
import { loadModelCatalog } from '../model-catalog-cache.js'
import { useDismissOnOutsidePointer } from '../popup-dismiss.js'
import { providerIconUrl } from '../provider-icons.js'
import { dshThemeColor } from '../theme.js'
import { uiFontSize } from '../font-scale.js'
import { generateRoleAvatarRpc, generateRoleInstructionsRpc, saveRoleRpc, uploadRoleAvatarRpc } from './api.js'
import { CheckIcon, ChevronDownIcon, CloseIcon, SparklesIcon, UploadIcon } from './icons.js'
import { RoleBadgeCard } from './role-badge-card.js'
import { ensureRolesStyles } from './roles-styles.js'

interface ImageEngineOption {
  readonly id: string
  readonly label: string
  readonly kind: 'adapter' | 'llm'
  readonly available: boolean
  readonly logo?: string
}

export interface RoleEditorDrawerProps {
  readonly rpc: CodingNsRpcClient
  readonly locale: CodingNsLocale
  readonly adapters: readonly CodingNsCliAdapterDescriptor[]
  readonly initialRole: AgentRole | null
  readonly directory: string
  readonly onSaved: (role: AgentRole) => void
  readonly onClose: () => void
  readonly onCopyOptimizePrompt?: (role: { readonly name: string; readonly slug: string }) => void
}

export function RoleEditorDrawer(props: RoleEditorDrawerProps): ReactElement {
  const t = useCodingNsTranslator(props.locale)
  const isEditing = props.initialRole !== null
  const existingSlug = props.initialRole?.slug ?? ''
  const [name, setName] = useState(props.initialRole?.name ?? '')
  const [description, setDescription] = useState(props.initialRole?.description ?? '')
  const [avatar, setAvatar] = useState<RoleAvatar>(props.initialRole?.avatar ?? 'builtin:lead')
  const [accentColor, setAccentColor] = useState<RoleAccentColor>(props.initialRole?.accentColor ?? 'mist')
  const [adapterId, setAdapterId] = useState(props.initialRole?.adapterId ?? 'dsh')
  const [modelId, setModelId] = useState(props.initialRole?.modelId ?? '')
  const [effortId, setEffortId] = useState(props.initialRole?.effortId ?? '')
  const [serviceTierId, setServiceTierId] = useState(props.initialRole?.serviceTierId ?? '')
  const [instructions, setInstructions] = useState(props.initialRole?.instructions ?? '')

  const [modelCatalog, setModelCatalog] = useState<CodingNsCliModelCatalog | null>(null)
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [generatingInstructions, setGeneratingInstructions] = useState(false)
  const [avatarTab, setAvatarTab] = useState<'all' | 'portraits' | 'emblems'>('all')
  const [aiEngineMenuOpen, setAiEngineMenuOpen] = useState(false)
  const [adapterMenuOpen, setAdapterMenuOpen] = useState(false)
  const [statusMessage, setStatusMessage] = useState<{ readonly kind: 'info' | 'error'; readonly text: string } | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const adapterMenuRef = useRef<HTMLDivElement | null>(null)
  const aiEngineMenuRef = useRef<HTMLDivElement | null>(null)

  useDismissOnOutsidePointer(adapterMenuRef, adapterMenuOpen, () => setAdapterMenuOpen(false))
  useDismissOnOutsidePointer(aiEngineMenuRef, aiEngineMenuOpen, () => setAiEngineMenuOpen(false))

  useEffect(() => {
    ensureRolesStyles()
  }, [])

  // Esc 先收起打开的菜单，没有菜单时再关闭弹窗。
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose
  const menuOpenRef = useRef(false)
  menuOpenRef.current = adapterMenuOpen || aiEngineMenuOpen
  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (menuOpenRef.current) {
        setAdapterMenuOpen(false)
        setAiEngineMenuOpen(false)
        return
      }
      onCloseRef.current()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const imageEngineOptions = useMemo<readonly ImageEngineOption[]>(() => {
    const adapterById = new Map(props.adapters.map((item) => [item.id, item]))
    const availableAdapters: ImageEngineOption[] = []
    const unavailableAdapters: ImageEngineOption[] = []
    for (const id of ROLE_AVATAR_IMAGE_ADAPTER_IDS) {
      const descriptor = adapterById.get(id)
      const logo = providerIconUrl(id)
      const option: ImageEngineOption = {
        id,
        label: descriptor?.name ?? id,
        kind: 'adapter',
        available: Boolean(descriptor?.installed && descriptor?.enabled),
        ...(logo ? { logo } : {}),
      }
      if (option.available) availableAdapters.push(option)
      else unavailableAdapters.push(option)
    }
    const dshLogo = providerIconUrl('dsh')
    const fastSvgOption: ImageEngineOption = {
      id: 'llm',
      label: t('roles.avatarAiEngineFastSvg'),
      kind: 'llm',
      available: true,
      ...(dshLogo ? { logo: dshLogo } : {}),
    }
    return [...availableAdapters, fastSvgOption, ...unavailableAdapters]
  }, [props.adapters, t])

  useEffect(() => {
    let active = true
    setModelCatalog(null)
    void loadModelCatalog(props.rpc, adapterId)
      .then((catalog) => {
        if (active) setModelCatalog(catalog)
      })
      .catch(() => {
        if (active) setModelCatalog(null)
      })
    return () => { active = false }
  }, [props.rpc, adapterId])

  const allModels = modelCatalog?.groups.flatMap((group) => group.models) ?? []
  const selectedModel = allModels.find((item) => item.id === modelId)
  const availableEfforts = selectedModel?.efforts ?? []
  const availableTiers = selectedModel?.serviceTiers ?? []
  const adapterLabel = props.adapters.find((item) => item.id === adapterId)?.name ?? adapterId
  const adapterLogo = providerIconUrl(adapterId)
  const instructionsCount = instructions.trim().length
  const instructionsId = useId()

  const handleUploadChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > ROLE_AVATAR_MAX_BYTES) {
      setStatusMessage({ kind: 'error', text: t('roles.avatarUploadFailed', { error: t('roles.avatarMaxSize') }) })
      return
    }
    setUploading(true)
    setStatusMessage(null)
    try {
      const dataBase64 = await readFileAsBase64(file, t('roles.avatarReadFailed'))
      const uploaded = await uploadRoleAvatarRpc(props.rpc, { filename: file.name, dataBase64 })
      setAvatar(uploaded.avatar)
      setStatusMessage({ kind: 'info', text: t('roles.avatarUploaded') })
    } catch (error) {
      setStatusMessage({
        kind: 'error',
        text: t('roles.avatarUploadFailed', { error: error instanceof Error ? error.message : String(error) }),
      })
    } finally {
      setUploading(false)
    }
  }

  const handleGenerateAvatar = async (engine: ImageEngineOption): Promise<void> => {
    setAiEngineMenuOpen(false)
    setGenerating(true)
    setStatusMessage({
      kind: 'info',
      text: t('roles.avatarAiGeneratingWith', { engine: engine.label }),
    })
    const roleSummary = description.trim() || instructions.trim().slice(0, 220)
    try {
      const generated = await generateRoleAvatarRpc(props.rpc, {
        name: name.trim() || t('roles.avatarAiDefaultName'),
        ...(roleSummary ? { description: roleSummary } : {}),
        accentColor,
        adapterId: engine.id,
      })
      setAvatar(generated.avatar)
      setStatusMessage({ kind: 'info', text: t('roles.avatarAiGenerated', { model: generated.model.label }) })
    } catch (error) {
      setStatusMessage({
        kind: 'error',
        text: t('roles.avatarAiFailed', { error: error instanceof Error ? error.message : String(error) }),
      })
    } finally {
      setGenerating(false)
    }
  }

  const handleGenerateInstructions = async (): Promise<void> => {
    setGeneratingInstructions(true)
    setStatusMessage(null)
    try {
      const generated = await generateRoleInstructionsRpc(props.rpc, {
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        adapterId,
        ...(instructions.trim() ? { existingInstructions: instructions.trim() } : {}),
        locale: props.locale.getSnapshot().active,
      })
      setInstructions(generated.instructions)
      setStatusMessage({ kind: 'info', text: t('roles.instructionsAiGenerated', { model: generated.model.label }) })
    } catch (error) {
      setStatusMessage({
        kind: 'error',
        text: t('roles.instructionsAiFailed', { error: error instanceof Error ? error.message : String(error) }),
      })
    } finally {
      setGeneratingInstructions(false)
    }
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setStatusMessage(null)
    try {
      const payload: SaveAgentRoleInput = {
        ...(existingSlug ? { slug: existingSlug } : {}),
        name: name.trim(),
        description: description.trim(),
        avatar,
        accentColor,
        adapterId,
        ...(modelId.trim() ? { modelId: modelId.trim() } : {}),
        ...(effortId.trim() ? { effortId: effortId.trim() } : {}),
        ...(serviceTierId.trim() ? { serviceTierId: serviceTierId.trim() } : {}),
        instructions,
      }
      const saved = await saveRoleRpc(props.rpc, payload)
      props.onSaved(saved.role)
    } catch (error) {
      setStatusMessage({
        kind: 'error',
        text: t('roles.saveFailed', { error: error instanceof Error ? error.message : String(error) }),
      })
    } finally {
      setSaving(false)
    }
  }

  const visibleBuiltinAvatars: readonly BuiltinRoleAvatarId[] = avatarTab === 'portraits'
    ? BUILTIN_ROLE_PORTRAIT_AVATAR_IDS
    : avatarTab === 'emblems'
      ? BUILTIN_ROLE_EMBLEM_AVATAR_IDS
      : BUILTIN_ROLE_AVATAR_IDS

  const title = isEditing ? t('roles.editorEditTitle') : t('roles.editorCreateTitle')
  const selectChevron = createElement(ChevronDownIcon, { size: 14 })

  const dialog = createElement('div', { className: 'codingns-role-modal-root' },
    createElement('div', { className: 'codingns-role-modal-mask', 'aria-hidden': true, onClick: props.onClose }),
    createElement('section', {
      className: 'codingns-role-modal',
      role: 'dialog',
      'aria-modal': true,
      'aria-label': title,
    },
      createElement('header', { className: 'codingns-role-modal-header' },
        createElement('h2', { className: 'codingns-role-modal-title' }, title),
        createElement('button', {
          type: 'button',
          className: 'codingns-role-icon-btn',
          'data-size': 'sm',
          title: t('roles.close'),
          'aria-label': t('roles.close'),
          onClick: props.onClose,
        }, createElement(CloseIcon, { size: 16 })),
      ),

      createElement('div', { className: 'codingns-role-modal-body' },
        // 左栏：实时预览 + 主题色 + 头像
        createElement('div', { className: 'codingns-role-column', 'data-column': 'appearance' },
          createElement(RoleBadgeCard, {
            preview: true,
            labels: {
              untitled: t('roles.untitledRole'),
              emptyDescription: t('roles.emptyDescription'),
              avatarAlt: t('roles.avatarAlt'),
              fastShort: t('roles.tierFastShort'),
            },
            role: {
              slug: existingSlug,
              name: name.trim(),
              description: description.trim(),
              avatar,
              accentColor,
              adapterId,
              adapterLabel,
              ...(modelId.trim() ? { modelId: modelId.trim() } : {}),
              ...(effortId.trim() ? { effortId: effortId.trim() } : {}),
              ...(serviceTierId.trim() ? { serviceTierId: serviceTierId.trim() } : {}),
            },
          }),

          createElement('div', { className: 'codingns-role-section' },
            createElement('div', { className: 'codingns-role-section-head' },
              createElement('span', { className: 'codingns-role-label' },
                t('roles.fieldAccentColor'),
                createElement('small', null, t(`roles.accent.${accentColor}`))),
              createElement('div', { role: 'group', 'aria-label': t('roles.fieldAccentColor'), style: { display: 'flex', gap: 10, alignItems: 'center', paddingRight: 4 } },
                ...ROLE_ACCENT_COLORS.map((color) => createElement('button', {
                  key: color,
                  type: 'button',
                  className: 'codingns-role-swatch',
                  title: t(`roles.accent.${color}`),
                  'aria-label': t(`roles.accent.${color}`),
                  'aria-pressed': accentColor === color,
                  onClick: () => setAccentColor(color),
                  style: { '--codingns-role-swatch': ROLE_ACCENT_PALETTE[color].accent } as CSSProperties,
                })),
              ),
            ),
          ),

          createElement('div', { className: 'codingns-role-section' },
            createElement('div', { className: 'codingns-role-section-head' },
              createElement('span', { className: 'codingns-role-label' }, t('roles.fieldAvatar')),
              createElement('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                createElement('button', {
                  type: 'button',
                  className: 'codingns-role-btn',
                  'data-variant': 'outline',
                  'data-size': 'sm',
                  disabled: uploading,
                  onClick: () => fileInputRef.current?.click(),
                },
                  createElement(UploadIcon, { size: 13 }),
                  createElement('span', null, uploading ? t('roles.avatarUploading') : t('roles.avatarUpload')),
                ),
                createElement('div', { ref: aiEngineMenuRef, style: { position: 'relative' } },
                  createElement('button', {
                    type: 'button',
                    className: 'codingns-role-btn',
                    'data-variant': 'outline',
                    'data-size': 'sm',
                    disabled: generating,
                    'aria-haspopup': 'menu',
                    'aria-expanded': aiEngineMenuOpen,
                    onClick: () => setAiEngineMenuOpen((open) => !open),
                  },
                    createElement(SparklesIcon, { size: 13 }),
                    createElement('span', null, generating ? t('roles.avatarAiGenerating') : t('roles.avatarAiTrigger')),
                  ),
                  aiEngineMenuOpen
                    ? createElement('div', {
                        role: 'menu',
                        'aria-label': t('roles.avatarAiEngineLabel'),
                        className: 'codingns-role-menu',
                        'data-align': 'end',
                      },
                        createElement('div', { className: 'codingns-role-menu-title' }, t('roles.avatarAiEngineLabel')),
                        ...imageEngineOptions.map((option) => createElement('button', {
                          key: option.id,
                          type: 'button',
                          role: 'menuitem',
                          className: 'codingns-role-menu-item',
                          disabled: !option.available || generating,
                          onClick: () => {
                            if (!option.available || generating) return
                            void handleGenerateAvatar(option)
                          },
                        },
                          option.logo
                            ? createElement('img', { src: option.logo, alt: '', 'aria-hidden': true, style: adapterLogoStyle(option.id) })
                            : createElement(SparklesIcon, { size: 16 }),
                          createElement('span', {
                            style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                          }, option.label),
                          createElement('span', { className: 'codingns-role-hint', style: { flex: 'none' } },
                            !option.available
                              ? t('roles.avatarAiEngineUnavailable')
                              : option.kind === 'adapter'
                                ? t('roles.avatarAiEngineRasterTag')
                                : t('roles.avatarAiEngineVectorTag')),
                        )),
                      )
                    : null,
                ),
              ),
              createElement('input', {
                ref: fileInputRef,
                type: 'file',
                accept: 'image/png,image/jpeg,image/webp',
                style: { display: 'none' },
                onChange: (event) => { void handleUploadChange(event) },
              }),
            ),

            createElement('div', { role: 'tablist', 'aria-label': t('roles.fieldAvatar'), className: 'codingns-role-segmented' },
              ...([
                ['all', t('roles.avatarTabAll'), BUILTIN_ROLE_AVATAR_IDS.length],
                ['portraits', t('roles.avatarTabPortraits'), BUILTIN_ROLE_PORTRAIT_AVATAR_IDS.length],
                ['emblems', t('roles.avatarTabEmblems'), BUILTIN_ROLE_EMBLEM_AVATAR_IDS.length],
              ] as const).map(([key, label, count]) => createElement('button', {
                key,
                type: 'button',
                role: 'tab',
                'aria-selected': avatarTab === key,
                onClick: () => setAvatarTab(key),
              }, label, createElement('span', null, String(count)))),
            ),

            createElement('div', {
              className: 'codingns-role-avatar-grid',
              'data-kind': avatarTab === 'portraits' ? 'portraits' : 'all',
              style: { padding: 4, margin: -4 },
            },
              ...visibleBuiltinAvatars.map((id) => {
                const candidate: RoleAvatar = `builtin:${id}`
                const avatarLabel = t(`roles.avatarBuiltin.${id}`)
                return createElement('button', {
                  key: id,
                  type: 'button',
                  className: 'codingns-role-avatar-tile',
                  title: avatarLabel,
                  'aria-label': avatarLabel,
                  'aria-pressed': avatar === candidate,
                  onClick: () => setAvatar(candidate),
                }, createElement('img', { src: roleAvatarUrl(candidate), alt: '', 'aria-hidden': true }))
              }),
            ),
          ),
        ),

        // 右栏：名称、简介、运行设置、角色指令（窄屏时排在最前）
        createElement('div', { className: 'codingns-role-column', 'data-column': 'fields' },
          createElement('label', { className: 'codingns-role-section', style: { gap: 8 } },
            createElement('span', { className: 'codingns-role-label' }, t('roles.fieldName')),
            createElement('input', {
              className: 'codingns-role-field',
              type: 'text',
              value: name,
              placeholder: t('roles.fieldNamePlaceholder'),
              onChange: (event: ChangeEvent<HTMLInputElement>) => setName(event.target.value),
            }),
          ),

          createElement('label', { className: 'codingns-role-section', style: { gap: 8 } },
            createElement('span', { className: 'codingns-role-label' }, t('roles.fieldDescription')),
            createElement('input', {
              className: 'codingns-role-field',
              type: 'text',
              value: description,
              placeholder: t('roles.fieldDescriptionPlaceholder'),
              onChange: (event: ChangeEvent<HTMLInputElement>) => setDescription(event.target.value),
            }),
          ),

          createElement('div', { className: 'codingns-role-pair' },
            createElement('div', { className: 'codingns-role-section', style: { gap: 8 } },
              createElement('span', { className: 'codingns-role-label' }, t('roles.fieldAdapter')),
              createElement('div', { ref: adapterMenuRef, className: 'codingns-role-select' },
                createElement('button', {
                  type: 'button',
                  className: 'codingns-role-field',
                  'aria-haspopup': 'listbox',
                  'aria-expanded': adapterMenuOpen,
                  'aria-label': t('roles.fieldAdapter'),
                  onClick: () => setAdapterMenuOpen((open) => !open),
                },
                  adapterLogo
                    ? createElement('img', { src: adapterLogo, alt: '', 'aria-hidden': true, style: adapterLogoStyle(adapterId) })
                    : createElement('span', { 'aria-hidden': true, style: adapterFallbackBadgeStyle },
                        adapterLabel.trim().charAt(0).toUpperCase() || '?'),
                  createElement('span', {
                    style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  }, adapterLabel),
                ),
                selectChevron,
                adapterMenuOpen
                  ? createElement('div', {
                      role: 'listbox',
                      'aria-label': t('roles.fieldAdapter'),
                      className: 'codingns-role-menu',
                    },
                      ...props.adapters.map((item) => {
                        const selected = item.id === adapterId
                        const logo = providerIconUrl(item.id)
                        const available = item.installed && item.enabled
                        return createElement('button', {
                          key: item.id,
                          type: 'button',
                          role: 'option',
                          'aria-selected': selected,
                          className: 'codingns-role-menu-item',
                          onClick: () => {
                            setAdapterId(item.id)
                            setModelId('')
                            setEffortId('')
                            setServiceTierId('')
                            setAdapterMenuOpen(false)
                          },
                          style: available ? undefined : { color: dshThemeColor.labelTertiary },
                        },
                          logo
                            ? createElement('img', { src: logo, alt: '', 'aria-hidden': true, style: adapterLogoStyle(item.id) })
                            : createElement('span', { 'aria-hidden': true, style: adapterFallbackBadgeStyle },
                                item.name.trim().charAt(0).toUpperCase() || '?'),
                          createElement('span', {
                            style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                          }, item.name),
                          selected
                            ? createElement('span', { 'aria-hidden': true, style: { flex: 'none', display: 'inline-flex', color: dshThemeColor.labelSecondary } },
                                createElement(CheckIcon, { size: 14 }))
                            : null,
                        )
                      }),
                    )
                  : null,
              ),
            ),
            createElement('label', { className: 'codingns-role-section', style: { gap: 8 } },
              createElement('span', { className: 'codingns-role-label' }, t('roles.fieldModel')),
              createElement('span', { className: 'codingns-role-select' },
                createElement('select', {
                  className: 'codingns-role-field',
                  value: modelId,
                  onChange: (event: ChangeEvent<HTMLSelectElement>) => {
                    setModelId(event.target.value)
                    setEffortId('')
                    setServiceTierId('')
                  },
                },
                  createElement('option', { value: '' }, t('roles.fieldModelDefault')),
                  ...allModels.map((model) => createElement('option', { key: model.id, value: model.id }, model.name)),
                  modelId !== '' && !allModels.some((item) => item.id === modelId)
                    ? createElement('option', { value: modelId }, modelId)
                    : null,
                ),
                selectChevron,
              ),
            ),
          ),

          createElement('div', { className: 'codingns-role-pair' },
            createElement('label', { className: 'codingns-role-section', style: { gap: 8 } },
              createElement('span', { className: 'codingns-role-label' }, t('roles.fieldEffort')),
              createElement('span', { className: 'codingns-role-select' },
                createElement('select', {
                  className: 'codingns-role-field',
                  value: effortId,
                  disabled: availableEfforts.length === 0 && effortId === '',
                  onChange: (event: ChangeEvent<HTMLSelectElement>) => setEffortId(event.target.value),
                },
                  createElement('option', { value: '' }, t('roles.fieldEffortDefault')),
                  ...availableEfforts.map((effort) => createElement('option', { key: effort, value: effort }, selectedModel?.effortLabels?.[effort] ?? effort)),
                  effortId !== '' && !availableEfforts.includes(effortId)
                    ? createElement('option', { value: effortId }, effortId)
                    : null,
                ),
                selectChevron,
              ),
            ),
            createElement('label', { className: 'codingns-role-section', style: { gap: 8 } },
              createElement('span', { className: 'codingns-role-label' }, t('roles.fieldServiceTier')),
              createElement('span', { className: 'codingns-role-select' },
                createElement('select', {
                  className: 'codingns-role-field',
                  value: serviceTierId,
                  disabled: availableTiers.length === 0 && serviceTierId === '',
                  onChange: (event: ChangeEvent<HTMLSelectElement>) => setServiceTierId(event.target.value),
                },
                  createElement('option', { value: '' }, t('roles.fieldServiceTierDefault')),
                  ...availableTiers.map((tier) => createElement('option', { key: tier.id, value: tier.id }, tier.name)),
                  serviceTierId !== '' && !availableTiers.some((tier) => tier.id === serviceTierId)
                    ? createElement('option', { value: serviceTierId },
                        serviceTierId === 'priority'
                          ? t('roles.fieldServiceTierFast')
                          : serviceTierId === 'default'
                            ? t('roles.fieldServiceTierStandard')
                            : serviceTierId)
                    : null,
                ),
                selectChevron,
              ),
            ),
          ),

          createElement('div', { className: 'codingns-role-section', style: { gap: 8, flex: '1 1 auto' } },
            createElement('div', { className: 'codingns-role-section-head' },
              createElement('label', { className: 'codingns-role-label', htmlFor: instructionsId }, t('roles.fieldInstructions')),
              createElement('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 10 } },
                createElement('span', { className: 'codingns-role-hint' },
                  instructionsCount > 0
                    ? t('roles.instructionsChars', { count: instructionsCount })
                    : t('roles.instructionsEmpty')),
                createElement('button', {
                  type: 'button',
                  className: 'codingns-role-btn',
                  'data-variant': 'outline',
                  'data-size': 'sm',
                  disabled: generatingInstructions || name.trim() === '',
                  onClick: () => { void handleGenerateInstructions() },
                },
                  createElement(SparklesIcon, { size: 13 }),
                  createElement('span', null,
                    generatingInstructions
                      ? t('roles.instructionsAiGenerating')
                      : instructionsCount > 0
                        ? t('roles.instructionsAiPolish')
                        : t('roles.instructionsAiGenerate')),
                ),
              ),
            ),
            createElement('textarea', {
              id: instructionsId,
              className: 'codingns-role-field',
              value: instructions,
              rows: 12,
              placeholder: t('roles.fieldInstructionsPlaceholder'),
              onChange: (event: ChangeEvent<HTMLTextAreaElement>) => setInstructions(event.target.value),
              style: { flex: '1 1 auto' },
            }),
          ),

          statusMessage !== null
            ? createElement('div', {
                role: statusMessage.kind === 'error' ? 'alert' : 'status',
                className: 'codingns-role-note',
                ...(statusMessage.kind === 'error' ? { 'data-tone': 'error' } : {}),
              }, statusMessage.text)
            : null,
        ),
      ),

      createElement('footer', { className: 'codingns-role-modal-footer' },
        isEditing && props.onCopyOptimizePrompt
          ? createElement('button', {
              type: 'button',
              className: 'codingns-role-btn',
              'data-variant': 'ghost',
              onClick: () => props.onCopyOptimizePrompt?.({ name: name.trim(), slug: existingSlug }),
              style: { marginLeft: -8, color: dshThemeColor.labelSecondary },
            },
              createElement(SparklesIcon, { size: 14 }),
              createElement('span', null, t('roles.copyAiOptimizePrompt')),
            )
          : createElement('span', null),
        createElement('div', { style: { display: 'flex', gap: 8 } },
          createElement('button', {
            type: 'button',
            className: 'codingns-role-btn',
            'data-variant': 'outline',
            'data-size': 'md',
            onClick: props.onClose,
          }, t('roles.cancel')),
          createElement('button', {
            type: 'button',
            className: 'codingns-role-btn',
            'data-variant': 'primary',
            'data-size': 'md',
            disabled: saving || name.trim() === '',
            onClick: () => { void handleSave() },
          }, saving ? t('roles.saving') : t('roles.save')),
        ),
      ),
    ),
  )

  return typeof document !== 'undefined' && document.body !== null
    ? createPortal(dialog, document.body)
    : dialog
}

function readFileAsBase64(file: File, fallbackError: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error(fallbackError))
    }
    reader.onerror = () => reject(reader.error ?? new Error(fallbackError))
    reader.readAsDataURL(file)
  })
}

const CIRCULAR_ADAPTER_LOGOS = new Set(['gemini', 'grok'])

function adapterLogoStyle(adapterId: string) {
  return {
    width: 16,
    height: 16,
    flex: '0 0 16px',
    objectFit: 'contain' as const,
    display: 'block',
    ...(CIRCULAR_ADAPTER_LOGOS.has(adapterId) ? { borderRadius: '50%' } : { borderRadius: 4 }),
  }
}

const adapterFallbackBadgeStyle = {
  width: 16,
  height: 16,
  flex: '0 0 16px',
  borderRadius: 4,
  background: 'var(--dsw-alias-bg-module-platform, rgba(127,127,127,.12))',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  fontSize: uiFontSize(10),
  fontWeight: 600,
  color: dshThemeColor.labelSecondary,
} as const
