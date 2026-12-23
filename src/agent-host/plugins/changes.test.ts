import { expect, it } from 'vitest'
import { changedItems } from './changes'
import { readPackage } from './package'

const WORKFLOW = `format: 1
name: Quick fix
steps:
  - id: fix
    name: Fix
    prompt: Fix it.
    outcomes:
      - name: Done
        end: done
`

const FILES: Record<string, string> = {
  'plugin.json': JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: 'review-kit',
    version: '1.0.0',
    extensions: { 'sh.kettu': { format: 1 } },
  }),
  'skills/review/SKILL.md': '---\nname: review\ndescription: Reviews.\n---\nReview.\n',
  'skills/review/notes.md': 'Notes.',
  'sh.kettu/commands/ship.md': '---\ndescription: Ships it.\n---\nShip.',
  'sh.kettu/roles/reviewer.md': '---\ndescription: Reviews.\n---\nBe strict.',
  'sh.kettu/workflows/quick.yaml': WORKFLOW,
}

const read = (files: Record<string, string>, run: string[] = []) =>
  readPackage(
    Object.entries(files).map(([path, text]) => ({
      path,
      data: Buffer.from(text),
      mode: run.includes(path) ? 0o100755 : 0o100644,
    })),
    '1.0.0',
  )

const names = (files: Record<string, string>, run?: string[]): string[] =>
  changedItems(read(FILES), read(files, run)).map((item) => `${item.kind} ${item.name}`)

it('finds nothing in the same files, or in a change to anything else', () => {
  expect(names(FILES)).toEqual([])
  expect(names({ ...FILES, 'README.md': 'Hello.' })).toEqual([])
  const fewer = { ...FILES }
  delete fewer['sh.kettu/roles/reviewer.md']
  expect(names(fewer)).toEqual([])
})

it.each([
  ['skills/review/SKILL.md', 'skill review'],
  ['skills/review/notes.md', 'skill review'],
  ['sh.kettu/commands/ship.md', 'command ship'],
  ['sh.kettu/roles/reviewer.md', 'role reviewer'],
  ['sh.kettu/workflows/quick.yaml', 'workflow quick'],
])('finds a change to %s under the same name', (file, item) => {
  expect(names({ ...FILES, [file]: `${FILES[file]}\n` })).toEqual([item])
})

it('finds a new item, a file added to a skill, and one that may now run', () => {
  expect(names({ ...FILES, 'sh.kettu/commands/undo.md': 'Undo.' })).toEqual(['command undo'])
  expect(names({ ...FILES, 'skills/review/run.sh': 'true' })).toEqual(['skill review'])
  expect(names(FILES, ['skills/review/notes.md'])).toEqual(['skill review'])
})

it('counts everything as new when the version in place cannot be read', () => {
  expect(changedItems(null, read(FILES))).toHaveLength(4)
})
