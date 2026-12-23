// What Git takes for a repository's own folder. Its settings name programs that Git runs, so a
// plugin that may only write files must neither change such a folder nor make one: `.git`, or a
// folder that has Git's files itself, which it finds by the `HEAD` in it.

import { lstat, open, readlink } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'

const HEAD_CHARS = 255
/** Characters that some disks of a Mac leave out when they compare names. */
const IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g

/**
 * A name as a disk that ignores case compares it. A Mac's takes the long s for an s too, which only
 * its capital shows.
 */
export function foldName(name: string): string {
  return name.replace(IGNORED, '').normalize('NFC').toUpperCase().toLowerCase()
}

/** Whether an entry of this name is a repository's own folder, or the file that leads to it. */
export function isGitName(name: string): boolean {
  return foldName(name) === '.git'
}

/** Whether a file of this name would make a repository of its folder. */
export function isHeadName(name: string): boolean {
  return foldName(name) === 'head'
}

/** Whether Git would take `folder` itself for a repository, as it does a bare one. */
export async function isGitFolder(folder: string): Promise<boolean> {
  const head = path.join(folder, 'HEAD')
  try {
    const info = await lstat(head)
    if (info.isSymbolicLink()) return (await readlink(head)).startsWith('refs/')
    if (!info.isFile()) return false
    const handle = await open(head, 'r')
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_CHARS), 0, HEAD_CHARS, 0)
      return /^(?:ref:\s*refs\/|[0-9a-f]{40})/i.test(buffer.toString('latin1', 0, bytesRead))
    } finally {
      await handle.close()
    }
  } catch (error) {
    // Nothing there is the usual case; one that cannot be read may well be one.
    const { code } = error as NodeJS.ErrnoException
    return code !== 'ENOENT' && code !== 'ENOTDIR'
  }
}

/**
 * Whether the repository Git finds from `folder` upwards is one it is itself inside of, rather
 * than one whose `.git` is beside its files.
 */
export async function insideGitFolder(folder: string, platform: Platform): Promise<boolean> {
  const p = platform === 'win32' ? path.win32 : path.posix
  for (let at = folder; ;) {
    if (await lstat(p.join(at, '.git')).catch(() => null)) return false
    if (await isGitFolder(at)) return true
    const above = p.dirname(at)
    if (above === at) return false
    at = above
  }
}
