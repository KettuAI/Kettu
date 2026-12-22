import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { statOutsidePath } from './outside-path'

/** A disk of files, folders and links, which records every path that is looked up. */
function disk(entries: Record<string, 'file' | 'folder' | 'device' | { link: string }>) {
  const looked: string[] = []
  const stat = (raw: string, platform: Platform, homeDir = '/home/dev') =>
    statOutsidePath(raw, platform, {
      homeDir: () => homeDir,
      lstat: (file) => {
        looked.push(file)
        const entry = entries[file]
        if (entry === undefined) return Promise.reject(new Error('ENOENT'))
        return Promise.resolve({
          isSymbolicLink: () => typeof entry === 'object',
          isDirectory: () => entry === 'folder',
          isFile: () => entry === 'file',
        })
      },
      readlink: (file) => {
        const entry = entries[file]
        return typeof entry === 'object'
          ? Promise.resolve(entry.link)
          : Promise.reject(new Error('EINVAL'))
      },
    })
  return { stat, looked }
}

describe('statOutsidePath', () => {
  it('tells files, folders and links to them apart, and expands only the user home', async () => {
    const { stat } = disk({
      '/home': 'folder',
      '/home/dev': 'folder',
      '/home/dev/a b.txt': 'file',
      '/home/dev/pipe': 'device',
      '/home/dev/up': { link: '../dev/a b.txt' },
      '/home/dev/gone': { link: 'nowhere' },
      '/home/dev/loop': { link: 'loop' },
    })
    expect(await stat('~/a b.txt', 'linux')).toEqual({ kind: 'file', path: '/home/dev/a b.txt' })
    expect(await stat('/home//dev/', 'linux')).toEqual({ kind: 'folder', path: '/home/dev' })
    expect(await stat('~/up', 'linux')).toEqual({ kind: 'file', path: '/home/dev/up' })
    for (const none of ['~/missing', '~/a b.txt/x', '~/pipe', '~/gone', '~/loop', '~dev/up']) {
      expect(await stat(none, 'linux')).toBeNull()
    }
  })

  it('looks up no network or device path, not even through a link', async () => {
    const posix = disk({
      '/srv': 'folder',
      '/srv/net': { link: '/net/evil/share' },
      '/srv/up': { link: '../net/evil' },
      '/srv/slashes': { link: '//evil/share' },
    })
    for (const path of ['/net/evil/a', '//evil/a', '/srv/net/a', '/srv/up/a', '/srv/slashes/a']) {
      expect(await posix.stat(path, 'linux')).toBeNull()
    }
    expect(posix.looked.filter((path) => !path.startsWith('/srv'))).toEqual([])

    const windows = disk({
      'C:\\out': 'folder',
      'C:\\out\\share': { link: '\\\\evil\\share' },
      'C:\\out\\unc': { link: '\\\\?\\UNC\\evil\\share\\' },
      'C:\\out\\junction': { link: '\\\\?\\D:\\data\\' },
      'D:\\data': 'folder',
      'D:\\data\\a.txt': 'file',
    })
    for (const path of ['\\\\evil\\share\\a', 'C:\\out\\share\\a', 'C:\\out\\unc\\a']) {
      expect(await windows.stat(path, 'win32')).toBeNull()
    }
    expect(windows.looked.filter((path) => !path.startsWith('C:\\out'))).toEqual([])
    expect(await windows.stat('C:/out/junction/a.txt', 'win32')).toEqual({
      kind: 'file',
      path: 'C:\\out\\junction\\a.txt',
    })
  })
})
