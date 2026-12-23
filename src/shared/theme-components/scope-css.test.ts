import { describe, expect, it } from 'vitest'
import { validateThemeCss } from '../theme-css'
import { checkComponent, componentNotes } from './files'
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

  const names = '@keyframes spin{}@keyframes "in out"{}@keyframes ease{}@keyframes none{}'
  const mine = 'kc-gauge-composer-foot-'
  it.each([
    ['animation-name:"spin"', `animation-name:"${mine}spin"`],
    ['animation:"in out" 1s', `animation:"${mine}in out"1s`],
    ['-webkit-animation:spin 1s', `-webkit-animation:${mine}spin 1s`],
    ['animation-name:spin,other,"in out"', `animation-name:${mine}spin,other,"${mine}in out"`],
    ['animation-name:ease', `animation-name:${mine}ease`],
    // A keyword first sets its own value; what is left over is the name, once in each item.
    ['animation:1s ease', 'animation:1s ease'],
    ['animation:ease 1s ease', `animation:ease 1s ${mine}ease`],
    ['animation:EASE 1s spin', `animation:EASE 1s ${mine}spin`],
    ['animation:1s linear ease', `animation:1s linear ${mine}ease`],
    ['animation:spin 1s ease spin', `animation:${mine}spin 1s ease spin`],
    [
      'animation:spin 1s ease,ease 2s,2s ease ease both',
      `animation:${mine}spin 1s ease,ease 2s,2s ease ${mine}ease both`,
    ],
    [
      'animation:1s cubic-bezier(0,0,1,1) ease,spin 1s ease',
      `animation:1s cubic-bezier(0,0,1,1) ${mine}ease,${mine}spin 1s ease`,
    ],
    ['animation:steps(2,end) 1s ease', `animation:steps(2,end) 1s ${mine}ease`],
    ['animation:var(--spin) 1s spin', `animation:var(--spin) 1s ${mine}spin`],
    ['animation:spin var(--t,1s) ease', `animation:${mine}spin var(--t,1s) ease`],
    ['animation:none', 'animation:none'],
    ['animation:none none 1s', 'animation:none none 1s'],
    ['animation-name:none', 'animation-name:none'],
    ['animation-timing-function:ease', 'animation-timing-function:ease'],
  ])('names an animation as CSS reads it: %s', (given, written) => {
    expect(scoped(`${names}.a{${given}}`)).toContain(`.a{${written}}`)
  })

  it('leaves a custom property alone that an animation has the name of', () => {
    expect(scoped('@keyframes --x{}.a{animation:var(--x) 1s --x}')).toContain(
      `.a{animation:var(--x) 1s ${mine}--x}`,
    )
  })

  it('advises against a keyword as an animation’s name, and still takes the style', () => {
    const css = '@keyframes spin{}\n@keyframes ease{}\n@keyframes "None"{}'
    const source = { id: 'composer.foot', html: '<b>a</b>', css } as const
    expect(checkComponent(source, new Map())).toEqual([])
    const note = { file: 'components/composer.foot.css', code: 'keyframes-keyword', hint: true }
    expect(componentNotes(source, new Map(), new Map())).toEqual([
      { ...note, line: 2, detail: 'ease' },
      { ...note, line: 3, detail: 'None' },
    ])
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

  it.each([
    ['@property --kc-composer-foot-turn', []],
    ['@media all { @property --kc-composer-foot-turn', []],
    ['@property --bg-app', ['--bg-app']],
    ['@PROPERTY --bg-app', ['--bg-app']],
    ['@pr\\6fperty --bg-app', ['--bg-app']],
    ['@property --\\62 g-app', ['--bg-app']],
    ['@media all { @layer x { @property --bg-app', ['--bg-app']],
    ['@property --kc-composer-send-turn', ['--kc-composer-send-turn']],
    ['@property --KC-composer-foot-turn', ['--KC-composer-foot-turn']],
    ['@property --kc-composer-foot-', ['--kc-composer-foot-']],
    ['@property', ['']],
  ])('registers only properties named after its own part: %s', (rule, refused) => {
    const open = rule.split('{').length
    const css = `${rule} { syntax: '<angle>'; inherits: false; initial-value: 0deg ${'}'.repeat(open)}`
    const problems = checkComponent({ id: 'composer.foot', html: '<b>a</b>', css }, new Map())
    expect(problems).toEqual(
      refused.map((detail) => ({
        file: 'components/composer.foot.css',
        line: 1,
        code: 'css-property',
        detail,
      })),
    )
  })

  it('names what stands for the whole page however it is written', () => {
    const css = scoped('@\\6b eyframes spin { to { rotate: 1turn } } .a { animation: spin 1s }')
    expect(css).toContain('eyframes kc-gauge-composer-foot-spin{')
    expect(css.indexOf('eyframes')).toBeLessThan(css.indexOf('@scope'))
  })
})
