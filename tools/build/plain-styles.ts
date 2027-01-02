// Puts the styles of a page into their plain form (plain-selectors.ts) on their way into the build:
// the sheets once Tailwind and Vite are through with them, before their files are named by what is
// in them, and the styles the components in `components/affect` bring along as text. `pnpm dev`
// serves them as written, which means the same.

import type { Plugin } from 'vite'
import { plainSelectors, wideSelectors } from './plain-selectors.ts'
import { withoutFallbacks } from './style-fallbacks.ts'

/** What a selector of `wideSelectors` costs, and what to do about it. */
export const WIDE = {
  state:
    'has everything inside an element styled again when the pointer or the focus enters it, and ' +
    'inside every other one a rule asks that of',
  sibling: 'may have all that a new element comes into styled again, in any list of the page',
  remedy: 'Name what these rules change by a class at their end, or hover and new rows get slow:',
}

/** What a template holds that is no CSS: its values and its escapes. */
const HOLES = /\$\{(?:[^{}]|\{[^{}]*\})*\}|\\[\s\S]/g

/**
 * `code` with `change` applied to the styles in its templates marked as CSS. What a hole holds is
 * not known, so it is written as something no selector can have: a rule with one in it stays.
 */
export function inStyleText(code: string, change: (css: string) => string): string {
  return code.replace(/(?<=\/\* css \*\/ `)(?:\\[\s\S]|[^`\\])*/g, (text) => {
    const holes: string[] = []
    const css = text.replace(HOLES, (hole) => `%$${holes.push(hole) - 1}%`)
    return change(css).replace(/%\$(\d+)%/g, (_, at: string) => holes[Number(at)]!)
  })
}

/** `fallbacks: false` is for the desktop app, whose engine is known. */
export function plainStyles({ fallbacks }: { fallbacks: boolean }): Plugin[] {
  // What the tools before this step always leave some of.
  const count = { moved: 0, split: 0, text: 0, dropped: 0 }
  const wide: string[] = []
  const plain = (css: string): string => {
    const sheet = plainSelectors(css)
    count.moved += sheet.count.moved
    count.split += sheet.count.split
    return sheet.css
  }
  const look = (css: string, from: string): void => {
    for (const { selector, why } of wideSelectors(css)) {
      wide.push(`${from}: ${selector} ${WIDE[why]}.`)
    }
  }
  return [
    {
      name: 'kettu:plain-style-text',
      apply: 'build',
      enforce: 'pre',
      transform: {
        filter: { id: /[\\/]components[\\/]affect[\\/][^\\/?]+\.tsx$/, code: '/* css */' },
        handler(code, id) {
          const changed = inStyleText(code, (css) => {
            const text = plain(css)
            look(text, id)
            return text
          })
          if (changed === code) return null
          count.text++
          return { code: changed, map: null }
        },
      },
    },
    {
      name: 'kettu:plain-styles',
      apply: 'build',
      transform: {
        filter: { id: { include: /\.css(?:$|\?)/, exclude: /[?&](?:raw|url)\b/ } },
        handler(css) {
          const needed = fallbacks ? { css, dropped: 0 } : withoutFallbacks(css)
          count.dropped += needed.dropped
          return { code: plain(needed.css), map: null }
        },
      },
      generateBundle(_, bundle) {
        for (const file of Object.values(bundle)) {
          if (file.type === 'asset' && file.fileName.endsWith('.css')) {
            look(Buffer.from(file.source).toString(), file.fileName)
          }
        }
        if (wide.length > 0) this.error([WIDE.remedy, ...wide].join('\n'))
        const idle = Object.entries(count).filter(
          ([kind, n]) => !n && (kind !== 'dropped' || !fallbacks),
        )
        if (idle.length > 0) {
          this.error(
            `Nothing to rewrite in the styles (${idle.map(([kind]) => kind).join(', ')}): the tools before this step write them another way now.`,
          )
        }
      },
    },
  ]
}
