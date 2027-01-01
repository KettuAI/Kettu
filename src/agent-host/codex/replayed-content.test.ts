import { expect, it } from 'vitest'
import { parseReplayedText } from '../replayed-content'
import { userInputs } from './turn-helpers'

it('replays embedded and linked files with delimiters in their names', () => {
  const guide = 'file:///repo/guide%20(2).txt'
  const slug = 'file:///repo/%5Bslug%5D.tsx'
  const inputs = userInputs([
    { type: 'resource', resource: { uri: guide, mimeType: 'text/plain', text: 'sample content' } },
    { type: 'resource_link', uri: slug, name: '[slug].tsx' },
  ])
  const links = inputs.map((input) => (input.type === 'text' ? input.text : '')).join(' and ')
  const before = 'See [docs](https://example.org) ('
  const after = ') <context ref="file:///other">keep</context>'
  const parts = parseReplayedText(before + links + after, 'u', [], { patches: [], effects: [] })
  expect(parts).toMatchObject([
    { type: 'text', text: before },
    { ref: { attachment: { name: 'guide (2).txt', uri: guide, sent: 'embedded' } } },
    { type: 'text', text: ' and ' },
    { ref: { attachment: { name: '[slug].tsx', uri: slug, sent: 'linked' } } },
    { type: 'text', text: after },
  ])
})

it.each([
  ['[draft.txt', 'file:///repo/%5Bdraft.txt'],
  ['draft (final.txt', 'file:///repo/draft%20(final.txt'],
])('replays a file with an unmatched opening delimiter in %s', (name, uri) => {
  const [input] = userInputs([{ type: 'resource_link', name, uri }])
  if (input?.type !== 'text') throw new Error('Expected a file link')
  const text = `See ${input.text} and [@next](file:///repo/next) now`
  const parts = parseReplayedText(text, 'u', [], { patches: [], effects: [] })
  expect(parts).toMatchObject([
    { type: 'text', text: 'See ' },
    { ref: { attachment: { name, uri, sent: 'linked' } } },
    { type: 'text', text: ' and ' },
    { ref: { attachment: { name: 'next', uri: 'file:///repo/next' } } },
    { type: 'text', text: ' now' },
  ])
})
