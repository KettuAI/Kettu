// Keeps a component's style sheet to its own part of the interface.

import { generate, ident, parse, walk, type CssNode, type Declaration } from 'css-tree'

/** The attribute selector of a drawn component, which `Themed` puts on the element around it. */
export const componentSelector = (id: string, by: string): string =>
  `[data-kc="${id}"][data-kc-by="${by}"]`

/** Inside a component, what Kettu draws itself and its style sheet does not reach. */
export const PART_SELECTOR = '[data-kc-part]'

/** What the custom properties a part's style sheet registers with `@property` start with. */
export const componentPropertyPrefix = (id: string): string => `--kc-${id.replaceAll('.', '-')}-`

const atRuleName = (name: string): string => ident.decode(name).toLowerCase()

/**
 * The properties `css` registers that are not named after its part. `@property` holds for the whole
 * page whatever stands around it, so one named otherwise would change what Kettu draws elsewhere.
 */
export function foreignProperties(css: string, id: string): { name: string; line: number }[] {
  const prefix = componentPropertyPrefix(id)
  const found: { name: string; line: number }[] = []
  walk(parse(css, { positions: true }), (node) => {
    if (node.type !== 'Atrule' || atRuleName(node.name) !== 'property') return
    const name = node.prelude ? ident.decode(generate(node.prelude)) : ''
    if (name.startsWith(prefix) && name.length > prefix.length) return
    found.push({ name, line: node.loc?.start.line ?? 1 })
  })
  return found
}

// Rules that name something for the whole page, so they stand outside the scope.
const GLOBAL_RULES = new Set(['keyframes', '-webkit-keyframes', 'font-face', 'property'])

const isKeyframes = (node: CssNode): boolean =>
  node.type === 'Atrule' && /^(?:-webkit-)?keyframes$/.test(atRuleName(node.name))

/** The words `animation` reads as one of its other values, by the value they set. */
const ANIMATION_KEYWORDS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    easing: 'ease linear ease-in ease-out ease-in-out step-start step-end',
    count: 'infinite',
    direction: 'normal reverse alternate alternate-reverse',
    fill: 'none forwards backwards both',
    state: 'running paused',
  }).flatMap(([value, words]) => words.split(' ').map((word) => [word, value] as const)),
)
const EASING_FUNCTIONS = new Set(['cubic-bezier', 'steps', 'linear'])
/** Words that never name an animation unless they are quoted. */
const RESERVED_NAMES = new Set([
  'none',
  'initial',
  'inherit',
  'unset',
  'revert',
  'revert-layer',
  'default',
])

/** The animations `css` names with a word `animation` reads as something else. */
export function keywordAnimations(css: string): { name: string; line: number }[] {
  const found: { name: string; line: number }[] = []
  walk(parse(css, { positions: true }), (node) => {
    if (node.type !== 'Atrule' || !isKeyframes(node) || !node.prelude) return
    walk(node.prelude, (part) => {
      if (part.type !== 'Identifier' && part.type !== 'String') return
      const name = part.type === 'Identifier' ? ident.decode(part.name) : part.value
      const word = name.toLowerCase()
      if (!ANIMATION_KEYWORDS.has(word) && !RESERVED_NAMES.has(word)) return
      found.push({ name, line: node.loc?.start.line ?? 1 })
    })
  })
  return found
}

/**
 * The parts of an `animation` or `animation-name` that name an animation. As CSS reads the
 * shorthand, a word is a keyword while the value it sets is still open, and only then a name, of
 * which each item of the list has one. What a function holds is never one.
 */
function animationNames({ property, value }: Declaration): CssNode[] {
  const shorthand = /^(?:-webkit-)?animation(-name)?$/.exec(ident.decode(property).toLowerCase())
  if (!shorthand || value.type !== 'Value') return []
  const found: CssNode[] = []
  let named = false
  let set = new Set<string>()
  value.children.forEach((node) => {
    if (node.type === 'Operator' && node.value === ',') {
      named = false
      set = new Set()
      return
    }
    if (node.type === 'Number') set.add('count')
    if (node.type === 'Function' && EASING_FUNCTIONS.has(ident.decode(node.name).toLowerCase())) {
      set.add('easing')
    }
    if (named || (node.type !== 'Identifier' && node.type !== 'String')) return
    if (node.type === 'Identifier') {
      const word = ident.decode(node.name).toLowerCase()
      const sets = shorthand[1] ? undefined : ANIMATION_KEYWORDS.get(word)
      if (sets && !set.has(sets)) {
        set.add(sets)
        return
      }
      if (RESERVED_NAMES.has(word)) return
    }
    named = true
    found.push(node)
  })
  return found
}

/**
 * `css`, already checked, matching only inside the component it belongs to. Its animations are
 * renamed, so one theme's `spin` never plays in another part of the page.
 */
export function scopeComponentCss(css: string, id: string, by: string): string {
  const ast = parse(css)
  if (ast.type !== 'StyleSheet') return ''
  const prefix = `kc-${by}-${id.replaceAll('.', '-')}-`
  const names = new Set<string>()
  walk(ast, (node) => {
    if (node.type !== 'Atrule' || !isKeyframes(node) || !node.prelude) return
    walk(node.prelude, (part) => {
      if (part.type !== 'Identifier' && part.type !== 'String') return
      const name = part.type === 'Identifier' ? ident.decode(part.name) : part.value
      names.add(name)
      if (part.type === 'Identifier') part.name = ident.encode(prefix + name)
      else part.value = prefix + name
    })
  })
  if (names.size > 0) {
    walk(ast, (node) => {
      if (node.type !== 'Declaration') return
      for (const part of animationNames(node)) {
        if (part.type === 'String') {
          if (names.has(part.value)) part.value = prefix + part.value
        } else if (part.type === 'Identifier') {
          const name = ident.decode(part.name)
          if (names.has(name)) part.name = ident.encode(prefix + name)
        }
      }
    })
  }
  const outside: string[] = []
  const inside: string[] = []
  ast.children.forEach((node) => {
    const outer = node.type === 'Atrule' && GLOBAL_RULES.has(atRuleName(node.name))
    ;(outer ? outside : inside).push(generate(node))
  })
  const scope = `@scope (${componentSelector(id, by)}) to (${PART_SELECTOR})`
  return `${outside.join('\n')}\n${scope} {\n${inside.join('\n')}\n}`
}
