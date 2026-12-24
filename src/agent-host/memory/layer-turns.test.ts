import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { MemorySource } from '@shared/memory'
import { BuiltinMarkdownDriver } from './builtin-driver'
import { MemoryService } from './service'

const BY: MemorySource = { agentId: null, sessionId: null }
const GLOBAL = { layer: 'global' } as const

let dir: string
let root: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-memory-turns-'))
  root = path.join(dir, 'memory')
})

afterEach(() => rm(dir, { recursive: true, force: true }))

const driver = (at = root): BuiltinMarkdownDriver =>
  new BuiltinMarkdownDriver({ root: at, log: () => {}, projects: () => [], now: () => 1_000 })

const draft = (title: string) => ({ title, description: `The ${title} line.`, body: `${title}!` })

/** The entries of the global layer by its files and by its index. */
async function stored(): Promise<{ files: string[]; index: string[] }> {
  const folder = path.join(root, 'global')
  const names = await readdir(folder)
  const index = await readFile(path.join(folder, 'MEMORY.md'), 'utf8')
  return {
    files: names.filter((name) => name.endsWith('.md') && name !== 'MEMORY.md').sort(),
    index: [...index.matchAll(/^- \[.*\]\((.*)\)$/gm)].map((match) => match[1]!).sort(),
  }
}

it('keeps every entry saved at the same time, in the files and in the index', async () => {
  const first = driver()
  const second = driver()
  const titles = Array.from({ length: 12 }, (_, i) => `note ${i}`)
  await Promise.all(
    titles.map((title, i) => (i % 2 ? first : second).create(GLOBAL, draft(title), BY)),
  )
  const { files, index } = await stored()
  expect(files).toHaveLength(titles.length)
  expect(index).toEqual(files)
})

it('saves one of two entries with the same title and refuses the other', async () => {
  const results = await Promise.allSettled(
    [driver(), driver()].map((one) => one.create(GLOBAL, draft('Same'), BY)),
  )
  expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
  expect((await stored()).files).toHaveLength(1)
})

it('saves and deletes at the same time without losing either', async () => {
  const one = driver()
  const old = await Promise.all(
    ['a', 'b', 'c'].map((title) => one.create(GLOBAL, draft(title), BY)),
  )
  const [kept, ...gone] = old
  await Promise.all([
    ...gone.map(({ id }) => driver().delete(GLOBAL, id)),
    one.create(GLOBAL, draft('new'), BY),
    driver().update(GLOBAL, kept!.id, draft('changed'), BY),
  ])
  const { files, index } = await stored()
  expect(files).toHaveLength(2)
  expect(index).toEqual(files)
  const noted = await one.deletions(one.globalLayer())
  expect(noted.map(({ id }) => id).sort()).toEqual(gone.map(({ id }) => id).sort())
})

it('counts a memory folder reached through a link as the same one', async () => {
  await mkdir(root)
  const linked = path.join(dir, 'linked')
  await symlink(root, linked, 'junction')
  await Promise.all([
    ...['a', 'b', 'c'].map((title) => driver().create(GLOBAL, draft(title), BY)),
    ...['d', 'e', 'f'].map((title) => driver(linked).create(GLOBAL, draft(title), BY)),
  ])
  const { files, index } = await stored()
  expect(files).toHaveLength(6)
  expect(index).toEqual(files)
})

it('keeps what sync, undo and saves write at the same time', async () => {
  const service = (): MemoryService =>
    new MemoryService({ root, log: () => {}, projects: () => [], claudeAgents: () => [] })
  const one = service()
  const { entry, undo } = await one.save(GLOBAL, null, draft('undone'), BY)
  const removed = await one.save(GLOBAL, null, draft('restored'), BY)
  const removal = await one.remove(GLOBAL, removed.entry.id, BY)
  await Promise.all([
    one.undo(undo),
    service().undo(removal.undo),
    service().syncUpsert(GLOBAL, { id: 'synced', ...draft('synced'), source: BY, updatedAt: 5 }),
    service().save(GLOBAL, null, draft('saved'), BY),
  ])
  const { files, index } = await stored()
  expect(files).toHaveLength(3)
  expect(files).toContain('synced.md')
  expect(files).toContain(`${removed.entry.id}.md`)
  expect(files).not.toContain(`${entry.id}.md`)
  expect(index).toEqual(files)
})
