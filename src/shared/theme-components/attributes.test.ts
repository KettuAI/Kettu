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
