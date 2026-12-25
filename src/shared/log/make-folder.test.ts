import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ensurePrivateFolder,
  makeFolder,
  makeFolderSync,
  tightenPrivateTree,
  type FolderCallsSync,
} from './make-folder'

let dir = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kettu-make-folder-'))
})

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

/** A disk whose /proc exists and answers ENOENT for every new folder in it. */
function procDisk(): { calls: FolderCallsSync; made: string[] } {
  const made: string[] = []
  const calls: FolderCallsSync = {
    mkdirSync: (folder) => {
      made.push(folder)
      if (made.length > 20) throw new Error('It goes on forever')
      const code = folder === '/proc' || folder === '/' ? 'EEXIST' : 'ENOENT'
      throw Object.assign(new Error(`${code}: mkdir '${folder}'`), { code })
    },
    statSync: (folder) => {
      if (folder === '/proc' || folder === '/') return { isDirectory: () => true }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
  }
  return { calls, made }
}

const ways: [string, (folder: string, mode?: number, disk?: FolderCallsSync) => Promise<void>][] = [
  [
    'makeFolder',
    (folder, mode, disk) =>
      makeFolder(
        folder,
        mode,
        disk && {
          mkdir: async (name, options) => disk.mkdirSync(name, options),
          stat: async (name) => disk.statSync(name),
        },
      ),
  ],
  ['makeFolderSync', async (folder, mode, disk) => makeFolderSync(folder, mode, disk)],
]

describe.each(ways)('%s', (_name, make) => {
  it('stops where the folder above exists and still takes no new one', async () => {
    for (const folder of ['/proc/kettu-test', '/proc/kettu-test/logs']) {
      const { calls, made } = procDisk()
      await expect(make(folder, 0o700, calls)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(made.length).toBeLessThanOrEqual(5)
    }
  })

  it('makes the folders above, and takes one that is there', async () => {
    const folder = path.join(dir, 'a', 'b', 'c')
    await make(folder, 0o700)
    await make(folder, 0o700)
    for (const made of [folder, path.dirname(folder)]) {
      expect(fs.statSync(made).isDirectory()).toBe(true)
      if (process.platform !== 'win32') expect(fs.statSync(made).mode & 0o777).toBe(0o700)
    }
  })

  it('refuses a file in the way', async () => {
    const file = path.join(dir, 'file')
    fs.writeFileSync(file, '')
    await expect(make(file)).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(make(path.join(file, 'sub'))).rejects.toThrow()
  })
})

describe.skipIf(process.platform === 'win32')('ensurePrivateFolder and tightenPrivateTree', () => {
  it('tightens an owned tree such as crash dumps to 0700/0600 without touching parents or symlinks', async () => {
    const parent = path.join(dir, 'shared')
    const root = path.join(parent, 'crash-dumps')
    const nested = path.join(root, 'completed')
    const outside = path.join(dir, 'outside')
    fs.mkdirSync(nested, { recursive: true, mode: 0o755 })
    fs.mkdirSync(outside, { mode: 0o755 })
    for (const folder of [parent, root, nested, outside]) fs.chmodSync(folder, 0o755)

    const dump = path.join(nested, 'crash.dmp')
    const outsideFile = path.join(outside, 'target.dmp')
    fs.writeFileSync(dump, 'MDMP', { mode: 0o644 })
    fs.writeFileSync(outsideFile, 'MDMP', { mode: 0o644 })
    fs.chmodSync(dump, 0o644)
    fs.chmodSync(outsideFile, 0o644)
    fs.symlinkSync(outsideFile, path.join(nested, 'link.dmp'))
    fs.symlinkSync(outside, path.join(root, 'link-dir'))

    await ensurePrivateFolder(path.join(parent, 'new-private'))
    expect(fs.statSync(parent).mode & 0o777).toBe(0o755)
    expect(fs.statSync(path.join(parent, 'new-private')).mode & 0o777).toBe(0o700)

    await tightenPrivateTree(root)
    expect(fs.statSync(parent).mode & 0o777).toBe(0o755)
    expect(fs.statSync(root).mode & 0o777).toBe(0o700)
    expect(fs.statSync(nested).mode & 0o777).toBe(0o700)
    expect(fs.statSync(dump).mode & 0o777).toBe(0o600)
    expect(fs.statSync(outside).mode & 0o777).toBe(0o755)
    expect(fs.statSync(outsideFile).mode & 0o777).toBe(0o644)
  })
})
