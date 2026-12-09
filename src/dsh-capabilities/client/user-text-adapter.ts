/**
 * DSH 用户消息文本扩展点：规则认出一段原文，keyed 插槽用 React 画它。
 *
 * 原生气泡和插件自己的用户消息渲染器都经过这条链路，所以不需要接管整个消息节点。
 */
export interface UserTextMatchContext {
  read(key: string): unknown
}

export interface UserTextRuleDefinition {
  readonly id: string
  readonly order: number
  match(text: string, from: number, context: UserTextMatchContext): { readonly id: string; readonly start: number; readonly end: number; readonly data: unknown } | undefined
}

export interface UserTextBridge {
  mount(rule: UserTextRuleDefinition, component: (props: any) => unknown): () => void
}

interface Slots {
  inject?(key: string, register: () => () => void): () => void
  register?(options: Record<string, unknown>, component: (props: any) => unknown): () => void
}

interface UserTextRegistry {
  register?(rule: UserTextRuleDefinition): () => void
}

function parts(context: unknown): { slots: Slots | undefined; userText: UserTextRegistry | undefined } {
  const value = context as { slots?: Slots; uiConversation?: { userText?: UserTextRegistry } } | undefined
  return { slots: value?.slots, userText: value?.uiConversation?.userText }
}

export function supportsUserText(context: unknown): boolean {
  const { slots, userText } = parts(context)
  return typeof slots?.inject === 'function' && typeof slots.register === 'function' && typeof userText?.register === 'function'
}

export function createUserTextBridge(context: unknown): UserTextBridge {
  const { slots, userText } = parts(context)
  return {
    mount(rule, component) {
      // 先注册渲染器再注册规则，避免规则生效时短暂回退成原文。
      const removeView = slots!.inject!('conversation.user.text.node', () =>
        slots!.register!({ name: 'conversation.user.text.node', key: rule.id }, component))
      const removeRule = userText!.register!(rule)
      return () => {
        removeRule()
        removeView()
      }
    },
  }
}
