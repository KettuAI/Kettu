import { describe, expect, it } from 'vitest'
import { validateThemeCss } from '../theme-css'
import { scopeComponentCss } from './scope-css'

const scoped = (css: string): string => scopeComponentCss(css, 'composer.foot', 'gauge')

describe('a component’s style sheet', () => {
  it('matches only inside its own part, and not inside what Kettu draws there', () => {
    expect(scoped('.a { color: red } body { color: blue }')).toBe(
      '\n@scope ([data-kc="composer.foot"][data-kc-by="gauge"]) to ([data-kc-part]) {\n' +
        '.a{color:red}\nbody{color:blue}\n}',
    )
  })

  it('keeps its animations apart from the page’s', () => {
    const css = scoped(
      '@keyframes spin { to { rotate: 1turn } } .a { animation: spin 1s linear } .b { animation-name: other }',
    )
    expect(css).toMatch(/^@keyframes kc-gauge-composer-foot-spin\{/)
    expect(css).toContain('animation:kc-gauge-composer-foot-spin 1s linear')
    expect(css).toContain('animation-name:other')
  })

  it('cannot close its scope: such a sheet is refused before it is used', () => {
    for (const css of ['} body { color: red }', '.a { color: red } } body { color: red } .b {']) {
      const checked = validateThemeCss(css, new Map())
      // Either refused, or still whole inside the scope once written out again.
      if (!checked.ok) continue
      const text = scoped(css)
      let depth = 0
      const inside = text.slice(text.indexOf('{') + 1, text.lastIndexOf('}'))
      for (const mark of inside) {
        if (mark === '{') depth++
        else if (mark === '}') depth--
        expect(depth).toBeGreaterThanOrEqual(0)
      }
    }
  })
})
