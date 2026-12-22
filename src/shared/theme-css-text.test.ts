import { expect, it } from 'vitest'
import { keepTextOffTrust } from './theme-css-text'

const OFF = ':not(:where([data-kettu-trust],[data-kettu-trust] *))'

it('leaves css that writes no text as it is', () => {
  const css =
    '.a::before { content: ""; } .b { content: url(a.png); list-style: disc } .c::after { content: counter(n) }'
  expect(keepTextOffTrust(css)).toBe(css)
})

it.each([
  [".a::before{color:red;content:'x'}", `.a::before{color:red}.a${OFF}::before{content:"x"}`],
  ['.a:after,b{content:var(--x)}', `.a:after,b{}.a${OFF}:after,b${OFF}{content:var(--x)}`],
  ["li{list-style-type:'Allow '}", `li{}li${OFF}{list-style-type:"Allow "}`],
  [".a{&::before{content:'x'}color:red}", `.a{&::before{}&${OFF}::before{content:"x"}color:red}`],
  [
    ".a::before{@media (width>1px){content:'x';color:red}}",
    `.a::before{@media (width>1px){color:red}}.a${OFF}::before{@media (width>1px){content:"x"}}`,
  ],
  [".a::before{c\\6fntent:'x'}", `.a::before{}.a${OFF}::before{c\\6fntent:"x"}`],
])('keeps text off surfaces that ask for trust: %s', (css, expected) => {
  expect(keepTextOffTrust(css)).toBe(expected)
})

it('stops an animation that writes text there', () => {
  const css = "@keyframes a{from{content:'x'}}"
  const kept = keepTextOffTrust(css)
  expect(kept.startsWith(css)).toBe(true)
  expect(kept).toContain('[data-kettu-trust] *)::before')
  expect(kept).toContain('animation:none!important')
})
