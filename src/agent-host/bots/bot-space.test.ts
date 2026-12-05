// A Bot's space on disk: its three parts, files handed to it, and the temporary part's cleanup.

import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_SPACE_ADD_MAX_BYTES, BOT_SPACE_TEMP_KEEP_MS } from '@shared/bots'
import { BotStorage } from './storage'

const BOT = 'bot-space01'
const DAY_MS = 24 * 60 * 60_000

describe('BotStorage space', () => {
  let tmpDir: string
  let storage: BotStorage
  let root: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-space-'))
    storage = new BotStorage(tmpDir, () => {})
    root = await storage.ensureWorkspace(BOT)
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('creates the three parts and lists loose files with the notes', async () => {
    expect((await readdir(root)).sort()).toEqual(['inbox', 'notes', 'tmp'])
    await writeFile(path.join(root, 'notes', 'plan.md'), '# Plan')
    await writeFile(path.join(root, 'loose.txt'), 'x')
    await writeFile(path.join(root, '.hidden'), 'x')
    await writeFile(path.join(root, 'tmp', 'out.log'), 'log')

    const space = await storage.listSpace(BOT, 'darwin')
    expect(space.notes.map((e) => e.name).sort()).toEqual(['loose.txt', 'plan.md'])
    expect(space.inbox).toEqual([])
    expect(space.temp.map((e) => e.name)).toEqual(['out.log'])
    expect(space.totalBytes).toBeGreaterThanOrEqual(6 + 1 + 1 + 3)
  })

  it('lists nothing for a part replaced by a link out of the space', async () => {
    const outside = path.join(tmpDir, 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'secret.txt'), 'secret')
    await rm(path.join(root, 'inbox'), { recursive: true })
    await symlink(outside, path.join(root, 'inbox'))

    const space = await storage.listSpace(BOT, 'darwin')
    expect(space.inbox).toEqual([])
    await expect(storage.addToSpace(BOT, 'a.txt', new Uint8Array([1]), 'darwin')).rejects.toThrow()
    expect(await readdir(outside)).toEqual(['secret.txt'])
  })

  it('saves handed files into the inbox under a name of their own', async () => {
    const a = await storage.addToSpace(BOT, 'report.pdf', new Uint8Array([1, 2, 3]), 'darwin')
    expect(a.name).toBe('report.pdf')
    // The same name and size is the same file.
    const same = await storage.addToSpace(BOT, 'report.pdf', new Uint8Array([1, 2, 3]), 'darwin')
    expect(same.name).toBe('report.pdf')
    const other = await storage.addToSpace(BOT, 'report.pdf', new Uint8Array([9]), 'darwin')
    expect(other.name).toBe('report (2).pdf')
    expect((await readdir(path.join(root, 'inbox'))).sort()).toEqual([
      'report (2).pdf',
      'report.pdf',
    ])
    expect([...(await readFile(path.join(root, 'inbox', 'report (2).pdf')))]).toEqual([9])
  })

  it('keeps a handed file inside the inbox whatever its name says', async () => {
    const saved = await storage.addToSpace(BOT, '../../escape.txt', new Uint8Array([1]), 'darwin')
    expect(saved.name).not.toContain('/')
    expect(await readdir(path.join(root, 'inbox'))).toEqual([saved.name])
    await expect(readdir(path.join(tmpDir, 'escape.txt'))).rejects.toThrow()
  })

  it('refuses a file larger than the limit', async () => {
    await expect(
      storage.addToSpace(BOT, 'big.bin', new Uint8Array(BOT_SPACE_ADD_MAX_BYTES + 1), 'darwin'),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('clears the temporary part of what lay there longer than a week', async () => {
    const now = Date.now()
    const temp = path.join(root, 'tmp')
    await writeFile(path.join(temp, 'old.log'), 'old')
    await writeFile(path.join(temp, 'fresh.log'), 'fresh')
    await mkdir(path.join(temp, 'old-dir'))
    await writeFile(path.join(temp, 'old-dir', 'inner.txt'), 'x')
    await writeFile(path.join(root, 'notes', 'old-note.md'), 'keep')
    const old = (now - 8 * DAY_MS) / 1000
    await utimes(path.join(temp, 'old.log'), old, old)
    await utimes(path.join(temp, 'old-dir'), old, old)
    await utimes(path.join(root, 'notes', 'old-note.md'), old, old)
    const sixDays = (now - 6 * DAY_MS) / 1000
    await utimes(path.join(temp, 'fresh.log'), sixDays, sixDays)

    const removed = await storage.sweepTemp(BOT, now, BOT_SPACE_TEMP_KEEP_MS, 'darwin')
    expect(removed).toBe(2)
    expect(await readdir(temp)).toEqual(['fresh.log'])
    expect(await readdir(path.join(root, 'notes'))).toEqual(['old-note.md'])
  })

  it('never follows a link in the temporary part', async () => {
    const outside = path.join(tmpDir, 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'keep.txt'), 'keep')
    const link = path.join(root, 'tmp', 'link')
    await symlink(outside, link)
    const now = Date.now()
    const removed = await storage.sweepTemp(BOT, now + 8 * DAY_MS, BOT_SPACE_TEMP_KEEP_MS, 'darwin')
    expect(removed).toBe(1)
    expect(await readdir(path.join(root, 'tmp'))).toEqual([])
    expect(await readdir(outside)).toEqual(['keep.txt'])

    // A temporary part that is itself a link is left alone.
    await rm(path.join(root, 'tmp'), { recursive: true })
    await symlink(outside, path.join(root, 'tmp'))
    expect(await storage.sweepTemp(BOT, now + 8 * DAY_MS, BOT_SPACE_TEMP_KEEP_MS, 'darwin')).toBe(0)
    expect(await readdir(outside)).toEqual(['keep.txt'])
  })
})
