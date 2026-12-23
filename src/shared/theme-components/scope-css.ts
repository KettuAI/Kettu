// Keeps a component's style sheet to its own part of the interface.

import { generate, ident, parse, walk, type CssNode } from 'css-tree'

/** The attribute selector of a drawn component, which `Themed` puts on the element around it. */
export const componentSelector = (id: string, by: string): string =>
  `[data-kc="${id}"][data-kc-by="${by}"]`

/** Inside a component, what Kettu draws itself and its style sheet does not reach. */
export const PART_SELECTOR = '[data-kc-part]'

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
    node.type === 'Atrule' && /^(?:-webkit-)?keyframes$/i.test(node.name)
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
    const outer = node.type === 'Atrule' && GLOBAL_RULES.has(node.name.toLowerCase())
    ;(outer ? outside : inside).push(generate(node))
  })
  const scope = `@scope (${componentSelector(id, by)}) to (${PART_SELECTOR})`
  return `${outside.join('\n')}\n${scope} {\n${inside.join('\n')}\n}`
}
