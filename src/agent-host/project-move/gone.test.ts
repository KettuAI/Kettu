import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { folderGone, type Disk } from './gone'

type Entry = number | 'file' | 'link' | 'denied' | 'silent'

const failure = (code: string) => Object.assign(new Error(code), { code })

/** A disk with only these entries: a folder by the number of its device, or something else. */
function disk(entries: Record<string, Entry>, unlisted: string[] = []): Disk {
  const info = async (value: string) => {
    const entry = entries[value]
    if (entry === undefined || entry === 'link') throw failure('ENOENT')
    if (entry === 'denied') throw failure('EPERM')
    if (entry === 'silent') return new Promise<never>(() => {})
    return { dev: entry === 'file' ? 1 : entry, isDirectory: () => entry !== 'file' }
  }
  return {
    stat: info,
    lstat: async (value) => (entries[value] === 'link' ? {} : info(value)),
    list: async (folder) => {
      if (unlisted.includes(folder)) throw failure('EACCES')
    },
  }
}

const gone = (
  folder: string,
  entries: Record<string, Entry>,
  platform: Platform = 'darwin',
  unlisted?: string[],
) => folderGone(folder, platform, disk(entries, unlisted), 50)

const HOME = { '/': 1, '/Users': 1, '/Users/me': 1 } as const

describe('folderGone', () => {
  it('is true for a deleted or renamed folder, also with the folders above it', async () => {
    expect(await gone('/Users/me/app', HOME)).toBe(true)
    expect(await gone('/Users/me/work/app', HOME)).toBe(true)
    expect(await gone('/Users/me/app', { ...HOME, '/Users/me/app': 'file' })).toBe(true)
    expect(await gone('D:\\work\\app', { 'D:\\': 1 }, 'win32')).toBe(true)
  })

  it('is false for a folder that is there', async () => {
    expect(await gone('/Users/me/app', { ...HOME, '/Users/me/app': 1 })).toBe(false)
  })

  it('is false on a disk that is not connected', async () => {
    const mac = { '/': 1, '/Volumes': 1 }
    expect(await gone('/Volumes/USB/app', mac)).toBe(false)
    // The disk is there and the folder is not.
    expect(await gone('/Volumes/USB/app', { ...mac, '/Volumes/USB': 2 })).toBe(true)
    // The folder a disk was mounted in stayed behind, empty.
    expect(await gone('/Volumes/USB/app', { ...mac, '/Volumes/USB': 1 })).toBe(false)
    const linux = { '/': 1, '/media': 1, '/media/me': 1 }
    expect(await gone('/media/me/USB/app', linux, 'linux')).toBe(false)
    expect(await gone('/media/me/USB/app', { ...linux, '/media/me/USB': 2 }, 'linux')).toBe(true)
    expect(await gone('/data/app', { '/': 1 }, 'linux')).toBe(false)
    expect(await gone('E:\\app', { 'C:\\': 1 }, 'win32')).toBe(false)
  })

  it('is false on a share or a cloud drive that is away', async () => {
    expect(await gone('/mnt/nas/app', { '/': 1, '/mnt': 1, '/mnt/nas': 1 }, 'linux')).toBe(false)
    expect(await gone('\\\\nas\\work\\app', { 'C:\\': 1 }, 'win32')).toBe(false)
    expect(await gone('\\\\nas\\work\\app', { '\\\\nas\\work\\': 1 }, 'win32')).toBe(true)
    const cloud = '/Users/me/Library/CloudStorage'
    const there = { ...HOME, '/Users/me/Library': 1, [cloud]: 1 }
    expect(await gone(`${cloud}/Drive/app`, there)).toBe(false)
    expect(await gone(`${cloud}/Drive/app`, { ...there, [`${cloud}/Drive`]: 1 })).toBe(true)
  })

  it('is false without the permission to look', async () => {
    expect(await gone('/Users/me/app', { ...HOME, '/Users/me/app': 'denied' })).toBe(false)
    expect(
      await gone('/Users/me/Documents/app', { ...HOME, '/Users/me/Documents': 'denied' }),
    ).toBe(false)
    expect(await gone('/Users/me/app', HOME, 'darwin', ['/Users/me'])).toBe(false)
  })

  it('is false for a link that leads nowhere and for a disk that does not answer', async () => {
    expect(await gone('/Users/me/app', { ...HOME, '/Users/me/app': 'link' })).toBe(false)
    expect(await gone('/Users/me/ext/app', { ...HOME, '/Users/me/ext': 'link' })).toBe(false)
    expect(await gone('/Users/me/app', { ...HOME, '/Users/me/app': 'silent' })).toBe(false)
  })
})
