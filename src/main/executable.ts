import { access, constants, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'

const WINDOWS_PROGRAMS = new Set(['.exe', '.com', '.cmd', '.bat'])
const NODE_SCRIPT_EXTENSIONS = new Set(['.cjs', '.js', '.mjs'])

export interface ExecutableFileOptions {
  /** Allow Node.js CLI entry scripts (`.cjs`, `.js`, `.mjs`), including 0644 files without `+x`. */
  allowNodeScripts?: boolean
}

function extensionOf(file: string, platform: Platform): string {
  return (platform === 'win32' ? path.win32 : path.posix).extname(file).toLowerCase()
}

/** Whether `file` ends with a Node.js script extension (`.cjs`, `.js`, `.mjs`). */
export function isNodeScriptPath(file: string, platform: Platform = process.platform): boolean {
  return NODE_SCRIPT_EXTENSIONS.has(extensionOf(file, platform))
}

/** Whether a path picked in a file dialog is a program this platform can start. */
export async function isExecutableFile(
  file: string,
  platform: Platform,
  options?: ExecutableFileOptions,
): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false
    if (options?.allowNodeScripts && isNodeScriptPath(file, platform)) return true
    if (platform === 'win32') return WINDOWS_PROGRAMS.has(extensionOf(file, platform))
    await access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}
