// What the build may write another way in the styles. Each name is a rule it follows, and the
// selectors are ones the styles are made of: a wrong rewrite shows only as a look that is gone.

import { describe, expect, it } from 'vitest'
import { plainSelector, plainSelectors, wideSelectors } from '../../tools/build/plain-selectors.ts'
import { inStyleText } from '../../tools/build/plain-styles.ts'
import { withoutFallbacks } from '../../tools/build/style-fallbacks.ts'

const plain = (source: string): string[] | null => plainSelector(source)?.selectors ?? null

describe('an :is() with ancestors in it goes before the element', () => {
  it.each([
    [
      '.group-hover\\/card\\:block:is(:where(.group\\/card):hover *)',
      ':where(.group\\/card):hover .group-hover\\/card\\:block',
    ],
    ['.shimmer:is([data-theme=dark] *):hover', '[data-theme=dark] .shimmer:hover'],
    ['.a:is(:where(.group)[data-open] *):after', ':where(.group)[data-open] .a:after'],
    ['.a:is(:where(.group)[data-open] *)>svg', ':where(.group)[data-open] .a>svg'],
    ['.a:is(:where(.peer):disabled~*)', ':where(.peer):disabled~.a'],
    [':is(.\\*\\:x>*)[data-slot=alert]', '.\\*\\:x>[data-slot=alert]'],
  ])('%s', (source, result) => expect(plain(source)).toEqual([result]))

  it('a :where() keeps both halves in one, which weigh nothing there', () => {
    expect(plain('.phone\\:block:where(:root[data-client=web] *)')).toEqual([
      ':where(:root[data-client=web]) .phone\\:block',
    ])
    expect(plain(':where(.space-y-2>:not(:last-child))')).toEqual([
      ':where(.space-y-2)>:where(:not(:last-child))',
    ])
  })

  it('of two, the one that asks for the pointer or the focus goes', () => {
    expect(plain('.a:where(:root:not([data-still]) *):is(:where(.group):hover *):hover')).toEqual([
      ':where(.group):hover .a:where(:root:not([data-still]) *):hover',
    ])
  })

  it('stays behind another compound, which may stand on either side of the ancestor', () => {
    expect(plain('.row .a:is(:where(.group):hover *)')).toBeNull()
  })

  it('stays when element and list each name a type, as no element has two', () => {
    expect(plain('button:is(.group:hover a)')).toBeNull()
  })

  it('stays in a nested rule, which starts at its parent', () => {
    expect(plainSelectors('.a{&:is(.group:hover *){top:0}}').count.moved).toBe(0)
  })
})

describe('a list at the end becomes one selector for each of its arguments', () => {
  it.each([
    ['.ui-x :is(.a,.b)', ['.ui-x .a', '.ui-x .b']],
    ['.ui-x>:is(.a,[data-b]):hover', ['.ui-x>.a:hover', '.ui-x>[data-b]:hover']],
    ['.ui-x :is(h2,p):last-child:after', ['.ui-x h2:last-child:after', '.ui-x p:last-child:after']],
    [':is(.a,.b) :is(.c,.d)', [':is(.a,.b) .c', ':is(.a,.b) .d']],
    ['.ui-x :is(.a .b,.c .d)', ['.ui-x :is(.a .b)', '.ui-x :is(.c .d)']],
    ['.ui-x :where(.a,#b)', ['.ui-x :where(.a)', '.ui-x :where(#b)']],
  ])('%s', (source, result) => expect(plain(source)).toEqual(result))

  it('stays when its arguments weigh differently, since each weighs as the heaviest', () => {
    expect(plain('.ui-x :is(.a,svg)')).toBeNull()
    expect(plain('.ui-x :is(.a,.b.c)')).toBeNull()
  })

  it('stays when an argument names nothing the browser files a rule by', () => {
    expect(plain('.ui-x :is(.a,:hover)')).toBeNull()
  })

  it('stays when the element has a name besides, which the rule is filed by already', () => {
    expect(plain('.ui-x .row:is(.a,.b)')).toBeNull()
  })

  it('stays with :has() in it, which the build puts back into one :is() for older browsers', () => {
    expect(plain('.ui-x :is(.a,.b):has(.c)')).toBeNull()
  })

  it('stays above twelve, each of which is matched on its own', () => {
    const names = (n: number): string => Array.from({ length: n }, (_, i) => `.a${i}`).join()
    expect(plain(`.ui-x :is(${names(12)})`)).toHaveLength(12)
    expect(plain(`.ui-x :is(${names(13)})`)).toBeNull()
  })

  it('stays with a selector a browser may not know, which :is() forgives and a list does not', () => {
    expect(plain('.ui-x :is(.a:-moz-full-screen,.b:hover)')).toBeNull()
    expect(plain('.a:is(.group::part(x) *)')).toBeNull()
  })
})

describe('a `*` before a sibling becomes "not the first child"', () => {
  it.each([
    ['.text>*+*', '.text>:where(:not(:first-child))'],
    ['.card>*+.rows>:first-child', '.card>.rows:where(:not(:first-child))>:first-child'],
    ['.card *~p:before', '.card p:where(:not(:first-child)):before'],
  ])('%s', (source, result) => expect(plain(source)).toEqual([result]))

  it('stays after a sibling, which makes it count places', () => {
    expect(plain('.a+*+.b')).toBeNull()
  })
})

describe('a sheet', () => {
  it('keeps its rules, their order and everything else in it as it is', () => {
    const sheet = (a: string, b: string): string =>
      `@layer u{.x{top:0}${a}{top:1px}}/* :is(.a,.b) */@media (width>=1px){${b}{inset:0}}` +
      `@keyframes k{0%{top:0}}@scope (.s){.t :is(.a,.b){top:0}}.y{background:url("a,b{}:is(")}`
    const { css, count } = plainSelectors(sheet('.a:is(.g:hover *),.c', '.p :is(.a,.b)'))
    expect(css).toBe(sheet('.g:hover .a,.c', '.p .a,.p .b'))
    expect(count).toEqual({ moved: 1, after: 0, split: 1 })
  })

  it('is the same after a second time', () => {
    const once = plainSelectors('.a:is(.g:hover *),.p :is(.a,.b),.p>*+*{top:0}').css
    expect(plainSelectors(once).css).toBe(once)
  })

  it('in the text of a component keeps the values and escapes of its template', () => {
    const code =
      'a = /* css */ `.p :is(.a, .b) { top: ${x}; content: "\\\\201C" }`; b = `:is(.a, .b)`'
    expect(inStyleText(code, (css) => plainSelectors(css).css)).toBe(
      'a = /* css */ `.p .a,.p .b { top: ${x}; content: "\\\\201C" }`; b = `:is(.a, .b)`',
    )
  })

  it('in the text of a component keeps a rule with a value in its selector', () => {
    for (const rule of ['${x} .p :is(.a, .b) {}', '.p :is(.a, .b)${f({ x: 1 })} {}']) {
      const code = `a = /* css */ \`${rule}\``
      expect(inStyleText(code, (css) => plainSelectors(css).css)).toBe(code)
    }
  })
})

describe('a rule costs the whole page', () => {
  const why = (selector: string): string | undefined => wideSelectors(`${selector}{top:0}`)[0]?.why

  it('when the pointer or the focus enters an element and it names nothing in there', () => {
    expect(why('.group:hover *')).toBe('state')
    expect(why('.a:is(:where(.group):hover *)')).toBe('state')
    expect(why('.group:focus-within>:first-child')).toBe('state')
    expect(why('.group:is(:hover,[data-on])~span')).toBe('state')
    expect(why('.a:not(.group:hover *)')).toBe('state')
    expect(why('.group:hover>.b')).toBeUndefined()
    expect(why('.group:hover :is(svg,.b)')).toBeUndefined()
  })

  it('when it may be after any element, or after one it knows by no more than its type', () => {
    expect(why('.head+*')).toBe('sibling')
    expect(why('.head~:not(.b)')).toBe('sibling')
    expect(why('.card:is(.head+*)')).toBe('sibling')
    expect(why(':root[data-dense] .head+*')).toBe('sibling')
    expect(why('.card h2+*')).toBe('sibling')
    expect(why('.card .head+*')).toBeUndefined()
    expect(why('.card h2[data-level]+*')).toBeUndefined()
    expect(why('.head+.b')).toBeUndefined()
  })

  it('also when the rule around it is what makes it so', () => {
    const css = '.a{&:hover{.b{top:0}>*{top:0}}}.c,:root{.head+*{top:0}}'
    expect(wideSelectors(css).map(({ selector, why }) => [selector, why])).toEqual([
      ['>*', 'state'],
      ['.head+*', 'sibling'],
    ])
  })
})

describe('the color for browsers that mix none', () => {
  const MIXED = '@supports (color:color-mix(in lab, red, red))'

  it('goes when the mixed one right after it says the same of the same elements', () => {
    expect(
      withoutFallbacks(`.a{color:red;top:0}${MIXED}{.a{color:color-mix(in oklab, red, blue)}}`),
    ).toEqual({ css: '.a{top:0}.a{color:color-mix(in oklab, red, blue)}', dropped: 1 })
  })

  it('stays when that is for other elements, more important or another property', () => {
    for (const before of ['.b{color:red}', '.a{color:red!important}', '.a{border-color:red}']) {
      expect(withoutFallbacks(`${before}${MIXED}{.a{color:blue}}`).css).toBe(
        `${before}.a{color:blue}`,
      )
    }
  })

  it('stays where it is asked for anything else', () => {
    const css = '.a{color:red}@supports not (color:color-mix(in lab, red, red)){.a{color:blue}}'
    expect(withoutFallbacks(css)).toEqual({ css, dropped: 0 })
  })
})
