import assert from 'node:assert/strict'
import test from 'node:test'
import { composerViewport, startMobileComposerDom } from '../data/build/dist/client/mobile-composer-dom.js'

test('软键盘只补偿布局视口尚未消化的空间，扣除浏览器平移', () => {
  assert.deepEqual(composerViewport(844, { height: 460, offsetTop: 0, scale: 1 }), { lift: 384, height: 460 })
  assert.deepEqual(composerViewport(844, { height: 392, offsetTop: 80, scale: 1 }), { lift: 372, height: 392 })
  assert.deepEqual(composerViewport(460, { height: 460, offsetTop: 0, scale: 1 }), { lift: 0, height: 460 })
  assert.deepEqual(composerViewport(844, { height: 430, offsetTop: 420, scale: 1 }), { lift: 0, height: 430 })
})

test('捏合缩放和无可视视口时不移动输入框；无 DOM 时可卸载', () => {
  for (const viewport of [null, { height: 331, offsetTop: 12, scale: 2 }, { height: 0, offsetTop: 0, scale: 1 }]) {
    assert.deepEqual(composerViewport(844, viewport), { lift: 0, height: 844 })
  }
  startMobileComposerDom()()
})
