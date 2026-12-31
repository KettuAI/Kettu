// Gantt charts, pies and mind maps in a reply, as wide as the text they stand in at most. Each
// returns null for what it does not draw, which leaves the diagram to Mermaid.

import type { MermaidDb, MermaidGanttTask, MermaidMindNode } from './reply-data'
import {
  type Drawing,
  frame,
  LINE,
  linesOf,
  MAIN,
  MARGIN,
  r1,
  type ReplyPicture,
  SUB,
  svgText,
  wrapWords,
} from './reply-draw'
import { type ReplyHue, resolveReplyHueName } from './reply-palette'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

type Unit = 'second' | 'minute' | 'hour' | 'day' | 'month'
interface Step {
  unit: Unit
  n: number
}
const LENGTH: Readonly<Record<Unit, number>> = {
  second: SECOND,
  minute: MINUTE,
  hour: HOUR,
  day: DAY,
  month: 30 * DAY,
}
const STEPS: readonly Step[] = [
  ...[1, 2, 5, 10, 15, 30].map((n): Step => ({ unit: 'second', n })),
  ...[1, 2, 5, 10, 15, 30].map((n): Step => ({ unit: 'minute', n })),
  ...[1, 2, 3, 6, 12].map((n): Step => ({ unit: 'hour', n })),
  ...[1, 2, 3, 7, 14].map((n): Step => ({ unit: 'day', n })),
  ...[1, 2, 3, 6, 12, 24, 60, 120].map((n): Step => ({ unit: 'month', n })),
]

const TASK_ROW = 25
const TASK_WORDS = 12
/** The widest a chart grows in a wide column. */
const CHART = 760

interface Task {
  name: string
  section: string
  from: number
  to: number
  kind: 'done' | 'active' | 'todo'
  crit: boolean
  milestone: boolean
}

/** The first tick at or after a time, on a round day or hour rather than counted from the start. */
function firstTick(at: number, { unit, n }: Step): Date {
  const d = new Date(at)
  if (unit === 'month') {
    const start = new Date(d.getFullYear(), d.getMonth() - (d.getMonth() % n), 1)
    while (start.getTime() < at) start.setMonth(start.getMonth() + n)
    return start
  }
  const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  if (unit === 'day') {
    if (midnight.getTime() < at) midnight.setDate(midnight.getDate() + 1)
    return midnight
  }
  const step = LENGTH[unit] * n
  return new Date(midnight.getTime() + Math.ceil((at - midnight.getTime()) / step) * step)
}

function ticksOf(from: number, to: number, step: Step): Date[] {
  const out: Date[] = []
  const at = firstTick(from, step)
  while (at.getTime() <= to && out.length < 400) {
    out.push(new Date(at))
    if (step.unit === 'month') at.setMonth(at.getMonth() + step.n)
    else if (step.unit === 'day') at.setDate(at.getDate() + step.n)
    else at.setTime(at.getTime() + step.n * LENGTH[step.unit])
  }
  return out
}

/** The author's own way to write dates, in the marks of d3; null when one of them is not known. */
function writer(format: string, locale: string): ((at: Date) => string) | null {
  const two = (n: number): string => String(n).padStart(2, '0')
  const named = (o: Intl.DateTimeFormatOptions) => (at: Date) =>
    new Intl.DateTimeFormat(locale, o).format(at)
  const marks: Readonly<Record<string, (at: Date) => string>> = {
    Y: (at) => String(at.getFullYear()),
    y: (at) => two(at.getFullYear() % 100),
    m: (at) => two(at.getMonth() + 1),
    d: (at) => two(at.getDate()),
    e: (at) => String(at.getDate()),
    H: (at) => two(at.getHours()),
    I: (at) => two(at.getHours() % 12 || 12),
    M: (at) => two(at.getMinutes()),
    S: (at) => two(at.getSeconds()),
    s: (at) => String(Math.floor(at.getTime() / SECOND)),
    Q: (at) => String(at.getTime()),
    b: named({ month: 'short' }),
    B: named({ month: 'long' }),
    a: named({ weekday: 'short' }),
    A: named({ weekday: 'long' }),
    '%': () => '%',
  }
  const known = [...format.matchAll(/%-?(.?)/g)].every(([, mark]) => Object.hasOwn(marks, mark!))
  if (!known) return null
  return (at) =>
    format.replace(/%(-?)(.)/g, (_, short: string, mark: string) => {
      const text = marks[mark]!(at)
      return short ? text.replace(/^0(?=\d)/, '') : text
    })
}

function tasksOf(list: readonly MermaidGanttTask[]): Task[] | null {
  const out: Task[] = []
  for (const t of list) {
    const from = t.startTime?.getTime() ?? NaN
    const to = t.endTime?.getTime() ?? NaN
    if (t.vert || !Number.isFinite(from) || !Number.isFinite(to)) return null
    out.push({
      name: linesOf(t.task).join(' '),
      section: linesOf(t.section).join(' '),
      from,
      to: Math.max(from, to),
      kind: t.done ? 'done' : t.active ? 'active' : 'todo',
      crit: t.crit ?? false,
      milestone: t.milestone ?? false,
    })
  }
  return out.length > 0 ? out : null
}

function lengthWords(ms: number, locale: string): string {
  const [unit, n]: [Unit, number] =
    ms >= DAY
      ? ['day', ms / DAY]
      : ms >= HOUR
        ? ['hour', ms / HOUR]
        : ms >= MINUTE
          ? ['minute', ms / MINUTE]
          : ['second', ms / SECOND]
  const o = { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 1 } as const
  // Chinese units follow their number without the space the interface puts there.
  return new Intl.NumberFormat(locale, o).format(n).replace(/(\d)(?=[\u4e00-\u9fff])/, '$1 ')
}

/** Dates across the column, never wider than it. */
export function drawGantt(db: MermaidDb, d: Drawing): ReplyPicture | null {
  const tasks = tasksOf(db.getTasks?.() ?? [])
  if (!tasks || db.getDisplayMode?.() === 'compact') return null
  const { base, hues } = d.theme
  const format = db.getAxisFormat?.() ?? ''
  const written = format ? writer(format, d.locale) : null
  if (format && !written) return null
  const from = Math.min(...tasks.map((t) => t.from))
  const to = Math.max(...tasks.map((t) => t.to), from + MINUTE)

  const width = Math.min(d.room - MARGIN * 2, CHART)
  const names = Math.max(...tasks.map((t) => d.measure(t.name, TASK_WORDS, 400)))
  const left = Math.min(width * 0.36, names + 18)
  // How long a task takes is plain only where every day counts and dates are dates: an axis in
  // seconds often stands for something else.
  const lengths = !/%-?[sSLQ]/.test(format) && (db.getExcludes?.() ?? []).length === 0
  const after = (t: Task): string =>
    lengths && !t.milestone ? lengthWords(t.to - t.from, d.locale) : ''
  const right = Math.max(18, ...tasks.map((t) => d.measure(after(t), 11, 400) + 10))
  const span = width - left - right
  const X = (at: number): number => left + ((at - from) / (to - from)) * span

  const dates = (step: Step): ((at: Date) => string) => {
    if (written) return written
    const o: Intl.DateTimeFormatOptions =
      step.unit === 'month'
        ? step.n >= 12
          ? { year: 'numeric' }
          : { year: '2-digit', month: 'short' }
        : step.unit === 'day'
          ? { month: 'numeric', day: 'numeric' }
          : {
              hour: '2-digit',
              minute: '2-digit',
              ...(step.unit === 'second' ? { second: '2-digit' as const } : {}),
              hourCycle: 'h23',
            }
    const f = new Intl.DateTimeFormat(d.locale, o)
    return (at) => f.format(at)
  }
  const fits = (step: Step): boolean => {
    const each = (LENGTH[step.unit] * step.n * span) / (to - from)
    return each >= Math.max(46, d.measure(dates(step)(new Date(to)), 11, 400) + 16)
  }
  const asked = /^(\d+)(second|minute|hour|day|week|month)$/.exec(db.getTickInterval?.() ?? '')
  const own: Step | undefined = asked
    ? asked[2] === 'week'
      ? { unit: 'day', n: Number(asked[1]) * 7 }
      : { unit: asked[2] as Unit, n: Number(asked[1]) }
    : undefined
  const step = (own && own.n > 0 && fits(own) ? own : STEPS.find(fits)) ?? STEPS.at(-1)!

  const body: string[] = []
  const title = linesOf(db.getDiagramTitle?.()).join(' ')
  const top = title ? 26 : 0
  if (title) body.push(svgText(title, 0, 13, { weight: 600, fill: base.text, anchor: 'start' }))
  let y = top + 26
  let section = ''
  for (const t of tasks) {
    if (t.section !== section) {
      section = t.section
      if (y > top + 26) y += 8
      const o = { size: SUB, weight: 600, fill: base.text2, anchor: 'start' as const }
      if (section) {
        body.push(svgText(section, 0, y + 15, o))
        y += 23
      }
    }
    const rows = wrapWords(t.name, left - 12, TASK_WORDS, 400, d.measure)
    const high = TASK_ROW + (rows.length - 1) * 15
    const mid = y + high / 2
    rows.forEach((row, i) =>
      body.push(
        svgText(row, 0, mid + 4 + (i - (rows.length - 1) / 2) * 15, {
          size: TASK_WORDS,
          fill: t.kind === 'done' ? base.text2 : base.text,
          anchor: 'start',
        }),
      ),
    )
    const hue = hues[t.crit ? 'red' : t.kind === 'done' ? 'gray' : 'blue']
    const paint = `fill="${t.kind === 'active' ? hue.line : hue.fill}" stroke="${hue.line}"`
    const x0 = X(t.from)
    const x1 = Math.max(x0 + 5, X(t.to))
    if (t.milestone) {
      const x = X((t.from + t.to) / 2)
      const { fill, line } = hues[t.crit ? 'red' : 'violet']
      body.push(
        `<path d="M${r1(x)} ${r1(mid - 7)}L${r1(x + 7)} ${r1(mid)}L${r1(x)} ${r1(mid + 7)}L${r1(x - 7)} ${r1(mid)}Z" fill="${t.kind === 'done' ? fill : line}" stroke="${line}" stroke-linejoin="round"/>`,
      )
    } else {
      body.push(
        `<rect x="${r1(x0 + 1)}" y="${r1(mid - 7)}" width="${r1(x1 - x0 - 2)}" height="14" rx="4.5" ${paint}/>`,
        svgText(after(t), x1 + 6, mid + 4, { size: 11, fill: base.text2, anchor: 'start' }),
      )
    }
    y += high
  }
  const say = dates(step)
  const lines = ticksOf(from, to, step).map((at) => {
    const x = r1(X(at.getTime()))
    return (
      `<path d="M${x} ${top + 22}V${r1(y + 2)}" stroke="${base.rule}"/>` +
      svgText(say(at), X(at.getTime()), top + 13, { size: 11, fill: base.text2 })
    )
  })
  const now = Date.now()
  if (db.getTodayMarker?.() !== 'off' && now > from && now < to) {
    lines.push(
      `<path d="M${r1(X(now))} ${top + 22}V${r1(y + 2)}" stroke="${hues.coral.line}" stroke-width="1.25"/>`,
    )
  }
  return frame([...lines, ...body], { x: 0, y: 0, w: width, h: y + 4 }, d.fontFamily)
}

const PIE_HUES: readonly ReplyHue[] = [
  'blue',
  'violet',
  'teal',
  'coral',
  'green',
  'amber',
  'red',
  'gray',
]

/** A ring and its parts, named beside it, or under it in a narrow column. */
export function drawPie(db: MermaidDb, d: Drawing): ReplyPicture | null {
  const sections = db.getSections?.()
  if (!(sections instanceof Map)) return null
  const parts = [...(sections as Map<string, number>)].filter(
    ([, n]) => Number.isFinite(n) && n > 0,
  )
  const sum = parts.reduce((a, [, n]) => a + n, 0)
  if (sum <= 0) return null
  const { base, hues } = d.theme
  const R = 62
  const r = 38
  const room = d.room - MARGIN * 2
  const ring = R * 2 + 4
  const numbers = parts.map(([, n]) =>
    db.getShowData?.()
      ? `${new Intl.NumberFormat(d.locale).format(n)}`
      : new Intl.NumberFormat(d.locale, {
          style: 'percent',
          maximumFractionDigits: n / sum < 0.01 ? 1 : 0,
        }).format(n / sum),
  )
  const numberW = Math.max(...numbers.map((t) => d.measure(t, MAIN, 500)))
  const beside = room - ring - 28 >= 18 + 90 + 20 + numberW
  const most = Math.min(240, (beside ? room - ring - 28 : room) - 18 - 20 - numberW)
  const names = parts.map(([name]) =>
    wrapWords(linesOf(name).join(' ') || name, most, MAIN, 400, d.measure),
  )
  const nameW = Math.max(...names.flat().map((t) => d.measure(t, MAIN, 400)))
  const listW = 18 + nameW + 20 + numberW
  const heights = names.map((rows) => 24 + (rows.length - 1) * LINE)
  const listH = heights.reduce((a, b) => a + b, 0)

  const title = linesOf(db.getDiagramTitle?.()).join(' ')
  const titles = title ? wrapWords(title, room, MAIN, 600, d.measure) : []
  const top = titles.length > 0 ? titles.length * LINE + 11 : 0
  const width = Math.max(
    beside ? ring + 28 + listW : Math.max(ring, listW),
    ...titles.map((t) => d.measure(t, MAIN, 600)),
  )
  const cx = beside ? R + 2 : width / 2
  const cy = top + (beside ? Math.max(ring, listH) / 2 : R + 2)
  const x0 = beside ? ring + 28 : (width - listW) / 2
  let y = beside ? cy - listH / 2 : top + ring + 14
  const out = titles.map((t, i) =>
    svgText(t, 0, 13 + i * LINE, { weight: 600, fill: base.text, anchor: 'start' }),
  )
  const at = (turn: number, q: number): string =>
    `${r1(cx + q * Math.sin(turn))} ${r1(cy - q * Math.cos(turn))}`
  let a = 0
  parts.forEach(([, n], i) => {
    const b = a + (n / sum) * Math.PI * 2
    const hue = hues[PIE_HUES[i % PIE_HUES.length]!]
    const fill = i < PIE_HUES.length ? hue.line : hue.fill
    const edge = `stroke="${base.bg}" stroke-width="2"`
    // An arc that ends where it starts draws nothing.
    if (parts.length === 1) {
      out.push(
        `<circle cx="${r1(cx)}" cy="${r1(cy)}" r="${(R + r) / 2}" fill="none" stroke="${fill}" stroke-width="${R - r}"/>`,
      )
    } else {
      const big = b - a > Math.PI ? 1 : 0
      out.push(
        `<path d="M${at(a, R)}A${R} ${R} 0 ${big} 1 ${at(b, R)}L${at(b, r)}A${r} ${r} 0 ${big} 0 ${at(a, r)}Z" fill="${fill}" ${edge}/>`,
      )
    }
    out.push(
      `<rect x="${r1(x0)}" y="${r1(y + 7)}" width="10" height="10" rx="3" fill="${fill}"/>`,
      ...names[i]!.map((t, k) =>
        svgText(t, x0 + 18, y + 16.3 + k * LINE, { fill: base.text, anchor: 'start' }),
      ),
      svgText(numbers[i]!, x0 + listW, y + 16.3, { weight: 500, fill: base.text, anchor: 'end' }),
    )
    y += heights[i]!
    a = b
  })
  const height = Math.max(cy + R + 2, y)
  return frame(out, { x: 0, y: 0, w: width, h: height }, d.fontFamily)
}

interface Twig {
  rows: string[]
  depth: number
  hue: ReplyHue
  children: Twig[]
  w: number
  h: number
  y: number
}

const BRANCHES: readonly ReplyHue[] = ['violet', 'teal', 'coral', 'green', 'amber', 'blue']
/** The longest line of the root, a branch and what hangs on one, from wide to narrow. */
const MIND_WIDTHS = [
  [120, 168, 200],
  [120, 150, 168],
  [104, 128, 132],
  [88, 104, 108],
] as const

/** From left to right: the root and its branches in boxes, the rest as plain words. */
export function drawMind(db: MermaidDb, d: Drawing): ReplyPicture | null {
  const root = db.getMindmap?.()
  if (!root) return null
  let picture: ReplyPicture | null = null
  for (const widths of MIND_WIDTHS) {
    picture = drawTree(root, d, widths)
    if (picture.width <= d.room) break
  }
  return picture
}

function drawTree(root: MermaidMindNode, d: Drawing, widths: readonly number[]): ReplyPicture {
  const { base, hues } = d.theme
  const columns: number[] = []
  const read = (n: MermaidMindNode, depth: number, hue: ReplyHue): Twig => {
    const size = depth > 1 ? 12 : MAIN
    const weight = depth > 1 ? 400 : 500
    const max = widths[Math.min(depth, 2)]!
    const own = `${n.class ?? ''}`.split(/\s+/).map(resolveReplyHueName).find(Boolean) ?? hue
    const rows = wrapWords(linesOf(n.descr).join(' ') || ' ', max, size, weight, d.measure)
    const w = Math.max(...rows.map((t) => d.measure(t, size, weight))) + (depth > 1 ? 8 : 26)
    columns[depth] = Math.max(columns[depth] ?? 0, w)
    return {
      rows,
      depth,
      hue: own,
      children: (n.children ?? []).map((c, i) =>
        read(c, depth + 1, depth === 0 ? BRANCHES[i % BRANCHES.length]! : own),
      ),
      w,
      h: rows.length * LINE + (depth > 1 ? 7 : 15),
      y: 0,
    }
  }
  const tree = read(root, 0, 'blue')
  const X = [0]
  for (const w of columns) X.push(X.at(-1)! + w + 34)
  const lines: string[] = []
  const out: string[] = []
  let y = 0
  let width = 0
  const put = (n: Twig): void => {
    n.children.forEach((c, i) => {
      if (i > 0 && n.depth === 0) y += 8
      put(c)
    })
    const first = n.children[0]
    if (first) n.y = (first.y + n.children.at(-1)!.y) / 2
    else {
      n.y = y + n.h / 2
      y += n.h + (n.depth > 1 ? 1 : 8)
    }
    const x = X[n.depth]!
    const { fill, line, ink } = hues[n.hue]
    if (n.depth < 2) {
      out.push(
        `<rect x="${r1(x)}" y="${r1(n.y - n.h / 2)}" width="${r1(n.w)}" height="${n.h}" rx="${n.depth ? 8 : r1(Math.min(n.h / 2, 18))}" fill="${fill}" stroke="${line}"/>`,
      )
    }
    n.rows.forEach((t, i) =>
      out.push(
        svgText(
          t,
          n.depth > 1 ? x + 4 : x + n.w / 2,
          n.y + 4.4 + (i - (n.rows.length - 1) / 2) * LINE,
          {
            size: n.depth > 1 ? 12 : MAIN,
            weight: n.depth > 1 ? 400 : 500,
            fill: n.depth > 1 ? base.text : ink,
            anchor: n.depth > 1 ? 'start' : 'middle',
          },
        ),
      ),
    )
    width = Math.max(width, x + n.w)
    for (const c of n.children) {
      const a = x + n.w
      const b = X[n.depth + 1]!
      const m = r1((a + b) / 2)
      const way =
        Math.abs(c.y - n.y) < 1
          ? `H${r1(b)}`
          : `C${m} ${r1(n.y)} ${m} ${r1(c.y)} ${r1(b)} ${r1(c.y)}`
      lines.push(
        `<path d="M${r1(a)} ${r1(n.y)}${way}" fill="none" stroke="${hues[c.hue].line}" stroke-width="1.25"/>`,
      )
    }
  }
  put(tree)
  const top = Math.min(0, tree.y - tree.h / 2)
  const bottom = Math.max(y, tree.y + tree.h / 2)
  return frame([...lines, ...out], { x: 0, y: top, w: width, h: bottom - top }, d.fontFamily)
}
