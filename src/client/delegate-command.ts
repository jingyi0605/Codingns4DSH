import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { CodingNsCliAdapterDescriptor } from '../shared/contracts/cli-adapter.js'
import type { CodingNsRpcClient } from './features/types.js'
import { useCodingNsTranslator, type CodingNsLocale } from './locale.js'
import { adapterCatalogWithDsh, callCliRpc } from './cli-catalog.js'
import type { CodingNsCliModelCatalog } from '../shared/contracts/cli-adapter.js'
import { subscribeAdapterCatalogChanged } from './adapter-catalog-watch.js'
import { appendDelegateCarrier, DELEGATE_COMMAND_NAME, delegateAdapterOptions, delegateRoleOptions, type DelegateAdapterOption } from './delegate-plan.js'
import { DELEGATE_POPUP_LOGO_ATTRIBUTE, setDelegatePopupOptions, startDelegateUiDom } from './delegate-ui-dom.js'
import { mountDelegationCard } from './delegation-card.js'
import { providerIconUrl } from './provider-icons.js'
import { getModelCatalogCache, loadModelCatalog } from './model-catalog-cache.js'
import { resolveDelegateIcon } from '../dsh-capabilities/client/primitives-adapter.js'
import { debugInfo, debugWarn } from '../shared/debug.js'
import { encodeDelegationCarrier, encodeRoleDelegationCarrier } from '../shared/delegation-carrier.js'
import { refreshAgentRoles } from './roles/store.js'
import { createMagpieModelTagNode } from './magpie-model-tag.js'
import { ensureDelegatePopupStyle } from './delegate-popup-styles.js'
import { agentHostIdForSession } from './agent-host-catalog.js'
import { bareSlashSpanAtCaret } from './command-token.js'

const DELEGATE_REFERENCE_SOURCE = 'codingns-delegate'
const delegateReferenceLabels = new Map<string, string>()
const delegateAdapterLabels = new Map<string, string>()

interface ModelRow {
  readonly id: string
  readonly label: string
  readonly efforts: readonly { id: string; label: string }[]
  readonly detail?: string
  readonly magpie?: boolean
  readonly magpieProviderId?: string
}

function lastSelectionKey(sessionId: string, adapterId: string): string {
  return `codingns.delegate.last:${agentHostIdForSession(sessionId)}:${adapterId}`
}

function lastSelection(sessionId: string, adapterId: string, models: readonly ModelRow[]) {
  try {
    const saved = window.localStorage.getItem(lastSelectionKey(sessionId, adapterId))
    if (!saved) return
    const [modelId, effortId] = JSON.parse(saved)
    const model = models.find(item => item.id === modelId)
    const effort = model?.efforts.find(item => item.id === effortId)
    if (model && (effort || (!effortId && !model.efforts.length))) return { model, effort }
  } catch {
    // Local storage may be disabled or contain an unreadable preference.
    return undefined
  }
}

type AgentRoleList = Awaited<ReturnType<typeof refreshAgentRoles>>['roles']

/** 适配器列表一次加载拿到的全部数据：能力诊断、适配器目录和自定义角色。 */
interface AdapterListData {
  readonly capability: DelegateCapability
  readonly catalog: readonly CodingNsCliAdapterDescriptor[]
  readonly roles: AgentRoleList
}

type OpenDelegateModels = (sessionId: string, adapter: SelectOption, span: TokenSpan) => boolean

interface TokenSpan {
  readonly start: number
  readonly end: number
  readonly draftRev: number
}

interface ReferenceInsert {
  readonly source: string
  readonly ref: string
  readonly label: string
  readonly appearance?: 'session' | 'file' | 'folder'
  readonly clipboardText: string
}

interface InputTriggerSource {
  readonly trigger: '@'
  readonly name: string
  readonly showGroupTitle?: boolean
  candidates(session: { readonly sessionId: string }, request: { readonly query: string; readonly signal: AbortSignal }): Promise<readonly { readonly name: string; readonly label: string; readonly value?: string; readonly icon?: 'session' }[]>
  onPick(pick: { readonly candidate: { readonly name: string; readonly label?: string; readonly value?: string }; readonly span: TokenSpan }): { readonly insert: ReferenceInsert }
  readonly codec: {
    clipboardText(ref: string): string
    serialize(ref: string, signal: AbortSignal): Promise<string>
  }
}

interface InputTriggersService {
  registerSource(source: InputTriggerSource): () => void
}

/**
 * `/委派` 命令：把一个任务异步派发给所选外部 Agent，落地为 DSH 原生可续子会话。
 *
 * 该模块只依赖 DSH 的 `commandUi` 服务契约（结构类型），不把版本判断写进业务层：
 * 服务缺失时整块跳过并留诊断，不影响工具栏 Agent 选择器等既有能力。
 */

/** `commandUi` 服务的最小结构；DSH 各版本只保证这几个方法存在。 */
interface CommandUiService {
  register(contribution: CommandContribution): () => void
}

interface CommandContribution {
  readonly name: string
  label?(): string
  description?(): string
  readonly icon?: unknown
  available(session: { readonly sessionId: string }): boolean
  readonly ui: PopupSelectSpec
}

interface PopupSelectSpec {
  readonly kind: 'popupSelect'
  readonly searchMode?: 'substring' | 'fuzzy-label'
  searchLabels?(): { readonly placeholder: string; readonly empty: string; readonly noResults: string }
  options(session: { readonly sessionId: string }, signal: AbortSignal): Promise<readonly SelectOption[]>
  onSelect(option: SelectOption, session: { readonly sessionId: string }): void | Promise<void>
}

interface SelectOption {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly badge?: string
  readonly supportsEffort?: boolean
}

interface DelegateCapability {
  readonly supportsEffort?: boolean
  readonly supported: boolean
  readonly code: string
  readonly message: string
}

/** Client 侧可用的会话输入面；用来读取草稿并把委派任务取出来。 */
interface SessionInputFace {
  readonly state: { getSnapshot(): { readonly draft: string; readonly draftRev?: number; readonly phase?: string } }
  /** DSH 0.2 的输入外壳提供当前光标选择；旧版本没有该方法。 */
  caretSpan?(): { readonly start: number; readonly end: number; readonly draftRev?: number }
  insertReference?(reference: ReferenceInsert, span: TokenSpan): boolean
  setDraft?(text: string): void
  notify(level: 'info' | 'error', text: string): void
}

interface SessionsService {
  scope(id: string): Context | undefined
}

interface ConversationService {
  readonly input: { for(actx: Context): SessionInputFace; shell?(sessionId: string): SessionInputFace }
}

export interface RegisterDelegateCommandOptions {
  readonly rpc: CodingNsRpcClient
  readonly locale: CodingNsLocale
  readonly dshVersion?: string
}

/**
 * 把 `/委派` 注册进 `/` 菜单。
 *
 * @param ctx - Client 根 Context；只用于解析 `commandUi` 等 DSH 服务。
 * @param options - RPC 边界与语言运行时。
 * @returns 注销函数；`commandUi` 不可用时返回空操作。
 */
export function registerDelegateCommand(ctx: Context, options: RegisterDelegateCommandOptions): () => void {
  const t = options.locale.bind('codingns')
  // 界面增强独立于 commandUi：DSH 的「添加」分类与弹层图标都不在公开契约里，
  // 只能靠 DOM 注入补齐（见 delegate-ui-dom.ts）。注入器对契约不成立的情况完全
  // 静默，因此即使菜单结构变化也不会影响其它功能。
  const ui = startDelegateUiDom({
    menuLabel: () => t('delegate.label'),
    popupPlaceholder: () => t('delegate.searchPlaceholder'),
  })
  // 委派指令会作为用户消息落库，这里把它画成带状态的卡片。
  const cardFiber = ctx.inject(['slots', 'uiConversation', 'sessions', 'uiWorkspace'], (scope) => {
    scope.effect(() => mountDelegationCard(scope, options))
  })
  const placeholderFiber = ctx.inject(['slots'], (scope) => {
    const slots = scope.slots
    scope.effect(() => slots.inject('conversation.input.placeholder', () => slots.register({
      name: 'conversation.input.placeholder',
      priority: 100,
      select: () => true,
    }, function DelegateComposerPlaceholder() {
      return useCodingNsTranslator(options.locale)('delegate.composerPlaceholder')
    })))
  })
  // commandUi 由另一个 Client 插件提供，装配顺序不保证它已经就绪；直接同步读取会
  // 在加载晚于本模块时静默丢掉注册。Cordis 的 inject 会把回调推迟到服务可用时，
  // 因此用它拿服务，并把注册本身挂成该作用域的 effect（与 DSH 官方 /file 一致），
  // 模块停用时随 fiber 一起释放，不会在菜单里留下悬空命令。
  const fiber = ctx.inject(['commandUi'], (scope) => {
    registerDelegateCommandIn(scope, options)
  })
  return () => {
    ui.dispose()
    void placeholderFiber.dispose()
    void cardFiber.dispose()
    void fiber.dispose()
  }
}

/** 在 commandUi 就绪的作用域内注册 `/委派`；失败只降级为不注册。 */
function registerDelegateCommandIn(ctx: Context, options: RegisterDelegateCommandOptions): void {
  const commandUi = readCommandUi(ctx)
  if (commandUi === undefined) {
    debugWarn('codingns4dsh: /委派 未注册，当前 DSH 未提供 commandUi 服务')
    return
  }
  const t = options.locale.bind('codingns')
  try {
    const openModels = registerDelegateReferenceCodec(ctx, options)
    // 注册必须由本作用域的 effect 持有：commandUi.register 的 disposer 只在显式
    // 调用时才移除命令，effect 保证停用时一定会调用它。
    ctx.effect(() => commandUi.register({
      name: DELEGATE_COMMAND_NAME,
      label: () => t('delegate.label'),
      description: () => t('delegate.description'),
      icon: resolveDelegateIcon(),
      // 会话本身永远可用；真正的门槛是 Host 侧的可续子代理能力，由选项加载给出可读诊断。
      available: () => true,
      ui: {
        kind: 'popupSelect',
        searchMode: 'fuzzy-label',
        searchLabels: () => ({
          placeholder: t('delegate.searchPlaceholder'),
          empty: t('delegate.searchEmpty'),
          noResults: t('delegate.searchNoResults'),
        }),
        async options(session, signal) {
          if (signal.aborted) return []
          try {
            const payload = { sessionId: session.sessionId }
            const capability = await callCliRpc<DelegateCapability>(options.rpc, 'delegate/capability', payload, signal)
            if (signal.aborted) return []
            if (!capability.supported) {
              readSessionInput(ctx, session.sessionId)?.notify('error', capability.message)
              return []
            }
            const [catalog, rolesState] = await Promise.all([
              callCliRpc<readonly CodingNsCliAdapterDescriptor[]>(options.rpc, 'catalog', payload, signal),
              refreshAgentRoles(options.rpc, { locale: options.locale.getSnapshot().active, signal }).catch(() => ({ roles: [] })),
            ])
            if (signal.aborted) return []
            const fullCatalog = adapterCatalogWithDsh(catalog, options.dshVersion)
            const list = [
              ...delegateRoleOptions(rolesState.roles, fullCatalog),
              ...delegateAdapterOptions(fullCatalog).map(item => ({ ...item, supportsEffort: capability.supportsEffort === true })),
            ]
            setDelegatePopupOptions(list)
            return list
          } catch (error) {
            if (!signal.aborted) readSessionInput(ctx, session.sessionId)?.notify('error', error instanceof Error ? error.message : t('delegate.catalogFailed'))
            return []
          }
        },
        async onSelect(option, session) {
          const input = readSessionInput(ctx, session.sessionId)
          if (input === undefined) {
            return
          }
          const snapshot = input.state.getSnapshot()
          const draft = snapshot.draft ?? ''
          delegateReferenceLabels.set(option.id, option.label)
          const selection = input.caretSpan?.()
          const span = snapshot.draftRev === undefined
            ? undefined
            : delegateCommandSpan(draft, snapshot.draftRev, selection)
              ?? bareSlashSpanAtCaret(draft, snapshot.draftRev, selection)
              ?? (selection === undefined ? undefined : { ...selection, draftRev: snapshot.draftRev })
          if (!option.id.startsWith('role:')) {
            const token = span ?? { start: draft.length, end: draft.length, draftRev: snapshot.draftRev ?? 0 }
            if (openModels(session.sessionId, option, token)) return
          }
          const inserted = span !== undefined && input.insertReference?.({
            source: DELEGATE_REFERENCE_SOURCE,
            ref: option.id,
            label: option.label,
            appearance: 'session',
            clipboardText: `@${option.label}`,
          }, span) === true
          if (inserted) {
            return
          }
          if (input.setDraft === undefined) {
            input?.notify('error', t('delegate.draftUnsupported'))
            return
          }
          // 旧版 DSH 没有结构化引用能力时保留 carrier 字符串回退；当前 rc.2
          // 会走上面的 ReferenceChip 路径，不会再把内部 HTML 注释直接显示出来。
          input.setDraft(appendDelegateCarrier(draft, option.id, option.label))
        },
      },
    }), 'codingns4dsh: delegate command')
    debugInfo('codingns4dsh: /委派 命令已注册')
  } catch (error) {
    // 命令名与 DSH 原生命令冲突时会 fail loud；此处降级为不注册，避免影响整个 Client。
    debugWarn('codingns4dsh: /委派 命令注册失败', { error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * 找到当前 `/委派` 命令令牌，供 popupSelect 选择结果直接替换为 chip。
 * 命令弹层的 onSelect 在消费令牌前触发，此时公开的 caretSpan 可能只是折叠光标，
 * 因而不能依赖它来推断命令范围。
 */
function delegateCommandSpan(
  draft: string,
  draftRev: number,
  selection?: { readonly start: number; readonly end: number },
): TokenSpan | undefined {
  const caret = selection?.end ?? draft.length
  const token = /\/(?:delegate|委派)(?=\s|$)/gu
  let match: RegExpExecArray | null
  while ((match = token.exec(draft)) !== null) {
    const start = match.index
    const end = start + match[0].length
    const before = draft[start - 1]
    // 只接受命令边界；普通文本中的同名字符串不能被误替换。
    if (start > 0 && before !== undefined && !/\s/u.test(before)) continue
    if (caret >= start && caret <= end + 1) return { start, end, draftRev }
    // 选择菜单可能把光标留在令牌末尾之后的一个空格，仍视为当前命令。
    if (caret > end && draft.slice(end, caret).trim() === '') return { start, end, draftRev }
  }
  return undefined
}

/**
 * 注册结构化 Agent 引用的内部编解码器。
 *
 * 委派入口由 `#` 弹层提供，不能再把适配器目录挂到原生 `@` 菜单。这里仍向
 * inputTriggers 登记 codec，是因为 DSH 在提交 ReferenceChip 时按 source 查找
 * 序列化器；候选列表固定为空，并隐藏分组标题，因此不会产生可见的 `@` 菜单项。
 */
function registerDelegateReferenceCodec(ctx: Context, options: RegisterDelegateCommandOptions): OpenDelegateModels {
  let openModels: OpenDelegateModels | undefined
  const inputTriggers = readService<InputTriggersService>(ctx, 'inputTriggers')
  const source: InputTriggerSource = {
    trigger: '@',
    name: DELEGATE_REFERENCE_SOURCE,
    showGroupTitle: false,
    async candidates() {
      return []
    },
    onPick(pick) {
      const ref = pick.candidate.value ?? pick.candidate.name
      const label = pick.candidate.label?.trim() || delegateReferenceLabels.get(ref) || ref
      delegateReferenceLabels.set(ref, label)
      return { insert: { source: DELEGATE_REFERENCE_SOURCE, ref, label, appearance: 'session', clipboardText: `@${label}` } }
    },
    codec: {
      clipboardText(ref) {
        return `@${delegateReferenceLabels.get(ref) || ref}`
      },
      async serialize(ref) {
        if (ref.startsWith('role:')) {
          const slug = ref.slice('role:'.length)
          const label = delegateReferenceLabels.get(ref) || slug
          return encodeRoleDelegationCarrier(slug, label)
        }
        const [adapterId = ref, modelId, effortId] = ref.split('\u0000')
        const label = delegateAdapterLabels.get(adapterId) || delegateReferenceLabels.get(adapterId) || adapterId
        return encodeDelegationCarrier(adapterId, label, modelId, effortId)
      },
    },
  }
  try {
    ctx.effect(() => {
      // 自定义 `#` 入口不依赖 inputTriggers。移动端服务装配顺序可能是
      // commandUi 先就绪、inputTriggers 后就绪；不能因为一次性探测失败而丢掉核心入口。
      const shortcut = registerDelegateHashShortcut(ctx, options)
      openModels = shortcut.openModels
      const disposeSource = inputTriggers !== undefined && typeof inputTriggers.registerSource === 'function'
        ? inputTriggers.registerSource(source)
        : undefined
      return () => {
        openModels = undefined
        shortcut.dispose()
        disposeSource?.()
      }
    }, 'codingns4dsh: delegate reference source')
  } catch (error) {
    debugWarn('codingns4dsh: Agent 引用源注册失败', { error: error instanceof Error ? error.message : String(error) })
  }
  return (...args) => openModels?.(...args) ?? false
}

/**
 * 为 DSH 输入框补充 `#` 委派快捷入口。
 *
 * 原生 inputTriggers 只有 `/` 与 `@` 两个触发字符，而且 onPick 是同步契约，无法在
 * 选择适配器后等待 `cli/models` 再切换二级目录。因此这里使用插件自己的轻量弹层：
 * `#` 触发适配器列表，点击适配器后立即请求它的模型目录，点击模型时才写入结构化
 * ReferenceChip。草稿里不会留下“已选择，请继续输入”的持久提示。
 */
function registerDelegateHashShortcut(ctx: Context, options: RegisterDelegateCommandOptions): { openModels: OpenDelegateModels; dispose: () => void } {
  if (typeof document === 'undefined' || typeof window === 'undefined') return { openModels: () => false, dispose: () => undefined }
  const t = options.locale.bind('codingns')
  let popup: HTMLElement | undefined
  let popupSessionId = ''
  let popupMode: 'adapter' | 'model' = 'adapter'
  let popupAdapter: SelectOption | undefined
  let popupOptions: readonly DelegateAdapterOption[] = []
  let popupModels: readonly ModelRow[] = []
  let slashDraft: string | undefined
  let popupEditor: HTMLElement | undefined
  let popupToken: { start: number; end: number; draftRev: number } | undefined
  let popupQuery = ''
  let popupRequestId = 0
  let popupCatalogRequest: AbortController | undefined
  // 适配器列表缓存：再次打开 `#` 时先显示上次结果，后台再刷新，不用每次从空白等起。
  const adapterListCache = new Map<string, { readonly data: AdapterListData; readonly at: number }>()
  const adapterPrefetches = new Map<string, Promise<void>>()
  let adapterLoad: { readonly sessionId: string; readonly requestId: number } | undefined
  let adapterShownFor: string | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined

  const cancelRefresh = (): void => {
    if (refreshTimer === undefined) return
    clearTimeout(refreshTimer)
    refreshTimer = undefined
  }

  const close = (): void => {
    popupRequestId += 1
    popupCatalogRequest?.abort()
    popupCatalogRequest = undefined
    popup?.remove()
    popup = undefined
    popupEditor = undefined
    popupToken = undefined
    popupAdapter = undefined
    popupOptions = []
    slashDraft = undefined
    popupModels = []
    popupMode = 'adapter'
    popupQuery = ''
    adapterLoad = undefined
    adapterShownFor = undefined
  }

  const position = (): void => {
    if (popup === undefined || popupEditor === undefined) return
    const rect = popupEditor.getBoundingClientRect()
    const viewport = window.visualViewport
    const viewportLeft = viewport?.offsetLeft ?? 0
    const viewportTop = viewport?.offsetTop ?? 0
    const viewportWidth = viewport?.width ?? window.innerWidth
    const viewportHeight = viewport?.height ?? window.innerHeight
    const popupWidth = Math.min(340, Math.max(220, rect.width), viewportWidth - 16)
    popup.style.maxHeight = `${Math.min(420, viewportHeight - 24)}px`
    const gap = 6
    const minEdge = 8
    const below = rect.bottom + gap
    const above = rect.top - gap - popup.offsetHeight
    const maxTop = viewportTop + viewportHeight - minEdge - popup.offsetHeight
    // 移动端输入框通常贴在视口底部，优先向上展开，避免弹层被软键盘裁掉。
    const top = above >= viewportTop + minEdge
      ? above
      : Math.min(maxTop, Math.max(viewportTop + minEdge, below))
    const left = Math.max(viewportLeft + minEdge, Math.min(rect.left, viewportLeft + viewportWidth - popupWidth - minEdge))
    Object.assign(popup.style, {
      left: `${left}px`,
      top: `${top}px`,
      minWidth: `${popupWidth}px`,
    })
  }

  const ensurePopup = (editor: HTMLElement, sessionId: string): HTMLElement => {
    if (popup !== undefined && popupSessionId === sessionId) {
      popupEditor = editor
      position()
      return popup
    }
    close()
    popupSessionId = sessionId
    popupEditor = editor
    popup = document.createElement('div')
    popup.setAttribute('data-codingns-delegate-hash-popup', '')
    popup.setAttribute('role', 'listbox')
    popup.className = 'codingns-dlg-popup'
    ensureDelegatePopupStyle(document)
    // 外观由样式表负责；这里只留定位和滚动，它们和弹层怎么摆放有关，不属于样式。
    Object.assign(popup.style, {
      position: 'fixed', zIndex: '2147483647', maxWidth: 'min(360px, calc(100vw - 16px))', maxHeight: 'min(420px, calc(100vh - 24px))', overflowX: 'hidden', overflowY: 'auto',
    })
    document.body.append(popup)
    position()
    return popup
  }

  const render = (title: string, rows: readonly { id: string; label: string; detail?: string; description?: string; iconId?: string; iconUrl?: string; magpie?: boolean; magpieProviderId?: string; efforts?: ModelRow['efforts']; onClick?: () => void }[], showEmpty = true): void => {
    if (popup === undefined) return
    popup.replaceChildren()
    const top = document.createElement('div')
    top.className = 'codingns-dlg-top'
    const heading = document.createElement('div')
    heading.className = 'codingns-dlg-head'
    const caption = document.createElement('span')
    caption.className = 'codingns-dlg-title'
    caption.textContent = title
    caption.title = title
    heading.append(caption)
    top.append(heading)
    popup.append(top)
    // 当前选中过的模型和思考强度，用来在列表里标出「上次用的是哪一档」。
    const recent = popupMode === 'model' && popupAdapter ? lastSelection(popupSessionId, popupAdapter.id, popupModels) : undefined
    if (popupMode === 'model' && popupAdapter) {
      const back = document.createElement('button')
      back.type = 'button'
      back.className = 'codingns-dlg-back'
      back.title = t('delegate.backToAgents')
      back.setAttribute('aria-label', back.title)
      const arrow = document.createElement('span')
      arrow.className = 'codingns-dlg-back-icon'
      arrow.setAttribute('aria-hidden', 'true')
      back.append(arrow)
      heading.setAttribute('data-back', 'true')
      heading.insertBefore(back, caption)
      back.addEventListener('click', () => {
        if (popup) showAdapters(popup, popupSessionId, '')
      })
      if (recent && rows.includes(recent.model)) {
        const shortcut = document.createElement('button')
        shortcut.type = 'button'
        shortcut.className = 'codingns-dlg-recent'
        shortcut.setAttribute('data-codingns-delegate-recent', '')
        shortcut.dataset.modelSearch = `${recent.model.id} ${recent.model.label}`.toLowerCase()
        const prefix = document.createElement('span')
        prefix.className = 'codingns-dlg-recent-label'
        prefix.textContent = t('delegate.lastSelection')
        const value = document.createElement('strong')
        value.textContent = [recent.model.label, recent.effort?.label].filter(Boolean).join(' · ')
        shortcut.append(prefix, value)
        shortcut.addEventListener('click', () => selectModel(recent.model, recent.effort))
        popup.append(shortcut)
      }
      if (popupModels.length > 5) {
        const search = document.createElement('input')
        search.type = 'search'
        search.className = 'codingns-dlg-search'
        search.placeholder = t('cli.modelSearch')
        search.setAttribute('aria-label', search.placeholder)
        const empty = document.createElement('div')
        empty.className = 'codingns-dlg-empty'
        empty.textContent = t('cli.modelSearchEmpty')
        empty.hidden = true
        search.addEventListener('input', () => {
          const query = search.value.trim().toLowerCase()
          let matches = 0
          for (const item of popup?.querySelectorAll<HTMLElement>('[data-model-search]') ?? []) {
            item.hidden = !item.dataset.modelSearch?.includes(query)
            if (!item.hidden) matches++
          }
          empty.hidden = matches > 0
          position()
        })
        top.append(search)
        popup.append(empty)
      }
    }
    if (rows.length === 0 && showEmpty) {
      const empty = document.createElement('div')
      empty.className = 'codingns-dlg-empty'
      empty.textContent = t('delegate.popupNoResults')
      popup.append(empty)
      position()
      return
    }
    for (const row of rows) {
      const onClick = row.efforts?.length === 0 ? () => selectModel(row) : row.onClick
      const button = document.createElement(onClick ? 'button' : 'div')
      if (onClick) {
        button.setAttribute('type', 'button')
        button.setAttribute('role', 'option')
      }
      button.dataset.value = row.id
      button.className = 'codingns-dlg-item'
      if (!onClick) button.setAttribute('data-static', 'true')
      const descriptionText = row.description?.replace(/\s+/gu, ' ').trim()
      const hasDescription = descriptionText !== undefined && descriptionText !== ''
      // 只保留决定行内排布的样式；圆角、内边距、悬停底色都在样式表里。
      Object.assign(button.style, hasDescription
        ? { display: 'flex', flexDirection: 'column', alignItems: 'stretch', width: '100%', minWidth: '0', gap: '2px', overflow: 'hidden' }
        : { display: 'flex', width: '100%', minWidth: '0', gap: '8px', alignItems: 'center' })
      if (onClick) button.addEventListener('click', onClick)
      const header = hasDescription ? document.createElement('span') : button
      if (hasDescription) {
        Object.assign(header.style, { display: 'flex', width: '100%', minWidth: '0', gap: '8px', alignItems: 'center' })
      }
      const iconUrl = row.iconUrl ?? (row.iconId === undefined ? undefined : providerIconUrl(row.iconId))
      if (iconUrl !== undefined && iconUrl !== '') {
        const image = document.createElement('img')
        image.setAttribute('src', iconUrl)
        image.setAttribute('alt', '')
        image.setAttribute('aria-hidden', 'true')
        image.setAttribute(DELEGATE_POPUP_LOGO_ATTRIBUTE, row.iconId ?? row.id)
        Object.assign(image.style, { width: '16px', height: '16px', flex: '0 0 16px', objectFit: row.iconUrl ? 'cover' : 'contain', borderRadius: '3px' })
        header.append(image)
      }
      const text = document.createElement('span')
      text.textContent = row.label
      Object.assign(text.style, hasDescription
        ? { minWidth: '0', flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
        : { minWidth: '0', overflowWrap: 'anywhere', flex: '1 1 auto' })
      header.append(text)
      if (row.magpie === true) text.after(createMagpieModelTagNode(document, row.id, row.magpieProviderId))
      if (hasDescription) {
        button.append(header)
        const description = document.createElement('span')
        description.textContent = descriptionText
        description.setAttribute('data-codingns-delegate-role-description', '')
        description.setAttribute('title', descriptionText)
        description.className = 'codingns-dlg-desc'
        Object.assign(description.style, { display: 'block', width: '100%', maxWidth: '100%', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })
        button.append(description)
      } else if (row.detail) {
        const detail = document.createElement('span')
        detail.textContent = row.detail
        detail.className = 'codingns-dlg-detail'
        button.append(detail)
      }
      const container: HTMLElement = row.efforts ? document.createElement('div') : popup
      if (container !== popup) {
        container.className = 'codingns-dlg-model'
        container.dataset.modelSearch = `${row.id} ${row.label}`.toLowerCase()
        popup.append(container)
      }
      container.append(button)
      if (row.efforts?.length) {
        const levels = document.createElement('div')
        levels.className = 'codingns-dlg-levels'
        levels.setAttribute('role', 'group')
        levels.setAttribute('aria-label', row.label)
        for (const effort of row.efforts) {
          const choice = document.createElement('button')
          choice.type = 'button'
          choice.className = 'codingns-dlg-level'
          choice.textContent = effort.label
          choice.setAttribute('aria-label', `${row.label} · ${effort.label}`)
          if (recent?.model.id === row.id && recent.effort?.id === effort.id) choice.setAttribute('data-selected', 'true')
          choice.addEventListener('click', () => selectModel(row, effort))
          levels.append(choice)
        }
        container.append(levels)
      }
    }
    position()
  }

  // DSH may remove the slash command after onSelect, leaving whitespace at the insertion point.
  const syncSlashToken = (snapshot: { draft: string; draftRev?: number }): void => {
    if (slashDraft === undefined || !popupToken) return
    const before = slashDraft.slice(0, popupToken.start).trimEnd()
    const after = slashDraft.slice(popupToken.start).trimStart()
    const end = snapshot.draft.length - after.length
    if (end < before.length || !snapshot.draft.startsWith(before) || !snapshot.draft.endsWith(after)) return
    if (snapshot.draft.slice(before.length, end).trim()) return
    const start = Math.min(popupToken.start, end)
    popupToken = { start, end: start, draftRev: snapshot.draftRev ?? 0 }
  }

  const selectModel = (model: { id: string; label: string }, effort?: { id: string; label: string }): void => {
    const input = readSessionInput(ctx, popupSessionId)
    const adapter = popupAdapter
    if (!input || !adapter) return
    const snapshot = input.state.getSnapshot()
    syncSlashToken(snapshot)
    const token = popupToken
    if (!token) return
    if (snapshot.draftRev !== undefined && snapshot.draftRev !== token.draftRev) {
      input.notify('info', t('delegate.draftChanged'))
      close()
      return
    }
    const ref = [adapter.id, model.id, effort?.id].filter(Boolean).join('\u0000')
    const label = [adapter.label, model.label, effort?.label].filter(Boolean).join(' · ')
    delegateAdapterLabels.set(adapter.id, adapter.label)
    delegateReferenceLabels.set(ref, label)
    const inserted = input.insertReference?.({ source: DELEGATE_REFERENCE_SOURCE, ref, label, appearance: 'session', clipboardText: `@${label}` }, token) === true
    if (!inserted) {
      const draft = snapshot.draft ?? ''
      const replacement = encodeDelegationCarrier(adapter.id, adapter.label, model.id, effort?.id)
      if (!input.setDraft) {
        input.notify('error', t('delegate.draftUnsupported'))
        return
      }
      input.setDraft(`${draft.slice(0, token.start)}${replacement}${draft.slice(token.end)}`)
    }
    try {
      window.localStorage.setItem(lastSelectionKey(popupSessionId, adapter.id), JSON.stringify([model.id, effort?.id]))
    } catch {
      // The draft remains usable when browser storage is unavailable.
    }
    close()
  }

  const renderModelCatalog = (catalog: CodingNsCliModelCatalog, query = popupQuery): void => {
    const adapter = popupAdapter
    if (popup === undefined || popupMode !== 'model' || adapter === undefined) return
    popupModels = catalog.groups.flatMap((group) => group.models.filter(model => model.id.trim()).map((model) => {
      const efforts = (adapter.supportsEffort ? model.efforts ?? [] : []).filter(id => id.trim() && id !== 'default').map(id => ({ id, label: model.effortLabels?.[id] ?? id }))
      return {
        id: adapter.id === 'dsh' ? `${group.id}/${model.id}` : model.id,
        label: adapter.id === 'dsh' ? `${model.name || model.id} · ${group.name.trim() || group.id}` : model.name || model.id,
        efforts,
        ...(efforts.length === 0 ? { detail: t(adapter.supportsEffort ? 'delegate.noEffort' : 'delegate.legacyHost') } : {}),
        ...(model.source === 'magpie' ? { magpie: true } : {}),
        ...(model.magpieProviderId === undefined ? {} : { magpieProviderId: model.magpieProviderId }),
      }
    }))
    render(t('delegate.selectModel', { name: adapter.label }), popupModels
      .filter((model) => query === '' || model.id.toLowerCase().includes(query) || model.label.toLowerCase().includes(query)))
  }

  const selectAdapter = async (adapter: SelectOption): Promise<void> => {
    // 选择适配器后进入模型目录，取消触发 `#` 时为确保快照发布而安排的旧重试，
    // 避免它把已加载的模型列表重新按旧 token 过滤为空。
    cancelRefresh()
    popupAdapter = adapter
    if (popup) popup.scrollTop = 0
    popupModels = []
    popupMode = 'model'
    popupQuery = ''
    const requestId = ++popupRequestId
    const sessionId = popupSessionId
    render(t('delegate.selectModel', { name: adapter.label }), [{ id: 'loading', label: t('delegate.loadingModels') }])
    try {
      const catalog = await loadModelCatalog(options.rpc, adapter.id, sessionId)
      if (popup === undefined || popupMode !== 'model' || popupRequestId !== requestId || popupSessionId !== sessionId || popupAdapter?.id !== adapter.id) return
      renderModelCatalog(catalog, '')
    } catch (error) {
      if (popup === undefined || popupMode !== 'model' || popupRequestId !== requestId || popupSessionId !== sessionId || popupAdapter?.id !== adapter.id) return
      render(t('delegate.selectModel', { name: adapter.label }), [{ id: 'error', label: error instanceof Error ? error.message : t('delegate.modelCatalogFailed') }])
    }
  }

  const openModels: OpenDelegateModels = (sessionId, adapter, token) => {
    const roots = [...document.querySelectorAll('[data-conversation-session]')]
    const root = roots.find(node => node.getAttribute('data-conversation-session') === sessionId) ?? singleComposerRoot(roots)
    if (!(root instanceof HTMLElement)) return false
    const editor = root.querySelector('[contenteditable="true"], textarea, [role="textbox"], [data-composer-input="true"]')
    ensurePopup(editor instanceof HTMLElement ? editor : root, sessionId)
    const draft = readSessionInput(ctx, sessionId)?.state.getSnapshot().draft ?? ''
    slashDraft = draft.slice(0, token.start) + draft.slice(token.end)
    popupToken = token
    void selectAdapter(adapter)
    return true
  }

  const singleComposerRoot = (roots: Element[]): Element | undefined => {
    const candidates = roots.filter(root => root.querySelector('[contenteditable="true"], textarea, input, [role="textbox"], [data-composer-input="true"]') !== null)
    return candidates.length === 1 ? candidates[0] : undefined
  }

  const sessionIdFor = (element: Element | null): string | undefined => {
    const direct = element?.closest('[data-conversation-session]')?.getAttribute('data-conversation-session')?.trim()
    if (direct) return direct
    // 某些移动端布局把 Composer 移到 sticky 容器，编辑器与会话根不再是同一棵 DOM 子树。
    // 当前页面只有一个可见会话时，按 Composer 反查对应根节点即可继续使用 scoped input。
    const editor = element?.closest('[contenteditable="true"], textarea, input, [role="textbox"], [data-composer-input="true"]')
    if (editor === null || editor === undefined) return undefined
    return singleComposerRoot([...document.querySelectorAll('[data-conversation-session]')])?.getAttribute('data-conversation-session')?.trim()
  }

  const refresh = (target: EventTarget | null): void => {
    if (target instanceof HTMLElement && target.closest('[data-codingns-delegate-hash-popup]')) return
    const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
    const editor = element?.closest('[contenteditable="true"], textarea, input, [role="textbox"], [data-composer-input="true"]')
    const sessionId = sessionIdFor(element)
    if (!(editor instanceof HTMLElement) || sessionId === undefined || sessionId === '') return
    const input = readSessionInput(ctx, sessionId)
    if (input === undefined) return
    const snapshot = input.state.getSnapshot()
    // DSH closes its slash menu and restores composer focus after onSelect.
    // The native command removal can publish a newer revision during that handoff.
    if (slashDraft !== undefined && sessionId === popupSessionId && popupToken) {
      syncSlashToken(snapshot)
      if (popupToken.draftRev === snapshot.draftRev) return
    }
    if (snapshot.phase !== undefined && snapshot.phase !== 'plain') { close(); return }
    const snapshotDraft = snapshot.draft ?? ''
    const selection = input.caretSpan?.()
    const domCaret = editorCaretOffset(editor)
    const caret = Math.max(0, selection?.end ?? domCaret ?? snapshotDraft.length)
    // Lexical 输入更新先于 SessionInput 状态发布。若快照还没有本次输入的 `#`，
    // 使用编辑器当前文本完成识别，随后再由延迟重试同步到最新 draftRev。
    const domDraft = editorDraft(editor)
    const snapshotToken = hashTokenAtCaret(snapshotDraft, caret)
    const domToken = domDraft === undefined ? undefined : hashTokenAtCaret(domDraft, caret)
    const token = domToken ?? snapshotToken
    if (token === undefined) { close(); return }
    const root = ensurePopup(editor, sessionId)
    popupToken = { ...token, end: caret, draftRev: selection?.draftRev ?? snapshot.draftRev ?? 0 }
    const query = token.query.trim().toLowerCase()
    popupQuery = query
    if (popupMode === 'model' && popupAdapter !== undefined) {
      render(t('delegate.selectModel', { name: popupAdapter.label }), popupModels.filter((model) => query === '' || model.id.toLowerCase().includes(query) || model.label.toLowerCase().includes(query)))
      return
    }
    // 同一次打开期间继续输入，只在本地筛选已加载的列表，不重发请求。
    showAdapters(root, sessionId, query, adapterShownFor !== sessionId)
  }

  /**
   * 读取适配器列表。
   *
   * 已知这台 Host 支持委派（缓存里有成功结果）时，三个请求同时发出；第一次加载先问能力诊断，
   * 不支持就不再去查目录和角色，避免对不支持的 Host 做无用请求。
   */
  const loadAdapterList = async (sessionId: string, signal: AbortSignal): Promise<AdapterListData> => {
    const loadCatalog = (): Promise<readonly CodingNsCliAdapterDescriptor[]> =>
      callCliRpc<readonly CodingNsCliAdapterDescriptor[]>(options.rpc, 'catalog', { sessionId }, signal)
    // 角色读取失败只是没有角色，不拖累适配器；放进 Promise 链里，同步抛错也按失败处理。
    const loadRoles = (): Promise<{ readonly roles: AgentRoleList }> =>
      Promise.resolve().then(() => refreshAgentRoles(options.rpc, { locale: options.locale.getSnapshot().active, signal })).catch(() => ({ roles: [] as AgentRoleList }))
    const capability = callCliRpc<DelegateCapability>(options.rpc, 'delegate/capability', { sessionId }, signal)
    const known = adapterListCache.get(sessionId)?.data.capability.supported === true
    const early = known ? { catalog: loadCatalog(), roles: loadRoles() } : undefined
    // 能力诊断失败或不再支持时，提前发出的请求不会被用到，避免它们的拒绝变成未处理异常。
    void early?.catalog.catch(() => undefined)
    const resolvedCapability = await capability
    if (!resolvedCapability.supported) return { capability: resolvedCapability, catalog: [], roles: [] }
    const pending = early ?? { catalog: loadCatalog(), roles: loadRoles() }
    const [resolvedCatalog, resolvedRoles] = await Promise.all([pending.catalog, pending.roles])
    return { capability: resolvedCapability, catalog: resolvedCatalog, roles: resolvedRoles.roles }
  }

  const renderAdapterList = (data: AdapterListData): void => {
    const { capability } = data
    if (!capability.supported) {
      render(capability.message, [], false)
      return
    }
    const query = popupQuery
    const fullCatalog = adapterCatalogWithDsh(data.catalog, options.dshVersion)
    const roleOptions = delegateRoleOptions(data.roles, fullCatalog)
    const adapterOptions = delegateAdapterOptions(fullCatalog)
    popupOptions = [...roleOptions, ...adapterOptions]
    setDelegatePopupOptions(popupOptions)
    const selectRole = (item: DelegateAdapterOption): void => {
      const input = readSessionInput(ctx, popupSessionId)
      const token = popupToken
      if (input === undefined || token === undefined || item.roleSlug === undefined) return
      delegateReferenceLabels.set(item.id, item.label)
      const inserted = input.insertReference?.({
        source: DELEGATE_REFERENCE_SOURCE,
        ref: item.id,
        label: item.label,
        appearance: 'session',
        clipboardText: `@${item.label}`,
      }, token) === true
      if (!inserted) {
        const snapshot = input.state.getSnapshot()
        const draft = snapshot.draft ?? ''
        const replacement = encodeRoleDelegationCarrier(item.roleSlug, item.label)
        input.setDraft?.(`${draft.slice(0, token.start)}${replacement}${draft.slice(token.end)}`)
      }
      close()
    }
    const rows = popupOptions
      .filter((item) => query === '' || item.id.toLowerCase().includes(query) || item.label.toLowerCase().includes(query) || (item.detail?.toLowerCase().includes(query) ?? false))
      .map((item) => {
        const row: { id: string; label: string; detail?: string; description?: string; iconId?: string; iconUrl?: string; onClick: () => void } = {
          id: item.id,
          label: item.label,
          ...(item.avatarUrl !== undefined ? { iconUrl: item.avatarUrl } : { iconId: item.id }),
          onClick: () => {
            if (item.roleSlug !== undefined) selectRole(item)
            else void selectAdapter({ ...item, supportsEffort: capability.supportsEffort === true })
          },
        }
        if (item.detail !== undefined) {
          if (item.roleSlug !== undefined) row.description = item.detail
          else row.detail = item.detail
        }
        return row
      })
    render(t('delegate.selectAdapter'), rows)
  }

  /**
   * 显示适配器列表。
   *
   * `revalidate` 为 true 表示刚打开或从模型页返回，需要在后台重新拉一次；输入过滤词只在本地筛选，
   * 不再重发请求。同一轮加载还在进行时直接复用，不再中止重来。
   */
  const showAdapters = (root: HTMLElement, sessionId: string, query: string, revalidate = true): void => {
    popupModels = []
    popupQuery = query
    root.scrollTop = 0
    popupMode = 'adapter'
    popupAdapter = undefined
    adapterShownFor = sessionId
    const cached = adapterListCache.get(sessionId)
    if (cached !== undefined) renderAdapterList(cached.data)
    else render(t('delegate.selectAdapter'), [{ id: 'loading', label: t('delegate.loadingAgents') }])
    if (adapterLoad?.sessionId === sessionId && adapterLoad.requestId === popupRequestId) return
    if (!revalidate && cached !== undefined) return
    const requestId = ++popupRequestId
    popupCatalogRequest?.abort()
    const controller = new AbortController()
    popupCatalogRequest = controller
    adapterLoad = { sessionId, requestId }
    const { signal } = controller
    const current = (): boolean => !signal.aborted && popup === root && popupMode === 'adapter' && popupRequestId === requestId
    void loadAdapterList(sessionId, signal).then((data) => {
      if (!current()) return
      const previous = adapterListCache.get(sessionId)
      if (data.capability.supported) adapterListCache.set(sessionId, { data, at: Date.now() })
      else adapterListCache.delete(sessionId)
      // 内容没变就不重绘，避免已经在看的列表闪一下。
      if (previous !== undefined && JSON.stringify(previous.data) === JSON.stringify(data)) return
      renderAdapterList(data)
    }).catch((error: unknown) => {
      // 已有缓存时保留旧列表，只有从空白加载失败才显示错误。
      if (current() && adapterListCache.get(sessionId) === undefined) {
        render(error instanceof Error ? error.message : t('delegate.catalogFailed'), [], false)
      }
    }).finally(() => {
      if (popupCatalogRequest === controller) popupCatalogRequest = undefined
      if (adapterLoad?.requestId === requestId) adapterLoad = undefined
    })
  }

  /** 输入框获得焦点时悄悄把列表读进缓存，用户按下 `#` 时通常已经可以直接显示。 */
  const prefetchAdapterList = (target: EventTarget | null): void => {
    const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
    if (!element?.closest('[contenteditable="true"], textarea, input, [role="textbox"], [data-composer-input="true"]')) return
    if (element.closest('[data-codingns-delegate-hash-popup]')) return
    const sessionId = sessionIdFor(element)
    if (sessionId === undefined || sessionId === '' || adapterPrefetches.has(sessionId)) return
    const cached = adapterListCache.get(sessionId)
    if (cached !== undefined && Date.now() - cached.at < 30_000) return
    const task = loadAdapterList(sessionId, AbortSignal.timeout(10_000))
      .then((data) => {
        if (data.capability.supported) adapterListCache.set(sessionId, { data, at: Date.now() })
      })
      .catch(() => undefined)
      .finally(() => { adapterPrefetches.delete(sessionId) })
    adapterPrefetches.set(sessionId, task)
  }

  const scheduleRefresh = (target: EventTarget | null): void => {
    queueMicrotask(() => refresh(target))
    cancelRefresh()
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      refresh(target)
    }, 32)
  }
  const onInput = (event: Event): void => { scheduleRefresh(event.target) }
  const onCompositionEnd = (event: Event): void => { scheduleRefresh(event.target) }
  const onFocus = (event: FocusEvent): void => { scheduleRefresh(event.target); prefetchAdapterList(event.target) }
  const onKeyup = (event: KeyboardEvent): void => {
    if (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete') scheduleRefresh(event.target)
  }
  const onPointer = (event: Event): void => {
    const target = event.target
    if (popup !== undefined && target instanceof Node && !popup.contains(target)) {
      const element = target instanceof Element ? target : target.parentElement
      if (!element?.closest('[contenteditable="true"], textarea, input, [role="textbox"], [data-composer-input="true"]')) close()
    }
  }
  const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') close() }
  const onResize = (): void => position()
  const unsubscribeCatalog = subscribeAdapterCatalogChanged(options.rpc, (change) => {
    if (change.kind !== 'models' || popup === undefined || popupMode !== 'model' || popupAdapter === undefined || popupAdapter.id !== change.adapterId) return
    const catalog = getModelCatalogCache(options.rpc, popupSessionId).get(popupAdapter.id)
    if (catalog !== undefined) renderModelCatalog(catalog)
  })
  document.addEventListener('input', onInput, true)
  document.addEventListener('compositionend', onCompositionEnd, true)
  document.addEventListener('focusin', onFocus, true)
  document.addEventListener('keyup', onKeyup, true)
  document.addEventListener('pointerdown', onPointer, true)
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', onResize)
  window.visualViewport?.addEventListener('resize', onResize)
  window.visualViewport?.addEventListener('scroll', onResize)
  const dispose = (): void => {
    unsubscribeCatalog()
    close()
    cancelRefresh()
    document.removeEventListener('input', onInput, true)
    document.removeEventListener('compositionend', onCompositionEnd, true)
    document.removeEventListener('focusin', onFocus, true)
    document.removeEventListener('keyup', onKeyup, true)
    document.removeEventListener('pointerdown', onPointer, true)
    document.removeEventListener('keydown', onKey, true)
    window.removeEventListener('resize', onResize)
    window.visualViewport?.removeEventListener('resize', onResize)
    window.visualViewport?.removeEventListener('scroll', onResize)
  }
  return { openModels, dispose }
}

/** 读取编辑器当前文本；状态快照发布前先用 DOM 文本识别本轮输入。 */
function editorDraft(editor: HTMLElement): string | undefined {
  if ('value' in editor && typeof editor.value === 'string') return editor.value
  return typeof editor.textContent === 'string' ? editor.textContent : undefined
}

/** 返回光标在 contenteditable 文本投影中的偏移；无法读取时由调用方回退到 draft 末尾。 */
function editorCaretOffset(editor: HTMLElement): number | undefined {
  if ('selectionStart' in editor && typeof editor.selectionStart === 'number') return editor.selectionStart
  const selection = window.getSelection()
  if (selection === null || selection.rangeCount === 0 || selection.anchorNode === null || !editor.contains(selection.anchorNode)) return undefined
  try {
    const range = selection.getRangeAt(0).cloneRange()
    range.selectNodeContents(editor)
    range.setEnd(selection.anchorNode, selection.anchorOffset)
    return range.toString().length
  } catch {
    return undefined
  }
}

/** 匹配光标前最后一个以边界开头的 `#name` token；跨空格后停止，避免误触发。 */
function hashTokenAtCaret(draft: string, caret: number): { readonly start: number; readonly query: string } | undefined {
  const before = draft.slice(0, Math.max(0, caret))
  const hash = before.lastIndexOf('#')
  if (hash < 0 || /\s/u.test(before.slice(hash + 1))) return undefined
  const previous = before[hash - 1]
  if (hash > 0 && previous !== undefined && /[\p{L}\p{N}_]/u.test(previous)) return undefined
  return { start: hash, query: before.slice(hash + 1) }
}

function readSessionInput(ctx: Context, sessionId: string): SessionInputFace | undefined {
  try {
    const conversation = readConversation(ctx)
    const actx = readSessions(ctx)?.scope(sessionId)
    if (actx !== undefined && conversation !== undefined) return conversation.input.for(actx)
    // 移动端布局或早期装配阶段可能还拿不到 retained Session scope。
    return conversation?.input.shell?.(sessionId)
  } catch {
    return undefined
  }
}

function readCommandUi(ctx: Context): CommandUiService | undefined {
  const service = readService<CommandUiService>(ctx, 'commandUi')
  return service !== undefined && typeof service.register === 'function' ? service : undefined
}

function readSessions(ctx: Context): SessionsService | undefined {
  const service = readService<SessionsService>(ctx, 'sessions')
  return service !== undefined && typeof service.scope === 'function' ? service : undefined
}

function readConversation(ctx: Context): ConversationService | undefined {
  const service = readService<ConversationService>(ctx, 'conversation')
  return service !== undefined && typeof service.input?.for === 'function' ? service : undefined
}

/** Cordis 直接读取未声明的服务会抛 without-inject；探测统一走这里。 */
function readService<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name) as T | undefined
  } catch {
    return undefined
  }
}
