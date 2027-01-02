import { expect, it } from 'vitest'
import { parseReplayedText, upgradeContext } from '../replayed-content'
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
  ['[[...slug]].tsx', 'file:///repo/%5B%5B...slug%5D%5D.tsx'],
  ['[draft.txt', 'file:///repo/%5Bdraft.txt'],
  ['draft (final.txt', 'file:///repo/draft%20(final.txt'],
  ['a((1).txt', 'file:///repo/a((1).txt'],
])('replays %s without consuming the next link', (name, uri) => {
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

it.each(['', ', [@next](file:///repo/next)'])(
  'keeps the outer parenthesis after a link%s',
  (next) => {
    const uri = 'file:///repo/draft%20(final.txt'
    const text = `See ([@draft (final.txt](${uri})${next}) now`
    expect(parseReplayedText(text, 'u', [], { patches: [], effects: [] })).toMatchObject([
      { text: 'See (' },
      { ref: { attachment: { uri } } },
      ...(next ? [{ text: ', ' }, { ref: { attachment: { uri: 'file:///repo/next' } } }] : []),
      { text: ') now' },
    ])
  },
)

it.each(['1)%20notes.txt', 'a%20((1)).txt', 'raw space.txt', '1) notes.txt', 'guide%20(2)'])(
  'preserves the full URI for %s',
  (file) => {
    const uri = `file:///repo/${file}`
    const inputs = userInputs([
      { type: 'resource', resource: { uri, mimeType: 'text/plain', text: 'sample' } },
      { type: 'resource_link', name: decodeURIComponent(file), uri },
    ])
    expect(inputs).toHaveLength(2)
    for (const [i, input] of inputs.entries()) {
      if (input.type !== 'text') throw new Error('Expected a file link')
      const parts = parseReplayedText(input.text, 'u', [], { patches: [], effects: [] })
      expect
        .soft(parts)
        .toMatchObject([{ ref: { attachment: { uri, sent: i === 0 ? 'embedded' : 'linked' } } }])
    }
  },
)

it('keeps prose after a raw-space URI', () => {
  const uri = 'file:///repo/a file.txt'
  const after = ' (see [docs](https://example.org))'
  const text = `[@alias](${uri})${after}`
  expect(parseReplayedText(text, 'u', [], { patches: [], effects: [] })).toMatchObject([
    { ref: { attachment: { uri, sent: 'linked' } } },
    { text: after },
  ])
})

it.each(['plain.txt', 'guide(2).txt', 'a((1)).txt'])(
  'keeps prose next to an aliased link to %s',
  (file) => {
    const uri = `file:///repo/${file}`
    const text = `[@alias](${uri})(note)`
    expect(parseReplayedText(text, 'u', [], { patches: [], effects: [] })).toMatchObject([
      { ref: { attachment: { name: 'alias', uri, sent: 'linked' } } },
      { text: '(note)' },
    ])
  },
)

it('keeps prose after a link with unmatched opening brackets', () => {
  const uri = 'file:///repo/%5B%5Bdraft'
  const after = ' prose ]](file:///other)'
  const text = `[@[[draft](${uri})${after}`
  expect(parseReplayedText(text, 'u', [], { patches: [], effects: [] })).toMatchObject([
    { ref: { attachment: { name: '[[draft', uri, sent: 'linked' } } },
    { text: after },
  ])
})

it.each([
  ['[draft.png', ' prose ](file:///other)'],
  ['[[draft.png', ' prose ]](file:///other)'],
])('keeps the image and prose after %s', (name, after) => {
  const text = `[@${name}](data:image/png;base64,AAAA)${after}`
  const out = { patches: [], effects: [] }
  expect(parseReplayedText(text, 'u', [], out)).toMatchObject([
    { ref: { attachment: { type: 'image', name, mimeType: 'image/png' } } },
    { text: after },
  ])
  expect(out.effects).toMatchObject([{ kind: 'replayImage', data: 'AAAA' }])
})

it('keeps trailing prose that ends with the same filename', () => {
  const uri = 'file:///repo/guide%20(2).txt'
  const after = ' (compare with backup/guide (2).txt)'
  const text = `[@guide (2).txt](${uri})${after}`
  expect(parseReplayedText(text, 'u', [], { patches: [], effects: [] })).toMatchObject([
    { ref: { attachment: { uri } } },
    { text: after },
  ])
})

it.each([
  ['a((1).txt', 'a((1).txt'],
  ['guide (2).txt', 'dir%20(v1/guide%20(2).txt'],
  ['alias', 'draft%20(final.txt'],
  ['alias', 'guide%20(2)'],
])('keeps the parentheses around %s pointing to %s', (name, path) => {
  const uri = `file:///repo/${path}`
  const text = `See ([@${name}](${uri})) now`
  expect(parseReplayedText(text, 'u', [], { patches: [], effects: [] })).toMatchObject([
    { text: 'See (' },
    { ref: { attachment: { name, uri } } },
    { text: ') now' },
  ])
})

it.each(['1)%20archive', '1)%20archive/subdir'])('matches a separate context under %s', (dir) => {
  const uri = `file:///repo/${dir}/notes.txt`
  const parts = parseReplayedText(`[@notes.txt](${uri})`, 'u', [], { patches: [], effects: [] })
  expect.soft(parts).toMatchObject([{ ref: { attachment: { uri, sent: 'linked' } } }])
  expect(upgradeContext(parts ?? [], `<context ref="${uri}">sample</context>`)).toMatchObject([
    { ref: { attachment: { uri, sent: 'embedded' } } },
  ])
})

it.each([
  ' (compare backup/notes.txt)',
  '[docs](https://example.org/notes.txt)',
  '(backup/notes.txt)',
])('keeps text after an alias ending in the same basename: %s', (after) => {
  const uri = 'file:///repo/other.txt'
  const text = `[@notes.txt](${uri})${after}`
  expect(parseReplayedText(text, 'u', [], { patches: [], effects: [] })).toMatchObject([
    { ref: { attachment: { uri } } },
    { text: after },
  ])
})

it.each([' here', '/other'])('keeps an unmatched closing parenthesis before %s', (after) => {
  const uri = 'file:///repo/1)%20notes.txt'
  const text = `See [@1) notes.txt](${uri})${after}`
  expect(parseReplayedText(text, 'u', [], { patches: [], effects: [] })).toMatchObject([
    { text: 'See ' },
    { ref: { attachment: { uri } } },
    { text: after },
  ])
})

it.each([
  ['See (', 'guide%20(2)', ' and notes) now'],
  ['See (', 'guide%20(2)', ' [note]) now'],
  ['See (', 'guide%20(2)', ' and [docs](https://example.org)) now'],
  ['See (', 'draft%20(final.txt', ') (optional) now'],
  ['(see ', 'draft%20(final.txt', ')'],
])('keeps prose around an alias in %s%s%s', (before, path, after) => {
  const uri = `file:///repo/${path}`
  const text = `${before}[@alias](${uri})${after}`
  expect(parseReplayedText(text, 'u', [], { patches: [], effects: [] })).toMatchObject([
    { text: before },
    { ref: { attachment: { uri } } },
    { text: after },
  ])
})

it('replays a multiline image without spanning lines in file links', () => {
  const before = 'See [@file](file:///repo/fi\nle) and '
  const text = `${before}[@photo.png](data:image/png;base64,AAAA\nBBBB) here`
  const out = { patches: [], effects: [] }
  expect(parseReplayedText(text, 'u', [], out)).toMatchObject([
    { text: before },
    { ref: { attachment: { type: 'image', name: 'photo.png', mimeType: 'image/png' } } },
    { text: ' here' },
  ])
  expect(out.effects).toMatchObject([{ kind: 'replayImage', data: 'AAAA\nBBBB' }])
})
