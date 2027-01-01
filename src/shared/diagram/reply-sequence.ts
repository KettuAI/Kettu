// Sequence diagrams in a reply: people and services side by side, no further apart than the words
// between them need, which break into shorter lines until the picture fits its column.

import type { Box } from './format'
import type { Point } from './ports'
import type { MermaidSequenceDb, MermaidSequenceMessage } from './reply-data'
import {
  around,
  corners,
  type Drawing,
  frame,
  linesOf,
  MAIN,
  MARGIN,
  pull,
  r1,
  type ReplyPicture,
  SUB,
  svgText,
  tip,
  wrapWords,
} from './reply-draw'
import { GROUP_HUE_ORDER, nearestReplyHue, resolveReplyHueName } from './reply-palette'

// Mermaid's message types.
const OPEN: Readonly<Record<number, string>> = {
  10: 'loop',
  12: 'alt',
  15: 'opt',
  19: 'par',
  22: 'rect',
  27: 'critical',
  30: 'break',
  32: 'par',
}
const NOTE = 2
const ACTIVE_START = 17
const ACTIVE_END = 18
const RECT = 22
const AUTONUMBER = 26
const ELSE = new Set([13, 20, 28])
const CLOSE = new Set([11, 14, 16, 21, 23, 29, 31])
const DOTTED = new Set([1, 4, 6, 25, 34])
const CROSS = new Set([3, 4])
const NO_TIP = new Set([5, 6])

const WORDS = SUB + 0.5
const ROW = 15
/** The longest line of a message, from the widest picture to the narrowest. */
const WIDTHS = [190, 150, 118, 92, 72]
const HEAD = 30
/** What the round number before a numbered message takes. */
const NUMBER = 18

interface Frame {
  kind: string
  y0: number
  x0: number
  x1: number
  title: string
  parts: { y: number; title: string }[]
}

/** The picture, or null without anyone in it. */
export function drawSequence(db: MermaidSequenceDb, d: Drawing): ReplyPicture | null {
  const actors = [...db.getActors()].map((entry) => (Array.isArray(entry) ? entry[1] : entry))
  if (actors.length === 0) return null
  let picture: ReplyPicture | null = null
  for (const max of WIDTHS) {
    picture = draw(db, actors, d, max)
    if (picture.width <= d.room) break
  }
  return picture
}

function draw(
  db: MermaidSequenceDb,
  actors: readonly { name: string; description?: string }[],
  d: Drawing,
  max: number,
): ReplyPicture {
  const { base, hues } = d.theme
  const width = (t: string): number => d.measure(t, WORDS, 400)
  const widest = (rows: readonly string[]): number => Math.max(0, ...rows.map(width))
  const messages = db.getMessages()
  const numbered = messages.some((m) => m.type === AUTONUMBER)
  const index = new Map(actors.map((a, i) => [a.name, i]))
  const names = actors.map((a) => linesOf(a.description).join(' ') || a.name)
  const wide = names.map((t) => Math.max(64, Math.ceil(d.measure(t, MAIN, 600) + 24)))
  const hueOf = (i: number) => hues[GROUP_HUE_ORDER[i % GROUP_HUE_ORDER.length]!]
  const rowsOf = (m: MermaidSequenceMessage): string[] =>
    linesOf(m.message).flatMap((t) => wrapWords(t, max, WORDS, 400, d.measure))
  const ends = (m: MermaidSequenceMessage): [number, number] | null => {
    const i = index.get(m.from ?? '')
    const j = index.get(m.to ?? '')
    return i === undefined || j === undefined ? null : [i, j]
  }

  const gaps = actors.slice(1).map((_, i) => (wide[i]! + wide[i + 1]!) / 2 + 16)
  for (const m of messages) {
    const pair = ends(m)
    if (!pair) continue
    const [i, j] = pair
    const own = widest(rowsOf(m)) + 26 + (numbered && m.type !== NOTE ? NUMBER : 0)
    if (i === j) {
      if (i < gaps.length) gaps[i] = Math.max(gaps[i]!, own + 34)
      continue
    }
    const lo = Math.min(i, j)
    const hi = Math.max(i, j)
    const have = gaps.slice(lo, hi).reduce((a, b) => a + b, 0)
    const missing = (m.type === NOTE ? own - 50 : own) - have
    if (missing > 0) for (let k = lo; k < hi; k++) gaps[k]! += missing / (hi - lo)
  }
  const X = [0]
  for (const gap of gaps) X.push(X.at(-1)! + gap)

  const teams = (db.getBoxes?.() ?? []).filter((box) => (box.actorKeys?.length ?? 0) > 0)
  const headY = teams.length > 0 ? 24 : 0
  const top = headY + HEAD
  const back: string[] = []
  const bars: string[] = []
  const body: string[] = []
  const boxes: Box[] = []
  const open: Frame[] = []
  const active = new Map<string, number[]>()
  let y = top + 8
  let count = 0

  const reach = (x0: number, x1: number): void => {
    for (const f of open) {
      f.x0 = Math.min(f.x0, x0)
      f.x1 = Math.max(f.x1, x1)
    }
  }
  const bar = (name: string, from: number): void => {
    const i = index.get(name)
    if (i === undefined) return
    const x = X[i]! + (active.get(name)?.length ?? 0) * 3
    const { fill, line } = hueOf(i)
    bars.push(
      `<rect x="${r1(x - 3.5)}" y="${r1(from - 1)}" width="7" height="${r1(Math.max(12, y - from + 3))}" rx="3.5" fill="${fill}" stroke="${line}"/>`,
    )
  }
  const close = (f: Frame): void => {
    y += 11
    const plain = f.kind === 'rect'
    const kind = plain ? 0 : d.measure(f.kind, 10.5, 600) + 12
    const x0 = (Number.isFinite(f.x0) ? f.x0 : X[0]!) - 16
    const titles = [
      f.title ? kind + d.measure(f.title, SUB, 400) : kind,
      ...f.parts.map((p) => d.measure(p.title, SUB, 400)),
    ]
    // A line that would run through the kind has it start on its right, clear of a bar on it.
    const line = X.find((x) => x > x0 && x < x0 + kind + 6)
    const start = line === undefined ? x0 + 12 : line + 10
    const x1 = Math.max(
      (Number.isFinite(f.x1) ? f.x1 : X.at(-1)!) + 16,
      start + Math.max(...titles) + 12,
    )
    const halo = open.length % 2 ? hues.gray.fill : hues.gray.wash
    const out = [
      `<rect x="${r1(x0)}" y="${r1(f.y0)}" width="${r1(x1 - x0)}" height="${r1(y - f.y0)}" rx="10" fill="${halo}"/>`,
    ]
    const say = (t: string, x: number, at: number): string =>
      svgText(t, x, at, { size: SUB, fill: base.text2, anchor: 'start', halo })
    if (!plain) {
      body.push(
        svgText(f.kind, start, f.y0 + 16.5, {
          size: 10.5,
          weight: 600,
          fill: hues.gray.ink,
          anchor: 'start',
          halo,
        }),
        say(f.title, start - 4 + kind, f.y0 + 16.5),
      )
    }
    for (const p of f.parts) {
      out.push(
        `<path d="M${r1(x0 + 10)} ${r1(p.y)}H${r1(x1 - 10)}" stroke="${base.rule}" stroke-dasharray="3.5 3.5"/>`,
      )
      body.push(say(p.title, start, p.y + 15.5))
    }
    back.unshift(out.join(''))
    boxes.push({ x: x0, y: f.y0, w: x1 - x0, h: y - f.y0 })
    reach(x0, x1)
    y += 5
  }
  const number = (x: number, at: number): string => {
    const { fill, ink } = hues.gray
    return (
      `<circle cx="${r1(x)}" cy="${r1(at)}" r="7" fill="${fill}"/>` +
      svgText(String(count), x, at + 3.4, { size: 9.5, weight: 600, fill: ink })
    )
  }

  for (const m of messages) {
    const kind = OPEN[m.type]
    if (kind) {
      y += 8
      const title = m.type === RECT ? '' : linesOf(m.message).join(' ')
      open.push({ kind, y0: y, x0: Infinity, x1: -Infinity, title, parts: [] })
      y += m.type === RECT ? 4 : 24
      continue
    }
    if (ELSE.has(m.type)) {
      y += 10
      open.at(-1)?.parts.push({ y, title: linesOf(m.message).join(' ') })
      y += 20
      continue
    }
    if (CLOSE.has(m.type)) {
      const f = open.pop()
      if (f) close(f)
      continue
    }
    if (m.type === ACTIVE_START && m.from !== undefined) {
      active.set(m.from, [...(active.get(m.from) ?? []), y])
      continue
    }
    if (m.type === ACTIVE_END && m.from !== undefined) {
      const from = active.get(m.from)?.pop()
      if (from !== undefined) bar(m.from, from)
      continue
    }
    const pair = ends(m)
    if (!pair || m.type === AUTONUMBER) continue
    const [i, j] = pair
    const rows = rowsOf(m)
    const a = X[i]!
    const b = X[j]!
    if (m.type === NOTE) {
      y += 11
      const h = Math.max(1, rows.length) * 16 + 10
      const w = Math.max(widest(rows) + 22, i === j ? 0 : Math.abs(b - a) + 40)
      const x = m.placement === 0 ? a - w - 8 : m.placement === 1 ? a + 8 : (a + b) / 2 - w / 2
      body.push(
        `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${h}" rx="7" fill="${hues.amber.fill}"/>`,
        ...rows.map((t, k) =>
          svgText(t, x + w / 2, y + 16.5 + k * 16, { size: WORDS, fill: hues.amber.ink }),
        ),
      )
      boxes.push({ x, y, w, h })
      reach(x, x + w)
      y += h + 3
      continue
    }
    count++
    const sign = CROSS.has(m.type) ? 'arrow_cross' : NO_TIP.has(m.type) ? 'none' : 'arrow_point'
    const stroke =
      `fill="none" stroke="${base.edge}" stroke-width="1.25"` +
      (DOTTED.has(m.type) ? ' stroke-dasharray="3.5 3.5"' : '')
    if (i === j) {
      y += 14 + (Math.max(1, rows.length) - 1) * 7.5
      const points: Point[] = [
        { x: a, y },
        { x: a + 22, y },
        { x: a + 22, y: y + 18 },
        { x: a + 1, y: y + 18 },
      ]
      const end = tip(sign, points[3]!, points[2]!, base.edge, base.bg)
      points[3] = pull(points[3]!, points[2]!, end.back)
      const x = a + 29 + (numbered ? NUMBER : 0)
      body.push(
        `<path d="${corners(points, 7)}" ${stroke}/>`,
        end.svg,
        ...(numbered ? [number(a + 36, y + 9)] : []),
        ...rows.map((t, k) =>
          svgText(t, x, y + 13 + k * ROW - (rows.length - 1) * 7.5, {
            size: WORDS,
            fill: base.text,
            anchor: 'start',
          }),
        ),
      )
      const w = x - a + widest(rows)
      boxes.push({ x: a, y, w: w + 3, h: 20 })
      reach(a, a + w)
      y += 24 + (Math.max(1, rows.length) - 1) * 7.5
      continue
    }
    y += 12 + Math.max(1, rows.length) * ROW
    const way = Math.sign(b - a)
    const busy = (name: string | undefined): boolean => (active.get(name ?? '')?.length ?? 0) > 0
    const start = { x: a + (busy(m.from) ? 4 * way : 0), y }
    const stop = { x: b - way * (busy(m.to) || m.activate ? 5 : 1), y }
    const end = tip(sign, stop, start, base.edge, base.bg)
    const mid = (a + b) / 2 + (numbered ? NUMBER / 2 : 0)
    // Words over someone else's line hide it behind them.
    const under = open.length > 0 ? (open.length % 2 ? hues.gray.wash : hues.gray.fill) : base.bg
    const halo = Math.abs(i - j) > 1 ? under : undefined
    body.push(
      `<path d="M${r1(start.x)} ${r1(y)}H${r1(pull(stop, start, end.back).x)}" ${stroke}/>`,
      end.svg,
      ...rows.map((t, k) =>
        svgText(t, mid, y - 6 - (rows.length - 1 - k) * ROW, {
          size: WORDS,
          fill: base.text,
          halo,
        }),
      ),
    )
    if (numbered) {
      const at = y - 10 - Math.max(0, rows.length - 1) * ROW
      body.push(number(mid - width(rows[0] ?? '') / 2 - 11, at))
    }
    reach(Math.min(a, b), Math.max(a, b))
    y += 2
  }
  // What the author left open ends with the picture.
  for (let f = open.pop(); f; f = open.pop()) close(f)
  for (const [name, stack] of active) {
    for (let from = stack.pop(); from !== undefined; from = stack.pop()) bar(name, from)
  }

  const bottom = y + 14
  const teamBoxes = teams.map((team, n) => {
    const own = (team.actorKeys ?? []).flatMap((key) => index.get(key) ?? [])
    if (own.length === 0) return ''
    const title = linesOf(team.name).join(' ')
    const x0 = Math.min(...own.map((i) => X[i]! - wide[i]! / 2)) - 7
    const x1 = Math.max(...own.map((i) => X[i]! + wide[i]! / 2)) + 7
    const color = team.fill && d.resolveColor(team.fill)
    const hue =
      (team.fill ? resolveReplyHueName(team.fill) : undefined) ??
      (color ? nearestReplyHue(color) : undefined) ??
      GROUP_HUE_ORDER[n % GROUP_HUE_ORDER.length]!
    boxes.push({ x: x0, y: 0, w: x1 - x0, h: bottom + 5 })
    const o = { size: SUB, weight: 600, fill: hues[hue].ink }
    return (
      `<rect x="${r1(x0)}" y="0" width="${r1(x1 - x0)}" height="${r1(bottom + 5)}" rx="12" fill="${hues[hue].wash}"/>` +
      (title ? svgText(title, (x0 + x1) / 2, 16, o) : '')
    )
  })
  const rails = X.map(
    (x) => `<path d="M${r1(x)} ${top}V${r1(bottom)}" stroke="${base.rule}" stroke-width="1.25"/>`,
  )
  const heads = X.map((x, i) => {
    const { fill, line, ink } = hueOf(i)
    const box = { x: x - wide[i]! / 2, y: headY, w: wide[i]!, h: bottom - headY }
    boxes.push(box)
    return (
      `<rect x="${r1(box.x)}" y="${headY}" width="${r1(box.w)}" height="${HEAD}" rx="8" fill="${fill}" stroke="${line}"/>` +
      svgText(names[i]!, x, headY + 19.5, { weight: 600, fill: ink })
    )
  })
  const all = around(boxes)
  return frame(
    [...teamBoxes, ...back, ...rails, ...bars, ...body, ...heads],
    { ...all, w: Math.max(all.w, MARGIN) },
    d.fontFamily,
  )
}
