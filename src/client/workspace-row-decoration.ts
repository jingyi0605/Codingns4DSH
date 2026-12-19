const decorationAttributes = [
  'data-codingns-session-logo', 'data-codingns-peer-host-tag',
  'data-codingns-cross-host-agent-tag', 'data-codingns-peer-host-dismiss',
]

function isDecoration(node: Node): boolean {
  const element = node as Element
  if (typeof element.getAttribute !== 'function') return false
  const role = element.getAttribute('role')
  return role === 'tooltip' || role === 'status' || decorationAttributes.some(name => element.getAttribute(name) != null)
}

/** 同一条记录也可能包含原生行的替换，只有全部为装饰节点时才忽略。 */
export function isWorkspaceDecorationMutation(record: MutationRecord): boolean {
  if (record.type !== 'childList') return false
  if (isDecoration(record.target)) return true
  let changed = false
  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (const node of nodes ?? []) {
      if (!isDecoration(node)) return false
      changed = true
    }
  }
  return changed
}
