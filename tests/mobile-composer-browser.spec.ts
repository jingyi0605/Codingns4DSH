import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { headlessBrowser } from './headless-browser-driver.js'

test('首次触摸能输入，按下提交或底部统计时不移走目标，卸载后还原', { timeout: 45_000 }, async t => {
  const browser = await headlessBrowser(t, [], { keepProfile: true })
  if (!browser) return
  const moduleUrl = async (name: string) => {
    const source = await readFile(new URL(`../data/build/dist/client/${name}.js`, import.meta.url))
    return JSON.stringify('data:text/javascript;base64,' + source.toString('base64'))
  }
  const { evaluate, command } = browser
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await command('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  await evaluate(`(async () => {
    document.head.innerHTML = '<meta name="viewport" content="width=device-width, initial-scale=1">'
    document.body.innerHTML = \`
      <button id="previous">打开会话</button>
      <div data-composer-seat style="position:fixed;bottom:0">
        <div data-question-key="one">
          <div data-question-scroll>
            <div style="display:flex">
              <span id="pencil" aria-hidden="true" style="width:20px;height:20px">✎</span>
              <div style="display:grid">
                <div aria-hidden="true" style="grid-area:1/1;visibility:hidden;line-height:24px"></div>
                <textarea id="answer" style="grid-area:1/1;line-height:24px;border:0;resize:none" rows="1"></textarea>
              </div>
            </div>
          </div>
          <button id="send" style="height:44px">提交</button>
        </div>
        <div data-composer-dock><span data-composer-stat="usage">
          <button id="stats" aria-haspopup="dialog" aria-expanded="false">用量</button>
        </span></div>
      </div>
      <div data-document-portal></div>\`
    const { startTouchInputFocusGuard } = await import(${await moduleUrl('touch-input-focus')})
    const { startMobileComposerDom } = await import(${await moduleUrl('mobile-composer-dom')})
    const guard = startTouchInputFocusGuard()
    const dispose = startMobileComposerDom()
    window.cleanup = () => { dispose(); guard.dispose() }
    window.answers = []
    document.querySelector('#send').onclick = () => answers.push(document.querySelector('#answer').value)
    document.querySelector('#stats').onclick = event => {
      event.currentTarget.setAttribute('aria-expanded', 'true')
      document.querySelector('[data-document-portal]').innerHTML = '<div role="dialog"><dl data-session-stats-usage>Token</dl></div>'
    }
    document.querySelector('#previous').focus()
  })()`)
  const paint = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
  const press = async (id: string) => {
    const point = await evaluate(`(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 } })()`)
    await command('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    if (id === 'send' || id === 'stats') assert.equal(await evaluate('document.activeElement.id'), 'answer')
    await command('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await paint()
  }
  await paint()
  await press('pencil')
  assert.equal(await evaluate('document.activeElement.id'), 'answer')
  assert.deepEqual(await evaluate(`(() => {
    const field = document.getElementById('answer')
    const rect = field.getBoundingClientRect()
    return {
      height: rect.height,
      hit: document.elementFromPoint(rect.x + 2, rect.y + 2)?.id,
      wrapsLikeMirror: getComputedStyle(field).padding === getComputedStyle(field.previousElementSibling).padding
    }
  })()`), { height: 40, hit: 'answer', wrapsLikeMirror: true })
  await command('Input.insertText', { text: '保留原文' })
  await evaluate(`Object.defineProperty(visualViewport, 'height', { value: 430, configurable: true })
    visualViewport.dispatchEvent(new Event('resize'))`)
  await paint()
  assert.ok(await evaluate("document.getElementById('send').getBoundingClientRect().bottom <= 430"))
  await press('send')
  assert.deepEqual(await evaluate('answers'), ['保留原文'])
  await press('answer')
  await press('stats')
  assert.ok(await evaluate("document.querySelector('[data-codingns-dock-dialog]').getBoundingClientRect().bottom <= 430"))
  await evaluate('cleanup()')
  assert.equal(await evaluate(`document.querySelectorAll('[data-codingns-dock-dialog],style[data-plugin-css="codingns4dsh-touch-composer"]').length`), 0)
  assert.equal(await evaluate("document.querySelector('[data-composer-seat]').style.getPropertyValue('--codingns-composer-lift')"), '')
})
