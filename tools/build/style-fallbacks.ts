// Takes out the colors Tailwind writes for browsers that cannot mix any. Before each `color-mix()`
// it puts a plain color, and the mixed one into an `@supports` that the desktop app's engine always
// meets, so there the plain one never shows. Only for that build: the web client's browsers may
// need it.

import type { CssNode, Rule } from 'css-tree'
import { parseSheet, textOf } from './plain-selectors.ts'

/** What Tailwind asks for, without the spaces. */
const MET = new Set([
  '(color:color-mix(in lab,red,red))',
  '(background-image:linear-gradient(in lab,red,red))',
])

/** A part of the sheet to leave out. */
type Cut = [from: number, to: number]

const startOf = (node: CssNode): number => node.loc!.start.offset
const endOf = (node: CssNode): number => node.loc!.end.offset

/** What `rule`, right after `fallback` and for the same elements, says again and so has the last word on. */
function overruled(css: string, rule: Rule, fallback: Rule): Cut[] {
  if (textOf(css, rule.prelude) !== textOf(css, fallback.prelude)) return []
  const named = (node: CssNode): string | null =>
    node.type === 'Declaration' ? `${node.property}!${node.important}` : null
  const said = new Set(rule.block.children.toArray().map(named))
  const all = fallback.block.children.toArray()
  const cuts = all.flatMap((node, i): Cut[] => {
    const name = named(node)
    if (name === null || !said.has(name)) return []
    return [[startOf(node), all[i + 1] ? startOf(all[i + 1]!) : endOf(fallback.block) - 1]]
  })
  return cuts.length === all.length ? [[startOf(fallback), endOf(fallback)]] : cuts
}

export function withoutFallbacks(css: string): { css: string; dropped: number } {
  const cuts: Cut[] = []
  let dropped = 0
  const enter = (group: CssNode): void => {
    if (group.type !== 'StyleSheet' && group.type !== 'Block') return
    let before: CssNode | null = null
    group.children.forEach((node) => {
      if (node.type === 'Atrule' && node.block) {
        const asked = node.prelude ? textOf(css, node.prelude).replace(/([:,(])\s+/g, '$1') : ''
        if (node.name === 'supports' && MET.has(asked)) {
          const first = node.block.children.first
          if (before?.type === 'Rule' && first?.type === 'Rule') {
            cuts.push(...overruled(css, first, before))
          }
          cuts.push([startOf(node), startOf(node.block) + 1])
          cuts.push([endOf(node.block) - 1, endOf(node)])
          dropped++
        }
        enter(node.block)
      }
      before = node
    })
  }
  enter(parseSheet(css))
  let kept = ''
  let at = 0
  for (const [from, to] of cuts.sort((a, b) => a[0] - b[0])) {
    kept += css.slice(at, from)
    at = to
  }
  return { css: kept + css.slice(at), dropped }
}
