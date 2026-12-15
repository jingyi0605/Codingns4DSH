/**
 * DSH 的添加分区固定了命令顺序。仅在当前输入框的加号菜单打开时加入一行，
 * 复用宿主的文件命令。图片的选择、取消、附件预览和发送仍由 DSH 处理。
 */
const PHOTO = 'data-dsh-upload-photos' // 与 dsh remote 的兼容入口共用，谁先创建谁清理。
const SVG = 'http://www.w3.org/2000/svg'

function photoOption(file: HTMLButtonElement, list: Element, label: string) {
  const option = document.createElement('button')
  option.type = 'button'
  option.setAttribute(PHOTO, '')
  option.setAttribute('role', 'option')
  option.setAttribute('aria-selected', 'false')
  const idle = list.querySelector('button[role=option][aria-selected=false]')
  option.className = (idle ?? file).className
  if (!idle) option.style.background = 'transparent'

  const badge = document.createElement('span')
  badge.className = file.children[0]!.className
  badge.setAttribute('aria-hidden', 'true')
  const svg = document.createElementNS(SVG, 'svg')
  for (const [key, value] of Object.entries({
    width: '14', height: '14', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  })) svg.setAttribute(key, value)
  const path = document.createElementNS(SVG, 'path')
  path.setAttribute('d', 'M3.5 2h9A1.5 1.5 0 0 1 14 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5v-9A1.5 1.5 0 0 1 3.5 2ZM2 11.5l3.5-3.4L8 10.3 11.5 7l2.5 2.6M6.4 5.3a1 1 0 1 1-2 0 1 1 0 1 1 2 0Z')
  svg.append(path)
  badge.append(svg)
  const name = document.createElement('span')
  name.className = file.children[1]!.className
  name.textContent = label
  option.append(badge, name)
  if (label.toLowerCase() !== 'image') {
    const alias = document.createElement('span')
    const fileAlias = file.children[2]
    if (fileAlias?.textContent?.trim().toLowerCase() === 'file') alias.className = fileAlias.className
    alias.textContent = 'image'
    option.append(alias)
  }
  return option
}

function watchMenu(card: Element, overlay: Element, input: HTMLInputElement, label: string, onClose: () => void) {
  let photo: HTMLButtonElement | undefined
  const observer = new MutationObserver(() => {
    const list = overlay.querySelector('[data-trigger-menu] [role=listbox]')
    const file = list?.querySelector<HTMLButtonElement>('button[role=option]')
    if (photo) {
      if (!photo.isConnected || file?.nextElementSibling !== photo) stop()
      return
    }
    if (!list || !file || file.disabled || file.children.length < 2
      || !file.querySelector('svg[data-icon^="dsw-icon-paperclip-"]')) return
    if (list.querySelector('[' + PHOTO + ']')) return stop()
    clearTimeout(timer)
    photo = photoOption(file, list, label)
    photo.addEventListener('mousedown', event => event.preventDefault())
    photo.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      if (!input.isConnected || !file.isConnected || input.disabled || file.disabled || input.accept) return stop()
      // MenuView 在 mousedown 中同步唤起 picker。保持用户激活，不能等待异步操作。
      const previous = input.getAttribute('accept')
      try {
        input.accept = 'image/*'
        file.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }))
      } finally {
        if (previous === null) input.removeAttribute('accept')
        else input.setAttribute('accept', previous)
        stop()
      }
    })
    file.after(photo)
  })
  function stop() {
    observer.disconnect()
    clearTimeout(timer)
    photo?.remove()
    card.removeEventListener('input', stop, true)
    onClose()
  }
  const timer = setTimeout(stop, 1000)
  card.addEventListener('input', stop, true)
  observer.observe(overlay, { childList: true, subtree: true })
  return stop
}

export function startMobilePhotos(readLabel: () => string): () => void {
  if (typeof window === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  let close: (() => void) | undefined
  function onPlus(event: MouseEvent) {
    const plus = event.target instanceof Element && event.target.closest<HTMLButtonElement>('button[aria-haspopup=listbox]')
    if (!plus || plus.disabled || !plus.querySelector('svg[data-icon^="dsw-icon-plus-"]')) return
    // 横屏 Android 平板可能远宽于侧栏的窄屏断点。
    if (!window.matchMedia('(pointer: coarse)').matches && !(navigator.maxTouchPoints > 0 &&
      (window.innerWidth <= 1024 || /Android|iPad|iPhone|Macintosh/u.test(navigator.userAgent)))) return
    close?.()
    const card = plus.closest('[data-composer-card]')
    const overlay = card?.querySelector('[data-composer-overlay]')
    const input = plus.parentElement?.querySelector<HTMLInputElement>('input[type=file][hidden][multiple]')
    if (!card?.querySelector('[data-composer-input]') || !overlay || !input || input.disabled || input.accept) return
    close = watchMenu(card, overlay, input, readLabel(), () => { close = undefined })
  }
  window.addEventListener('click', onPlus, true)
  return () => {
    window.removeEventListener('click', onPlus, true)
    close?.()
  }
}
