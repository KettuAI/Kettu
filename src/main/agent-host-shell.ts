// Shell actions requested by agent-host (trash, reveal in file manager, open trusted HTTP URL).

import { isAbsolute } from 'node:path'
import { shell } from 'electron'

/** Moves each absolute path to the system's trash, in turn; null once all are, else why not. */
export async function trashAll(paths: unknown): Promise<string | null> {
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string' && isAbsolute(p))) {
    return 'Not a list of absolute paths.'
  }
  for (const path of paths as string[]) {
    try {
      await shell.trashItem(path)
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  return null
}

/** Opens a directory or highlights a file in the desktop file manager; returns false if invalid. */
export async function revealLocalPath(target: unknown, isDirectory: unknown): Promise<boolean> {
  if (typeof target !== 'string' || !target || !isAbsolute(target) || target.includes('\0')) {
    return false
  }
  try {
    if (isDirectory === true) {
      const error = await shell.openPath(target)
      return error === ''
    }
    shell.showItemInFolder(target)
    return true
  } catch {
    return false
  }
}

/** Opens a validated http/https URL in the system browser; returns false on invalid URL or error. */
export async function openExternalHttpUrl(
  target: unknown,
  openBrowser: (url: string) => Promise<void> = (url) => shell.openExternal(url),
): Promise<boolean> {
  if (typeof target !== 'string' || target.length === 0 || target.length > 16_384) {
    return false
  }
  const parsed = URL.parse(target)
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return false
  }
  try {
    await openBrowser(target)
    return true
  } catch {
    return false
  }
}
