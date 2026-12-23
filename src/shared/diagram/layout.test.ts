import { describe, expect, it } from 'vitest'
import { drawPage } from './drawing'
import type { Box, DiagramEdge, DiagramNode, DiagramPage, Direction } from './format'
import { DIRECTIONS } from './format'
import { placeNodes } from './layout'
import { nodeLines, nodeSize, textRoom, textWidth, wrapText } from './measure'
import { placeDiagram } from './update'

const node = (id: string, more: Partial<DiagramNode> = {}): DiagramNode => ({
  id,
  shape: 'step',
  text: id,
  ...more,
})
const page = (nodes: DiagramNode[], ends: string[] = [], more: Partial<DiagramPage> = {}) => ({
  id: 'p',
  name: 'Page',
  nodes,
  edges: ends.map((pair): DiagramEdge => {
    const [from, to] = pair.split('>') as [string, string]
    return { from, to }
  }),
  ...more,
})

function meet(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** No two nodes overlap, and each stands inside its lane. */
function expectClean(source: DiagramPage): void {
  const placed = placeNodes(source).nodes
  const solid = placed.filter((n) => n.shape !== 'lane')
  solid.forEach((a, i) => {
    expect([a.x, a.y, a.w, a.h].every(Number.isInteger)).toBe(true)
    for (const b of solid.slice(i + 1)) {
      expect(meet(a, b), `${a.id} meets ${b.id}`).toBe(false)
    }
    const lane = placed.find((n) => n.id === a.lane)
    if (!lane) return
    const inside =
      a.x >= lane.x && a.y >= lane.y && a.x + a.w <= lane.x + lane.w && a.y + a.h <= lane.y + lane.h
    expect(inside, `${a.id} is out of ${lane.id}`).toBe(true)
  })
}

/** No edge runs through a node that is not one of its ends. */
function expectClearEdges(source: DiagramPage): void {
  const placed = placeNodes(source)
  for (const edge of drawPage(placed).edges) {
    if (edge.curved) continue
    edge.points.forEach((b, i) => {
      if (i === 0) return
      const a = edge.points[i - 1]!
      const line = {
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        w: Math.abs(a.x - b.x),
        h: Math.abs(a.y - b.y),
      }
      for (const other of placed.nodes) {
        if (other.shape === 'lane' || other.id === edge.edge.from || other.id === edge.edge.to) {
          continue
        }
        expect(meet(line, other), `${edge.key} runs through ${other.id}`).toBe(false)
      }
    })
  }
}

const lanes = (direction: Direction): DiagramPage =>
  page(
    [
      node('sales', { shape: 'lane' }),
      node('stock', { shape: 'lane' }),
      node('idle', { shape: 'lane' }),
      node('order', { lane: 'sales', shape: 'start-end' }),
      node('check', { lane: 'stock', shape: 'decision' }),
      node('ship', { lane: 'stock' }),
      node('sorry', { lane: 'sales' }),
      node('books', { lane: 'stock', shape: 'data' }),
      node('loose', { lane: 'sales' }),
      node('outside'),
    ],
    ['order>check', 'check>ship', 'check>sorry', 'ship>books', 'sorry>order'],
    { direction },
  )

describe('placeNodes', () => {
  it('reads the way the page does', () => {
    const at = (direction: Direction) => {
      const placed = placeNodes(
        page([node('a'), node('b'), node('c')], ['a>b', 'b>c'], { direction }),
      )
      return placed.nodes.map((n) => (['right', 'left'].includes(direction) ? n.x : n.y))
    }
    for (const direction of ['right', 'down'] as const) {
      const [a, b, c] = at(direction)
      expect(a! < b! && b! < c!).toBe(true)
    }
    for (const direction of ['left', 'up'] as const) {
      const [a, b, c] = at(direction)
      expect(a! > b! && b! > c!).toBe(true)
    }
  })

  it('lays out loops, loose nodes, doubled edges and lanes without overlap', () => {
    for (const direction of DIRECTIONS) {
      const loop = page(
        [...'abcdefgh'].map((id) => node(id)),
        ['a>b', 'b>c', 'c>a', 'a>a', 'd>e', 'd>e', 'e>d'],
        { direction },
      )
      expectClean(loop)
      expectClearEdges(loop)
      expectClean(lanes(direction))
      expectClearEdges(lanes(direction))
    }
  })

  it('stands beside one another the lanes, all of one length', () => {
    const placed = placeNodes(lanes('right')).nodes.filter((n) => n.shape === 'lane')
    expect(new Set(placed.map((lane) => `${lane.x} ${lane.w}`)).size).toBe(1)
    expect(placed.slice(1).map((lane) => lane.y)).toEqual(
      placed.slice(0, -1).map((lane) => lane.y + lane.h),
    )
  })

  it('lays out a full page', () => {
    const ids = Array.from({ length: 300 }, (_, i) => `n${i}`)
    const ends = Array.from({ length: 600 }, (_, i) => {
      const from = (i * 7919) % 300
      return `n${from}>n${Math.min(299, from + 1 + ((i * 31) % 9))}`
    })
    const full = page(
      ids.map((id) => node(id)),
      ends,
    )
    expectClean(full)
    expectClearEdges(full)
    const chain = page(
      ids.map((id) => node(id)),
      ids.slice(1).map((id, i) => `n${i}>${id}`),
    )
    expectClean(chain)
  })

  it('gives the same places every time', () => {
    expect(placeNodes(lanes('right'))).toEqual(placeNodes(lanes('right')))
  })
})

describe('placeDiagram over a base', () => {
  const base = placeDiagram({ pages: [lanes('right')] })
  const nodes = (change: (nodes: DiagramNode[]) => DiagramNode[], ends: string[] = []) => {
    const old = lanes('right')
    const bare = change(old.nodes)
    const next = { ...old, nodes: bare, edges: [...old.edges, ...page([], ends).edges] }
    return placeDiagram({ pages: [next] }, base).pages[0]!
  }
  const boxes = (list: readonly DiagramNode[]) =>
    new Map(
      list.filter((n) => n.shape !== 'lane').map(({ id, x, y, w, h }) => [id, { x, y, w, h }]),
    )

  it('moves nothing when a node is renamed, recolored or removed', () => {
    const before = boxes(base.pages[0]!.nodes)
    const after = nodes((list) =>
      list
        .filter((n) => n.id !== 'books' && n.id !== 'loose')
        .map((n) => (n.id === 'ship' ? { ...n, text: 'Send it', color: 'green' as const } : n)),
    )
    // The edges of what is gone are gone with it in a written diagram; here they are left out.
    for (const [id, box] of boxes(after.nodes)) expect(box).toEqual(before.get(id))
  })

  it('places only what is new, in its lane and clear of the rest', () => {
    const before = boxes(base.pages[0]!.nodes)
    const after = nodes(
      (list) => [
        ...list,
        node('pack', { lane: 'stock' }),
        node('call', { lane: 'idle' }),
        node('tax', { lane: 'legal' }),
        node('legal', { shape: 'lane' }),
        node('free'),
      ],
      ['check>pack', 'pack>ship', 'sorry>call', 'books>tax'],
    )
    const now = boxes(after.nodes)
    for (const [id, box] of before) expect(now.get(id)).toEqual(box)
    expectClean(after)
    for (const lane of base.pages[0]!.nodes.filter((n) => n.shape === 'lane')) {
      const same = after.nodes.find((n) => n.id === lane.id)!
      expect([same.x, same.y, same.h]).toEqual([lane.x, lane.y, lane.h])
    }
  })

  it('keeps a place even when a hundred nodes come in', () => {
    const before = boxes(base.pages[0]!.nodes)
    const extra = Array.from({ length: 100 }, (_, i) => node(`x${i}`, { lane: 'stock' }))
    const after = nodes(
      (list) => [...list, ...extra],
      extra.map((n) => `ship>${n.id}`),
    )
    for (const [id, box] of before) expect(boxes(after.nodes).get(id)).toEqual(box)
    expectClean(after)
  })

  it('takes a place that is given, and places anew what changes lanes', () => {
    const after = nodes((list) =>
      list.map((n) =>
        n.id === 'outside' ? { ...n, x: 5, y: 900 } : n.id === 'loose' ? { ...n, lane: 'idle' } : n,
      ),
    )
    expect(after.nodes.find((n) => n.id === 'outside')).toMatchObject({ x: 5, y: 900 })
    expectClean(after)
  })
})

describe('words', () => {
  it('keeps every character of wrapped words, and every line within its width', () => {
    for (const text of [
      '\u8bf7\u68c0\u67e5\u8fd9\u4e2a\u8ba2\u5355\u7684\u91d1\u989d\u662f\u5426\u6b63\u786e\uff0c\u7136\u540e\u7ee7\u7eed\u3002',
      '\u30ea\u30ea\u30fc\u30b9\u524d\u306e\u78ba\u8a8d',
      '\ub9b4\ub9ac\uc2a4 \uc804\uc5d0 \ud655\uc778\ud558\uc138\uc694',
      'Donaudampfschifffahrtselektrizitaetenhauptbetriebswerk',
      'one two three four five six seven eight nine',
    ]) {
      const lines = wrapText(text, 90)
      expect(lines.join('').replaceAll(' ', '')).toBe(text.replaceAll(' ', ''))
      // A closing mark may hang over the end rather than start a line.
      for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(90 + 14)
    }
  })

  it('sizes each shape so that its words fit', () => {
    const text = 'Check that the amount on the order is right, then send it on to the next team'
    for (const shape of ['step', 'decision', 'start-end', 'data', 'text', 'note'] as const) {
      const sized = { id: 'a', shape, text }
      const box = nodeSize(sized)
      expect(nodeLines({ ...sized, ...box }).cut, shape).toBe(false)
      expect(textRoom(shape, box.w, box.h).h).toBeGreaterThan(0)
    }
    expect(nodeLines({ shape: 'step', text, w: 80, h: 30 }).cut).toBe(true)
  })
})
