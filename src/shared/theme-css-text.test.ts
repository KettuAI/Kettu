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

it.each([
  ["@keyframes a{from{content:'x';color:red}}", '@keyframes a{from{color:red}}'],
  ["@KEYFRAMES a{0%,100%{CONTENT:'x'!important}}", '@KEYFRAMES a{0%,100%{}}'],
  ["@-webkit-keyframes a{to{content:'x'}}", '@-webkit-keyframes a{to{}}'],
  ["@\\6b eyframes a{to{c\\6fntent:'x'}}", '@\\6b eyframes a{to{}}'],
  [
    "@media all{@supports (color:red){@keyframes a{to{content:'x'}}}}",
    '@media all{@supports (color:red){@keyframes a{to{}}}}',
  ],
  ["@keyframes a{to{@media all{content:'x'}}}", '@keyframes a{to{@media all{}}}'],
  ["@keyframes a{@media all{to{content:'x'}}}", '@keyframes a{@media all{to{}}}'],
  ["@keyframes a{to{list-style:'x';opacity:1}}", '@keyframes a{to{opacity:1}}'],
  [
    "@keyframes a{to{list-style-type:'x';-webkit-text-emphasis:'x';text-overflow:'x';quotes:'x' 'y'}}",
    '@keyframes a{to{}}',
  ],
])('takes text out of the steps of an animation: %s', (css, expected) => {
  expect(keepTextOffTrust(css)).toBe(expected)
})

it('leaves an animation that writes no text as it is', () => {
  const css = '@keyframes a{from{content:"";opacity:0}to{list-style:disc;rotate:1turn}}'
  expect(keepTextOffTrust(css)).toBe(css)
})

it('drops a rule whose selector does not read', () => {
  expect(keepTextOffTrust('b{color:red}} .a{color:blue}')).toBe('b{color:red}')
})
