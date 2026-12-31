import type { ExtraProps } from 'streamdown'

type Element = NonNullable<ExtraProps['node']>
type Child = Element['children'][number]

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) =>
      same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    )
  )
}

function sameChild(a: Child, b: Child): boolean {
  if (a.type !== b.type) return false
  if (a.type === 'element') return b.type === 'element' && sameElement(a, b)
  return 'value' in a && 'value' in b && a.value === b.value
}

/** Whether two syntax nodes say the same, wherever in the text they stand. */
function sameElement(a: Element, b: Element): boolean {
  if (a === b) return true
  return (
    a.tagName === b.tagName &&
    a.children.length === b.children.length &&
    same(a.properties, b.properties) &&
    a.children.every((child, i) => sameChild(child, b.children[i]!))
  )
}

/**
 * For `memo`. The whole block being written is parsed again each time it grows, which gives every
 * part of it new children, although its syntax node says the same as before. Comparing the node
 * keeps a finished link, list item or table row from being drawn again while the next is written.
 */
export function sameByNode<P extends ExtraProps>(a: P, b: P): boolean {
  if (!a.node || !b.node || !sameElement(a.node, b.node)) return false
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof P>
  for (const key of keys) {
    if (key !== 'node' && key !== 'children' && !same(a[key], b[key])) return false
  }
  return true
}
