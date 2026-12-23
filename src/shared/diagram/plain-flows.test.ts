import { describe, expect, it } from 'vitest'
import { drawPage } from './drawing'
import type { Box, DiagramPage, Direction, PlacedNode } from './format'
import { DIRECTIONS } from './format'
import { placeNodes } from './layout'
import { nodeLines, nodeSize } from './measure'
import type { Point } from './ports'
import { SAMPLES } from './samples.fixture'

const cases = Object.entries(SAMPLES).flatMap(([name, page]) =>
  DIRECTIONS.map((direction) => ({ name: `${name} ${direction}`, page: { ...page, direction } })),
)

/** A point as how far along the way the page reads it is, and how far across. */
function turned(direction: Direction, { x, y }: Point): { a: number; c: number } {
  if (direction === 'right') return { a: x, c: y }
  if (direction === 'left') return { a: -x, c: y }
  return direction === 'down' ? { a: y, c: x } : { a: -y, c: x }
}

function flat(direction: Direction, node: PlacedNode) {
  const p = turned(direction, node)
  const q = turned(direction, { x: node.x + node.w, y: node.y + node.h })
  return { a0: Math.min(p.a, q.a), a1: Math.max(p.a, q.a), c0: p.c, c1: q.c, c: (p.c + q.c) / 2 }
}

function meet(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** The drawing of a page with every edge seen the way the page reads. */
function look(page: DiagramPage) {
  const direction = page.direction!
  const placed = placeNodes(page)
  const nodes = new Map(placed.nodes.map((n) => [n.id, { ...flat(direction, n), node: n }]))
  const edges = drawPage(placed).edges.map(({ key, edge, points, label }) => {
    const from = nodes.get(edge.from)!
    const to = nodes.get(edge.to)!
    const ways = points.map((p) => turned(direction, p))
    const between = [...nodes.values()].some((n) => n.a0 >= from.a1 && n.a1 <= to.a0)
    return {
      key,
      edge,
      points,
      label,
      ways,
      from,
      to,
      forward: to.a0 > from.a1,
      /** Whether it goes to the very next row. */
      next: to.a0 > from.a1 && !between,
      out: ways[0]!.a === from.a1 ? 'end' : ways[0]!.c < from.c ? 'low' : 'high',
      into: Math.abs(ways.at(-1)!.a - to.a0) < 3 ? 'start' : 'side',
    }
  })
  return { nodes, edges }
}

describe('flows without lanes', () => {
  it.each(cases)('leaves by the far side and arrives at the near one: $name', ({ page }) => {
    const { edges } = look(page)
    for (const e of edges.filter((one) => one.next)) {
      expect(e.into, e.key).toBe('start')
      if (e.from.node.shape !== 'decision') expect(e.out, e.key).toBe('end')
    }
    for (const id of new Set(edges.map((e) => e.edge.from))) {
      const own = edges.filter((e) => e.edge.from === id && e.forward)
      if (own[0]?.from.node.shape !== 'decision') continue
      // One goes straight on, and at most one leaves at each side.
      expect(own.some((e) => e.out === 'end') || own.every((e) => !e.next), id).toBe(true)
      for (const side of ['low', 'high']) {
        expect(own.filter((e) => e.out === side).length, `${id} ${side}`).toBeLessThanOrEqual(1)
      }
    }
  })

  it.each(cases)('draws the ways out of a node as one tree: $name', ({ page }) => {
    const { edges } = look(page)
    for (const id of new Set(edges.map((e) => e.edge.from))) {
      const own = edges.filter((e) => e.edge.from === id && e.out === 'end' && e.next)
      if (own.length < 2) continue
      for (const { ways, from, key } of own) {
        expect(ways[0]!.c, key).toBe(from.c)
        expect(ways[1]!.c, key).toBe(from.c)
      }
      // Those that turn all turn on the same line.
      expect(
        new Set(own.filter((e) => e.ways.length > 2).map((e) => e.ways[1]!.a)).size,
        id,
      ).toBeLessThanOrEqual(1)
    }
  })

  it.each(cases)('brings edges in at the middle, or evenly apart: $name', ({ page }) => {
    const { edges } = look(page)
    for (const id of new Set(edges.map((e) => e.edge.to))) {
      const own = edges.filter((e) => e.edge.to === id && e.into === 'start')
      const at = [...new Set(own.map((e) => Math.round(e.ways.at(-1)!.c - e.to.c)))]
      if (at.length === 0) continue
      at.sort((x, y) => x - y)
      const steps = new Set(at.slice(1).map((c, i) => c - at[i]!))
      expect(steps.size, `${id} ${at.join(' ')}`).toBeLessThanOrEqual(1)
      if (at.length === 1) expect(at[0], id).toBe(0)
      else expect(Math.min(...steps), id).toBeGreaterThanOrEqual(8)
    }
  })

  it.each(cases)('has no bend shorter than 12: $name', ({ page }) => {
    for (const { points, key } of look(page).edges) {
      points.slice(1).forEach((b, i) => {
        const a = points[i]!
        expect(Math.abs(a.x - b.x) + Math.abs(a.y - b.y), key).toBeGreaterThanOrEqual(12)
        expect(a.x === b.x || a.y === b.y, key).toBe(true)
      })
    }
  })

  it.each(cases)('stands nodes that are nearly in line in line: $name', ({ page }) => {
    for (const { from, to, key, forward } of look(page).edges) {
      if (!forward) continue
      const off = Math.abs(from.c - to.c)
      expect(off === 0 || off >= 24, `${key} is off by ${off}`).toBe(true)
    }
  })

  it.each(cases)('keeps nodes, lines and words apart: $name', ({ page }) => {
    const { nodes, edges } = look(page)
    const all = [...nodes.values()].map((n) => n.node)
    all.forEach((a, i) => {
      for (const b of all.slice(i + 1)) expect(meet(a, b), `${a.id} on ${b.id}`).toBe(false)
    })
    for (const { points, key, edge } of edges) {
      points.slice(1).forEach((b, i) => {
        const a = points[i]!
        const line = {
          x: Math.min(a.x, b.x),
          y: Math.min(a.y, b.y),
          w: Math.abs(a.x - b.x),
          h: Math.abs(a.y - b.y),
        }
        for (const n of all) {
          if (n.id === edge.from || n.id === edge.to) continue
          expect(meet(line, n), `${key} runs through ${n.id}`).toBe(false)
        }
        for (const other of edges) {
          if (other.key === key || !other.label) continue
          expect(meet(line, other.label), `${key} over ${other.key}`).toBe(false)
        }
      })
    }
  })

  it.each(cases)('lets lines lie on each other only where they share an end: $name', ({ page }) => {
    const { edges } = look(page)
    const lines = edges.map(({ points }) => points.slice(1).map((b, i) => [points[i]!, b] as const))
    edges.forEach((one, i) => {
      edges.slice(0, i).forEach((other, j) => {
        if (one.edge.from === other.edge.from || one.edge.to === other.edge.to) return
        for (const [a, b] of lines[i]!) {
          for (const [p, q] of lines[j]!) {
            for (const [way, off] of [
              ['x', 'y'],
              ['y', 'x'],
            ] as const) {
              if (a[off] !== b[off] || p[off] !== q[off] || Math.abs(a[off] - p[off]) > 4) continue
              const run =
                Math.min(Math.max(a[way], b[way]), Math.max(p[way], q[way])) -
                Math.max(Math.min(a[way], b[way]), Math.min(p[way], q[way]))
              expect(run, `${one.key} on ${other.key}`).toBeLessThanOrEqual(0)
            }
          }
        }
      })
    })
  })

  it('breaks no word that has room on a line of its own', () => {
    const texts = Object.values(SAMPLES).flatMap((page) => page.nodes.map((n) => n.text))
    for (const text of [...texts, 'Counterrevolutionaries agree?', 'A responsibility matrix']) {
      for (const shape of ['step', 'decision', 'start-end', 'data', 'note'] as const) {
        const sized = { id: 'a', shape, text }
        const { lines, cut } = nodeLines({ ...sized, ...nodeSize(sized) })
        expect(cut, text).toBe(false)
        // The one longer than a node grows is the only one that may break.
        for (const word of text.split(' ').filter((w) => w.length < 30)) {
          expect(
            lines.some((line) => line.split(' ').includes(word)),
            `${word} in ${shape}: ${lines.join(' / ')}`,
          ).toBe(true)
        }
      }
    }
  })
})
