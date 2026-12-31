// What every reply picture is made of: its words and how they wrap, its lines and their ends, and
// the frame around it.

import type { Box } from './format'
import { textWidth } from './measure'
import type { Point } from './ports'
import type { ReplyDiagramTheme } from './reply-palette'

export type TextMeasureFn = (text: string, size: number, weight: number) => number
export type ColorResolveFn = (raw: string) => string | null

export interface ReplyPictureOptions {
  theme: ReplyDiagramTheme
  fontFamily: string
  /** The width of the text the picture stands in, in CSS pixels; it is laid out to fit there. */
  room?: number
  /** The language dates and durations are written in. */
  locale?: string
  measureText?: TextMeasureFn
  resolveColor?: ColorResolveFn
}

export interface ReplyPicture {
  svg: string
  width: number
  height: number
}

/** The options with what the caller left out filled in. */
export interface Drawing {
  theme: ReplyDiagramTheme
  fontFamily: string
  room: number
  locale: string
  measure: TextMeasureFn
  resolveColor: ColorResolveFn
}

/** Of a node's first line, and of every other line in a picture. */
export const MAIN = 12.5
export const SUB = 11.5
/** From one line of text to the next. */
export const LINE = 17
/** The clear edge around a picture, so that no stroke is cut off. */
export const MARGIN = 2

export function drawingOf(options: ReplyPictureOptions): Drawing {
  return {
    theme: options.theme,
    fontFamily: options.fontFamily,
    room: options.room && options.room > 0 ? options.room : Infinity,
    locale: options.locale || 'en',
    measure: options.measureText ?? roughWidth,
    resolveColor: options.resolveColor ?? ((raw) => raw),
  }
}

function roughWidth(text: string, size: number, weight: number): number {
  return textWidth(text, size) * (weight >= 600 ? 1.05 : weight >= 500 ? 1.02 : 1)
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  rarr: '\u2192',
  larr: '\u2190',
  harr: '\u2194',
  laquo: '\u00ab',
  raquo: '\u00bb',
  times: '\u00d7',
  middot: '\u00b7',
}

export function esc(t: string): string {
  return t
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function r1(v: number): string {
  return String(Math.round(v * 10) / 10)
}

export function decodeEntities(raw: string): string {
  return raw.replace(/[#&](#?)([a-zA-Z0-9]{1,10});/g, (whole, hash: string, body: string) => {
    if (!hash) {
      const lower = body.toLowerCase()
      if (Object.hasOwn(HTML_ENTITIES, lower)) return HTML_ENTITIES[lower]!
    }
    const code = /^\d+$/.test(body)
      ? Number(body)
      : /^x[0-9a-f]+$/i.test(body)
        ? Number(`0${body}`)
        : NaN
    if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
      try {
        return String.fromCodePoint(code)
      } catch {
        return whole
      }
    }
    return whole
  })
}

/** A label's own lines, without the markup Mermaid lets through. */
export function linesOf(label: unknown): string[] {
  if (typeof label !== 'string' && typeof label !== 'number') return []
  return decodeEntities(
    String(label)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?[a-z][^>]*>/gi, '')
      .replaceAll('\\n', '\n'),
  )
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** Marks that never start a line, and Chinese particles that belong to the word before them. */
const NEVER_FIRST = /^(?:[，。、！？：；）」』”》…·\-_/.,:;!?)\]]|[的了吗呢吧着过]$)/
/** Marks that never end one. */
const NEVER_LAST = /[「『“（《([\-_.@#]$/

let segmenter: Intl.Segmenter | null | undefined

function pieces(text: string): string[] {
  segmenter ??=
    typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null
  const words = segmenter
    ? Array.from(segmenter.segment(text), (part) => part.segment)
    : (text.match(/[\u2e80-\u9fff\uff00-\uffef]|[^\s\u2e80-\u9fff\uff00-\uffef]+|\s+/g) ?? [text])
  const out: string[] = []
  for (const word of words) {
    const last = out.at(-1)
    if (last !== undefined && (NEVER_FIRST.test(word) || NEVER_LAST.test(last))) {
      out[out.length - 1] = last + word
    } else out.push(word)
  }
  return out
}

/** A word longer than the line, such as a path or a hash, broken after a mark or where it must. */
function chop(word: string, max: number, width: (t: string) => number): string[] {
  if (width(word) <= max) return [word]
  const out: string[] = []
  let row = ''
  for (const part of word.split(/(?<=[-_./])/).flatMap((p) => (width(p) > max ? [...p] : [p]))) {
    if (row && width(row + part) > max) {
      out.push(row)
      row = part
    } else row += part
  }
  return row ? [...out, row] : out
}

/**
 * Breaks a line that is too long into lines of about one length: between clauses when that takes
 * no more of them, else between words, Chinese ones too, so that no character stands alone.
 */
export function wrapWords(
  text: string,
  max: number,
  size: number,
  weight: number,
  measure: TextMeasureFn,
): string[] {
  const width = (t: string): number => measure(t, size, weight)
  const total = width(text)
  if (total <= max) return [text]
  const count = Math.ceil(total / max)
  const clauses: string[] = []
  for (const clause of text.match(/[^，。、；：/]+[，。、；：/]*/g) ?? [text]) {
    const last = clauses.at(-1)
    if (last !== undefined && width(last + clause) <= max) clauses[clauses.length - 1] += clause
    else clauses.push(clause)
  }
  if (
    clauses.length === count &&
    clauses.every((c) => width(c) <= max && width(c) > total / count / 2.6)
  ) {
    return clauses.map((c) => c.trim())
  }
  const parts = pieces(text).flatMap((part) => chop(part, max, width))
  let best: string[] = []
  for (const slack of [1.06, 1.16, 1.28, 1.45, Infinity]) {
    const limit = Math.min(max, (total / count) * slack)
    const rows: string[] = []
    let row = ''
    for (const part of parts) {
      if (row.trim() && width((row + part).trimEnd()) > limit) {
        rows.push(row.trim())
        row = part.trimStart()
      } else row += part
    }
    if (row.trim()) rows.push(row.trim())
    if (best.length === 0 || rows.length < best.length) best = rows
    if (rows.length <= count) break
  }
  return best
}

export function svgText(
  t: string,
  x: number,
  y: number,
  o: {
    fill: string
    size?: number
    weight?: number
    anchor?: 'start' | 'middle' | 'end'
    opacity?: number
    /** What the words stand on, drawn around them where lines pass behind. */
    halo?: string
  },
): string {
  const halo = o.halo
    ? ` paint-order="stroke" stroke="${o.halo}" stroke-width="5" stroke-linejoin="round"`
    : ''
  const faint =
    o.opacity !== undefined && o.opacity < 1 ? ` fill-opacity="${o.opacity.toFixed(2)}"` : ''
  return (
    `<text x="${r1(x)}" y="${r1(y)}" font-size="${o.size ?? MAIN}" font-weight="${o.weight ?? 400}"` +
    `${halo} fill="${o.fill}"${faint} text-anchor="${o.anchor ?? 'middle'}">${esc(t)}</text>`
  )
}

/** A line through its corners, each rounded as far as the stretches beside it allow. */
export function corners(points: readonly Point[], radius: number): string {
  let d = `M${r1(points[0]!.x)} ${r1(points[0]!.y)}`
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!
    const q = points[i - 1]!
    const s = points[i + 1]!
    const a = Math.hypot(p.x - q.x, p.y - q.y)
    const b = Math.hypot(s.x - p.x, s.y - p.y)
    if (!a || !b) continue
    const r = Math.min(radius, a / 2, b / 2)
    d +=
      `L${r1(p.x + ((q.x - p.x) * r) / a)} ${r1(p.y + ((q.y - p.y) * r) / a)}` +
      `Q${r1(p.x)} ${r1(p.y)} ${r1(p.x + ((s.x - p.x) * r) / b)} ${r1(p.y + ((s.y - p.y) * r) / b)}`
  }
  const end = points.at(-1)!
  return `${d}L${r1(end.x)} ${r1(end.y)}`
}

/** A point moved back along the line that reaches it. */
export function pull(at: Point, from: Point, back: number): Point {
  const l = Math.hypot(at.x - from.x, at.y - from.y) || 1
  return { x: at.x - ((at.x - from.x) * back) / l, y: at.y - ((at.y - from.y) * back) / l }
}

/** The sign at a line's end; `back` is how far the line stops short of it. */
export function tip(
  kind: string,
  at: Point,
  from: Point,
  ink: string,
  ground: string,
): { svg: string; back: number } {
  const len = Math.hypot(at.x - from.x, at.y - from.y) || 1
  const ux = (at.x - from.x) / len
  const uy = (at.y - from.y) / len
  const p = (b: number, s: number): string =>
    `${r1(at.x - ux * b - uy * s)} ${r1(at.y - uy * b + ux * s)}`
  const drawn = `stroke="${ink}" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"`
  const line = (d: string): string => `<path d="${d}" fill="none" ${drawn}/>`
  const solid = (d: string, fill: string): string => `<path d="${d}" fill="${fill}" ${drawn}/>`
  const ring = (b: number): string =>
    `<circle cx="${r1(at.x - ux * b)}" cy="${r1(at.y - uy * b)}" r="3.2" fill="${ground}" ${drawn}/>`
  switch (kind) {
    case 'none':
    case '':
      return { svg: '', back: 0 }
    case 'extension':
      return { svg: solid(`M${p(1, 0)}L${p(10, 5.5)}L${p(10, -5.5)}Z`, ground), back: 10 }
    case 'composition':
    case 'aggregation':
      return {
        svg: solid(
          `M${p(1, 0)}L${p(7, 4)}L${p(13, 0)}L${p(7, -4)}Z`,
          kind === 'composition' ? ink : ground,
        ),
        back: 13,
      }
    case 'arrow_circle':
      return { svg: ring(4), back: 7 }
    case 'arrow_cross':
      return { svg: line(`M${p(3, 3.5)}L${p(10, -3.5)}M${p(3, -3.5)}L${p(10, 3.5)}`), back: 0 }
    case 'only_one':
      return { svg: line(`M${p(5, 4.5)}L${p(5, -4.5)}M${p(8.5, 4.5)}L${p(8.5, -4.5)}`), back: 0 }
    case 'zero_or_one':
      return { svg: line(`M${p(5, 4.5)}L${p(5, -4.5)}`) + ring(11.5), back: 0 }
    case 'one_or_more':
      return {
        svg: line(`M${p(0, 5)}L${p(8, 0)}L${p(0, -5)}M${p(11, 4.5)}L${p(11, -4.5)}`),
        back: 0,
      }
    case 'zero_or_more':
      return { svg: line(`M${p(0, 5)}L${p(8, 0)}L${p(0, -5)}`) + ring(11.2), back: 0 }
    default:
      return {
        svg: `<path d="M${p(0.5, 0)}L${p(7, 3.4)}Q${p(5.6, 0)} ${p(7, -3.4)}Z" fill="${ink}" stroke="${ink}" stroke-width=".6" stroke-linejoin="round"/>`,
        back: 5,
      }
  }
}

/** The box around several. */
export function around(boxes: readonly Box[]): Box {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const b of boxes) {
    x0 = Math.min(x0, b.x)
    y0 = Math.min(y0, b.y)
    x1 = Math.max(x1, b.x + b.w)
    y1 = Math.max(y1, b.y + b.h)
  }
  return boxes.length > 0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : { x: 0, y: 0, w: 0, h: 0 }
}

export function frame(body: readonly string[], b: Box, fontFamily: string): ReplyPicture {
  const width = Math.max(1, Math.ceil(b.w + MARGIN * 2))
  const height = Math.max(1, Math.ceil(b.h + MARGIN * 2))
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    `viewBox="${r1(b.x - MARGIN)} ${r1(b.y - MARGIN)} ${width} ${height}" ` +
    `font-family="${esc(fontFamily)}">${body.join('')}</svg>`
  return { svg, width, height }
}
