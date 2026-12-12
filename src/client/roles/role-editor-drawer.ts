import { createElement, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ChangeEvent, ReactElement } from 'react'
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
import { dshPopupSurfaceStyle, dshSettingsButtonStyle, dshSettingsFieldStyle, dshSettingsHelpStyle, dshThemeColor } from '../theme.js'
import { uiFontSize } from '../font-scale.js'
import { generateRoleAvatarRpc, generateRoleInstructionsRpc, saveRoleRpc, uploadRoleAvatarRpc } from './api.js'
import { CloseIcon, SparklesIcon, UploadIcon } from './icons.js'
import { RoleBadgeCard } from './role-badge-card.js'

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

  const palette = ROLE_ACCENT_PALETTE[accentColor] ?? ROLE_ACCENT_PALETTE.mist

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

  const dialog = createElement('div', {
    role: 'dialog',
    'aria-modal': true,
    'aria-label': isEditing ? t('roles.editorEditTitle') : t('roles.editorCreateTitle'),
    style: overlayStyle,
    onClick: (event) => {
      if (event.target === event.currentTarget) props.onClose()
    },
  },
    createElement('div', { style: drawerStyle },
      // Clean solid studio header
      createElement('header', { style: drawerHeaderStyle },
        createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 11, minWidth: 0 } },
          createElement('div', {
            style: {
              width: 30,
              height: 30,
              borderRadius: 9,
              overflow: 'hidden',
              border: `1.5px solid color-mix(in srgb, ${palette.accent} 34%, ${dshThemeColor.border})`,
              boxShadow: `0 2px 8px color-mix(in srgb, ${palette.accent} 18%, transparent)`,
              flex: 'none',
            },
          }, createElement('img', {
            src: roleAvatarUrl(avatar),
            alt: '',
            'aria-hidden': true,
            style: { width: '100%', height: '100%', objectFit: 'cover', display: 'block' },
          })),
          createElement('strong', { style: { fontSize: uiFontSize(16), fontWeight: 650, letterSpacing: '-0.015em' } },
            isEditing ? t('roles.editorEditTitle') : t('roles.editorCreateTitle')),
        ),
        createElement('button', {
          type: 'button',
          className: 'codingns-role-icon-btn',
          title: t('roles.close'),
          'aria-label': t('roles.close'),
          onClick: props.onClose,
          style: headerCloseBtnStyle,
        }, createElement(CloseIcon, { size: 16 })),
      ),

      // Two-pane studio layout
      createElement('div', { style: twoPaneStyle },
        // Left pane: Live Badge Preview + Solid Swatches + Avatar Gallery + AI Avatar Studio
        createElement('div', {
          style: {
            ...leftPaneStyle,
            background: dshThemeColor.surfaceSubtle,
          },
        },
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

          // Accent colors
          createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
            createElement('span', { style: sectionLabelStyle },
              `${t('roles.fieldAccentColor')} · ${t(`roles.accent.${accentColor}`)}`),
            createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
              ...ROLE_ACCENT_COLORS.map((color) => {
                const swatch = ROLE_ACCENT_PALETTE[color]
                const active = accentColor === color
                return createElement('button', {
                  key: color,
                  type: 'button',
                  className: 'codingns-role-swatch',
                  title: t(`roles.accent.${color}`),
                  'aria-label': t(`roles.accent.${color}`),
                  'aria-pressed': active,
                  onClick: () => setAccentColor(color),
                  style: {
                    width: 22,
                    height: 22,
                    borderRadius: '50%',
                    border: 'none',
                    background: swatch.accent,
                    boxShadow: active
                      ? `0 0 0 2px ${dshThemeColor.menuBackground}, 0 0 0 4px ${swatch.accent}`
                      : '0 1px 4px rgba(15,23,42,0.16)',
                    cursor: 'pointer',
                    padding: 0,
                  },
                })
              }),
            ),
          ),

          // Avatar header: Built-in label + Upload + Direct AI Engine Picker
          createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 9 } },
            createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 } },
              createElement('span', { style: sectionLabelStyle }, t('roles.fieldAvatar')),
              createElement('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                createElement('button', {
                  type: 'button',
                  disabled: uploading,
                  onClick: () => fileInputRef.current?.click(),
                  style: compactIconLabelBtnStyle,
                },
                  createElement(UploadIcon, { size: 12.5 }),
                  createElement('span', null, uploading ? t('roles.avatarUploading') : t('roles.avatarUpload')),
                ),
                createElement('div', { ref: aiEngineMenuRef, style: { position: 'relative' } },
                  createElement('button', {
                    type: 'button',
                    disabled: generating,
                    'aria-haspopup': 'menu',
                    'aria-expanded': aiEngineMenuOpen,
                    onClick: () => setAiEngineMenuOpen((open) => !open),
                    style: {
                      ...compactIconLabelBtnStyle,
                      borderColor: aiEngineMenuOpen || generating
                        ? palette.accent
                        : `color-mix(in srgb, ${palette.accent} 36%, ${dshThemeColor.border})`,
                      background: aiEngineMenuOpen || generating
                        ? palette.accent
                        : dshThemeColor.menuBackground,
                      color: aiEngineMenuOpen || generating
                        ? '#ffffff'
                        : `color-mix(in srgb, ${palette.accent} 86%, ${dshThemeColor.labelPrimary})`,
                      fontWeight: 600,
                    },
                  },
                    createElement(SparklesIcon, { size: 12.5 }),
                    createElement('span', null, generating ? t('roles.avatarAiGenerating') : t('roles.avatarAiTrigger')),
                  ),
                  aiEngineMenuOpen
                    ? createElement('div', {
                        role: 'menu',
                        'aria-label': t('roles.avatarAiEngineLabel'),
                        style: {
                          ...adapterDropdownMenuStyle,
                          left: 'auto',
                          right: 0,
                          minWidth: 224,
                        },
                      },
                        createElement('div', {
                          style: {
                            padding: '4px 8px 5px',
                            fontSize: uiFontSize(10.8),
                            fontWeight: 600,
                            color: dshThemeColor.labelSecondary,
                          },
                        }, t('roles.avatarAiEngineLabel')),
                        ...imageEngineOptions.map((option) => createElement('button', {
                          key: option.id,
                          type: 'button',
                          role: 'menuitem',
                          disabled: !option.available || generating,
                          className: 'codingns-role-icon-btn',
                          onClick: () => {
                            if (!option.available || generating) return
                            void handleGenerateAvatar(option)
                          },
                          style: {
                            ...adapterOptionBtnStyle,
                            opacity: option.available ? 1 : 0.48,
                            cursor: option.available ? 'pointer' : 'not-allowed',
                          },
                        },
                          option.logo
                            ? createElement('img', {
                                src: option.logo,
                                alt: '',
                                'aria-hidden': true,
                                style: adapterLogoStyle(option.id),
                              })
                            : createElement(SparklesIcon, { size: 14 }),
                          createElement('span', {
                            style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                          }, option.label),
                          createElement('span', {
                            style: {
                              padding: '1px 6px',
                              borderRadius: 999,
                              fontSize: uiFontSize(10),
                              fontWeight: 600,
                              background: option.available
                                ? `color-mix(in srgb, ${palette.accent} 12%, transparent)`
                                : 'transparent',
                              color: option.available
                                ? `color-mix(in srgb, ${palette.accent} 86%, ${dshThemeColor.labelPrimary})`
                                : dshThemeColor.labelTertiary,
                              flex: 'none',
                            },
                          }, !option.available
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

            // Built-in avatar category tabs (All 36 / Portraits 12 / Icons 24)
            createElement('div', {
              role: 'tablist',
              'aria-label': t('roles.fieldAvatar'),
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: 3,
                borderRadius: 9,
                background: dshThemeColor.menuBackground,
                border: `1px solid ${dshThemeColor.border}`,
                alignSelf: 'flex-start',
              },
            },
              ...([
                ['all', t('roles.avatarTabAll'), BUILTIN_ROLE_AVATAR_IDS.length],
                ['portraits', t('roles.avatarTabPortraits'), BUILTIN_ROLE_PORTRAIT_AVATAR_IDS.length],
                ['emblems', t('roles.avatarTabEmblems'), BUILTIN_ROLE_EMBLEM_AVATAR_IDS.length],
              ] as const).map(([key, label, count]) => {
                const active = avatarTab === key
                return createElement('button', {
                  key,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': active,
                  onClick: () => setAvatarTab(key),
                  style: {
                    border: 'none',
                    borderRadius: 6,
                    padding: '3px 9px',
                    fontSize: uiFontSize(11.2),
                    fontWeight: active ? 600 : 500,
                    background: active ? palette.accent : 'transparent',
                    color: active ? '#ffffff' : dshThemeColor.labelSecondary,
                    cursor: 'pointer',
                    transition: 'background 140ms ease, color 140ms ease',
                  },
                }, `${label} ${count}`)
              }),
            ),

            // Built-in avatar grid (12 studio portraits + 24 vector emblems, all inlined)
            createElement('div', {
              style: {
                display: 'grid',
                gridTemplateColumns: avatarTab === 'portraits' ? 'repeat(4, 1fr)' : 'repeat(6, 1fr)',
                gap: avatarTab === 'portraits' ? 8 : 6,
                maxHeight: 236,
                overflowY: 'auto',
                padding: '3px 2px',
              },
            },
              ...visibleBuiltinAvatars.map((id) => {
                const candidate: RoleAvatar = `builtin:${id}`
                const active = avatar === candidate
                const avatarLabel = t(`roles.avatarBuiltin.${id}`)
                return createElement('button', {
                  key: id,
                  type: 'button',
                  className: 'codingns-role-avatar-tile',
                  title: avatarLabel,
                  'aria-label': avatarLabel,
                  'aria-pressed': active,
                  onClick: () => setAvatar(candidate),
                  style: {
                    padding: 2,
                    borderRadius: avatarTab === 'portraits' ? 12 : 10,
                    border: active ? `2px solid ${palette.accent}` : `1px solid ${dshThemeColor.border}`,
                    background: dshThemeColor.menuBackground,
                    boxShadow: active ? `0 0 0 3px color-mix(in srgb, ${palette.accent} 20%, transparent)` : 'none',
                    cursor: 'pointer',
                    aspectRatio: '1',
                    overflow: 'hidden',
                  },
                }, createElement('img', {
                  src: roleAvatarUrl(candidate),
                  alt: avatarLabel,
                  style: {
                    width: '100%',
                    height: '100%',
                    display: 'block',
                    borderRadius: avatarTab === 'portraits' ? 9 : 7,
                    objectFit: 'cover',
                  },
                }))
              }),
            ),
          ),
        ),

        // Right pane: Identity + Balanced 2x2 Runtime Config + Markdown Instructions
        createElement('div', { style: rightPaneStyle },
          createElement('label', { style: fieldGroupStyle },
            createElement('span', { style: sectionLabelStyle }, t('roles.fieldName')),
            createElement('input', {
              className: 'codingns-role-input',
              type: 'text',
              value: name,
              placeholder: t('roles.fieldNamePlaceholder'),
              onChange: (event: ChangeEvent<HTMLInputElement>) => setName(event.target.value),
              style: inputStyle,
            }),
          ),

          createElement('label', { style: fieldGroupStyle },
            createElement('span', { style: sectionLabelStyle }, t('roles.fieldDescription')),
            createElement('input', {
              className: 'codingns-role-input',
              type: 'text',
              value: description,
              placeholder: t('roles.fieldDescriptionPlaceholder'),
              onChange: (event: ChangeEvent<HTMLInputElement>) => setDescription(event.target.value),
              style: inputStyle,
            }),
          ),

          // Balanced 2x2 Runtime Preset Grid (Adapter + Model / Effort + Speed Tier)
          createElement('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 11 } },
            createElement('div', { ref: adapterMenuRef, style: { ...fieldGroupStyle, position: 'relative' } },
              createElement('span', { style: sectionLabelStyle }, t('roles.fieldAdapter')),
              createElement('button', {
                type: 'button',
                className: 'codingns-role-input',
                'aria-haspopup': 'listbox',
                'aria-expanded': adapterMenuOpen,
                onClick: () => setAdapterMenuOpen((open) => !open),
                style: adapterTriggerBtnStyle,
              },
                adapterLogo
                  ? createElement('img', {
                      src: adapterLogo,
                      alt: '',
                      'aria-hidden': true,
                      style: adapterLogoStyle(adapterId),
                    })
                  : createElement('span', { 'aria-hidden': true, style: adapterFallbackBadgeStyle },
                      adapterLabel.trim().charAt(0).toUpperCase() || '?'),
                createElement('span', {
                  style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left' },
                }, adapterLabel),
                createElement('span', { 'aria-hidden': true, style: { color: dshThemeColor.labelTertiary, fontSize: uiFontSize(10), flex: 'none' } },
                  adapterMenuOpen ? '▴' : '▾'),
              ),
              adapterMenuOpen
                ? createElement('div', {
                    role: 'listbox',
                    'aria-label': t('roles.fieldAdapter'),
                    style: adapterDropdownMenuStyle,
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
                        className: 'codingns-role-icon-btn',
                        onClick: () => {
                          setAdapterId(item.id)
                          setModelId('')
                          setEffortId('')
                          setServiceTierId('')
                          setAdapterMenuOpen(false)
                        },
                        style: {
                          ...adapterOptionBtnStyle,
                          background: selected ? `color-mix(in srgb, ${palette.accent} 12%, transparent)` : 'transparent',
                          fontWeight: selected ? 600 : 400,
                          opacity: available ? 1 : 0.6,
                        },
                      },
                        createElement('span', {
                          'aria-hidden': true,
                          style: { width: 14, flex: '0 0 14px', textAlign: 'center', fontSize: uiFontSize(12), color: palette.accent },
                        }, selected ? '✓' : ''),
                        logo
                          ? createElement('img', {
                              src: logo,
                              alt: '',
                              'aria-hidden': true,
                              style: adapterLogoStyle(item.id),
                            })
                          : createElement('span', { 'aria-hidden': true, style: adapterFallbackBadgeStyle },
                              item.name.trim().charAt(0).toUpperCase() || '?'),
                        createElement('span', {
                          style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                        }, item.name),
                      )
                    }),
                  )
                : null,
            ),
            createElement('label', { style: fieldGroupStyle },
              createElement('span', { style: sectionLabelStyle }, t('roles.fieldModel')),
              createElement('select', {
                className: 'codingns-role-input',
                value: modelId,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => {
                  setModelId(event.target.value)
                  setEffortId('')
                  setServiceTierId('')
                },
                style: inputStyle,
              },
                createElement('option', { value: '' }, t('roles.fieldModelDefault')),
                ...allModels.map((model) => createElement('option', { key: model.id, value: model.id }, model.name)),
                modelId !== '' && !allModels.some((item) => item.id === modelId)
                  ? createElement('option', { value: modelId }, modelId)
                  : null,
              ),
            ),
            createElement('label', { style: fieldGroupStyle },
              createElement('span', { style: sectionLabelStyle }, t('roles.fieldEffort')),
              createElement('select', {
                className: 'codingns-role-input',
                value: effortId,
                disabled: availableEfforts.length === 0 && effortId === '',
                onChange: (event: ChangeEvent<HTMLSelectElement>) => setEffortId(event.target.value),
                style: inputStyle,
              },
                createElement('option', { value: '' }, t('roles.fieldEffortDefault')),
                ...availableEfforts.map((effort) => createElement('option', { key: effort, value: effort }, selectedModel?.effortLabels?.[effort] ?? effort)),
                effortId !== '' && !availableEfforts.includes(effortId)
                  ? createElement('option', { value: effortId }, effortId)
                  : null,
              ),
            ),
            createElement('label', { style: fieldGroupStyle },
              createElement('span', { style: sectionLabelStyle }, t('roles.fieldServiceTier')),
              createElement('select', {
                className: 'codingns-role-input',
                value: serviceTierId,
                disabled: availableTiers.length === 0 && serviceTierId === '',
                onChange: (event: ChangeEvent<HTMLSelectElement>) => setServiceTierId(event.target.value),
                style: inputStyle,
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
            ),
          ),

          createElement('div', { style: { ...fieldGroupStyle, flex: '1 1 auto' } },
            createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
              createElement('span', { style: sectionLabelStyle }, t('roles.fieldInstructions')),
              createElement('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
                createElement('span', { style: dshSettingsHelpStyle },
                  instructionsCount > 0
                    ? t('roles.instructionsChars', { count: instructionsCount })
                    : t('roles.instructionsEmpty')),
                createElement('button', {
                  type: 'button',
                  disabled: generatingInstructions || name.trim() === '',
                  onClick: () => { void handleGenerateInstructions() },
                  style: {
                    ...compactIconLabelBtnStyle,
                    padding: '4px 10px',
                    fontSize: uiFontSize(11.5),
                    fontWeight: 600,
                    borderColor: `color-mix(in srgb, ${palette.accent} 34%, ${dshThemeColor.border})`,
                    background: `color-mix(in srgb, ${palette.accent} 10%, ${dshThemeColor.menuBackground})`,
                    color: `color-mix(in srgb, ${palette.accent} 86%, ${dshThemeColor.labelPrimary})`,
                  },
                },
                  createElement(SparklesIcon, { size: 12.5 }),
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
              className: 'codingns-role-input',
              value: instructions,
              rows: 10,
              placeholder: t('roles.fieldInstructionsPlaceholder'),
              onChange: (event: ChangeEvent<HTMLTextAreaElement>) => setInstructions(event.target.value),
              style: {
                ...inputStyle,
                minHeight: 224,
                flex: '1 1 auto',
                resize: 'vertical',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                lineHeight: 1.55,
                padding: '10px 12px',
              },
            }),
          ),

          statusMessage !== null
            ? createElement('div', {
                role: statusMessage.kind === 'error' ? 'alert' : 'status',
                style: {
                  padding: '8px 11px',
                  borderRadius: 10,
                  fontSize: uiFontSize(12),
                  border: `1px solid ${statusMessage.kind === 'error'
                    ? 'color-mix(in srgb, #e11d48 34%, transparent)'
                    : `color-mix(in srgb, ${palette.accent} 26%, transparent)`}`,
                  background: statusMessage.kind === 'error'
                    ? 'color-mix(in srgb, #e11d48 8%, transparent)'
                    : `color-mix(in srgb, ${palette.accent} 8%, transparent)`,
                  color: statusMessage.kind === 'error' ? dshThemeColor.error : dshThemeColor.labelPrimary,
                },
              }, statusMessage.text)
            : null,
        ),
      ),

      // Studio Footer
      createElement('footer', { style: drawerFooterStyle },
        isEditing && props.onCopyOptimizePrompt
          ? createElement('button', {
              type: 'button',
              onClick: () => props.onCopyOptimizePrompt?.({ name: name.trim(), slug: existingSlug }),
              style: compactIconLabelBtnStyle,
            },
              createElement(SparklesIcon, { size: 13 }),
              createElement('span', null, t('roles.copyAiOptimizePrompt')),
            )
          : createElement('span', null),
        createElement('div', { style: { display: 'flex', gap: 9 } },
          createElement('button', {
            type: 'button',
            onClick: props.onClose,
            style: { ...dshSettingsButtonStyle, borderRadius: 10, padding: '7px 14px' },
          }, t('roles.cancel')),
          createElement('button', {
            type: 'button',
            className: 'codingns-role-primary-btn',
            disabled: saving || name.trim() === '',
            onClick: () => { void handleSave() },
            style: {
              ...dshSettingsButtonStyle,
              borderRadius: 10,
              padding: '7px 18px',
              border: 'none',
              background: palette.accent,
              color: '#ffffff',
              fontWeight: 600,
              boxShadow: `0 2px 10px color-mix(in srgb, ${palette.accent} 26%, transparent)`,
            },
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

const overlayStyle = {
  position: 'fixed' as const,
  inset: 0,
  zIndex: 10050,
  background: dshThemeColor.overlay,
  backdropFilter: 'blur(6px)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 20,
  boxSizing: 'border-box' as const,
}

const drawerStyle = {
  width: 'min(960px, 100%)',
  maxHeight: 'calc(100vh - 40px)',
  display: 'flex',
  flexDirection: 'column' as const,
  borderRadius: 18,
  border: `1px solid ${dshThemeColor.border}`,
  background: dshThemeColor.menuBackground,
  color: dshThemeColor.labelPrimary,
  boxShadow: '0 24px 64px rgba(15,23,42,0.24)',
  overflow: 'hidden',
}

const drawerHeaderStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: '13px 20px',
  borderBottom: `1px solid ${dshThemeColor.border}`,
}

const headerCloseBtnStyle = {
  width: 30,
  height: 30,
  padding: 0,
  border: 'none',
  borderRadius: 9,
  background: 'transparent',
  color: dshThemeColor.labelSecondary,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: 'pointer',
} as const

const twoPaneStyle = {
  display: 'grid',
  gridTemplateColumns: 'minmax(290px, 336px) minmax(0, 1fr)',
  overflowY: 'auto' as const,
  flex: '1 1 auto',
}

const leftPaneStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 14,
  minWidth: 0,
  padding: 18,
  borderRight: `1px solid ${dshThemeColor.border}`,
}

const rightPaneStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 13,
  minWidth: 0,
  padding: 20,
}

const drawerFooterStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  padding: '12px 20px',
  borderTop: `1px solid ${dshThemeColor.border}`,
  background: dshThemeColor.surfaceSubtle,
}

const fieldGroupStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 5,
  minWidth: 0,
}

const sectionLabelStyle = {
  fontSize: uiFontSize(12),
  fontWeight: 600,
  color: dshThemeColor.labelSecondary,
}

const inputStyle = {
  ...dshSettingsFieldStyle,
  width: '100%',
  borderRadius: 10,
  minHeight: 36,
  boxSizing: 'border-box' as const,
  transition: 'border-color 140ms ease, box-shadow 140ms ease',
}

const compactIconLabelBtnStyle = {
  ...dshSettingsButtonStyle,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  padding: '5px 10px',
  borderRadius: 9,
  fontSize: uiFontSize(11.8),
  whiteSpace: 'nowrap' as const,
  transition: 'background 140ms ease, border-color 140ms ease, color 140ms ease',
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
  border: `1px solid ${dshThemeColor.border}`,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  fontSize: uiFontSize(10),
  fontWeight: 600,
  color: dshThemeColor.labelSecondary,
} as const

const adapterTriggerBtnStyle = {
  ...inputStyle,
  display: 'flex',
  alignItems: 'center',
  gap: 7,
  cursor: 'pointer',
  minHeight: 36,
} as const

const adapterDropdownMenuStyle = {
  ...dshPopupSurfaceStyle,
  position: 'absolute' as const,
  top: 'calc(100% + 5px)',
  left: 0,
  right: 0,
  minWidth: 215,
  maxHeight: 260,
  overflowY: 'auto' as const,
  zIndex: 10100,
  padding: 5,
  borderRadius: 11,
  border: `1px solid ${dshThemeColor.border}`,
  boxShadow: '0 14px 34px rgba(15,23,42,0.16)',
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 2,
}

const adapterOptionBtnStyle = {
  width: '100%',
  display: 'flex',
  alignItems: 'center',
  gap: 7,
  padding: '6px 8px',
  border: 'none',
  borderRadius: 7,
  color: dshThemeColor.labelPrimary,
  fontSize: uiFontSize(12.2),
  textAlign: 'left' as const,
  cursor: 'pointer',
} as const
