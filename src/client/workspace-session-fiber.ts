interface ReactFiberLike {
  readonly memoizedProps?: unknown
  readonly pendingProps?: unknown
  readonly return?: unknown
}

/** 从 DSH 侧栏会话行读取会话身份；优先走零成本的 data-row-key，缺失时回落到 React Fiber。 */
export function resolveDshSessionId(row: object): string | undefined {
  const getAttribute = (row as { readonly getAttribute?: (name: string) => string | null }).getAttribute
  if (typeof getAttribute === 'function') {
    const rowKey = getAttribute.call(row, 'data-row-key')
    if (rowKey?.startsWith('workspace:')) return undefined
    if (rowKey !== null && rowKey.startsWith('session:')) {
      const value = rowKey.slice('session:'.length).trim()
      if (value !== '') return value
    }
  }
  const carrier = row as Record<string, unknown>
  const fiberKey = Object.getOwnPropertyNames(row).find((key) => key.startsWith('__reactFiber$'))
  if (fiberKey === undefined) return undefined

  let current: unknown = carrier[fiberKey]
  for (let depth = 0; depth < 32 && isRecord(current); depth += 1) {
    const fiber = current as ReactFiberLike
    const sessionId = sessionIdFromProps(fiber.memoizedProps) ?? sessionIdFromProps(fiber.pendingProps)
    if (sessionId !== undefined) return sessionId
    current = fiber.return
  }
  return undefined
}

function sessionIdFromProps(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  for (const key of ['node', 'result'] as const) {
    const candidate = value[key]
    if (!isRecord(candidate) || typeof candidate.id !== 'string') continue
    const sessionId = candidate.id.trim()
    if (sessionId !== '') return sessionId
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
