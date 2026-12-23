import { expect, it } from 'vitest'
import { paintOf, styleOf } from './attributes'

it('drops a style that could load something, however it is written', () => {
  for (const style of [
    'background: url(https://example.com/a.png)',
    'background: URL("//example.com")',
    'background: url\n(//example.com)',
    'background: \\75rl(//example.com)',
    'background: image-set("//example.com" 1x)',
    'background: image("//example.com")',
    '--x: url(//example.com)',
    'width: calc(1px); --x: a}b{background:url(x)',
  ]) {
    expect(JSON.stringify(styleOf(style)), style).not.toMatch(/url|example|75rl/i)
  }
  expect(styleOf('--x: 1px; flex-grow: 2; -webkit-line-clamp: 3; color: rgb(0 0 0 / 50%)')).toEqual(
    {
      '--x': '1px',
      flexGrow: '2',
      WebkitLineClamp: '3',
      color: 'rgb(0 0 0 / 50%)',
    },
  )
})

it('keeps a declaration however deep its parentheses go', () => {
  expect(styleOf('width: calc(min(100%, max(10px, var(--w)))); color: red')).toEqual({
    width: 'calc(min(100%, max(10px, var(--w))))',
    color: 'red',
  })
  expect(
    styleOf(
      'background: linear-gradient(to right, var(--a), color-mix(in oklch, var(--b) 50%, transparent)); padding: 4px',
    ),
  ).toEqual({
    background:
      'linear-gradient(to right, var(--a), color-mix(in oklch, var(--b) 50%, transparent))',
    padding: '4px',
  })
  expect(
    styleOf('border: 1px solid oklch(from var(--ink) l c h / calc(var(--o) * 100%)); color: red'),
  ).toEqual({
    border: '1px solid oklch(from var(--ink) l c h / calc(var(--o) * 100%))',
    color: 'red',
  })
  expect(styleOf('--x: calc(min(1px, max(2px, 3px))); --y: 4px')).toEqual({
    '--x': 'calc(min(1px, max(2px, 3px)))',
    '--y': '4px',
  })
})

it('splits a style only at a semicolon of its own', () => {
  expect(styleOf(`--a: "x;)y"; --b: f(";)" (';(')); --c: 1 /* ; ' ( */; color: red`)).toEqual({
    '--a': '"x;)y"',
    '--b': `f(";)" (';('))`,
    '--c': "1 /* ; ' ( */",
    color: 'red',
  })
})

it('drops only the declaration whose parentheses or quotes do not match', () => {
  for (const broken of [
    'width: calc((1px)',
    'width: calc(1px))',
    'width: calc(color: blue',
    'content: "a',
    "content: 'a",
    'width: f("a)',
  ]) {
    expect(styleOf(`top: 0; ${broken}; color: red`), broken).toEqual({ top: '0', color: 'red' })
    expect(styleOf(`top: 0; ${broken}`), broken).toEqual({ top: '0' })
  }
})

it('finds what could load something at any depth, and behind quotes, escapes and comments', () => {
  for (const value of [
    'f(f(f(f(url(//example.com)))))',
    'f(f(f(image-set("//example.com" 1x))))',
    'f(f(f(\\75rl(//example.com))))',
    'f(")" url(//example.com))',
    '/* ; */ url(//example.com)',
    "url(//example.com/it's;a)",
    'url(//example.com/a(b;c)',
    'url(//example.com/\\);a)',
    'url(/*;//example.com)',
    '"\\";url(//example.com)"',
  ]) {
    for (const name of ['background', '--x']) {
      expect(styleOf(`top: 0; ${name}: ${value}; color: red`), value).toEqual({
        top: '0',
        color: 'red',
      })
    }
  }
})

it('reads a long or deep style in one pass', () => {
  const many = 200_000
  const deep = `${'('.repeat(many)}1px${')'.repeat(many)}`
  expect(styleOf(`--x: ${deep}; color: red`)).toEqual({ '--x': deep, color: 'red' })
  for (const piece of [
    'a:(;',
    'a:);',
    'a:";',
    "a:';",
    'a:url(;',
    'a:/*;',
    'a:"\\";',
    'a:(;)',
    '\\',
  ]) {
    const started = performance.now()
    styleOf(piece.repeat(many))
    expect(performance.now() - started, piece).toBeLessThan(2_000)
  }
}, 30_000)

it('points a paint only at a shape of the same template', () => {
  expect(paintOf('url(#glow)', 'k1-')).toBe('url(#k1-glow)')
  expect(paintOf("url('#glow')", 'k1-')).toBe('url(#k1-glow)')
  expect(paintOf('none', 'k1-')).toBe('none')
  expect(paintOf('var(--ink)', 'k1-')).toBe('var(--ink)')
  for (const paint of [
    'url(https://example.com/a.svg#b)',
    'url(//example.com#b)',
    'URL(#glow) url(//example.com)',
    'var(--x, url(//example.com))',
    'u\\72l(//example.com)',
  ]) {
    expect(paintOf(paint, 'k1-'), paint).toBeNull()
  }
})
