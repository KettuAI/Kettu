import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  absoluteKey,
  canonicalizePath,
  folderName,
  isAbsolutePath,
  isInside,
  mappedDrivePath,
  normalizeLocalPath,
  pathKey,
  samePath,
  verifiedDriveCwd,
} from './paths'

describe('canonicalizePath', () => {
  it('rejects relative paths before touching the file system', async () => {
    const calls: string[] = []
    const fake = async (p: string): Promise<string> => {
      calls.push(p)
      return p
    }
    await expect(canonicalizePath('project', 'linux', fake)).rejects.toThrow('absolute')
    await expect(canonicalizePath('C:project', 'win32', fake)).rejects.toThrow('absolute')
    expect(calls).toEqual([])
  })

  it('resolves dot segments and trailing separators before realpath', async () => {
    const seen: string[] = []
    const fake = async (p: string): Promise<string> => {
      seen.push(p)
      return p
    }
    expect(await canonicalizePath('/home/me/a/../b/', 'linux', fake)).toBe('/home/me/b')
    expect(await canonicalizePath('C:\\Users\\me\\a\\..\\b\\', 'win32', fake)).toBe(
      'C:\\Users\\me\\b',
    )
    expect(seen).toEqual(['/home/me/b', 'C:\\Users\\me\\b'])
  })

  it('strips the extended-length prefixes Windows realpath can return', async () => {
    expect(await canonicalizePath('D:\\x', 'win32', async () => '\\\\?\\D:\\x')).toBe('D:\\x')
    expect(
      await canonicalizePath(
        '\\\\server\\share\\x',
        'win32',
        async () => '\\\\?\\UNC\\server\\share\\x',
      ),
    ).toBe('\\\\server\\share\\x')
    expect(
      await canonicalizePath(
        '\\\\server\\share\\x',
        'win32',
        async () => '\\\\?\\unc\\server\\share\\x',
      ),
    ).toBe('\\\\server\\share\\x')
  })

  describe('on this machine', () => {
    let root: string
    beforeAll(async () => {
      root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-paths-')))
      await mkdir(path.join(root, 'Real'))
      await symlink(path.join(root, 'Real'), path.join(root, 'link'), 'junction')
    })
    afterAll(async () => {
      await rm(root, { recursive: true, force: true })
    })

    it('follows symlinks and fails for a missing folder', async () => {
      const platform = process.platform
      const real = (p: string): Promise<string> => realpath(p)
      expect(await canonicalizePath(path.join(root, 'link'), platform, real)).toBe(
        path.join(root, 'Real'),
      )
      await expect(canonicalizePath(path.join(root, 'missing'), platform, real)).rejects.toThrow()
    })
  })
})

describe('Windows mapped drive working directories', () => {
  const unc = '\\\\server\\share\\repo'

  it('only keeps absolute Windows drive paths resolved to UNC', () => {
    expect(mappedDrivePath('Z:/a/../repo/', unc, 'win32')).toBe('Z:\\repo')
    expect(mappedDrivePath('\\\\?\\Z:\\repo', unc, 'win32')).toBe('Z:\\repo')
    expect(mappedDrivePath('Z:repo', unc, 'win32')).toBeUndefined()
    expect(mappedDrivePath(unc, unc, 'win32')).toBeUndefined()
    expect(mappedDrivePath('D:\\link', 'C:\\repo', 'win32')).toBeUndefined()
    expect(mappedDrivePath('Z:\\repo', unc, 'linux')).toBeUndefined()
  })

  it('checks the drive root and the full folder before each launch', async () => {
    const drive = 'Z:\\repo'
    const root = '\\\\Server\\Share\\'
    expect(await verifiedDriveCwd('Z:\\', root, async () => root)).toBe('Z:\\')
    const folders = new Map([
      ['Z:\\', root],
      [drive, unc],
    ])
    const resolve = async (folder: string) => {
      const target = folders.get(folder)
      if (!target) throw new Error('offline')
      return target
    }
    expect(await verifiedDriveCwd(drive, unc, resolve)).toBe(drive)
    folders.set(drive, '\\\\server\\share\\other')
    expect(await verifiedDriveCwd(drive, unc, resolve)).toBe(unc)
    folders.set(drive, unc)
    folders.set('Z:\\', 'Z:\\')
    expect(await verifiedDriveCwd(drive, unc, resolve)).toBe(unc)
    folders.clear()
    expect(await verifiedDriveCwd(drive, unc, resolve)).toBe(unc)
  })
})

describe('normalizeLocalPath', () => {
  it('converts Windows URL pathnames and file URIs into native paths', () => {
    expect(
      normalizeLocalPath(
        '/d%3A/projects/datago-frontend-repository-v2/apps/datago-twin-isotope-separation',
        'win32',
      ),
    ).toBe('D:\\projects\\datago-frontend-repository-v2\\apps\\datago-twin-isotope-separation')
    expect(normalizeLocalPath('/d%3a/projects/app/', 'win32')).toBe('D:\\projects\\app')
    expect(normalizeLocalPath('/D:/projects/app', 'win32')).toBe('D:\\projects\\app')
    expect(normalizeLocalPath('/d%3A', 'win32')).toBe('D:\\')
    expect(normalizeLocalPath('/d%3A/', 'win32')).toBe('D:\\')
    expect(normalizeLocalPath('/d%3A/projects/my%20app/%E4%B8%AD%E6%96%87', 'win32')).toBe(
      'D:\\projects\\my app\\中文',
    )
    expect(normalizeLocalPath('/d%3A/projects/c#-app', 'win32')).toBe('D:\\projects\\c#-app')
    expect(normalizeLocalPath('/d%3A/projects/50%25%20off', 'win32')).toBe('D:\\projects\\50% off')
    expect(normalizeLocalPath('/d%3A/projects/100%done/bad%ZZ/%FF/%E0%A4%A', 'win32')).toBe(
      'D:\\projects\\100%done\\bad%ZZ\\%FF\\%E0%A4%A',
    )
    expect(normalizeLocalPath('file:///d%3A/projects/my%20app/%E4%B8%AD%E6%96%87', 'win32')).toBe(
      'D:\\projects\\my app\\中文',
    )
    expect(normalizeLocalPath('file://localhost/D:/projects/app/', 'win32')).toBe(
      'D:\\projects\\app',
    )
    expect(normalizeLocalPath('file://server/share/my%20repo', 'win32')).toBe(
      '\\\\server\\share\\my repo',
    )
    expect(normalizeLocalPath('file:///d%3A', 'win32')).toBe('D:\\')
    expect(normalizeLocalPath('file:///', 'win32')).toBe('file:///')
    expect(normalizeLocalPath('file://[invalid', 'win32')).toBe('file://[invalid')
    expect(normalizeLocalPath('file://server/', 'win32')).toBe('file://server/')
  })

  it('keeps native Windows and POSIX paths untouched while decoding POSIX file URIs', () => {
    expect(normalizeLocalPath('D:\\projects\\100%20real', 'win32')).toBe('D:\\projects\\100%20real')
    expect(normalizeLocalPath('/Users/me/repo', 'darwin')).toBe('/Users/me/repo')
    expect(normalizeLocalPath('/Users/me/100%20real', 'darwin')).toBe('/Users/me/100%20real')
    expect(normalizeLocalPath('/d%3A/projects/app', 'darwin')).toBe('/d%3A/projects/app')
    expect(normalizeLocalPath('/d%3A/projects/app', 'linux')).toBe('/d%3A/projects/app')
    expect(normalizeLocalPath('/Users/me/repo', 'win32')).toBe('/Users/me/repo')
    expect(normalizeLocalPath('file:///Users/me/my%20repo/%E4%B8%AD%E6%96%87/', 'darwin')).toBe(
      '/Users/me/my repo/中文',
    )
    expect(normalizeLocalPath('file://localhost/home/me/bad%ZZ', 'linux')).toBe('/home/me/bad%ZZ')
    expect(normalizeLocalPath('file://remote/Users/me/repo', 'darwin')).toBe(
      'file://remote/Users/me/repo',
    )
    expect(normalizeLocalPath('', 'win32')).toBe('')
  })
})

describe('pathKey and samePath', () => {
  it('compares Windows paths case-insensitively, including drives and UNC hosts', () => {
    expect(samePath('C:\\Users\\Me\\Repo', 'c:\\users\\me\\repo\\', 'win32')).toBe(true)
    expect(samePath('C:/Users/Me/Repo', 'C:\\Users\\Me\\Repo', 'win32')).toBe(true)
    expect(samePath('\\\\Server\\Share\\Repo', '\\\\server\\share\\repo', 'win32')).toBe(true)
    expect(samePath('C:\\Repo', 'D:\\Repo', 'win32')).toBe(false)
    expect(pathKey('C:\\', 'win32')).toBe('c:\\')
  })

  it('compares macOS and Linux paths exactly, after canonicalization', () => {
    expect(samePath('/Users/me/Repo', '/Users/me/Repo/', 'darwin')).toBe(true)
    expect(samePath('/Users/me/Repo', '/Users/me/repo', 'darwin')).toBe(false)
    expect(samePath('/home/me/repo', '/home/me/Repo', 'linux')).toBe(false)
    expect(pathKey('/', 'linux')).toBe('/')
  })

  it('matches Windows URL-pathname and file URI forms without altering native or POSIX paths', () => {
    expect(
      samePath(
        '/d%3A/projects/datago-frontend-repository-v2/apps/datago-twin-isotope-separation',
        'D:\\projects\\datago-frontend-repository-v2\\apps\\datago-twin-isotope-separation',
        'win32',
      ),
    ).toBe(true)
    expect(samePath('/d%3a/projects/app', 'D:\\projects\\app', 'win32')).toBe(true)
    expect(samePath('/D:/projects/app', 'D:\\projects\\app', 'win32')).toBe(true)
    expect(samePath('file:///d%3A/projects/app', 'D:\\projects\\app', 'win32')).toBe(true)
    expect(samePath('file://localhost/D:/projects/app', 'D:\\projects\\app', 'win32')).toBe(true)
    expect(
      samePath('/d%3A/projects/my%20app/%E4%B8%AD%E6%96%87', 'D:\\projects\\my app\\中文', 'win32'),
    ).toBe(true)
    expect(
      samePath(
        'file:///d%3A/projects/my%20app/%E4%B8%AD%E6%96%87',
        'D:\\projects\\my app\\中文',
        'win32',
      ),
    ).toBe(true)
    expect(samePath('file://server/share/my%20repo', '\\\\server\\share\\my repo', 'win32')).toBe(
      true,
    )
    expect(samePath('/d%3A', 'D:\\', 'win32')).toBe(true)
    expect(samePath('/d%3A/', 'D:\\', 'win32')).toBe(true)
    // Malformed percent sequences decode valid runs and never throw.
    expect(
      samePath('/d%3A/projects/100%done/bad%ZZ', 'D:\\projects\\100%done\\bad%ZZ', 'win32'),
    ).toBe(true)
    expect(samePath('/d%3A/projects/50%25%20off', 'D:\\projects\\50% off', 'win32')).toBe(true)
    // Native Windows and POSIX paths with literal `%20` are not decoded.
    expect(samePath('D:\\projects\\100%20real', 'D:\\projects\\100 real', 'win32')).toBe(false)
    expect(samePath('/Users/me/100%20real', '/Users/me/100 real', 'darwin')).toBe(false)
    expect(samePath('/d%3A/projects/app', 'D:\\projects\\app', 'linux')).toBe(false)
    expect(samePath('file:///Users/me/my%20repo', '/Users/me/my repo', 'darwin')).toBe(true)
  })
})

describe('isAbsolutePath and folderName', () => {
  it('follows each platform', () => {
    expect(isAbsolutePath('/x', 'linux')).toBe(true)
    expect(isAbsolutePath('C:\\x', 'win32')).toBe(true)
    expect(isAbsolutePath('\\\\server\\share', 'win32')).toBe(true)
    // Rooted on whatever drive the process happens to run on: not a project path.
    expect(isAbsolutePath('\\x', 'win32')).toBe(false)
    expect(isAbsolutePath('/x', 'win32')).toBe(false)
    expect(isAbsolutePath('C:x', 'win32')).toBe(false)
    expect(isAbsolutePath('x', 'darwin')).toBe(false)
    expect(folderName('/Users/me/kettu', 'darwin')).toBe('kettu')
    expect(folderName('C:\\Users\\me\\kettu', 'win32')).toBe('kettu')
    expect(folderName('C:\\', 'win32')).toBe('C:')
    expect(folderName('/', 'linux')).toBe('/')
  })
})

describe('isInside', () => {
  it("takes only paths strictly below the root, by each platform's rules", () => {
    expect(isInside('/repo/.claude/worktrees/a', '/repo', 'darwin')).toBe(true)
    expect(isInside('/repo', '/repo', 'darwin')).toBe(false)
    expect(isInside('/repo-other/a', '/repo', 'darwin')).toBe(false)
    expect(isInside('/repo/../etc', '/repo', 'linux')).toBe(false)
    expect(isInside('relative/a', '/repo', 'linux')).toBe(false)
    expect(isInside('/', '/repo', 'linux')).toBe(false)
    expect(isInside('C:\\Repo\\.claude\\x', 'c:\\repo', 'win32')).toBe(true)
    expect(isInside('C:\\Repo2\\x', 'c:\\repo', 'win32')).toBe(false)
  })
})

describe('absoluteKey and remembered eviction', () => {
  it('exports absoluteKey normalized by each platform rules', () => {
    expect(absoluteKey('/home/me/a/../b/', 'linux')).toBe('/home/me/b')
    expect(absoluteKey('sub/dir', 'linux')).toBe(path.posix.resolve('sub/dir'))
    expect(absoluteKey('C:\\Repo\\A\\..\\B\\', 'win32')).toBe('c:\\repo\\b')
    expect(absoluteKey('\\\\Server\\Share\\Dir\\', 'win32')).toBe('\\\\server\\share\\dir')
  })

  it('evicts only the oldest entry at capacity instead of clearing all 4096 keys', () => {
    const oldPrefix = '/kettu-evict-old/'
    const newPrefix = '/kettu-evict-new/'
    for (let i = 0; i < 10; i++) pathKey(`${oldPrefix}${i}`, 'linux')
    // Inserting 4096 fresh keys must keep all 4096 in cache while pushing the older 10 out.
    for (let i = 0; i < 4096; i++) pathKey(`${newPrefix}${i}`, 'linux')

    const spy = vi.spyOn(path.posix, 'normalize')
    try {
      expect(pathKey(`${newPrefix}0`, 'linux')).toBe(`${newPrefix}0`)
      expect(pathKey(`${newPrefix}2048`, 'linux')).toBe(`${newPrefix}2048`)
      expect(pathKey(`${newPrefix}4095`, 'linux')).toBe(`${newPrefix}4095`)
      expect(spy).not.toHaveBeenCalled()

      expect(pathKey(`${oldPrefix}0`, 'linux')).toBe(`${oldPrefix}0`)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })
})
