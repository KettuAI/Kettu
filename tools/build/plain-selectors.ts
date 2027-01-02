// Writes selectors in an equal form that the browser can file by name.
//
// Chromium keeps a rule under the id, class, attribute or tag of its last compound and tries the
// rules without one on every element. What a hover may change it keeps the same way, in one list
// for the whole page: a single rule that names nothing there has everything inside each hovered
// element styled again. Tailwind writes `group-hover:x` as `.x:is(:where(.group):hover *)`, which
// is such a rule; `:where(.group):hover .x` is the same rule with a name. `.a :is(.b, .c)` is tried
// on every element, `.a .b, .a .c` is not. A sibling without a name, as in `.a > * + *`, has all that
// a new element comes into styled again, in any list of the page.
//
// A selector gives way only to ones that match the same elements with the same weight, in its
// place in the sheet. Where that is not certain, it stays.

import { parse, type CssNode, type Selector } from 'css-tree'

/** One selector becomes at most this many, since each is then matched on its own. */
const MOST = 12

/** Ids, classes and types, compared in this order. */
type Weight = readonly [number, number, number]

interface Compound {
  /** The combinator before it, empty for the first. */
  joint: string
  parts: CssNode[]
}

/** Groups whose rules are matched like those outside of them, unlike a scope's. */
const GROUPS = new Set(['container', 'layer', 'media', 'starting-style', 'supports'])
const STATES = new Set(['active', 'focus', 'focus-visible', 'focus-within', 'hover'])
/** Pseudo-elements that may be written like pseudo-classes. */
const ELEMENTS = new Set(['after', 'before', 'first-letter', 'first-line'])
/** Pseudo-elements that share the styles of their element, so a rule for one is filed by the element. */
const UNFILED_ELEMENTS = new Set([...ELEMENTS, 'backdrop', 'marker', 'selection'])
const FILED_STATES = new Set(['any-link', 'focus', 'focus-visible', 'host', 'link', 'root'])
/** Types that say as little as `*`: highlighted code alone is made of thousands. */
const COMMON = new Set(['div', 'span'])
// `:is()` forgives a selector the browser does not know and a list of selectors does not, so only
// what every supported browser knows may leave it.
const KNOWN = new Set([
  ...['active', 'any-link', 'checked', 'disabled', 'empty', 'enabled', 'first-child', 'focus'],
  ...['focus-visible', 'focus-within', 'hover', 'is', 'last-child', 'link', 'not', 'only-child'],
  ...['read-only', 'root', 'visited', 'where'],
])

export const textOf = (source: string, node: CssNode): string =>
  source.slice(node.loc!.start.offset, node.loc!.end.offset)

const isElement = (node: CssNode): boolean =>
  node.type === 'PseudoElementSelector' ||
  (node.type === 'PseudoClassSelector' && ELEMENTS.has(node.name.toLowerCase()))

const isList = (node: CssNode, ...names: string[]): boolean =>
  node.type === 'PseudoClassSelector' && names.includes(node.name.toLowerCase())

const isSibling = ({ joint }: Compound): boolean => joint === '+' || joint === '~'

/** The selectors in the brackets of a pseudo-class. */
function argumentsOf(node: CssNode): Selector[] {
  const list = node.type === 'PseudoClassSelector' ? node.children?.first : null
  return list?.type === 'SelectorList' ? (list.children.toArray() as Selector[]) : []
}

function compoundsOf(selector: Selector): Compound[] {
  const compounds: Compound[] = [{ joint: '', parts: [] }]
  selector.children.forEach((node) => {
    if (node.type === 'Combinator') compounds.push({ joint: node.name, parts: [] })
    else compounds.at(-1)!.parts.push(node)
  })
  return compounds
}

const write = (source: string, compounds: Compound[]): string =>
  compounds.map(({ joint, parts }) => joint + parts.map((p) => textOf(source, p)).join('')).join('')

const sum = (a: Weight, b: Weight): Weight => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const compare = (a: Weight, b: Weight): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/** What the cascade weighs a selector as, or null with something in it that this does not know. */
export function weightOf(selector: Selector): Weight | null {
  return selector.children.toArray().reduce<Weight | null>(
    (total, node) => {
      const weight = total && weightOfPart(node)
      return weight && sum(total, weight)
    },
    [0, 0, 0],
  )
}

function weightOfPart(node: CssNode): Weight | null {
  if (isElement(node)) return 'children' in node && node.children ? null : [0, 0, 1]
  switch (node.type) {
    case 'Combinator':
      return [0, 0, 0]
    case 'TypeSelector':
      return node.name.endsWith('*') ? [0, 0, 0] : [0, 0, 1]
    case 'IdSelector':
      return [1, 0, 0]
    case 'ClassSelector':
    case 'AttributeSelector':
      return [0, 1, 0]
    case 'PseudoClassSelector': {
      if (isList(node, 'where')) return [0, 0, 0]
      if (isList(node, 'is', 'not', 'has')) {
        return argumentsOf(node).reduce<Weight | null>(
          (most, one) => {
            const weight = most && weightOf(one)
            return weight && (compare(weight, most) > 0 ? weight : most)
          },
          [0, 0, 0],
        )
      }
      const inside = node.children?.first
      const plain = !inside || (inside.type === 'Nth' && !inside.selector)
      return plain || isList(node, 'dir', 'lang') ? [0, 1, 0] : null
    }
    default:
      return null
  }
}

function isKnown(node: CssNode): boolean {
  switch (node.type) {
    case 'Combinator':
    case 'IdSelector':
    case 'ClassSelector':
    case 'AttributeSelector':
      return true
    case 'TypeSelector':
      return !node.name.includes('|')
    case 'PseudoClassSelector': {
      if (node.children?.first?.type === 'Nth') return !node.children.first.selector
      const inside = argumentsOf(node)
      if (!KNOWN.has(node.name.toLowerCase()) || (node.children && !inside.length)) return false
      return inside.every((one) => one.children.toArray().every(isKnown))
    }
    default:
      return false
  }
}

/** Whether the browser files a rule under a name when this is its last compound. */
function isFiled(parts: CssNode[]): boolean {
  return parts.some((node) => {
    switch (node.type) {
      case 'IdSelector':
      case 'ClassSelector':
      case 'AttributeSelector':
      case 'NestingSelector':
        return true
      case 'TypeSelector':
        return !node.name.endsWith('*')
      case 'PseudoElementSelector':
        return !UNFILED_ELEMENTS.has(node.name.toLowerCase())
      case 'PseudoClassSelector': {
        if (!node.children) return FILED_STATES.has(node.name.toLowerCase())
        // It looks into a list of one, at the first part of the last compound.
        const [only, ...more] = isList(node, 'is', 'where') ? argumentsOf(node) : []
        return !!only && !more.length && isFiled(compoundsOf(only).at(-1)!.parts.slice(0, 1))
      }
      default:
        return false
    }
  })
}

/**
 * The compound `parts` with `inner` in the place of `list`. A type comes first and `*` only where
 * nothing else is; null when both name a type, as no element has two.
 */
function put(source: string, parts: CssNode[], list: CssNode, inner: CssNode[]): string | null {
  const all = parts.flatMap((part) => (part === list ? inner : [part]))
  const isType = (node: CssNode): boolean => node.type === 'TypeSelector'
  const types = all.filter(isType).map((node) => textOf(source, node))
  const named = types.filter((name) => name !== '*')
  if (named.length > 1) return null
  const rest = all.filter((node) => !isType(node)).map((node) => textOf(source, node))
  return (named[0] ?? '') + rest.join('') || '*'
}

/** The lists of a compound that stand for its element, not for one of its pseudo-elements. */
function listsIn(parts: CssNode[]): CssNode[] {
  const element = parts.findIndex(isElement)
  return parts
    .slice(0, element < 0 ? undefined : element)
    .filter((node) => isList(node, 'is', 'where'))
    .filter((node) => argumentsOf(node).every((one) => one.children.toArray().every(isKnown)))
}

/**
 * `X:is(A B) C` as `A BX C`. Both say that one element is `X` and `B` and has an `A` before it. Only
 * the first compound can do this: with another before it, that one may stand on either side of `A`.
 */
function moveOut(source: string, [first, ...others]: Compound[]): string | null {
  const lists = listsIn(first!.parts).filter((list) => {
    const [only, ...more] = argumentsOf(list)
    return !!only && !more.length && compoundsOf(only).length > 1
  })
  // Of several, which are all true of the one element, a state is worth more than what never changes.
  const list = lists.find((one) => testsState([one])) ?? lists[0]
  if (!list) return null
  const before = compoundsOf(argumentsOf(list)[0]!)
  const subject = before.pop()!
  if (!before[0]!.parts.length) return null
  // `:where()` takes the weight of both halves with it.
  const where = isList(list, 'where')
  const ancestors = where ? `:where(${write(source, before)})` : write(source, before)
  const own = where
    ? putWhere(source, first!.parts, list, write(source, [{ joint: '', parts: subject.parts }]))
    : put(source, first!.parts, list, subject.parts)
  return own && ancestors + subject.joint + own + write(source, others)
}

function putWhere(source: string, parts: CssNode[], list: CssNode, inner: string): string {
  const own = parts.map((part) => (part === list ? `:where(${inner})` : textOf(source, part)))
  return own.filter((text) => text !== '*' && text !== ':where(*)').join('') || '*'
}

/**
 * `A > * + X` as `A > X:where(:not(:first-child))`: `X` has an element before it. What is an ancestor
 * of the one is an ancestor of the other, so only a sibling before the `*` has to stay.
 */
function afterAny(source: string, compounds: Compound[]): string | null {
  const at = compounds.findIndex((one, i) => {
    const before = compounds[i - 1]
    if (!before || !isSibling(one) || isSibling(before)) return false
    return before.parts.map((part) => textOf(source, part)).join('') === '*'
  })
  if (at < 0) return null
  const { parts } = compounds[at]!
  const element = parts.findIndex(isElement)
  const own = parts.map((part) => textOf(source, part))
  own.splice(element < 0 ? own.length : element, 0, ':where(:not(:first-child))')
  return (
    write(source, compounds.slice(0, at - 1)) +
    compounds[at - 1]!.joint +
    own.filter((text) => text !== '*').join('') +
    write(source, compounds.slice(at + 1))
  )
}

/**
 * `A :is(.b, .c)X` as `A .bX` and `A .cX`. `:is()` weighs as its heaviest argument, so they must all
 * weigh the same; `:where()` keeps each argument in one of its own. Only when it has every rule filed.
 */
function split(source: string, compounds: Compound[]): string[] | null {
  const last = compounds.at(-1)!
  // For browsers without `:has()`, the tools after this step put such a list back into one `:is()`.
  if (isFiled(last.parts) || /:has\(/i.test(source)) return null
  const before = write(source, compounds.slice(0, -1)) + last.joint
  for (const list of listsIn(last.parts)) {
    const all = argumentsOf(list)
    if (all.length < 2 || all.length > MOST) continue
    const weights = all.map(weightOf)
    const where = isList(list, 'where')
    if (!where && weights.some((w) => !w || compare(w, weights[0]!) !== 0)) continue
    const own = all.map((one) => {
      if (where) return putWhere(source, last.parts, list, textOf(source, one))
      const inner = compoundsOf(one)
      if (inner.length === 1) return put(source, last.parts, list, inner[0]!.parts)
      const text = `:is(${textOf(source, one)})`
      return last.parts.map((part) => (part === list ? text : textOf(source, part))).join('')
    })
    if (own.every((text) => text !== null && isFiled(compoundsOf(read(text))[0]!.parts))) {
      return own.map((text) => before + text)
    }
  }
  return null
}

const read = (text: string): Selector =>
  parse(text, { context: 'selector', positions: true }) as Selector

/** `moveOut`, `afterAny` and `split`. */
type Rewrite = 'moved' | 'after' | 'split'

export interface Plain {
  selectors: string[]
  by: Set<Rewrite>
}

function rewrite(text: string, nested: boolean): [by: Rewrite, selectors: string[]] | null {
  const compounds = compoundsOf(read(text))
  const moved = nested ? null : moveOut(text, compounds)
  if (moved !== null) return ['moved', [moved]]
  const after = afterAny(text, compounds)
  if (after !== null) return ['after', [after]]
  const parts = split(text, compounds)
  return parts && ['split', parts]
}

/** The selectors that say what `source` says, or null to leave it. A nested one starts at its parent's. */
export function plainSelector(source: string, nested = false): Plain | null {
  const plain: Plain = { selectors: [], by: new Set() }
  const left = [source]
  while (left.length > 0) {
    const text = left.shift()!
    const next = rewrite(text, nested)
    if (next) {
      plain.by.add(next[0])
      left.unshift(...next[1])
    } else {
      plain.selectors.push(text)
    }
    if (left.length + plain.selectors.length > MOST) return null
  }
  const weight = weightOf(read(source))
  const same = plain.selectors.every((text) => {
    const now = weightOf(read(text))
    return !!weight && !!now && compare(weight, now) === 0
  })
  return same && plain.by.size > 0 ? plain : null
}

/** Whether a compound asks for the pointer or the focus, as `:not()` and lists do for theirs. */
function testsState(parts: CssNode[]): boolean {
  return parts.some(
    (node) =>
      (node.type === 'PseudoClassSelector' && STATES.has(node.name.toLowerCase())) ||
      (isList(node, 'is', 'not', 'where') &&
        argumentsOf(node).some((one) => compoundsOf(one).some(({ parts }) => testsState(parts)))),
  )
}

/** Whether a compound names what it stands for: all arguments of a list do, when it is by the list. */
function isNamed(parts: CssNode[]): boolean {
  const own = parts.filter((node) => node.type !== 'TypeSelector' || !COMMON.has(node.name))
  return (
    isFiled(own) ||
    own.some((node) => {
      const all = isList(node, 'is', 'where') ? argumentsOf(node) : []
      return all.length > 0 && all.every((one) => isNamed(compoundsOf(one).at(-1)!.parts))
    })
  )
}

/** Whether a compound has an id, a class or an attribute, by which alone new siblings are looked up. */
function isMarked(parts: CssNode[]): boolean {
  return parts.some((node) => {
    if (['AttributeSelector', 'ClassSelector', 'IdSelector'].includes(node.type)) return true
    const all = isList(node, 'is', 'where') ? argumentsOf(node) : []
    return all.length > 0 && all.every((one) => isMarked(compoundsOf(one).at(-1)!.parts))
  })
}

/** Whether a compound stands for what every element is inside of. */
function isPage(parts: CssNode[]): boolean {
  return parts.some(
    (node) =>
      isList(node, 'root') ||
      (node.type === 'TypeSelector' && ['body', 'html'].includes(node.name.toLowerCase())) ||
      (isList(node, 'is', 'where') &&
        argumentsOf(node).some((one) => isPage(compoundsOf(one).at(-1)!.parts))),
  )
}

/**
 * Why a selector costs the whole page, or null. Its last compound may be any element, and it is
 * looked for inside or after one that the pointer or the focus enters, which has everything there
 * styled again, or after a sibling. Inside nothing but the page, that one is looked for beside every
 * element; known by no more than its type, it has all that a new element comes into styled again.
 */
export function wideSelector(selector: Selector): Wide['why'] | null {
  const compounds = compoundsOf(selector)
  const last = compounds.at(-1)!
  const before = compounds.slice(0, -1)
  if (before.length > 0 && !isNamed(last.parts)) {
    if (before.some(({ parts }) => testsState(parts))) return 'state'
    const first = compounds.findLastIndex((one) => !isSibling(one))
    const inside = compounds.slice(0, first).some(({ parts }) => isMarked(parts) && !isPage(parts))
    const after = compounds.slice(first, -1).every(({ parts }) => isMarked(parts))
    if (isSibling(last) && !(inside && after)) return 'sibling'
  }
  for (const list of last.parts.filter((node) => isList(node, 'is', 'not', 'where'))) {
    for (const one of argumentsOf(list)) {
      const wide = wideSelector(one)
      if (wide) return wide
    }
  }
  return null
}

export interface Sheet {
  css: string
  /** How many selectors each rewrite changed. */
  count: Record<Rewrite, number>
}

/**
 * Visits each selector of a sheet's rules, a nested one with those of the rule around it. Leaves out
 * the ones of a scope and of keyframes.
 */
function eachSelector(css: string, visit: (one: Selector, around: string | null) => void): void {
  const enter = (node: CssNode, around: string | null): void => {
    if (node.type !== 'StyleSheet' && node.type !== 'Block') return
    node.children.forEach((child) => {
      if (child.type === 'Atrule' && child.block && GROUPS.has(child.name)) {
        enter(child.block, around)
      } else if (child.type === 'Rule' && child.prelude.type === 'SelectorList') {
        const all = child.prelude.children.toArray() as Selector[]
        for (const one of all) visit(one, around)
        enter(child.block, all.map((one) => writeOut(textOf(css, one), around)).join(','))
      } else if (child.type === 'Raw' && node.type === 'Block' && child.value.includes('{')) {
        // Nested rules that start without an `&`, which css-tree leaves as they are.
        enter(parseSheet(child.value, child.loc!.start.offset), around)
      }
    })
  }
  enter(parseSheet(css), null)
}

/** What a nested selector says with the ones of the rule around it. */
function writeOut(source: string, around: string | null): string {
  if (around === null) return source
  const parent = `:is(${around})`
  const nested = source.replace(/(?<!\\)&/g, () => parent)
  return nested === source ? `${parent} ${source}` : nested
}

export const parseSheet = (css: string, offset = 0): CssNode =>
  parse(css, {
    offset,
    positions: true,
    parseAtrulePrelude: false,
    parseCustomProperty: false,
    parseValue: false,
  })

/** A sheet with every selector that has one in its plain form, and nothing else changed. */
export function plainSelectors(css: string): Sheet {
  const sheet: Sheet = { css: '', count: { moved: 0, after: 0, split: 0 } }
  let kept = 0
  eachSelector(css, (selector, around) => {
    const source = textOf(css, selector)
    const nested = around !== null
    const plain = /:(?:is|where)\(|\*\s*[+~]/i.test(source) ? plainSelector(source, nested) : null
    if (!plain) return
    sheet.css += css.slice(kept, selector.loc!.start.offset) + plain.selectors.join(',')
    kept = selector.loc!.end.offset
    for (const by of plain.by) sheet.count[by]++
  })
  sheet.css += css.slice(kept)
  return sheet
}

export interface Wide {
  /** As it is written in the sheet. */
  selector: string
  at: number
  why: 'state' | 'sibling'
}

/** The selectors of a sheet that cost the whole page. */
export function wideSelectors(css: string): Wide[] {
  const wide: Wide[] = []
  eachSelector(css, (one, around) => {
    const selector = textOf(css, one)
    const why = wideSelector(around === null ? one : read(writeOut(selector, around)))
    if (why) wide.push({ selector, at: one.loc!.start.offset, why })
  })
  return wide
}
