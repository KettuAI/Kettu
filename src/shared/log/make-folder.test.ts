import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeFolder, makeFolderSync, type FolderCallsSync } from './make-folder'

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
