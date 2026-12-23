// Whether a project's folder is really gone, or only cannot be reached now. A folder on a disk or
// share that is not connected, or one Kettu may not read, answers much like a deleted one, and
// offering to move its project would lead the user to point it at the wrong place.

import { lstat, opendir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'

interface Info {
  /** The device the entry is on, which tells a mounted disk from the folder it is mounted in. */
  dev: number
  isDirectory(): boolean
}

export interface Disk {
  stat(value: string): Promise<Info>
  lstat(value: string): Promise<unknown>
  /** Rejects when the folder may not be listed. */
  list(folder: string): Promise<void>
}

const realDisk: Disk = {
  stat,
  lstat,
  list: async (folder) => (await opendir(folder)).close(),
}

/** A share that went away may never answer. */
const ANSWER_MS = 3000

/** Where the system mounts disks and shares; what is missing there may only be disconnected. */
const MOUNTS = /^(?:\/Volumes|\/mnt|\/media|\/run\/media|\/net|\/run\/user\/\d+\/gvfs)(?=\/)/

/** Cloud drives, each a folder of its own that is there while its app runs. */
const CLOUD = /^\/Users\/[^/]+\/Library\/CloudStorage(?=\/)/

const isMissing = (error: unknown): boolean => {
  const { code } = error as NodeJS.ErrnoException
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * True only when the folder's place can be read and the folder is not in it:
 * - any failure but "not found", such as a refused permission or no answer in time, is not gone;
 * - neither is a link that leads nowhere, nor a folder whose parent may not be listed;
 * - on Windows its drive or share has to be there; elsewhere a folder above it other than `/`;
 * - where the system mounts disks, a disk other than the mount folder's own has to be there.
 * A share mounted anywhere else leaves an empty folder that nothing tells apart, so whoever asks
 * the user names that case.
 */
export async function folderGone(
  folder: string,
  platform: Platform,
  disk: Disk = realDisk,
  answerMs = ANSWER_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), answerMs)
  })
  try {
    return await Promise.race([look(folder, platform, disk), late])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** What is at a path, or null when nothing is. A link that leads nowhere is an error. */
async function at(value: string, disk: Disk): Promise<Info | null> {
  try {
    return await disk.stat(value)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  try {
    await disk.lstat(value)
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
  throw new Error('The link leads nowhere')
}

async function look(folder: string, platform: Platform, disk: Disk): Promise<boolean> {
  const own = await at(folder, disk)
  if (own) return !own.isDirectory()

  const p = platform === 'win32' ? path.win32 : path.posix
  let above = folder
  let found: Info | null = null
  while (!found) {
    const parent = p.dirname(above)
    if (parent === above) return false
    above = parent
    found = await at(above, disk)
  }
  // A file took the place of a folder above it.
  if (!found.isDirectory()) return true
  await disk.list(above)
  if (platform === 'win32') return true
  if (above === '/' || CLOUD.exec(folder)?.[0] === above) return false
  const mounts = MOUNTS.exec(folder)?.[0]
  if (mounts === undefined) return true
  const root = await at(mounts, disk)
  return root !== null && root.dev !== found.dev
}
