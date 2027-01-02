import { expect, it } from 'vitest'
import { parseComposerContent } from './composer-content'

it('takes for a composer only what one holds', () => {
  const files = { kind: 'files', projectPath: '/p', files: [{ path: 'src', folder: true }] }
  const side = { kind: 'side', text: 'An answer', name: 'Side', what: 'answer' }
  for (const content of [
    { kind: 'text', text: 'Hello' },
    { kind: 'quote', text: '> Hello' },
    files,
    { ...files, files: [], text: '@a.ts#L4' },
    { kind: 'artifact', id: 'art_1' },
    side,
    { ...side, what: 'summary', other: 'The whole' },
  ]) {
    expect(parseComposerContent({ ...content, more: 1 })).toEqual(content)
  }
  for (const value of [
    null,
    'Hello',
    { kind: 'text', text: '' },
    { kind: 'text', text: 4 },
    { kind: 'script', text: 'Hello' },
    { ...files, projectPath: null },
    { ...files, files: [{ path: 4 }] },
    { kind: 'artifact', id: '' },
    { ...side, name: '' },
    { ...side, what: 'whole' },
  ]) {
    expect(parseComposerContent(value)).toBeNull()
  }
})

it('cuts what is too long to send on', () => {
  const content = parseComposerContent({ kind: 'text', text: 'x'.repeat(1_000_001) })
  expect(content).toEqual({ kind: 'text', text: 'x'.repeat(1_000_000) })
})
