// Reads a component's template into a tree. A theme's text never becomes markup, script or a
// request: what is not listed here is refused with its line, and the tree is all a client draws.

import { normalizePackageAssetPath } from '../theme-paths'
import { parseExpression, TemplateError, type Expression } from './expression'

const HTML_TAGS = new Set(
  (
    'div span p b i u s em strong small sub sup ul ol li dl dt dd code kbd mark time br hr h1 h2 h3 ' +
    'h4 h5 h6 section header footer article aside figure figcaption table thead tbody tr td th ' +
    'button img'
  ).split(' '),
)
const SVG_TAGS = new Set(
  (
    'svg g path circle rect line polyline polygon ellipse text tspan defs linearGradient ' +
    'radialGradient stop clipPath mask pattern'
  ).split(' '),
)
/** Ready-made shapes and building blocks, drawn by each client. */
export const KIT_TAGS = {
  'k-icon': ['name', 'size', 'width'],
  'k-ring': ['value', 'size', 'width', 'gap', 'level'],
  'k-bar': ['value', 'width', 'height', 'level'],
  'k-steps': ['value', 'count', 'level'],
  'k-arc': ['value', 'size', 'width', 'level'],
  'k-spark': ['values', 'width', 'height'],
  'k-space': [],
  'k-part': ['name', 'size'],
  'k-each': ['of', 'as'],
} as const satisfies Record<string, readonly string[]>
export type KitTag = keyof typeof KIT_TAGS

// Deeper than any real layout, and far from what a walk over the tree could overflow on.
const MAX_DEPTH = 64

const VOID_TAGS = new Set(['br', 'hr', 'img'])
const ATTRIBUTE =
  /^(?:class|style|title|role|dir|lang|colspan|rowspan|alt|viewBox|d|x|y|x1|x2|y1|y2|cx|cy|r|rx|ry|dx|dy|width|height|points|fill|fill-opacity|fill-rule|stroke|stroke-width|stroke-opacity|stroke-linecap|stroke-linejoin|stroke-dasharray|stroke-dashoffset|opacity|transform|offset|stop-color|stop-opacity|id|clip-path|mask|gradientUnits|gradientTransform|patternUnits|patternTransform|preserveAspectRatio|vector-effect|pathLength|text-anchor|dominant-baseline|font-size|font-weight|aria-[a-z]+|data-[\w-]+)$/
const COMMON_KIT_ATTRIBUTE = /^(?:class|style|title|aria-[a-z]+|data-[\w-]+)$/

/** Text with expressions in it: one expression alone keeps its value, more make a string. */
export type Mixed = string | Expression | readonly (string | Expression)[]

export interface TemplateElement {
  type: 'element'
  tag: string
  line: number
  attributes: Readonly<Record<string, Mixed>>
  /** Drawn only while this holds. */
  when?: Expression
  /** What a press does, by the component's name for it. */
  action?: Mixed
  /** Which goes first when there is no room: 1 before 2. */
  fold?: number
  children: readonly TemplateNode[]
}
export type TemplateNode = { type: 'text'; value: Mixed } | TemplateElement

export interface Template {
  children: readonly TemplateNode[]
  /** Package images it shows, for the client to resolve. */
  images: readonly string[]
  /** Whether something in it goes when there is no room. */
  folds: boolean
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
}
const plain = (value: string): string =>
  value
    .replace(/[^\S\u00a0]+/g, ' ')
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => ENTITIES[name]!)
const lines = (value: string): number => value.split('\n').length - 1

function mixed(value: string, line: number): Mixed {
  const parts: (string | Expression)[] = []
  let at = 0
  let here = line
  for (const match of value.matchAll(/\{([^{}]*)\}/g)) {
    const before = value.slice(at, match.index)
    here += lines(before)
    if (before) parts.push(plain(before))
    parts.push(parseExpression(match[1]!, here))
    here += lines(match[0])
    at = match.index + match[0].length
  }
  const rest = value.slice(at)
  if (/[{}]/.test(rest)) throw new TemplateError('expression', here, rest.trim().slice(0, 80))
  if (rest) parts.push(plain(rest))
  if (parts.length === 0) return ''
  return parts.length === 1 ? parts[0]! : parts
}

const PIECE =
  /<!--[\s\S]*?-->|<\/([\w-]+)\s*>|<([A-Za-z][\w-]*)((?:\s+[\w:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>|(?:\{[^{}]*\}|[^<{])+|[<{]/g
const ATTRIBUTES = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g

/** Parses a template, or throws a `TemplateError` naming the first mistake and its line. */
export function parseTemplate(source: string): Template {
  interface Open {
    tag: string
    line: number
    children: TemplateNode[]
  }
  const root: Open = { tag: '', line: 1, children: [] }
  const stack = [root]
  const images = new Set<string>()
  let folds = false
  let line = 1
  for (const match of source.matchAll(PIECE)) {
    const [piece, closing, tag, attributeText, selfClosing] = match
    const here = line
    line += lines(piece)
    const top = stack.at(-1)!
    if (piece.startsWith('<!--')) continue
    if (closing) {
      if (top === root) throw new TemplateError('stray-close', here, closing)
      if (top.tag !== closing) throw new TemplateError('unclosed', top.line, top.tag)
      stack.pop()
      continue
    }
    if (tag) {
      const kit = Object.hasOwn(KIT_TAGS, tag) ? KIT_TAGS[tag as KitTag] : null
      if (!kit && !HTML_TAGS.has(tag) && !SVG_TAGS.has(tag)) {
        throw new TemplateError('unknown-tag', here, tag)
      }
      const attributes: Record<string, Mixed> = {}
      let when: Expression | undefined
      let action: Mixed | undefined
      let fold: number | undefined
      for (const [, name, double, single] of (attributeText ?? '').matchAll(ATTRIBUTES)) {
        const value = double ?? single ?? ''
        if (/^on/i.test(name!)) throw new TemplateError('event-handler', here, name!)
        if (name === 'k-if') when = parseExpression(value, here)
        else if (name === 'k-action') action = mixed(value, here)
        else if (name === 'k-fold') {
          fold = Number(value)
          if (!Number.isInteger(fold) || fold < 1) throw new TemplateError('syntax', here, name)
          folds = true
        } else if (tag === 'k-each' && name === 'as') {
          if (!/^[A-Za-z_]\w*$/.test(value)) throw new TemplateError('syntax', here, value)
          attributes['as'] = value
        } else if (tag === 'k-each' && name === 'of') {
          attributes['of'] = parseExpression(value.replace(/^\{([\s\S]*)\}$/, '$1'), here)
        } else if (tag === 'img' && name === 'src') {
          const asset = normalizePackageAssetPath(value)
          if (!asset) throw new TemplateError('image', here, value)
          images.add(asset)
          attributes['src'] = asset
        } else if (
          name!.startsWith('data-kettu') ||
          !(kit
            ? (kit as readonly string[]).includes(name!) || COMMON_KIT_ATTRIBUTE.test(name!)
            : ATTRIBUTE.test(name!))
        ) {
          throw new TemplateError('unknown-attribute', here, name!)
        } else attributes[name!] = mixed(value, here)
      }
      if (tag === 'k-each' && !attributes['of']) throw new TemplateError('syntax', here, 'of')
      const children: TemplateNode[] = []
      top.children.push({
        type: 'element',
        tag,
        line: here,
        attributes,
        ...(when ? { when } : {}),
        ...(action !== undefined ? { action } : {}),
        ...(fold !== undefined ? { fold } : {}),
        children,
      })
      if (!selfClosing && !VOID_TAGS.has(tag)) {
        if (stack.length > MAX_DEPTH) throw new TemplateError('too-deep', here, tag)
        stack.push({ tag, line: here, children })
      }
      continue
    }
    if (piece === '<' || piece === '{') {
      const code = piece === '<' ? 'syntax' : 'expression'
      throw new TemplateError(code, here, source.slice(match.index, match.index + 40).trim())
    }
    if (piece.trim()) top.children.push({ type: 'text', value: mixed(piece, here) })
    // A space between two parts on one line shows; a line break only lays the template out.
    else if (!piece.includes('\n') && top.children.length) {
      top.children.push({ type: 'text', value: ' ' })
    }
  }
  if (stack.length > 1) {
    const open = stack.at(-1)!
    throw new TemplateError('unclosed', open.line, open.tag)
  }
  return { children: root.children, images: [...images], folds }
}
