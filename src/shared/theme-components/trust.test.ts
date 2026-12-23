import { expect, it } from 'vitest'
import { parseTemplate } from './template'
import { trustedText } from './trust'

const shown = (html: string) => {
  const node = parseTemplate(html).children[0]!
  if (node.type !== 'text') throw new Error('not text')
  const kept = trustedText(node.value)
  return kept === null ? null : kept === node.value ? 'all' : kept
}

it.each([
  ['{title}', 'all'],
  ['[ {title} ]', 'all'],
  ['{size | bytes}', 'all'],
  ['{a.b ? title : other}', 'all'],
  ['Safe', null],
  ["{'Allow'}", null],
  ['{title | cut(5)}', null],
  ["{ok ? title : 'Fine'}", null],
  ['{ok ? size | bytes : title}', 'all'],
  ['{ok ? title | cut(5) : other}', null],
  ["{title + '!'}", null],
])('shows only words of Kettu where trust is asked for: %s', (html, expected) => {
  expect(shown(html)).toBe(expected)
})

it('leaves out only the words that are not', () => {
  expect(shown('Really safe: {title}')).toEqual([expect.objectContaining({ name: 'title' })])
})
