// Text a theme's CSS writes, such as `content: '▸ '`, shows anywhere but on surfaces that ask the
// user to trust something: approvals, sign-in, installing and deleting. The words there are Kettu's.

import {
  clone,
  generate,
  ident,
  parse,
  walk,
  type Atrule,
  type Block,
  type CssNode,
  type Declaration,
  type Rule,
  type Selector,
} from 'css-tree'

/** Marks a surface that asks for trust while the theme draws it like everything else. */
export const TRUST_ATTRIBUTE = 'data-kettu-trust'

const TRUST = `[${TRUST_ATTRIBUTE}]`
const ELSEWHERE = `:not(:where(${TRUST}, ${TRUST} *))`
const WRITTEN =
  /^(?:content|list-style(?:-type)?|quotes|hyphenate-character|(?:-webkit-)?text-emphasis(?:-style)?|text-overflow)$/
const DRAWN = /^(?:url|src|(?:-webkit-)?image-set|image|cross-fade|.*-gradient|counters?)$/
const LEGACY_PSEUDO_ELEMENT = /^(?:before|after|first-letter|first-line)$/i
const nameOf = (name: string): string => ident.decode(name).toLowerCase()

/** Whether a declaration can put characters of the theme's on the page. */
function writes(node: Declaration): boolean {
  if (!WRITTEN.test(nameOf(node.property))) return false
  if (node.value.type !== 'Value') return true
  let found = false
  node.value.children.forEach((part) => {
    if (part.type === 'String') found ||= part.value.length > 0
    // `var()` and `attr()` may hold anything, and so may counters with text between them.
    else if (part.type === 'Function') {
      found ||=
        !DRAWN.test(nameOf(part.name)) || (nameOf(part.name) === 'counters' && hasText(part))
    }
  })
  return found
}

function hasText(node: CssNode): boolean {
  let found = false
  walk(node, (part) => {
    if (part.type === 'String' && /[\p{L}\p{N}]/u.test(part.value)) found = true
  })
  return found
}

/** Whether a rule's own declarations, at-rules inside it included, write text. */
const holdsText = (block: Block): boolean =>
  block.children.some((node) =>
    node.type === 'Declaration'
      ? writes(node)
      : node.type === 'Atrule' && node.block !== null && holdsText(node.block),
  )

/** Drops from a rule's own declarations, at-rules inside it included, those `drop` picks. */
function prune(block: Block, drop: (node: Declaration) => boolean, nested: boolean): boolean {
  let left = false
  block.children.forEach((node, item, list) => {
    if (node.type === 'Declaration') {
      if (drop(node)) list.remove(item)
      else left = true
    } else if (node.type === 'Atrule' && node.block) {
      if (prune(node.block, drop, nested)) left = true
      else list.remove(item)
    } else if (nested) list.remove(item)
    else left = true
  })
  return left
}

/** `selector` for everything but surfaces that ask for trust, at the same weight. */
function elsewhere(selector: Selector): void {
  const guard = parse(ELSEWHERE, { context: 'selector' }) as Selector
  const at = selector.children
    .toArray()
    .findIndex(
      (node) =>
        node.type === 'PseudoElementSelector' ||
        (node.type === 'PseudoClassSelector' && LEGACY_PSEUDO_ELEMENT.test(node.name)),
    )
  const nodes = selector.children.toArray()
  nodes.splice(at < 0 ? nodes.length : at, 0, ...guard.children.toArray())
  selector.children.fromArray(nodes)
}

const isKeyframes = (node: Atrule): boolean => /^(?:-[a-z]+-)?keyframes$/.test(nameOf(node.name))

/**
 * Takes what writes text out of an animation's steps, everywhere: a step has no selector to keep
 * it off a surface with. Says whether there was any.
 */
function stripSteps(steps: Block): boolean {
  let changed = false
  walk(steps, {
    visit: 'Declaration',
    enter(node, item, list) {
      if (!writes(node)) return
      list.remove(item)
      changed = true
    },
  })
  return changed
}

/** Drops what does not read as CSS, since nobody can say what it matches or writes. */
function dropUnread(ast: CssNode): boolean {
  let changed = false
  walk(ast, (node) => {
    if (node.type !== 'StyleSheet' && node.type !== 'Block') return
    node.children.forEach((child, item, list) => {
      if (child.type !== 'Raw' && !(child.type === 'Rule' && child.prelude.type === 'Raw')) return
      list.remove(item)
      changed = true
    })
  })
  return changed
}

export function keepTextOffTrust(css: string): string {
  const ast = parse(css, { parseCustomProperty: false })
  let changed = dropUnread(ast)
  walk(ast, {
    visit: 'Atrule',
    enter(node: Atrule) {
      if (node.block && isKeyframes(node) && stripSteps(node.block)) changed = true
    },
  })
  const made = new WeakSet<CssNode>()
  walk(ast, {
    visit: 'Rule',
    enter(rule: Rule, item, list) {
      if (made.has(rule)) return
      if (!holdsText(rule.block)) return
      changed = true
      const text = clone(rule) as Rule
      made.add(text)
      prune(text.block, (node) => !writes(node), true)
      prune(rule.block, writes, false)
      if (text.prelude.type === 'SelectorList') {
        text.prelude.children.forEach((selector) => {
          if (selector.type === 'Selector') elsewhere(selector)
        })
      }
      if (item.next) list.insertData(text, item.next)
      else list.appendData(text)
    },
  })
  return changed ? generate(ast) : css
}
