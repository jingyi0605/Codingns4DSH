import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { headlessBrowser } from './headless-browser-driver.js'

async function touchBrowser(t: TestContext, width: number) {
  const browser = await headlessBrowser(t, [], { keepProfile: true })
  if (!browser) return
  const { command, evaluate } = browser
  await command('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: true })
  await command('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  await evaluate(`document.head.innerHTML='<meta name="viewport" content="width=device-width, initial-scale=1">'`)
  return browser
}

async function clientModule(name: string) {
  const source = await readFile(new URL(`../data/build/dist/client/${name}.js`, import.meta.url))
  return JSON.stringify('data:text/javascript;base64,' + source.toString('base64'))
}

test('手机加号只添加一个「图片 image」，上传和文件选择共用当前输入框，卸载时还原', async t => {
  const browser = await touchBrowser(t, 390)
  if (!browser) return
  const { evaluate, command } = browser
  await evaluate(`(async () => {
    document.body.innerHTML = '<div data-composer-card><textarea data-composer-input>草稿</textarea>' +
      '<div><button id="add" aria-haspopup="listbox"><svg data-icon="dsw-icon-plus-1"></svg>+</button>' +
      '<input id="upload" hidden multiple type="file"></div><div data-composer-overlay id="overlay"></div></div>'
    window.chosen = []
    upload.onclick = e => { e.preventDefault(); chosen.push([upload.accept, upload.multiple]) }
    window.openFileMenu = (title = '文件') => {
      overlay.innerHTML = '<div data-trigger-menu><div role="listbox">' +
        '<button id="file" role="option" aria-selected="true"><span><svg data-icon="dsw-icon-paperclip-1"></svg></span>' +
        '<span>' + title + '</span><span class="alias">file</span></button>' +
        '<button role="option" aria-selected="false" class="normal">其他</button></div></div>'
      file.onmousedown = () => { upload.click(); overlay.replaceChildren() }
    }
    add.onclick = () => openFileMenu()
    window.photos = () => [...document.querySelectorAll('[data-dsh-upload-photos]')]
    const { startMobilePhotos } = await import(${await clientModule('mobile-photos')})
    window.imageLabel = '图片'
    window.start = () => startMobilePhotos(() => window.imageLabel)
    window.stop = start()
    add.click()
  })()`)
  assert.deepEqual(await evaluate('photos().map(row => [row.previousElementSibling.id, row.className, row.children[1].textContent, row.querySelector(".alias").textContent])'),
    [['file', 'normal', '图片', 'image']])
  await evaluate('photos()[0].click()')
  assert.deepEqual(await evaluate('[chosen, upload.hasAttribute("accept"), photos().length, document.querySelector("textarea").value]'),
    [[['image/*', true]], false, 0, '草稿'])
  await evaluate('add.click()')
  await evaluate('file.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))')
  assert.deepEqual(await evaluate('chosen'), [['image/*', true], ['', true]])
  await evaluate('openFileMenu()') // 斜杠菜单不会触发加号
  assert.equal(await evaluate('photos().length'), 0)
  await evaluate('imageLabel = "圖片"; add.onclick = () => openFileMenu("檔案"); add.click()')
  assert.equal(await evaluate('photos()[0].textContent'), '圖片image')
  await evaluate('stop()')
  assert.equal(await evaluate('photos().length'), 0)
  await evaluate(`window.stop = start(); add.onclick = () => { openFileMenu(); file.insertAdjacentHTML('afterend', '<button data-dsh-upload-photos>App</button>') }; add.click()`)
  assert.deepEqual(await evaluate('stop(); photos().map(row => row.textContent)'), ['App'])
  await evaluate('imageLabel = "Image"; add.onclick = () => openFileMenu("File"); window.stop = start(); add.click()')
  assert.equal(await evaluate('photos()[0].textContent'), 'Image')
  await evaluate('stop()')
  await command('Emulation.setTouchEmulationEnabled', { enabled: false })
  await evaluate('window.stop = start(); add.click()')
  assert.equal(await evaluate('photos().length'), 0)
})

async function sidebar(t: TestContext, width: number) {
  const browser = await touchBrowser(t, width)
  if (!browser) return
  const { evaluate, command } = browser
  await evaluate(`(async () => {
    document.body.style.margin = '0'
    document.body.innerHTML = '<div data-sidebar-list-area style="width:280px;height:380px;overflow-y:auto"><div role="tree"></div></div>'
    const tree = document.querySelector('[role=tree]')
    const row = (id, pinned = false) => '<span style="display:block"><div draggable="true" id="' + id + '" role="treeitem" ' +
      (id[0] === 'w' ? 'aria-expanded="true" data-row-key="workspace:' : 'aria-selected="false" data-row-key="session:') +
      id + '" style="height:44px;line-height:44px"><span class="row_title">' + id + ' 的标题</span>' +
      (pinned ? '<span role="img"><svg width="12" height="12" data-icon="dsw-icon-pin-fill-1"></svg></span>' : '') +
      '<button style="float:right">菜单</button></div></span>'
    tree.innerHTML = '<div>' + row('w1') + row('a', true) + row('b') + row('c') + '</div>' +
      '<div>' + row('w2') + row('d') + row('e') + '</div><div>' + row('w3') + '</div>'
    window.events = []
    tree.addEventListener('dragstart', e => {
      e.dataTransfer.setData('text/plain', e.target.id)
      events.push('start:' + e.target.id)
    })
    tree.addEventListener('drop', e => {
      const row = e.target.closest('[role=treeitem]')
      const { top, height } = (row.id[0] === 'w' ? row.parentElement.parentElement : row).getBoundingClientRect()
      events.push(e.dataTransfer.getData('text/plain') + '>' + row.id + (e.clientY < top + height / 2 ? '-' : '+'))
      e.preventDefault()
    })
    tree.addEventListener('dragend', e => events.push('end:' + e.target.id))
    tree.addEventListener('click', e => events.push(e.target.tagName === 'BUTTON' ? 'menu' : 'click'))
    window.stopSort = (await import(${await clientModule('mobile-sidebar-sort')})).startMobileSidebarSort()
  })()`)
  // 注入 viewport 后，Chromium 合成器可能还按默认 980px 解释首个触点。
  // 等布局绘制完成，再核对可视宽度，避免手势落到另一行。
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))')
  assert.equal((await command('Page.getLayoutMetrics')).cssVisualViewport.clientWidth, width)
  const touch = (type: string, y?: number, x = 36) => command('Input.dispatchTouchEvent', {
    type, touchPoints: y === undefined ? [] : [{ id: 1, x, y }],
  })
  const move = async (from: number, to: number, end = 'touchEnd', hold = 460, x = 36) => {
    await touch('touchStart', from, x)
    if (hold) await delay(hold)
    if (from !== to) await touch('touchMove', to, x)
    await touch(end)
    await delay(80)
    return evaluate('events.splice(0)')
  }
  return { ...browser, touch, move }
}

test('手机长按标题走原生排序，工作区按整个分组落位，轻点、操作按钮与提前滑动让给宿主', async t => {
  const ui = await sidebar(t, 390)
  if (!ui) return
  const { move, evaluate } = ui
  assert.deepEqual(await move(110, 110, 'touchEnd', 0), ['click'])
  assert.deepEqual(await move(110, 110, 'touchEnd', 0, 260), ['menu'])
  assert.deepEqual(await move(110, 166), ['start:b', 'b>c+', 'end:b'])
  assert.deepEqual(await move(152, 98, 'touchEnd', 650), ['start:c', 'c>b-', 'end:c'])
  assert.deepEqual(await move(22, 214), ['start:w1', 'w1>w2+', 'end:w1'])
  assert.deepEqual(await move(323, 10), ['start:w3', 'w3>w1-', 'end:w3'])
  assert.deepEqual(await move(110, 166, 'touchEnd', 0), [])
  assert.deepEqual(await move(110, 166, 'touchEnd', 460, 260), [])
  await evaluate('stopSort()')
  assert.deepEqual(await move(110, 110, 'touchEnd', 0), ['click'])
})

test('横屏平板可拖动，跨组、跨置顶区、中断和卸载时不提交排序', async t => {
  const ui = await sidebar(t, 1280)
  if (!ui) return
  const { move, evaluate, touch } = ui
  assert.deepEqual(await move(110, 166), ['start:b', 'b>c+', 'end:b'])
  assert.deepEqual(await move(110, 250), [])
  assert.deepEqual(await move(110, 50), [])
  assert.deepEqual(await move(110, 166, 'touchCancel'), [])
  assert.deepEqual(await move(110, 110), [])
  await touch('touchStart', 110)
  await delay(450)
  await touch('touchMove', 166)
  await delay(80)
  assert.equal(await evaluate('document.querySelector("[data-codingns-sort-preview]")?.textContent'), 'b 的标题')
  await evaluate('stopSort()')
  await touch('touchEnd')
  assert.deepEqual(await evaluate('events'), [])
  assert.equal(await evaluate('document.querySelector("[data-codingns-sort-preview]") === null'), true)
})

test('长列表在侧栏折起顶部内容后继续滚动内部列表，松手前取消不写顺序', async t => {
  const ui = await sidebar(t, 390)
  if (!ui) return
  const { evaluate, touch } = ui
  await evaluate(`(() => {
    const list = document.querySelector('[data-sidebar-list-area]')
    const tree = list.firstElementChild
    list.style.height = '300px'
    for (let i = 0; i < 22; i++) {
      const row = document.getElementById('c').parentElement.cloneNode(true)
      row.firstElementChild.id = 'extra-' + i
      row.firstElementChild.dataset.rowKey = 'session:extra-' + i
      tree.firstElementChild.append(row)
    }
    list.addEventListener('scroll', () => {
      if (list.scrollTop > 35) {
        tree.style.height = '300px'
        tree.style.overflowY = 'auto'
      }
    })
  })()`)
  await touch('touchStart', 110)
  await delay(450)
  await touch('touchMove', 290)
  await delay(650)
  assert.ok(await evaluate('document.querySelector("[role=tree]").scrollTop > 70'))
  await touch('touchCancel')
  await delay(100)
  assert.deepEqual(await evaluate('[events, document.querySelectorAll("[data-codingns-insert],[data-codingns-sort]").length]'), [[], 0])
})

test('按移动方向处理标题中央的落点，行间空隙也能落位，不能拖出侧栏', async t => {
  const ui = await sidebar(t, 390)
  if (!ui) return
  const { move, touch, evaluate } = ui
  assert.deepEqual(await move(154, 110), ['start:c', 'c>b-', 'end:c'])
  assert.deepEqual(await move(110, 154), ['start:b', 'b>c+', 'end:b'])
  await evaluate('document.getElementById("b").parentElement.style.marginTop="3px"')
  assert.deepEqual(await move(156, 89), ['start:c', 'c>b-', 'end:c'])
  await touch('touchStart', 110)
  await delay(450)
  await touch('touchMove', 170, 325)
  await touch('touchEnd')
  await delay(70)
  assert.deepEqual(await evaluate('events'), [])
})
