import { createElement, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  SettingsSectionOwnerProps,
} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { FeatureRegistry } from '../features/registry.js'
import {
  CODINGNS_MODULES_FIELD,
  isFeatureEnabled,
  isFeatureDshVersionCompatible,
  type RestartFeatureStates,
  type CodingNsSettings,
} from '../shared/contracts/config.js'
import { settingsModules, type CodingNsSettingsModule } from './features/index.js'
import type { CodingNsClientFeatureModule, CodingNsClientServices } from './features/types.js'
import {
  dshSettingsBodyStyle,
  dshSettingsCardStyle,
  dshSettingsHeaderStyle,
  dshSettingsPageStyle,
  dshSettingsSubtitleStyle,
  dshSettingsSummaryDescriptionStyle,
  dshSettingsSummaryLabelStyle,
  dshSettingsSummaryStyle,
  dshSettingsSummaryTextStyle,
  dshSettingsToastStyle,
  dshThemeColor,
} from './theme.js'
import { useCodingNsTranslator } from './locale.js'
import { CODINGNS_VERSION, DSH_COMPATIBILITY, DSH_TESTED_VERSION, isDshVersionNewerThanTested, isLegacyDshVersion } from '../shared/contracts/version.js'
import type { CodingNsSettingsSnapshot, CodingNsSettingsStore } from '../dsh-capabilities/settings-store.js'
import { useMagpieInstallRequirement } from './feature-requirement.js'
import type { SettingsNotice } from './features/types.js'
import { CODINGNS_GITHUB_URL } from './settings-promo.js'
import { CodingNsSettingsUpdate } from './settings-update.js'
import { SettingsSwitch } from './settings-controls.js'
import { uiFontSize } from './font-scale.js'

const settingsSectionClass = {
  root: 'codingns4dsh-settings-page',
  header: 'codingns4dsh-settings-header',
  versionNotice: 'codingns4dsh-settings-version-notice',
  card: 'codingns4dsh-settings-card',
  summary: 'codingns4dsh-settings-summary',
  summaryText: 'codingns4dsh-settings-summary-text',
  description: 'codingns4dsh-settings-summary-description',
  body: 'codingns4dsh-settings-body',
} as const

// pnpm 会为不同 peer 上下文保留独立的 ui-slots 类型实例；插件在自己实际使用的
// 根实例上重申公开契约，避免依赖声明合并偶然穿过依赖副本。
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'settings.section': {
      kind: 'list'
      scope: 'root'
      owner: SettingsSectionOwnerProps
    }
  }
}

export interface CodingNsSectionProps extends PropsRuntime<'settings.section'> {
  readonly settings: CodingNsSettingsStore<CodingNsSettings>
  readonly registry: FeatureRegistry<CodingNsClientServices, CodingNsClientFeatureModule>
  readonly services: CodingNsClientServices
  /** 当前 Client 进程启动时捕获的重启生效模块状态。 */
  readonly restartStates?: RestartFeatureStates
}

/**
 * DSH 设置页中的 Codingns4DSH 区块。
 *
 * Module cards come from the registry. The header combines the existing brand
 * banner with a version disclosure for update details.
 */
export function CodingNsSettingsSection({ settings, registry, services, restartStates = {} }: CodingNsSectionProps): ReactElement {
  useEffect(() => installSettingsSectionStyles(), [])
  // useSyncExternalStore 要求 subscribe/getSnapshot 保持稳定引用，否则 React
  // 会在每次渲染后重新订阅并强制再次渲染整个设置分区。
  const store = useMemo(() => settingsSnapshotHandle(settings), [settings])
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const t = useCodingNsTranslator(services.locale)
  const [toast, setToast] = useState<SettingsNotice | null>(null)

  useEffect(() => {
    if (toast === null) return
    const timer = globalThis.setTimeout(() => setToast(null), 3200)
    return () => globalThis.clearTimeout(timer)
  }, [toast])

  const notify = (notice: SettingsNotice): void => setToast(notice)

  return createElement(
    'section',
    { className: settingsSectionClass.root, style: { ...dshSettingsPageStyle, maxWidth: 960, margin: '0 auto', padding: '8px clamp(12px, 3vw, 28px) 32px' } },
    toast === null ? null : createElement('div', {
      role: toast.kind === 'error' ? 'alert' : 'status',
      'aria-live': 'polite',
      style: { ...dshSettingsToastStyle, borderColor: toast.kind === 'error' ? dshThemeColor.error : toast.kind === 'success' ? dshThemeColor.success : dshThemeColor.border },
    }, toast.message),
    createElement(CodingNsSettingsUpdate, { services }),
    isDshVersionNewerThanTested(services.dshVersion) ? createElement('div', {
      role: 'status',
      className: settingsSectionClass.versionNotice,
      style: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: 8,
        padding: '8px 12px',
        border: `1px solid color-mix(in srgb, ${dshThemeColor.warning} 34%, ${dshThemeColor.border})`,
        borderRadius: 8,
        background: `color-mix(in srgb, ${dshThemeColor.warning} 8%, ${dshThemeColor.cardBackground})`,
        color: dshThemeColor.labelSecondary,
        fontSize: uiFontSize(12),
        lineHeight: 1.55,
      },
    }, t('settings.untestedDshWarning', { version: services.dshVersion, tested: DSH_TESTED_VERSION })) : null,
    // 标题交给 DSH 设置页自己的导航项；这里只保留一句作用域说明，避免同一页出现两级标题。
    createElement('header', { className: settingsSectionClass.header, style: dshSettingsHeaderStyle },
      createElement('p', { style: dshSettingsSubtitleStyle }, t('settings.subtitle')),
    ),
    createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
      settingsModules(registry).map((entry) => createElement(FeatureCard, {
        key: entry.module.descriptor.name,
        entry,
        snapshot,
        services,
        restartStates,
        notify,
      })),
    ),
    createElement('details', { style: { alignSelf: 'center', display: 'flex', flexDirection: 'column-reverse', alignItems: 'center', marginTop: 4, color: dshThemeColor.labelTertiary, textAlign: 'center', fontSize: uiFontSize(12), lineHeight: 1.5 } },
      createElement('summary', { style: { cursor: 'pointer', color: dshThemeColor.labelSecondary, listStylePosition: 'inside' } }, t('settings.version', { version: CODINGNS_VERSION })),
      createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'center', maxWidth: 'min(100%, 560px)', marginBottom: 8, padding: '8px 12px', border: `1px solid ${dshThemeColor.border}`, borderRadius: 6, background: dshThemeColor.surfaceSubtle } },
        createElement('div', undefined, t('settings.compatibility', { range: DSH_COMPATIBILITY })),
        createElement('div', undefined, t('settings.testedDshVersion', { version: DSH_TESTED_VERSION })),
        createElement('a', { href: CODINGNS_GITHUB_URL, target: '_blank', rel: 'noreferrer', style: { color: dshThemeColor.accent, overflowWrap: 'anywhere' } }, CODINGNS_GITHUB_URL),
      ),
    ),
  )
}

/** 稳定引用包装：设置页只依赖内部 Store 契约，不感知 DSH 侧实现。 */
function settingsSnapshotHandle(settings: CodingNsSettingsStore<CodingNsSettings>): {
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => CodingNsSettingsSnapshot<CodingNsSettings>
} {
  return {
    subscribe: (listener) => settings.subscribe(listener),
    getSnapshot: () => settings.getSnapshot(),
  }
}

interface FeatureCardProps {
  readonly entry: CodingNsSettingsModule
  readonly snapshot: CodingNsSettingsSnapshot<CodingNsSettings>
  readonly services: CodingNsClientServices
  readonly restartStates: RestartFeatureStates
  readonly notify: (notice: SettingsNotice) => void
}

/** 通用功能模块卡片：标题栏开关由 descriptor.ui 决定，内容由模块自己提供。 */
function FeatureCard({ entry, snapshot, services, restartStates, notify }: FeatureCardProps): ReactElement {
  const { module, ui } = entry
  const [open, setOpen] = useState(ui.defaultOpen === true)
  // 折叠卡片首次展开才挂载业务面板；之后保留实例，避免收起时丢失未保存的草稿。
  const [hasOpened, setHasOpened] = useState(ui.defaultOpen === true)
  const t = useCodingNsTranslator(services.locale)
  const versionCompatible = isFeatureDshVersionCompatible(module.descriptor, services.dshVersion)
  const requestedEnabled = isFeatureEnabled(module.descriptor, snapshot.value)
  const temporarilyDisabled = module.descriptor.disabled === true
  const enabled = !temporarilyDisabled && versionCompatible && requestedEnabled
  const panel = module.settingsPanel
  // 依赖本机程序的模块（例如 Magpie）先探测，未安装时不允许启用。
  // 只有声明了 requirementKey 的卡片才读取探测结果；其余模块既不请求，也不显示任何检测提示。
  const needsRequirement = ui.requirementKey !== undefined
  const installedRequirement = useMagpieInstallRequirement(needsRequirement ? services : null)
  const requirement = needsRequirement ? installedRequirement : null
  const requirementBlocked = !enabled && requirement !== null && requirement.state !== 'ready'
  // 常驻模块不提供关闭入口；设置未就绪、只读或本机缺少依赖时也不允许切换。
  const switchDisabled = temporarilyDisabled || ui.alwaysEnabled === true || !versionCompatible
    || snapshot.status === 'loading' || !snapshot.writable || requirementBlocked

  const toggle = (next: boolean): void => {
    if (requirementBlocked) {
      notify({ kind: 'error', message: t(requirement.requirementKey) })
      return
    }
    if (!versionCompatible) {
      notify({ kind: 'error', message: t('settings.versionBlocked', {
        version: services.dshVersion,
        minimum: module.descriptor.minimumDshVersion ?? t('settings.unknownVersion'),
      }) })
      return
    }
    void services.settings
      .mutate([{ op: 'set', path: [CODINGNS_MODULES_FIELD, module.descriptor.name], value: next }])
      .then((accepted) => {
        if (!accepted) {
          notify({ kind: 'error', message: t('settings.moduleWriteRejected') })
          return
        }
        notify({ kind: 'success', message: t(next ? 'settings.moduleEnabled' : 'settings.moduleDisabled', { label: t(ui.labelKey ?? ui.label) }) })
      })
      .catch((cause: unknown) => {
        notify({ kind: 'error', message: cause instanceof Error ? cause.message : String(cause) })
      })
  }

  return createElement(
    'details',
    {
      open,
      onToggle: (event: { currentTarget: { open: boolean } }) => {
        setOpen(event.currentTarget.open)
        if (event.currentTarget.open) setHasOpened(true)
      },
      className: settingsSectionClass.card,
      style: dshSettingsCardStyle,
    },
    createElement('summary', {
      className: settingsSectionClass.summary,
      style: dshSettingsSummaryStyle,
    },
      createElement('span', { className: settingsSectionClass.summaryText, style: dshSettingsSummaryTextStyle },
        createElement('span', {
          'aria-hidden': true,
          style: {
            width: 8,
            height: 8,
            flex: '0 0 8px',
            borderRight: `1.5px solid ${dshThemeColor.labelTertiary}`,
            borderBottom: `1.5px solid ${dshThemeColor.labelTertiary}`,
            transform: open ? 'rotate(45deg)' : 'rotate(-45deg)',
            transformOrigin: 'center',
            transition: 'transform 160ms ease',
          },
        }),
        createElement('span', { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 } },
          createElement('span', { style: dshSettingsSummaryLabelStyle }, t(ui.labelKey ?? ui.label)),
          createElement('span', { className: settingsSectionClass.description, style: dshSettingsSummaryDescriptionStyle }, t(ui.descriptionKey ?? ui.description)),
        ),
      ),
      createElement(FeatureSwitch, {
        label: t(ui.labelKey ?? ui.label),
        checked: enabled,
        disabled: switchDisabled,
        onChange: toggle,
      }),
    ),
    createElement('div', { className: settingsSectionClass.body, style: dshSettingsBodyStyle },
      versionCompatible && ui.legacyFallback === true && isLegacyDshVersion(services.dshVersion)
        ? createElement('div', { role: 'status', style: { marginBottom: 10, color: dshThemeColor.labelSecondary } }, t(ui.legacyFallbackKey ?? 'settings.legacyFallback'))
        : null,
      !versionCompatible
        ? createElement('div', { role: 'alert', style: { marginBottom: 10, color: dshThemeColor.error } }, t('settings.versionBlocked', {
          version: services.dshVersion,
          minimum: module.descriptor.minimumDshVersion ?? t('settings.unknownVersion'),
        }))
        : null,
      temporarilyDisabled
        ? createElement('div', { role: 'status', style: { marginBottom: 10, color: dshThemeColor.labelSecondary } }, t('settings.maintenanceDisabled'))
        : null,
      requirement === null || requirement.state === 'ready'
        ? null
        : createElement('div', {
          role: requirement.state === 'missing' ? 'alert' : 'status',
          'data-codingns-requirement': requirement.state,
          style: { marginBottom: 10, color: requirement.state === 'missing' ? dshThemeColor.error : dshThemeColor.labelSecondary },
        }, t(requirement.state === 'missing' ? requirement.requirementKey : requirement.checkingKey)),
      !hasOpened || panel === undefined ? null : createElement(panel, { services, enabled, snapshot, notify, requirement }),
    ),
  )
}

const settingsSectionCss = `
.${settingsSectionClass.root}{font-family:var(--dsw-font-family,inherit);}
.${settingsSectionClass.versionNotice}::before{content:"";flex:0 0 6px;width:6px;height:6px;margin-top:6px;border-radius:999px;background:${dshThemeColor.warning}}
.${settingsSectionClass.card}{transition:border-color 160ms ease,box-shadow 160ms ease,background 160ms ease}
.${settingsSectionClass.card}:hover{border-color:var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));box-shadow:var(--dsw-elevation-soft,0 2px 8px rgba(0,0,0,.08))}
.${settingsSectionClass.card}[open]{border-color:color-mix(in srgb,var(--dsw-alias-button-info-fill) 42%,var(--dsw-alias-border-l2));box-shadow:var(--dsw-elevation-soft,0 2px 8px rgba(0,0,0,.08))}
.${settingsSectionClass.summary}:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06))}
.${settingsSectionClass.summary}:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.${settingsSectionClass.summary}::-webkit-details-marker{display:none}
.${settingsSectionClass.description}{overflow-wrap:anywhere}
@media (max-width:640px){
 .${settingsSectionClass.root}{max-width:none!important;margin:0!important;padding:4px 0 24px!important;gap:12px!important}
 .${settingsSectionClass.header}{padding:0 4px 12px!important}
 .${settingsSectionClass.summary}{align-items:flex-start;min-height:64px;padding:14px 12px}
 .${settingsSectionClass.summaryText}{align-items:flex-start;gap:9px}
 .${settingsSectionClass.description}{display:block;line-height:1.5;white-space:normal}
 .${settingsSectionClass.body}{padding:12px 12px 14px}
}
@media (prefers-reduced-motion:reduce){.${settingsSectionClass.card}{transition:none}}
`

let settingsSectionStyleState: { element: HTMLStyleElement; users: number } | undefined
function installSettingsSectionStyles(): () => void {
  if (typeof document === 'undefined' || document.head === null) return () => undefined
  if (settingsSectionStyleState === undefined) {
    const element = document.createElement('style')
    element.dataset.plugin = 'codingns4dsh'
    element.dataset.pluginCss = 'codingns4dsh-settings-section'
    element.textContent = settingsSectionCss
    document.head.appendChild(element)
    settingsSectionStyleState = { element, users: 0 }
  }
  const state = settingsSectionStyleState
  state.users += 1
  return () => {
    state.users -= 1
    if (state.users > 0) return
    state.element.remove()
    settingsSectionStyleState = undefined
  }
}

interface FeatureSwitchProps {
  readonly label: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly onChange: (next: boolean) => void
}

/** 标题栏开关：真实 checkbox 语义，点击不会连带折叠卡片。 */
function FeatureSwitch({ label, checked, disabled, onChange }: FeatureSwitchProps): ReactElement {
  return createElement('label', {
    style: { display: 'inline-flex', flex: '0 0 auto', marginLeft: 'auto' },
    onClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  },
    createElement(SettingsSwitch, {
      variant: 'module',
      'aria-label': label,
      checked,
      disabled,
      onChange: (event: { currentTarget: { checked: boolean } }) => onChange(event.currentTarget.checked),
    }),
  )
}
