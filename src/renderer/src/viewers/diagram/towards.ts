import type { PlacedNode } from '@shared/diagram/format'

/** The node nearest `from` the way an arrow key points, or null. */
export function nodeTowards(
  nodes: readonly PlacedNode[],
  from: string,
  key: string,
): PlacedNode | null {
  const origin = nodes.find((node) => node.id === from)
  if (!origin) return null
  const [ux, uy] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1] }[key] ?? [0, 1]
  let best: PlacedNode | null = null
  let least = Infinity
  for (const node of nodes) {
    const dx = node.x + node.w / 2 - origin.x - origin.w / 2
    const dy = node.y + node.h / 2 - origin.y - origin.h / 2
    const ahead = dx * ux! + dy * uy!
    const aside = Math.abs(dx * uy!) + Math.abs(dy * ux!)
    if (node === origin || ahead <= 0 || ahead + 2 * aside >= least) continue
    best = node
    least = ahead + 2 * aside
  }
  return best
}
