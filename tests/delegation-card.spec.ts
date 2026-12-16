import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createDelegationCard,
  delegationChildren,
  delegationState,
  delegationTargetRule,
  delegationTextRule,
  delegationWindow,
} from '../data/build/dist/client/delegation-card.js'
import { createDshCapabilityRegistry } from '../data/build/dist/dsh-capabilities/routes.js'
import { rewriteDelegationMessages } from '../data/build/dist/host/cli-adapters/delegation-mention-rewrite.js'
import { extractDelegationTitle, parseDelegationInstruction } from '../data/build/dist/shared/delegation-instruction.js'
import { encodeDelegationCarrier } from '../data/build/dist/shared/delegation-carrier.js'

function hostInstruction(draft: string): string {
  const outcome = rewriteDelegationMessages([{ role: 'user', content: draft }], [
    { id: 'pi', name: 'Pi Agent', installed: true, enabled: true, version: '1', command: 'pi', capabilities: ['models', 'stream'] },
    { id: 'codex', name: 'Codex', installed: true, enabled: true, version: '1', command: 'codex' },
    { id: 'claude-code', name: 'Claude Code', installed: true, enabled: true, version: '1', command: 'claude' },
    { id: 'antigravity', name: 'Antigravity', installed: true, enabled: true, version: '1', command: 'agy' },
  ])
  assert.equal(outcome.kind, 'rewritten')
  return outcome.kind === 'rewritten' ? outcome.value.instruction : ''
}

const facts = (values: Record<string, unknown> = {}) => ({ read: (key: string) => values[key] })

test('Host 实际生成的委派指令能解析出任务和目标 Agent', () => {
  const instruction = hostInstruction('修复所有问题\n然后复核 @Pi Agent<!--codingns:delegate:v2:pi:magpie%2Fauto%2Fmodel:Pi%20Agent--> @Codex<!--codingns:delegate:v1:codex:Codex-->')
  assert.deepEqual(parseDelegationInstruction(instruction), {
    task: '修复所有问题\n然后复核',
    targets: [
      { adapterId: 'pi', label: 'Pi Agent', modelId: 'magpie/auto/model' },
      { adapterId: 'codex', label: 'Codex' },
    ],
  })
  assert.equal(parseDelegationInstruction(`为什么界面显示了这段？\n${instruction}`), undefined, '引用指令的普通消息保持原样')
})

test('委派卡片同时保留模型与明确指定的思考强度', () => {
  const instruction = hostInstruction('检查改动 @Codex<!--codingns:delegate:v4:max:codex:hl%2Fsol:Codex-->')
  assert.deepEqual(parseDelegationInstruction(instruction), {
    task: '检查改动',
    targets: [{ adapterId: 'codex', label: 'Codex', modelId: 'hl/sol', effortId: 'max' }],
  })
})

test('历史会话里的中文委派指令仍能解析', () => {
  const instruction = [
    '[CodingNS 委派指令]',
    '任务：/ 检查登录流程并补充回归测试',
    '允许使用的外部 Agent：',
    '- command-code（Command Code，能力：stream、tool-events）',
    '- codex（Codex，模型：适配器默认，能力：models）',
    '请先根据任务语义制定简短的角色和步骤计划。',
  ].join('\n')
  assert.deepEqual(parseDelegationInstruction(instruction), {
    task: '检查登录流程并补充回归测试',
    targets: [
      { adapterId: 'command-code', label: 'Command Code' },
      { adapterId: 'codex', label: 'Codex' },
    ],
  })
})

test('文本规则接管整段指令，普通消息和队列单行预览不接管', () => {
  const text = hostInstruction('复核 @Codex<!--codingns:delegate:v1:codex:Codex-->')
  const node = delegationTextRule.match(text, 0, facts())
  assert.equal(node?.start, 0)
  assert.equal(node?.end, text.length)
  assert.equal(delegationTextRule.match(text, 1, facts()), undefined)
  assert.equal(delegationTextRule.match(text, 0, facts({ collapseWhitespace: true })), undefined)
  assert.equal(delegationTextRule.match('普通消息', 0, facts()), undefined)
})

test('子会话按消息时间归属，状态只来自真实数据', () => {
  const nodes = new Map([
    ['a', { kind: 'user', data: { time: 100 } }],
    ['b', { kind: 'assistant-step', data: { time: 150 } }],
    ['c', { kind: 'user', data: { time: 200 } }],
  ])
  const chat = { order: ['a', 'b', 'c'], nodes }
  assert.equal(delegationWindow(chat, 'a'), '100|200')
  assert.equal(delegationWindow(chat, 'c'), '200|')
  const entry = (id: string, createdAt: number) => ({ id, createdAt, mode: 'continuable', label: id })
  const sessions = {
    byId: { ok: { projectionValues: { subagentTiming: { lastTurnCompleted: true } } } },
    projectionsBySession: { parent: { values: { subagentCatalog: [entry('ok', 120), entry('live', 130), entry('bad', 140), entry('later', 210)] } } },
  }
  const statuses = new Map([['live', { running: true }], ['bad', { running: false, completionFailed: true }]])
  const children = delegationChildren(sessions, statuses, 'parent', '100|200')
  assert.deepEqual(children.map((child) => [child.id, child.state]), [['ok', 'done'], ['live', 'running'], ['bad', 'failed']])
  assert.equal(delegationState(children, false, true), 'running')
  assert.equal(delegationState([], true, false), 'preparing')
  assert.equal(delegationState([children[0]!], true, true), 'summarizing')
  assert.equal(delegationState([children[0]!], false, true), 'done')
  assert.equal(delegationState([children[0]!, children[2]!], false, true), 'failed')
  assert.equal(delegationState([], false, true), 'skipped')
  assert.equal(delegationState([], false, false), undefined)
})

function renderCard(text: string): string {
  const locale = { bind: () => (key: string) => key, subscribe: () => () => {}, getSnapshot: () => ({ revision: 0 }) }
  const Card = createDelegationCard({ locale: locale as never, openChild: () => {}, refresh: () => {} })
  return renderToStaticMarkup(createElement(Card, { node: delegationTextRule.match(text, 0, facts()), sessionId: 'parent' }))
}

test('separate assignments keep their positions in the parent prompt and rendered card', () => {
  const review = encodeDelegationCarrier('claude-code', 'Claude Code', 'opus', 'high')
  const implement = encodeDelegationCarrier('antigravity', 'Antigravity', 'gemini-4-neon', 'high')
  const text = hostInstruction(`/delegate 先 ${review} 复核一下 spec 是否完善；\n然后让 ${implement} 完成所有开发工作`)
  assert.equal(parseDelegationInstruction(text)?.task, '先 `@agent:claude-code` 复核一下 spec 是否完善；\n然后让 `@agent:antigravity` 完成所有开发工作')
  assert.equal(extractDelegationTitle(text), '先 @Claude Code 复核一下 spec 是否完善；\n然后让 @Antigravity 完成所有开发工作')
  const html = renderCard(text)
  assert.match(html, /先 .*Claude Code.*opus.*high.*复核一下 spec 是否完善；\n然后让 .*Antigravity.*gemini-4-neon.*high.*完成所有开发工作/u)
  assert.doesNotMatch(html, /data-part="targets"|@agent:|codingns:delegate|agent_subagent/u)
})

test('mixed carrier versions and repeated mentions follow the draft, independent of catalog order', () => {
  const first = encodeDelegationCarrier('codex', 'Codex')
  const second = encodeDelegationCarrier('pi', 'Pi Agent', 'model')
  const instruction = hostInstruction(`${first} review, ${second} implement, ${first} verify`)
  assert.deepEqual(instruction.split('\n').filter(line => line.startsWith('assignment_id=')), [
    'assignment_id="A1" agent="codex"', 'assignment_id="A2" agent="pi"', 'assignment_id="A3" agent="codex"',
  ])
  const html = renderCard(instruction)
  assert.doesNotMatch(html, /assignment_id/u)
  assert.match(html, /Codex.*review, .*Pi Agent.*implement, .*Codex.*verify/u)
  assert.equal(html.match(/data-part="target"/gu)?.length, 3)
})

test('卡片只显示任务和目标 Agent，不带内部提示词', () => {
  const html = renderCard(hostInstruction('检查登录流程 @Codex<!--codingns:delegate:v1:codex:Codex-->'))
  assert.match(html, /data-part="targets"/u)
  assert.match(html, /delegate\.cardTitle/u)
  assert.match(html, /检查登录流程/u)
  assert.match(html, /Codex/u)
  assert.doesNotMatch(html, /agent_subagent|delegation instructions/u)
})

test('用户文本扩展点缺失的旧版本给出不可用，当前版本可用', () => {
  const context = { slots: { inject: () => () => {}, register: () => () => {} }, uiConversation: { userText: { register: () => () => {} } } }
  const status = (version: string) => createDshCapabilityRegistry(version, 'client', context).getProfile(context).capabilities.get('conversation.user-text')?.status
  assert.equal(status('0.2.3-alpha.4'), 'ready')
  for (const version of ['0.1.5-rc.3', '0.1.6-alpha.2', '0.1.7-rc.2']) assert.notEqual(status(version), 'ready', version)
})

test('未改写消息里的 @名称加标记整体变成 Agent chip，坏编码原样保留', () => {
  const source = '请先实现 @Claude Code<!--codingns:delegate:v1:claude-code:Claude%20Code-->，再交给 @Codex<!--codingns:delegate:v1:codex:Codex--> 复核'
  const first = delegationTargetRule.match(source, 0, facts()) as { start: number; end: number; data: unknown }
  assert.deepEqual(first.data, { adapterId: 'claude-code', label: 'Claude Code' })
  assert.equal(source.slice(first.start, first.end), '@Claude Code<!--codingns:delegate:v1:claude-code:Claude%20Code-->')
  const second = delegationTargetRule.match(source, first.end, facts()) as { start: number; end: number }
  assert.equal(source.slice(second.start, second.end), '@Codex<!--codingns:delegate:v1:codex:Codex-->')
  assert.equal(delegationTargetRule.match('<!--codingns:delegate:v1:codex:%E0%A4%A-->', 0, facts()), undefined)
  assert.equal(delegationTargetRule.match('联系 @someone 后交给 @Codex<!--codingns:delegate:v1:codex:Codex-->', 0, facts())?.start, 16)
})
