// A plugin's own icon: an SVG file of one colour, read into plain shapes. The file itself never
// reaches a window; what does is the list of shapes below, each with the few attributes that say
// where its lines go, so there is nothing in it that could run, load or look at anything.

/** One shape of an icon, with its attributes as SVG names them. */
export interface SvgIconShape {
  tag: SvgIconTag
  attrs: Record<string, string>
}

/** An icon as Kettu draws it, in the text's own colour. */
export interface SvgIcon {
  viewBox: string
  shapes: SvgIconShape[]
}

export type SvgIconTag = 'path' | 'circle' | 'ellipse' | 'rect' | 'line' | 'polyline' | 'polygon'

/** The longest icon file Kettu reads; one icon of one colour fits many times over. */
export const SVG_ICON_BYTES = 32 * 1024

/** Why a file is not an icon. `notShapes` names what is in it that an icon may not hold. */
export type SvgIconProblem = 'tooLarge' | 'notSvg' | 'notShapes' | 'noSize' | 'colours' | 'empty'

export class SvgIconError extends Error {
  constructor(
    readonly problem: SvgIconProblem,
    readonly what = '',
  ) {
    super(what === '' ? problem : `${problem}: ${what}`)
    this.name = 'SvgIconError'
  }
}

const NUMBER = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`
const LENGTH = new RegExp(`^${NUMBER}(?:px)?$`)
const NUMBERS = new RegExp(`^\\s*${NUMBER}(?:[\\s,]+${NUMBER})*\\s*$`)
const FIGURES = /^[\s\d.,eE+-]+$/
const PATH = /^[\sMmZzLlHhVvCcSsQqTtAaEe\d.,+-]*$/
const TRANSFORM = new RegExp(
  `^\\s*(?:(?:matrix|translate|scale|rotate|skewX|skewY)\\(\\s*${NUMBER}(?:[\\s,]+${NUMBER}){0,5}\\s*\\)[\\s,]*)+$`,
)
const PAINT = /^(?:none|currentColor|#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20}|rgba?\([\d.,%\s/]{1,60}\))$/

type Check = (value: string) => boolean
const length: Check = (value) => LENGTH.test(value)
const oneOf =
  (...allowed: string[]): Check =>
  (value) =>
    allowed.includes(value)

/** Attributes any shape may have, or take from the group or file around it. */
const PAINTING: Readonly<Record<string, Check>> = {
  fill: (value) => PAINT.test(value),
  stroke: (value) => PAINT.test(value),
  'fill-rule': oneOf('nonzero', 'evenodd'),
  'fill-opacity': length,
  'stroke-opacity': length,
  opacity: length,
  'stroke-width': length,
  'stroke-linecap': oneOf('butt', 'round', 'square'),
  'stroke-linejoin': oneOf('miter', 'round', 'bevel'),
  'stroke-miterlimit': length,
  'stroke-dasharray': (value) => value === 'none' || FIGURES.test(value),
  transform: (value) => TRANSFORM.test(value),
}

const points: Check = (value) => FIGURES.test(value)
const SHAPES: Readonly<Record<SvgIconTag, Readonly<Record<string, Check>>>> = {
  path: { d: (value) => PATH.test(value) },
  circle: { cx: length, cy: length, r: length },
  ellipse: { cx: length, cy: length, rx: length, ry: length },
  rect: { x: length, y: length, width: length, height: length, rx: length, ry: length },
  line: { x1: length, y1: length, x2: length, y2: length },
  polyline: { points },
  polygon: { points },
}

/** Attributes that say nothing of the drawing, which editors write and Kettu leaves out. */
const IGNORED =
  /^(?:xmlns(?::[\w-]+)?|version|id|class|role|focusable|width|height|viewBox|xml:space|preserveAspectRatio|aria-[\w-]+|data-[\w-]+)$/
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'

/** The check of an attribute, null for one the tag may not have. */
function checkOf(own: Readonly<Record<string, Check>>, name: string): Check | null {
  if (Object.hasOwn(own, name)) return own[name]!
  return Object.hasOwn(PAINTING, name) ? PAINTING[name]! : null
}

function isTag(name: string): name is SvgIconTag {
  return Object.hasOwn(SHAPES, name)
}

interface Tag {
  name: string
  attrs: Map<string, string>
  closed: boolean
}

const NAME = /[A-Za-z][\w:.-]*/y
const ATTRIBUTE = /\s+([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"<&]*)"|'([^'<&]*)')/y
const TAG_END = /\s*(\/?)>/y

/** The tags of a file, in order. Anything XML allows and an icon has no use for is refused. */
function* tagsOf(source: string): Generator<Tag | { end: string }> {
  let at = 0
  let first = true
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at
    const found = pattern.exec(source)
    if (found) at = pattern.lastIndex
    return found
  }
  while (at < source.length) {
    const next = source.indexOf('<', at)
    const text = source.slice(at, next < 0 ? undefined : next)
    if (text.trim() !== '') throw new SvgIconError('notShapes', 'text')
    if (next < 0) return
    at = next
    if (source.startsWith('<!--', at)) {
      const end = source.indexOf('-->', at + 4)
      if (end < 0) throw new SvgIconError('notSvg')
      at = end + 3
      continue
    }
    if (first && source.startsWith('<?xml ', at)) {
      const end = source.indexOf('?>', at)
      if (end < 0) throw new SvgIconError('notSvg')
      at = end + 2
      first = false
      continue
    }
    first = false
    at++
    if (source[at] === '/') {
      at++
      const name = take(NAME)
      const end = take(TAG_END)
      if (!name || !end || end[1] !== '') throw new SvgIconError('notSvg')
      yield { end: name[0] }
      continue
    }
    const name = take(NAME)
    if (!name) {
      throw new SvgIconError('notShapes', source.slice(at - 1, at + 9).trim())
    }
    const attrs = new Map<string, string>()
    for (let found = take(ATTRIBUTE); found; found = take(ATTRIBUTE)) {
      if (attrs.has(found[1]!)) throw new SvgIconError('notSvg')
      attrs.set(found[1]!, found[2] ?? found[3] ?? '')
    }
    const end = take(TAG_END)
    if (!end) throw new SvgIconError('notSvg')
    yield { name: name[0], attrs, closed: end[1] === '/' }
  }
}

function viewBoxOf(root: Tag): string {
  const given = root.attrs.get('viewBox')
  if (given !== undefined) return checkedViewBox(given)
  const [width, height] = [root.attrs.get('width'), root.attrs.get('height')]
  if (width === undefined || height === undefined || !length(width) || !length(height)) {
    throw new SvgIconError('noSize')
  }
  return checkedViewBox(`0 0 ${parseFloat(width)} ${parseFloat(height)}`)
}

function checkedViewBox(value: string): string {
  const parts = NUMBERS.test(value)
    ? value
        .trim()
        .split(/[\s,]+/)
        .map(Number)
    : []
  if (parts.length !== 4 || !parts.every(Number.isFinite) || parts[2]! <= 0 || parts[3]! <= 0) {
    throw new SvgIconError('noSize')
  }
  return parts.join(' ')
}

/** What a tag draws with: its own attributes over those around it. */
function painted(tag: Tag, own: Readonly<Record<string, Check>>, around: Record<string, string>) {
  const attrs = { ...around }
  for (const [name, value] of tag.attrs) {
    if (!Object.hasOwn(own, name) && IGNORED.test(name)) continue
    const check = checkOf(own, name)
    if (!check || !check(value)) {
      throw new SvgIconError('notShapes', `${tag.name} ${name.slice(0, 40)}`)
    }
    if (name === 'transform' && around.transform !== undefined) {
      attrs.transform = `${around.transform} ${value}`
    } else if (name === 'opacity' && around.opacity !== undefined) {
      attrs.opacity = String(parseFloat(around.opacity) * parseFloat(value))
    } else {
      attrs[name] = value
    }
  }
  return attrs
}

/** Every colour of an icon is the text's own, so a file that needs two would be drawn wrong. */
function oneColour(shapes: SvgIconShape[]): void {
  const colours = new Set<string>()
  for (const { attrs } of shapes) {
    for (const key of ['fill', 'stroke']) {
      const value = attrs[key]?.toLowerCase()
      if (value === undefined || value === 'none') continue
      if (value === 'transparent') {
        attrs[key] = 'none'
        continue
      }
      if (value !== 'currentcolor') colours.add(value)
      attrs[key] = 'currentColor'
    }
  }
  if (colours.size > 1) throw new SvgIconError('colours')
}

/**
 * Reads an SVG file as an icon of one colour. Throws with what is wrong for a file that holds
 * anything but shapes: a script, a style, a link, an image, text, an entity or a handler.
 */
export function parseSvgIcon(source: string): SvgIcon {
  if (source.length > SVG_ICON_BYTES) {
    throw new SvgIconError('tooLarge')
  }
  const tags = tagsOf(source.replace(/^\uFEFF/, ''))
  const shapes: SvgIconShape[] = []
  let viewBox: string | null = null
  // The attributes each open tag hands to those inside it, with the tag's name.
  const open: { name: string; attrs: Record<string, string> }[] = []
  for (const tag of tags) {
    if ('end' in tag) {
      if (open.pop()?.name !== tag.end) throw new SvgIconError('notSvg')
      continue
    }
    if (viewBox === null) {
      if (tag.name !== 'svg') throw new SvgIconError('notSvg')
      const namespace = tag.attrs.get('xmlns')
      if (namespace !== undefined && namespace !== SVG_NAMESPACE) {
        throw new SvgIconError('notSvg')
      }
      viewBox = viewBoxOf(tag)
      const attrs = painted(tag, {}, {})
      if (!tag.closed) open.push({ name: tag.name, attrs })
      continue
    }
    const around = open.at(-1)
    if (!around) throw new SvgIconError('notSvg')
    if (tag.name === 'g') {
      const attrs = painted(tag, {}, around.attrs)
      if (!tag.closed) open.push({ name: tag.name, attrs })
    } else if (isTag(tag.name)) {
      const attrs = painted(tag, SHAPES[tag.name], around.attrs)
      shapes.push({ tag: tag.name, attrs })
      if (!tag.closed) open.push({ name: tag.name, attrs })
    } else {
      throw new SvgIconError('notShapes', tag.name.slice(0, 40))
    }
  }
  if (viewBox === null) throw new SvgIconError('notSvg')
  if (open.length > 0) throw new SvgIconError('notSvg')
  if (shapes.length === 0) throw new SvgIconError('empty')
  oneColour(shapes)
  return { viewBox, shapes }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * An icon that was read before, checked again: what is stored, or what another computer's host
 * sent, is drawn only when it is still nothing but shapes. Null for anything else.
 */
export function readSvgIcon(value: unknown): SvgIcon | null {
  if (!isRecord(value) || typeof value.viewBox !== 'string' || !Array.isArray(value.shapes)) {
    return null
  }
  const shapes: SvgIconShape[] = []
  for (const raw of value.shapes as unknown[]) {
    if (!isRecord(raw) || typeof raw.tag !== 'string' || !isTag(raw.tag) || !isRecord(raw.attrs)) {
      return null
    }
    const own = SHAPES[raw.tag]
    const attrs: Record<string, string> = {}
    for (const [name, given] of Object.entries(raw.attrs)) {
      const check = checkOf(own, name)
      if (!check || typeof given !== 'string' || !check(given)) return null
      attrs[name] = given
    }
    shapes.push({ tag: raw.tag, attrs })
  }
  if (shapes.length === 0) return null
  try {
    return { viewBox: checkedViewBox(value.viewBox), shapes }
  } catch {
    return null
  }
}
