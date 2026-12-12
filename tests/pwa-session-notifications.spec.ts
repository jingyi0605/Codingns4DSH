import assert from 'node:assert/strict'
import test from 'node:test'
import { createPwaSessionNotification } from '../data/build/dist/host/modules/pwa/index.js'

test('会话轮次结束事件生成带会话地址的推送', () => {
  assert.deepEqual(
    createPwaSessionNotification({ session: { id: 'session/1' }, event: { type: 'turn/end' } }),
    {
      title: 'DSH 会话已完成',
      body: '会话 session/1 已完成当前轮次。',
      tag: 'codingns4dsh-turn-session/1',
      url: '/?sessionId=session%2F1',
    },
  )
})

test('原生 Session header 中的会话 ID 也生成推送', () => {
  const payload = createPwaSessionNotification({
    session: { header: { id: 'header-session' } },
    event: { type: 'turn/end' },
  })
  assert.equal(payload?.url, '/?sessionId=header-session')
})

test('等待输入和无关事件分别投影与忽略', () => {
  const waiting = createPwaSessionNotification({
    session: { sessionId: 'abc' },
    event: { type: 'session/event', data: { method: 'item/permissions/requestApproval' } },
  })
  assert.equal(waiting?.title, 'DSH 等待你的输入')
  assert.equal(waiting?.url, '/?sessionId=abc')
  assert.equal(createPwaSessionNotification({ session: { id: 'abc' }, event: { type: 'turn/start' } }), null)
})

test('resolveLocale 仅在事件可通知时才会被调用', () => {
  let localeReads = 0
  const resolveLocale = () => {
    localeReads += 1
    return 'en' as const
  }
  assert.equal(createPwaSessionNotification({ session: { id: 'abc' }, event: { type: 'assistant/attempt' }, resolveLocale }), null)
  assert.equal(createPwaSessionNotification({ session: { id: 'abc' }, event: { type: 'turn/start' }, resolveLocale }), null)
  assert.equal(localeReads, 0)

  const payload = createPwaSessionNotification({ session: { id: 'abc' }, event: { type: 'turn/end' }, resolveLocale })
  assert.equal(payload?.title, 'DSH session finished')
  assert.equal(localeReads, 1)
})
