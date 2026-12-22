// Guards for disk readers that build a file path from a session id a caller sent.

import { realpath } from 'node:fs/promises'
import type { Platform } from '@shared/platform'
import { isInside } from '../paths'

/**
 * Whether `id` can only name an entry directly inside a folder. The rules of every platform apply
 * on all of them: no agent whose sessions are folders names one with these characters.
 */
export function isSessionPathSegment(id: string): boolean {
  if (id.trim() === '' || id === '.' || id === '..') return false
  return !/[/\\\0]/.test(id) && !/^[A-Za-z]:/.test(id)
}

/**
 * The real path of `file` when it exists inside `root` once links are resolved, or null. `root`
 * itself may be a link, as when the user keeps an agent's folder on another volume.
 */
export async function realFileInside(
  root: string,
  file: string,
  platform: Platform,
): Promise<string | null> {
  try {
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(file)])
    return isInside(realFile, realRoot, platform) ? realFile : null
  } catch {
    return null
  }
}
