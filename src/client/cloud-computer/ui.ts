import type { CloudComputerClientRecord, DesktopSessionInfo } from '../../shared/contracts/cloud-computer.js'
import type { CodingNsTranslator } from '../locale.js'
import { createToolbarIconSvg, type CloudComputerIconName } from './icons.js'

/** 创建带 class（可选文本）的元素；大部分界面搭建都走这个，避免到处写 Object.assign(style)。 */
export function h<K extends keyof HTMLElementTagNameMap>(
  dom: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = dom.createElement(tag)
  if (className !== undefined && className !== '') element.className = className
  if (text !== undefined) element.textContent = text
  return element
}

/** 同时维护 `hidden` 和 `display`，测试与屏幕阅读器都能看到一致的可见状态。 */
export function setDisplay(element: HTMLElement, visible: boolean, shown = 'flex'): void {
  element.hidden = !visible
  element.style.display = visible ? shown : 'none'
}

export function clearChildren(element: HTMLElement): void {
  for (const child of [...element.children]) child.remove()
  element.textContent = ''
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'link'

export interface TextButtonOptions {
  readonly primary?: boolean
  readonly danger?: boolean
  readonly variant?: ButtonVariant
  readonly size?: 'sm' | 'md'
  readonly muted?: boolean
}

/** 文字按钮：sm 28px / md 36px，主按钮用 DSH 品牌填充，其余是 0.5px 内描边。 */
export function styledButton(
  dom: Document,
  label: string,
  onClick: () => void,
  options?: TextButtonOptions,
): HTMLButtonElement {
  const button = h(dom, 'button', 'cc-btn', label)
  button.type = 'button'
  button.setAttribute('data-codingns-cc-btn', '')
  button.setAttribute('data-variant', options?.variant ?? (options?.primary ? 'primary' : options?.danger ? 'danger' : 'secondary'))
  if (options?.size === 'md') button.setAttribute('data-size', 'md')
  if (options?.muted === true) button.setAttribute('data-tone', 'muted')
  button.addEventListener('click', onClick)
  return button
}

export interface IconButtonOptions {
  readonly primary?: boolean
  readonly compact?: boolean
  readonly danger?: boolean
}

/** 图标按钮：28px（紧凑 24px），默认无底色，悬停才出现背景。 */
export function iconButton(
  dom: Document,
  icon: CloudComputerIconName,
  label: string,
  onClick: () => void,
  options?: IconButtonOptions,
): HTMLButtonElement {
  const button = h(dom, 'button', 'cc-icon-btn')
  button.type = 'button'
  button.setAttribute('data-codingns-cc-icon-btn', '')
  if (options?.primary === true) button.setAttribute('data-variant', 'primary')
  if (options?.danger === true) button.setAttribute('data-codingns-cc-danger', '')
  if (options?.compact === true) button.setAttribute('data-size', 'sm')
  button.setAttribute('aria-label', label)
  button.title = label
  button.addEventListener('click', onClick)
  button.append(createToolbarIconSvg(dom, icon, options?.compact ? 13 : 15))
  return button
}

export function createToolbarCountBadge(dom: Document): HTMLElement {
  const badge = h(dom, 'span', 'cc-count')
  badge.hidden = true
  return badge
}

/** 带标签的文本输入框。`attribute` 是测试和脚本使用的稳定钩子。 */
export function labeledInput(
  dom: Document,
  label: string,
  type: string,
  attribute: string,
  initial: string,
): { wrapper: HTMLElement; input: HTMLInputElement } {
  const wrapper = h(dom, 'label', 'cc-field')
  const input = h(dom, 'input', 'cc-input')
  input.type = type
  input.value = initial
  input.setAttribute(attribute, '')
  wrapper.append(h(dom, 'span', undefined, label), input)
  return { wrapper, input }
}

export interface SelectOption {
  readonly value: string
  readonly label: string
}

export function labeledSelect(
  dom: Document,
  label: string,
  attribute: string,
  options: readonly SelectOption[],
  initial: string,
): { wrapper: HTMLElement; select: HTMLSelectElement } {
  const wrapper = h(dom, 'label', 'cc-field')
  const select = h(dom, 'select', 'cc-select')
  select.setAttribute(attribute, '')
  appendOptions(dom, select, options, initial)
  wrapper.append(h(dom, 'span', undefined, label), select)
  return { wrapper, select }
}

export function appendOptions(
  dom: Document,
  select: HTMLSelectElement,
  options: readonly SelectOption[],
  selectedValue: string,
): void {
  for (const option of options) {
    const optionEl = dom.createElement('option') as HTMLOptionElement
    optionEl.value = option.value
    optionEl.textContent = option.label
    if (option.value === selectedValue) optionEl.selected = true
    select.append(optionEl)
  }
  select.value = selectedValue
}

/** 带说明文字的复选框一行。 */
export function checkboxRow(
  dom: Document,
  label: string,
  attribute: string,
  checked: boolean,
  muted = false,
): { wrapper: HTMLElement; input: HTMLInputElement } {
  const wrapper = h(dom, 'label', 'cc-check')
  if (muted) wrapper.setAttribute('data-tone', 'muted')
  const input = h(dom, 'input')
  input.type = 'checkbox'
  input.checked = checked
  input.setAttribute(attribute, '')
  wrapper.append(input, h(dom, 'span', undefined, label))
  return { wrapper, input }
}

/** 等宽命令块，点击即选中全部文本。 */
export function codeBlock(dom: Document, attribute?: string): HTMLPreElement {
  const pre = h(dom, 'pre', 'cc-code')
  if (attribute !== undefined) pre.setAttribute(attribute, '')
  return pre
}

/** 复制到剪贴板，并让按钮短暂显示“已复制”。 */
export function copyTextWithFeedback(
  dom: Document,
  text: string,
  button: HTMLButtonElement,
  labels: { readonly done: string; readonly idle: string },
  isClosed: () => boolean = () => false,
): void {
  const clipboard = (dom.defaultView?.navigator as { readonly clipboard?: { writeText(value: string): Promise<void> } } | undefined)?.clipboard
  void clipboard?.writeText(text).catch(() => undefined)
  button.textContent = labels.done
  setTimeout(() => {
    if (!isClosed()) button.textContent = labels.idle
  }, 1500)
}

export function computerStatusText(status: CloudComputerClientRecord['status'], t: CodingNsTranslator): string {
  const map: Record<CloudComputerClientRecord['status'], string> = {
    configured: 'cloudComputer.statusConfigured',
    checking: 'cloudComputer.statusChecking',
    ready: 'cloudComputer.statusReady',
    unreachable: 'cloudComputer.statusUnreachable',
    auth_required: 'cloudComputer.statusAuthRequired',
    disabled: 'cloudComputer.statusDisabled',
  }
  return t(map[status] ?? 'cloudComputer.statusUnknown')
}

export function createViewerId(): string {
  const random = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().slice(0, 8)
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  return `user:web:${random}`
}

export function isSameUserHolder(holderId: string | null, viewerId: string): boolean {
  if (holderId === null) return false
  return holderId === viewerId || holderId === `user:${viewerId}` || `user:${holderId}` === viewerId
}

export function createClientPairingCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = new Uint8Array(8)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  let raw = ''
  for (const byte of bytes) {
    raw += alphabet[byte % alphabet.length]!
  }
  return `CC-${raw.slice(0, 4)}-${raw.slice(4, 8)}`
}

export interface SessionUsageView {
  readonly kind: 'idle' | 'self' | 'other_user' | 'agent'
  readonly label: string
}

/** 桌面会话当前被谁占用；圆点颜色由样式表按 `data-usage-kind` 决定。 */
export function formatSessionUsage(
  lock: DesktopSessionInfo['lock'],
  viewerId: string,
  t: CodingNsTranslator,
): SessionUsageView {
  if (lock.mode === 'idle') return { kind: 'idle', label: t('cloudComputer.usageIdle') }
  if (lock.mode === 'user') {
    return isSameUserHolder(lock.holderId, viewerId)
      ? { kind: 'self', label: t('cloudComputer.usageYou') }
      : { kind: 'other_user', label: t('cloudComputer.usageOtherUser') }
  }
  return { kind: 'agent', label: lock.holderLabel?.trim() || lock.holderId?.trim() || 'Agent' }
}
