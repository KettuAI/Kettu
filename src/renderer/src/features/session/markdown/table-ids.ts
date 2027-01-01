import { splitLongIds, type HastNode } from './table-columns'

/** The element a long id in a table's text becomes (long-id.tsx draws it). */
export const LONG_ID_TAG = 'long-id'

// Inline code draws its own ids, since one may be a session's; a link stays whole.
const WHOLE_TAGS = new Set(['code', 'a', 'pre', 'svg', 'math'])

function markIds(node: HastNode): void {
  const children = node.children
  if (!children) return
  node.children = children.flatMap((child): HastNode | HastNode[] => {
    if (child.type !== 'text') {
      if (!child.tagName || !WHOLE_TAGS.has(child.tagName)) markIds(child)
      return child
    }
    const parts = splitLongIds(child.value ?? '')
    if (!parts) return child
    return parts.map((part) => {
      const text: HastNode = { type: 'text', value: part.text }
      return part.isId
        ? { type: 'element', tagName: LONG_ID_TAG, properties: {}, children: [text] }
        : text
    })
  })
}

/** Marks the UUIDs and long hashes in a table's cells, which show only their first characters. */
export function rehypeTableIds() {
  const visit = (node: HastNode): void => {
    if (node.tagName === 'td') return markIds(node)
    for (const child of node.children ?? []) visit(child)
  }
  return (tree: HastNode) => visit(tree)
}
