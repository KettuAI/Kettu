import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { TEMPORARY_NAME, writeTemporary } from '../../main/atomic-write'
import { sweepLeftoverWrites } from './leftover-writes'

const HOUR_MS = 3_600_000
const now = Date.now()
let dir: string
let root: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-leftover-writes-'))
  root = path.join(dir, 'data')
  await mkdir(root)
})

afterEach(() => rm(dir, { recursive: true, force: true }))

/** Dates a file some hours back, and makes it first when it is not there. */
async function aged(file: string, hours: number): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, 'left', { flag: 'a' })
  const at = new Date(now - hours * HOUR_MS)
  await utimes(file, at, at)
  return file
}

it('removes what an unfinished write left, wherever it is in the data', async () => {
  const left = [
    await writeTemporary(path.join(root, 'settings.json'), 'x'),
    await writeTemporary(path.join(root, 'state', 'threads', 'a.json'), 'x'),
    await writeTemporary(path.join(root, 'memory', 'projects', 'p', 'MEMORY.md'), 'x'),
    await writeTemporary(path.join(root, 'n'.repeat(250)), 'x'),
  ]
  for (const file of left) {
    expect(path.basename(file)).toMatch(TEMPORARY_NAME)
    await aged(file, 25)
  }
  expect(await sweepLeftoverWrites(root, now)).toBe(left.length)
  expect(left.filter((file) => existsSync(file))).toEqual([])
})

it('leaves everything that may not be one', async () => {
  const own = 'a.json.kettu-0123456789ab.tmp'
  const kept = [
    // Too new, or dated in the future by a clock that was wrong.
    await aged(path.join(root, own), 23),
    await aged(path.join(root, 'future', own), -48),
    // Other names, among them those of older versions.
    await aged(path.join(root, 'notes.tmp'), 999),
    await aged(path.join(root, 'settings.json.tmp'), 999),
    await aged(path.join(root, 'a.json.0123456789ab.tmp'), 999),
    await aged(path.join(root, 'a.json.kettu-ABCDEF456789.tmp'), 999),
    await aged(path.join(root, 'a.json.kettu-0123456789ab.tmp.bak'), 999),
    await aged(path.join(root, 'a.json.kettu-0123.tmp'), 999),
    // The user's work.
    await aged(path.join(root, 'scratch', own), 999),
    await aged(path.join(root, 'bots', 'b', 'node_modules', own), 999),
    // Outside of the data, behind a link.
    await aged(path.join(dir, 'outside', own), 999),
  ]
  await symlink(path.join(dir, 'outside'), path.join(root, 'link'), 'junction')
  await mkdir(path.join(root, 'folder.kettu-0123456789ab.tmp'))
  expect(await sweepLeftoverWrites(root, now)).toBe(0)
  expect(kept.filter((file) => !existsSync(file))).toEqual([])
  expect(await readdir(root)).toContain('folder.kettu-0123456789ab.tmp')
})

it.runIf(process.platform !== 'win32')('leaves a link that has such a name', async () => {
  const target = await aged(path.join(dir, 'target'), 999)
  await symlink(target, path.join(root, 'a.kettu-0123456789ab.tmp'))
  expect(await sweepLeftoverWrites(root, now)).toBe(0)
  expect(await readdir(root)).toEqual(['a.kettu-0123456789ab.tmp'])
  expect(existsSync(target)).toBe(true)
})

it('does nothing without a data folder', async () => {
  expect(await sweepLeftoverWrites(path.join(dir, 'none'), now)).toBe(0)
})
