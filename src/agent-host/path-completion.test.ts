import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  completePath,
  createDirectory,
  DRIVE_WAIT_MS,
  FOLDER_WAIT_MS,
  listDrives,
  onePerPath,
} from './path-completion'

const folder = { isDirectory: () => true }
const file = { isDirectory: () => false }

function notFound(): Error {
  return Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
}

/** A stat that knows only the given roots and records what it was asked for. */
function fakeStat(roots: Record<string, () => Promise<{ isDirectory(): boolean }>>) {
  const asked: string[] = []
  const stat = (path: string): Promise<{ isDirectory(): boolean }> => {
    asked.push(path)
    return roots[path]?.() ?? Promise.reject(notFound())
  }
  return { stat, asked }
}

describe('listDrives', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('lists the drives of a Windows host by their roots, in letter order', async () => {
    const { stat, asked } = fakeStat({
      'D:\\': () => Promise.resolve(folder),
      'C:\\': () => Promise.resolve(folder),
    })
    await expect(listDrives('win32', stat)).resolves.toEqual(['C:\\', 'D:\\'])
    expect(asked).toHaveLength(26)
    expect(asked[0]).toBe('A:\\')
    expect(asked.at(-1)).toBe('Z:\\')
  })

  it('leaves out a drive that is not ready or is not a folder', async () => {
    const busy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    const { stat } = fakeStat({
      'C:\\': () => Promise.resolve(folder),
      'E:\\': () => Promise.reject(busy),
      'F:\\': () => Promise.resolve(file),
    })
    await expect(listDrives('win32', stat)).resolves.toEqual(['C:\\'])
  })

  it('leaves out a drive that does not answer in time', async () => {
    vi.useFakeTimers()
    const { stat } = fakeStat({
      'C:\\': () => Promise.resolve(folder),
      'Z:\\': () => new Promise(() => {}),
    })
    const listed = listDrives('win32', stat)
    await vi.advanceTimersByTimeAsync(DRIVE_WAIT_MS)
    await expect(listed).resolves.toEqual(['C:\\'])
  })

  it('lists none on other systems, without reading anything', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { stat, asked } = fakeStat({ '/': () => Promise.resolve(folder) })
      await expect(listDrives(platform, stat)).resolves.toEqual([])
      expect(asked).toEqual([])
    }
  })
})

describe('createDirectory', () => {
  const dirs: string[] = []

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('creates a new folder inside an existing parent directory on disk', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-mkdir-'))
    dirs.push(parent)

    const created = await createDirectory(parent, 'new-project', process.platform, os.homedir())
    const expected = path.join(parent, 'new-project')
    expect(created).toEqual({ path: expected })
    expect((await stat(expected)).isDirectory()).toBe(true)
  })

  it('expands a ~ parent path relative to home', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-mkdir-home-'))
    dirs.push(home)

    const created = await createDirectory('~', 'scratch-dir', process.platform, home)
    const expected = path.join(home, 'scratch-dir')
    expect(created).toEqual({ path: expected })
    expect((await stat(expected)).isDirectory()).toBe(true)
  })

  it('fails with conflict when a folder or file with the same name already exists', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-mkdir-exists-'))
    dirs.push(parent)
    await createDirectory(parent, 'existing', process.platform, os.homedir())
    await writeFile(path.join(parent, 'taken-file'), 'data')

    await expect(
      createDirectory(parent, 'existing', process.platform, os.homedir()),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      createDirectory(parent, 'taken-file', process.platform, os.homedir()),
    ).rejects.toMatchObject({ code: 'conflict' })
  })

  it('fails with not_found when the parent directory does not exist', async () => {
    const missing = path.join(os.tmpdir(), `kettu-mkdir-missing-${Date.now()}`)
    await expect(
      createDirectory(missing, 'child', process.platform, os.homedir()),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('fails with invalid_params when parent is a file rather than a folder', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'kettu-mkdir-file-'))
    dirs.push(parent)
    const filePath = path.join(parent, 'not-a-dir')
    await writeFile(filePath, 'hello')

    await expect(
      createDirectory(filePath, 'child', process.platform, os.homedir()),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('rejects invalid folder names and traversal attempts before touching the filesystem', async () => {
    const mkdirMock = vi.fn()
    const statMock = vi.fn()

    for (const badName of [
      '',
      '   ',
      '.',
      '..',
      'a/b',
      'a\\b',
      '../escape',
      'x\0y',
      '\u6f22'.repeat(86),
    ]) {
      await expect(
        createDirectory('/work', badName, 'linux', '/home/dev', {
          stat: statMock,
          mkdir: mkdirMock,
        }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
    }
    expect(statMock).not.toHaveBeenCalled()
    expect(mkdirMock).not.toHaveBeenCalled()
  })

  it('surfaces permission errors cleanly when mkdir fails with EACCES or EROFS', async () => {
    for (const errCode of ['EACCES', 'EPERM', 'EROFS'] as const) {
      const denied = Object.assign(new Error(`${errCode}: permission denied`), { code: errCode })
      await expect(
        createDirectory('/protected', 'app', 'linux', '/home/dev', {
          stat: async () => folder,
          mkdir: async () => {
            throw denied
          },
        }),
      ).rejects.toMatchObject({ code: 'restricted' })
    }
  })

  it('creates a single folder under Windows drive roots and validates Windows-specific names', async () => {
    const createdPaths: string[] = []
    const result = await createDirectory('C:\\', 'Projects', 'win32', 'C:\\Users\\dev', {
      stat: async () => folder,
      mkdir: async (target) => {
        createdPaths.push(target)
      },
    })
    expect(result).toEqual({ path: 'C:\\Projects' })
    expect(createdPaths).toEqual(['C:\\Projects'])

    await expect(
      createDirectory('C:\\Users\\dev', 'CON', 'win32', 'C:\\Users\\dev', {
        stat: async () => folder,
        mkdir: async () => {},
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })
})

describe('completePath', () => {
  const dirs: string[] = []

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('lists folders and omits error on readable directories while expanding ~', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-complete-'))
    dirs.push(home)
    await mkdir(path.join(home, 'alpha', '.git'), { recursive: true })
    await mkdir(path.join(home, 'beta'), { recursive: true })
    await writeFile(path.join(home, 'notes.txt'), 'hi')

    const result = await completePath(`~${path.sep}`, process.platform, home)
    expect(result.error).toBeUndefined()
    expect(result.folder).toBe(path.resolve(home))
    expect(result.entries).toEqual([
      { name: 'alpha', kind: 'folder', executable: false, repo: true },
      { name: 'beta', kind: 'folder', executable: false, repo: false },
      expect.objectContaining({ name: 'notes.txt', kind: 'file' }),
    ])
  })

  it('marks .cjs/.js/.mjs scripts as selectable programs while keeping non-script files non-executable (#7495)', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-complete-scripts-'))
    dirs.push(folder)
    await writeFile(path.join(folder, 'zcode.cjs'), 'module.exports = {}\n', { mode: 0o644 })
    await writeFile(path.join(folder, 'cli.mjs'), 'export {}\n', { mode: 0o644 })
    await writeFile(path.join(folder, 'readme.txt'), 'hi\n', { mode: 0o644 })

    const result = await completePath(`${folder}${path.sep}`, process.platform, folder)
    expect(result.entries).toEqual([
      { name: 'cli.mjs', kind: 'file', executable: true },
      { name: 'readme.txt', kind: 'file', executable: false },
      { name: 'zcode.cjs', kind: 'file', executable: true },
    ])

    const exact = await completePath(path.join(folder, 'zcode.cjs'), process.platform, folder)
    expect(exact.exact).toEqual({ kind: 'file', executable: true })
  })

  it('classifies permission-denied, missing, and unreadable directory errors', async () => {
    for (const [code, expected] of [
      ['EACCES', 'denied'],
      ['EPERM', 'denied'],
      ['ENOENT', 'missing'],
      ['ENOTDIR', 'missing'],
      ['EIO', 'unreadable'],
    ] as const) {
      const err = Object.assign(new Error(`${code}: failed`), { code })
      const result = await completePath('/protected/', 'linux', '/home/dev', {
        readdir: async () => {
          throw err
        },
        stat: async () => ({ isDirectory: () => true, isFile: () => false }),
      })
      expect(result.folder).toBe('/protected')
      expect(result.entries).toEqual([])
      expect(result.error).toBe(expected)
    }
  })

  it('tells a missing path, a file and a folder apart, with spaces, CJK and a last slash', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-complete-kinds-'))
    dirs.push(home)
    await mkdir(path.join(home, 'my 项目', 'src'), { recursive: true })
    await writeFile(path.join(home, 'my 项目', 'a.txt'), 'hi')
    const ask = (typed: string) => completePath(typed, process.platform, home)

    for (const typed of ['~/my 项目/', `${home}/my 项目/`]) {
      const result = await ask(typed)
      expect(result.folder).toBe(path.join(home, 'my 项目'))
      expect(result.exact?.kind).toBe('folder')
    }
    expect((await ask('~/my')).entries.map((entry) => entry.name)).toEqual(['my 项目'])
    expect((await ask('~/my 项目/a.txt/')).exact?.kind).toBe('file')
    const missing = await ask('~/gone/')
    expect(missing).toMatchObject({ exact: null, error: 'missing' })
  })

  it('resolves drives, slashes and ~ of a Windows host', async () => {
    const asked: string[] = []
    const deps = {
      readdir: async (folder: string) => {
        asked.push(folder)
        return []
      },
      stat: async () => ({ isDirectory: () => true, isFile: () => false }),
    }
    for (const typed of ['D:\\', 'D:/code/', '~\\my app\\', '\\\\nas\\team\\']) {
      await completePath(typed, 'win32', 'C:\\Users\\me', deps)
    }
    expect(asked).toEqual(['D:\\', 'D:\\code', 'C:\\Users\\me\\my app', '\\\\nas\\team\\'])
  })

  it('gives up on a folder and on marks that do not answer', async () => {
    vi.useFakeTimers()
    try {
      const never = () => new Promise<never>(() => {})
      const lost = completePath('/mnt/nas/', 'linux', '/home/me', { readdir: never, stat: never })
      await vi.advanceTimersByTimeAsync(FOLDER_WAIT_MS)
      await expect(lost).resolves.toMatchObject({ entries: [], exact: null, error: 'unreadable' })

      const nas = {
        name: 'nas',
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
      }
      const listed = completePath('/mnt/', 'linux', '/home/me', {
        readdir: async () => [nas],
        stat: (target) =>
          target === '/mnt'
            ? Promise.resolve({ isDirectory: () => true, isFile: () => false })
            : never(),
      })
      await vi.advanceTimersByTimeAsync(DRIVE_WAIT_MS)
      const { entries } = await listed
      expect(entries).toEqual([{ name: 'nas', kind: 'folder', executable: false, repo: false }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks a path that has not answered only once', async () => {
    const ask = vi.fn<(target: string) => Promise<number>>(() => Promise.resolve(1))
    const once = onePerPath(ask)
    await Promise.all([once('/a'), once('/a'), once('/b')])
    expect(ask).toHaveBeenCalledTimes(2)
    await once('/a')
    expect(ask).toHaveBeenCalledTimes(3)
  })
})
