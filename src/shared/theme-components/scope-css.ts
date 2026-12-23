// Keeps a component's style sheet to its own part of the interface.

import { generate, ident, parse, walk, type CssNode } from 'css-tree'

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

/**
 * `css`, already checked, matching only inside the component it belongs to. Its animations are
 * renamed, so one theme's `spin` never plays in another part of the page.
 */
export function scopeComponentCss(css: string, id: string, by: string): string {
  const ast = parse(css)
  if (ast.type !== 'StyleSheet') return ''
  const prefix = `kc-${by}-${id.replaceAll('.', '-')}-`
  const names = new Set<string>()
  const isKeyframes = (node: CssNode): boolean =>
    node.type === 'Atrule' && /^(?:-webkit-)?keyframes$/.test(atRuleName(node.name))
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
    walk(ast, function (node) {
      if (node.type !== 'Identifier' || !this.declaration) return
      const property = this.declaration.property.toLowerCase()
      if (!/^(?:-webkit-)?animation(?:-name)?$/.test(property)) return
      const name = ident.decode(node.name)
      if (names.has(name)) node.name = ident.encode(prefix + name)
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
