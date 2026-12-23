// Where a page's nodes stand. A page that has no places yet is laid out whole, in ranks along the
// way it reads; on one that has, the nodes with a place keep it to the pixel and only the others
// are fitted in beside them. All of it is worked out in "along" (the way the page reads) and
// "across", and turned to x and y at the end, so the four directions share one layout.

import type { Box, DiagramNode, DiagramPage, Direction, PlacedNode, PlacedPage } from './format'
import { isPlaced } from './format'
import { LANE_TITLE, nodeSize, textWidth } from './measure'

const RANK_GAP = 56
const NODE_GAP = 28
const LANE_PADDING = 24
/** Between loose nodes, and the parts of a page that no edge joins. */
const PART_GAP = 48
const LOOSE_IN_ROW = 6
/** The clear space a new node takes around itself among placed ones. */
const CLEAR = 20

/** A box as the layout sees it: `a` along and `c` across, with its sizes in both. */
interface Flat {
  a: number
  c: number
  la: number
  lc: number
}

function sideways(direction: Direction): boolean {
  return direction === 'right' || direction === 'left'
}

function flatten(box: Box, direction: Direction): Flat {
  switch (direction) {
    case 'right':
      return { a: box.x, c: box.y, la: box.w, lc: box.h }
    case 'left':
      return { a: -box.x - box.w, c: box.y, la: box.w, lc: box.h }
    case 'down':
      return { a: box.y, c: box.x, la: box.h, lc: box.w }
    case 'up':
      return { a: -box.y - box.h, c: box.x, la: box.h, lc: box.w }
  }
}

function unflatten(flat: Flat, direction: Direction): Box {
  const a = Math.round(flat.a)
  const c = Math.round(flat.c)
  // Adding zero turns the -0 of a mirrored page into 0.
  switch (direction) {
    case 'right':
      return { x: a, y: c, w: flat.la, h: flat.lc }
    case 'left':
      return { x: -a - flat.la + 0, y: c, w: flat.la, h: flat.lc }
    case 'down':
      return { x: c, y: a, w: flat.lc, h: flat.la }
    case 'up':
      return { x: c, y: -a - flat.la + 0, w: flat.lc, h: flat.la }
  }
}

/** The page's edges between two different nodes that are both laid out, in ids. */
type Links = readonly { from: string; to: string }[]

/** Which edges close a loop, which ranking turns around; found without recursion. */
function forward(ids: readonly string[], links: Links): { from: string; to: string }[] {
  const out = new Map<string, { to: string; at: number }[]>(ids.map((id) => [id, []]))
  links.forEach((link, at) => out.get(link.from)!.push({ to: link.to, at }))
  const state = new Map<string, 1 | 2>()
  const back = new Set<number>()
  for (const root of ids) {
    if (state.has(root)) continue
    state.set(root, 1)
    const stack = [{ id: root, next: 0 }]
    while (stack.length > 0) {
      const top = stack.at(-1)!
      const link = out.get(top.id)![top.next++]
      if (!link) {
        state.set(top.id, 2)
        stack.pop()
      } else if (state.get(link.to) === 1) back.add(link.at)
      else if (!state.has(link.to)) {
        state.set(link.to, 1)
        stack.push({ id: link.to, next: 0 })
      }
    }
  }
  return links.map((link, at) => (back.has(at) ? { from: link.to, to: link.from } : link))
}

/** Each node's rank: one past the furthest of those before it. */
function ranks(ids: readonly string[], links: Links): Map<string, number> {
  const rank = new Map(ids.map((id) => [id, 0]))
  const waiting = new Map(ids.map((id) => [id, 0]))
  const out = new Map<string, string[]>(ids.map((id) => [id, []]))
  for (const { from, to } of links) {
    waiting.set(to, waiting.get(to)! + 1)
    out.get(from)!.push(to)
  }
  const ready = ids.filter((id) => waiting.get(id) === 0)
  for (let i = 0; i < ready.length; i++) {
    const id = ready[i]!
    for (const to of out.get(id)!) {
      rank.set(to, Math.max(rank.get(to)!, rank.get(id)! + 1))
      const left = waiting.get(to)! - 1
      waiting.set(to, left)
      if (left === 0) ready.push(to)
    }
  }
  // A node that only leads on stands right before what it leads to, not at the far start.
  for (const id of ready.toReversed()) {
    const next = out.get(id)!
    const hasBefore = links.some((link) => link.to === id)
    if (!hasBefore && next.length > 0) {
      rank.set(id, Math.min(...next.map((to) => rank.get(to)!)) - 1)
    }
  }
  return rank
}

function average(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/**
 * The places nearest to `wanted` that keep the order and leave `gap` between neighbours: each run
 * that would overlap moves as one to where it is off by the least.
 */
function settleRow(wanted: readonly number[], sizes: readonly number[], gap: number): number[] {
  const offsets: number[] = []
  let at = 0
  for (const size of sizes) {
    offsets.push(at)
    at += size + gap
  }
  const runs: { sum: number; count: number }[] = []
  wanted.forEach((want, i) => {
    let run = { sum: want - offsets[i]!, count: 1 }
    while (runs.length > 0) {
      const last = runs.at(-1)!
      if (last.sum / last.count <= run.sum / run.count) break
      run = { sum: last.sum + run.sum, count: last.count + run.count }
      runs.pop()
    }
    runs.push(run)
  })
  return runs
    .flatMap((run) => Array.from({ length: run.count }, () => run.sum / run.count))
    .map((base, i) => base + offsets[i]!)
}

interface Item {
  id: string
  la: number
  lc: number
  rank: number
}

/** The room between two ranks: enough for the longest words on an edge that crosses it. */
function rankGaps(page: DiagramPage, rank: ReadonlyMap<string, number>): (rank: number) => number {
  const gaps = new Map<number, number>()
  const flat = sideways(page.direction ?? 'right')
  for (const edge of page.edges) {
    const a = rank.get(edge.from)
    const b = rank.get(edge.to)
    if (!edge.text || a === undefined || b === undefined || Math.abs(a - b) !== 1) continue
    const room = flat ? Math.min(180, textWidth(edge.text, 12)) + 44 : 64
    gaps.set(Math.min(a, b), Math.max(gaps.get(Math.min(a, b)) ?? RANK_GAP, room))
  }
  return (r) => gaps.get(r) ?? RANK_GAP
}

/** Puts the nodes of each rank in the order that crosses the fewest edges it finds. */
function order(rows: string[][], links: Links): void {
  const near = new Map<string, string[]>()
  for (const { from, to } of links) {
    near.set(from, [...(near.get(from) ?? []), to])
    near.set(to, [...(near.get(to) ?? []), from])
  }
  for (let pass = 0; pass < 8; pass++) {
    const down = pass % 2 === 0
    for (let i = 1; i < rows.length; i++) {
      const at = down ? i : rows.length - 1 - i
      const other = new Map(rows[down ? at - 1 : at + 1]!.map((id, n) => [id, n]))
      const weight = new Map(
        rows[at]!.map((id, n) => {
          const seen = (near.get(id) ?? []).flatMap((to) => other.get(to) ?? [])
          return [id, seen.length > 0 ? average(seen) : n]
        }),
      )
      rows[at]!.sort((a, b) => weight.get(a)! - weight.get(b)!)
    }
  }
}

/** Lays out one joined part of a page without lanes, from 0,0. */
function layPart(items: readonly Item[], links: Links, gap: (rank: number) => number) {
  const size = new Map(items.map((item) => [item.id, item]))
  const first = Math.min(...items.map((item) => item.rank))
  const last = Math.max(...items.map((item) => item.rank))
  const rows: string[][] = Array.from({ length: last - first + 1 }, () => [])
  for (const item of items) rows[item.rank - first]!.push(item.id)
  // A long edge holds a thin place in every rank it passes, so nodes leave it a way through.
  const chain: { from: string; to: string }[] = []
  let thin = 0
  for (const link of links) {
    const from = size.get(link.from)!.rank
    const to = size.get(link.to)!.rank
    let before = link.from
    for (let rank = from + 1; rank < to && thin < 2000; rank++) {
      // A space is in no node's id.
      const id = `via ${thin++}`
      size.set(id, { id, la: 0, lc: 4, rank })
      rows[rank - first]!.push(id)
      chain.push({ from: before, to: id })
      before = id
    }
    chain.push({ from: before, to: link.to })
  }
  order(rows, chain)

  const near = new Map<string, string[]>()
  for (const { from, to } of chain) {
    near.set(from, [...(near.get(from) ?? []), to])
    near.set(to, [...(near.get(to) ?? []), from])
  }
  const middle = new Map<string, number>()
  for (const row of rows) {
    const total = row.reduce((sum, id) => sum + size.get(id)!.lc + NODE_GAP, -NODE_GAP)
    let at = -total / 2
    for (const id of row) {
      middle.set(id, at + size.get(id)!.lc / 2)
      at += size.get(id)!.lc + NODE_GAP
    }
  }
  const rankOf = (id: string): number => size.get(id)!.rank
  for (let pass = 0; pass < 12; pass++) {
    const down = pass % 2 === 0
    for (const row of down ? rows : rows.toReversed()) {
      const wanted = row.map((id) => {
        const all = near.get(id) ?? []
        const side = all.filter((to) => rankOf(to) < rankOf(id) === down)
        const seen = pass >= 10 || side.length === 0 ? all : side
        const mid = seen.length > 0 ? average(seen.map((to) => middle.get(to)!)) : middle.get(id)!
        return mid - size.get(id)!.lc / 2
      })
      const placed = settleRow(
        wanted,
        row.map((id) => size.get(id)!.lc),
        NODE_GAP,
      )
      row.forEach((id, i) => middle.set(id, placed[i]! + size.get(id)!.lc / 2))
    }
  }

  const flats = new Map<string, Flat>()
  let a = 0
  rows.forEach((row, i) => {
    const deep = Math.max(...row.map((id) => size.get(id)!.la))
    for (const id of row) {
      const item = size.get(id)!
      if (id.startsWith('via ')) continue
      flats.set(id, {
        a: a + (deep - item.la) / 2,
        c: middle.get(id)! - item.lc / 2,
        la: item.la,
        lc: item.lc,
      })
    }
    a += deep + gap(i + first)
  })
  return flats
}

function extent(flats: Iterable<Flat>): { a0: number; a1: number; c0: number; c1: number } {
  const out = { a0: Infinity, a1: -Infinity, c0: Infinity, c1: -Infinity }
  for (const flat of flats) {
    out.a0 = Math.min(out.a0, flat.a)
    out.a1 = Math.max(out.a1, flat.a + flat.la)
    out.c0 = Math.min(out.c0, flat.c)
    out.c1 = Math.max(out.c1, flat.c + flat.lc)
  }
  return out
}

/** The parts of a page that edges join, each in the page's order. */
function joined(ids: readonly string[], links: Links): string[][] {
  const head = new Map(ids.map((id) => [id, id]))
  const find = (id: string): string => {
    let at = id
    while (head.get(at) !== at) {
      head.set(at, head.get(head.get(at)!)!)
      at = head.get(at)!
    }
    return at
  }
  for (const { from, to } of links) head.set(find(from), find(to))
  const parts = new Map<string, string[]>()
  for (const id of ids) {
    const at = find(id)
    parts.set(at, [...(parts.get(at) ?? []), id])
  }
  return [...parts.values()]
}

function flatSize(node: DiagramNode, direction: Direction): { la: number; lc: number } {
  const { w, h } = nodeSize(node)
  return sideways(direction) ? { la: w, lc: h } : { la: h, lc: w }
}

function linksOf(page: DiagramPage): { from: string; to: string }[] {
  const nodes = new Set(page.nodes.filter((n) => n.shape !== 'lane').map((n) => n.id))
  return page.edges.filter((e) => e.from !== e.to && nodes.has(e.from) && nodes.has(e.to))
}

function layWhole(page: DiagramPage, direction: Direction): Map<string, Flat> {
  const nodes = page.nodes.filter((node) => node.shape !== 'lane')
  const ids = nodes.map((node) => node.id)
  const links = forward(ids, linksOf(page))
  const rank = ranks(ids, links)
  const lanes = page.nodes.filter((node) => node.shape === 'lane')
  if (lanes.length > 0) return layLanes(page, lanes, nodes, links, rank, direction)

  const gap = rankGaps(page, rank)
  const flats = new Map<string, Flat>()
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const parts = joined(ids, links)
  let c = 0
  for (const part of parts.filter((p) => p.length > 1)) {
    const inside = new Set(part)
    const laid = layPart(
      part.map((id) => ({
        id,
        rank: rank.get(id)!,
        ...flatSize(byId.get(id)!, direction),
      })),
      links.filter((link) => inside.has(link.from)),
      gap,
    )
    const { c0, c1 } = extent(laid.values())
    for (const [id, flat] of laid) flats.set(id, { ...flat, c: flat.c - c0 + c })
    c += c1 - c0 + PART_GAP
  }
  const loose = parts.filter((p) => p.length === 1).map((p) => p[0]!)
  const inRow = Math.max(LOOSE_IN_ROW, Math.ceil(Math.sqrt(loose.length)))
  for (let i = 0; i < loose.length; i += inRow) {
    let a = 0
    let deep = 0
    for (const id of loose.slice(i, i + inRow)) {
      const size = flatSize(byId.get(id)!, direction)
      flats.set(id, { a, c, ...size })
      a += size.la + NODE_GAP
      deep = Math.max(deep, size.lc)
    }
    c += deep + NODE_GAP
  }
  return flats
}

/** Lanes run the way the page reads, one beside the other, and share the ranks of their nodes. */
function layLanes(
  page: DiagramPage,
  lanes: readonly DiagramNode[],
  nodes: readonly DiagramNode[],
  links: Links,
  rank: Map<string, number>,
  direction: Direction,
): Map<string, Flat> {
  const linked = new Set(links.flatMap((link) => [link.from, link.to]))
  // Nodes that no edge ranks follow one another in their lane.
  const loose = new Map<string, number>()
  for (const node of nodes) {
    if (linked.has(node.id)) continue
    const lane = node.lane ?? ''
    const own = nodes.filter((n) => linked.has(n.id) && (n.lane ?? '') === lane)
    const next = loose.get(lane) ?? Math.max(-1, ...own.map((n) => rank.get(n.id)!)) + 1
    rank.set(node.id, next)
    loose.set(lane, next + 1)
  }
  const least = Math.min(0, ...rank.values())
  const deepest = Math.max(0, ...rank.values()) - least
  const gap = rankGaps(page, rank)
  const sizes = new Map(nodes.map((node) => [node.id, flatSize(node, direction)]))
  const starts: number[] = []
  let a = LANE_TITLE + LANE_PADDING
  for (let r = 0; r <= deepest; r++) {
    starts.push(a)
    const here = nodes.filter((node) => rank.get(node.id)! - least === r)
    if (here.length === 0) continue
    a += Math.max(...here.map((node) => sizes.get(node.id)!.la)) + gap(r + least)
  }
  const long = Math.max(a - RANK_GAP + LANE_PADDING, ...lanes.map((l) => flatSize(l, direction).la))
  const flats = new Map<string, Flat>()
  const seat = new Map<string, number>()
  let c = 0
  for (const lane of [...lanes, null]) {
    const own = nodes.filter((node) => (node.lane ?? null) === (lane?.id ?? null))
    if (lane === null && own.length === 0) break
    if (lane === null) c += PART_GAP
    const rows: string[][] = Array.from({ length: deepest + 1 }, () => [])
    for (const node of own) rows[rank.get(node.id)! - least]!.push(node.id)
    const inside = new Set(own.map((node) => node.id))
    order(
      rows,
      links.filter((link) => inside.has(link.from) && inside.has(link.to)),
    )
    // Those that hang on a lane above come first, and on one below last.
    for (const row of rows) {
      const pull = (id: string): number =>
        links.some((l) => (l.to === id && seat.has(l.from)) || (l.from === id && seat.has(l.to)))
          ? 0
          : 1
      row.sort((x, y) => pull(x) - pull(y))
    }
    const deep = (row: readonly string[]): number =>
      row.reduce((sum, id) => sum + sizes.get(id)!.lc + NODE_GAP, -NODE_GAP)
    const least_ = lane ? flatSize({ ...lane, w: undefined, h: undefined }, direction) : null
    const wide = Math.max(
      lane ? (sideways(direction) ? 100 : Math.min(least_!.lc, 196)) : 0,
      ...rows.map((row) => deep(row) + (lane ? 2 * LANE_PADDING : 0)),
    )
    rows.forEach((row, r) => {
      const column = Math.max(0, ...[...sizes].flatMap(([id, s]) => (inRank(id, r) ? [s.la] : [])))
      let at = c + (wide - deep(row)) / 2
      for (const id of row) {
        const size = sizes.get(id)!
        flats.set(id, { a: starts[r]! + (column - size.la) / 2, c: at, ...size })
        seat.set(id, at)
        at += size.lc + NODE_GAP
      }
    })
    if (lane) flats.set(lane.id, { a: 0, c, la: long, lc: wide })
    c += wide
  }
  return flats

  function inRank(id: string, r: number): boolean {
    return rank.get(id)! - least === r
  }
}

function overlaps(x: Flat, y: Flat, clear: number): boolean {
  return (
    x.a < y.a + y.la + clear &&
    y.a < x.a + x.la + clear &&
    x.c < y.c + y.lc + clear &&
    y.c < x.c + x.lc + clear
  )
}

/** Steps away from a wanted place, the nearest first. */
const STEPS: readonly { a: number; c: number }[] = Array.from({ length: 41 * 41 }, (_, i) => ({
  a: ((i % 41) - 20) * 20,
  c: (Math.floor(i / 41) - 20) * 20,
})).sort((x, y) => Math.hypot(x.a, x.c) - Math.hypot(y.a, y.c) || y.a - x.a || y.c - x.c)

/**
 * Fits the nodes without a place in among those that have one: after what leads to them, before
 * what they lead to, in their lane, and where nothing stands yet.
 */
function fitIn(page: DiagramPage, direction: Direction): Map<string, Flat> {
  const placed = new Map<string, Flat>()
  const solid: Flat[] = []
  for (const node of page.nodes) {
    if (!isPlaced(node)) continue
    const flat = flatten(node, direction)
    placed.set(node.id, flat)
    if (node.shape !== 'lane') solid.push(flat)
  }
  const added = new Map<string, Flat>()
  const lanes = page.nodes.filter((node) => node.shape === 'lane')
  for (const lane of lanes) {
    if (placed.has(lane.id)) continue
    const all = extent([...placed.values()])
    const peer = lanes.map((other) => placed.get(other.id)).find((flat) => flat !== undefined)
    // The room its nodes need side by side, should every one of them be new.
    const own = page.nodes.filter((node) => node.lane === lane.id)
    const sizes = own.map((node) => flatSize(node, direction))
    const lc = Math.max(
      sideways(direction) ? 100 : 196,
      ...sizes.map((size) => size.lc + 2 * LANE_PADDING),
    )
    const flat: Flat = {
      a: peer?.a ?? all.a0,
      c: all.c1 + (peer && all.c1 === peer.c + peer.lc ? 0 : peer ? 0 : PART_GAP),
      la: peer?.la ?? Math.max(480, all.a1 - all.a0),
      lc,
    }
    placed.set(lane.id, flat)
    added.set(lane.id, flat)
  }
  const nodes = page.nodes.filter((node) => node.shape !== 'lane')
  const ids = nodes.map((node) => node.id)
  const links = forward(ids, linksOf(page))
  const rank = ranks(ids, links)
  const laneFlats = lanes.map((lane) => placed.get(lane.id)!)
  const waiting = nodes
    .filter((node) => !placed.has(node.id))
    .toSorted((x, y) => rank.get(x.id)! - rank.get(y.id)!)
  for (const node of waiting) {
    const size = flatSize(node, direction)
    const lane = node.lane === undefined ? undefined : placed.get(node.lane)
    const before = links.flatMap((l) => (l.to === node.id ? (placed.get(l.from) ?? []) : []))
    const after = links.flatMap((l) => (l.from === node.id ? (placed.get(l.to) ?? []) : []))
    const mid = (flats: readonly Flat[]): number => average(flats.map((f) => f.c + f.lc / 2))
    const end = (flats: readonly Flat[]): number => Math.max(...flats.map((f) => f.a + f.la))
    const start = Math.min(...after.map((f) => f.a))
    const own = solid.filter((f) => lane && f.c >= lane.c && f.c + f.lc <= lane.c + lane.lc)
    let a: number
    if (before.length > 0 && after.length > 0 && start > end(before)) {
      a = (end(before) + start - size.la) / 2
    } else if (before.length > 0) a = end(before) + RANK_GAP
    else if (after.length > 0) a = start - RANK_GAP - size.la
    else if (lane) a = own.length > 0 ? end(own) + RANK_GAP : lane.a + LANE_TITLE + LANE_PADDING
    else a = extent(placed.values()).a0
    const around = [...before, ...after]
    let c =
      around.length > 0
        ? mid(around) - size.lc / 2
        : lane
          ? lane.c + (lane.lc - size.lc) / 2
          : extent(placed.values()).c1 + PART_GAP
    if (lane) {
      const slack = Math.max(0, (lane.lc - size.lc) / 2)
      const pad = Math.min(LANE_PADDING / 2, slack)
      c = Math.min(Math.max(c, lane.c + pad), lane.c + lane.lc - size.lc - pad)
      a = Math.max(a, lane.a + LANE_TITLE + LANE_PADDING / 2)
    }
    const free = (flat: Flat): boolean => {
      if (solid.some((other) => overlaps(flat, other, CLEAR))) return false
      if (!lane) return !laneFlats.some((other) => overlaps(flat, other, CLEAR))
      return (
        flat.c >= lane.c + Math.min(8, (lane.lc - size.lc) / 2) &&
        flat.c + size.lc <= lane.c + lane.lc - Math.min(8, (lane.lc - size.lc) / 2) &&
        flat.a >= lane.a + LANE_TITLE + 8
      )
    }
    let flat: Flat | undefined
    for (const step of STEPS) {
      const near = { ...size, a: a + step.a, c: c + step.c }
      if (free(near)) {
        flat = near
        break
      }
    }
    // Nothing near is free: past everything, where the lane or the page grows.
    flat ??= lane
      ? { ...size, a: Math.max(end([lane]), ...solid.map((f) => f.a + f.la)) + RANK_GAP, c }
      : { ...size, a, c: extent(placed.values()).c1 + PART_GAP }
    placed.set(node.id, flat)
    added.set(node.id, flat)
    solid.push(flat)
  }
  // Lanes grow at their far end for what was added to them, all alike, and never move.
  const reach = Math.max(
    -Infinity,
    ...waiting.flatMap((node) => {
      const flat =
        node.lane === undefined ? undefined : (added.get(node.lane) ?? placed.get(node.lane))
      const own = added.get(node.id)!
      return flat && own.a + own.la + LANE_PADDING > flat.a + flat.la
        ? [own.a + own.la + LANE_PADDING]
        : []
    }),
  )
  if (reach > -Infinity) {
    const ends = laneFlats.map((flat) => flat.a + flat.la)
    const even = Math.max(...ends)
    lanes.forEach((lane, i) => {
      const flat = laneFlats[i]!
      // One the user made shorter than the rest stays as it is, unless it is the one that grew.
      const holds = waiting.some(
        (node) =>
          node.lane === lane.id &&
          added.get(node.id)!.a + added.get(node.id)!.la + LANE_PADDING > flat.a + flat.la,
      )
      if (!holds && ends[i]! !== even) return
      added.set(lane.id, { ...flat, la: Math.max(flat.la, reach - flat.a) })
    })
  }
  return added
}

/** The page with every node placed: those that had a place keep it, and the rest get one. */
export function placeNodes(page: DiagramPage): PlacedPage {
  const direction = page.direction ?? 'right'
  // A place without a size is one an agent wrote: the size comes from the words.
  const sized = page.nodes.map((node) =>
    node.x === undefined || isPlaced(node) ? node : { ...node, ...nodeSize(node) },
  )
  const nodes = page.nodes.length === 0 ? [] : sized
  if (nodes.every(isPlaced)) return { ...page, nodes }
  const sizedPage = { ...page, nodes }
  const flats = nodes.some(isPlaced) ? fitIn(sizedPage, direction) : layWhole(sizedPage, direction)
  let boxes = new Map([...flats].map(([id, flat]) => [id, unflatten(flat, direction)]))
  if (!nodes.some(isPlaced)) {
    // A new page starts at 0,0 whichever way it reads.
    const x = Math.min(...[...boxes.values()].map((box) => box.x))
    const y = Math.min(...[...boxes.values()].map((box) => box.y))
    boxes = new Map(
      [...boxes].map(([id, box]) => [id, { ...box, x: box.x - x, y: box.y - y }] as const),
    )
  }
  return {
    ...page,
    nodes: nodes.map((node) => {
      const box = boxes.get(node.id)
      return (box ? { ...node, ...box } : node) as PlacedNode
    }),
  }
}
