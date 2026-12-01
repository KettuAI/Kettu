// Shared single-folder name validation for host directory creation (`paths.mkdir`), used by both
// the agent host validator and the remote folder browser dialog.

import type { Platform } from './platform'

export const FOLDER_NAME_MAX_CHARS = 255

export type FolderNameError =
  | 'empty'
  | 'dot'
  | 'separator'
  | 'nul'
  | 'control'
  | 'tooLong'
  | 'windowsChars'
  | 'windowsTrailing'
  | 'windowsReserved'

const WINDOWS_FORBIDDEN_CHARS = /[<>:"|?*]/
const WINDOWS_RESERVED_BASE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/

/** Trims surrounding whitespace from user-entered folder names before validation. */
export function normalizeFolderName(raw: string): string {
  return raw.trim()
}

/** Validates a single folder name for `platform`, returning null when valid or an error code. */
export function validateFolderName(name: string, platform: Platform): FolderNameError | null {
  if (name.includes('\0')) return 'nul'
  if (name.length === 0 || name.trim().length === 0) return 'empty'
  if (name.length > FOLDER_NAME_MAX_CHARS) return 'tooLong'
  if (name === '.' || name === '..') return 'dot'
  if (name.includes('/') || name.includes('\\')) return 'separator'
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return 'control'
  }
  if (platform === 'win32') {
    if (WINDOWS_FORBIDDEN_CHARS.test(name)) return 'windowsChars'
    if (name.endsWith('.') || name.endsWith(' ')) return 'windowsTrailing'
    const base = name.split('.')[0]?.toUpperCase() ?? ''
    if (WINDOWS_RESERVED_BASE.test(base)) return 'windowsReserved'
  }
  return null
}

/** Plain English validation reason for RPC `invalid_params` errors. */
export function folderNameErrorMessage(error: FolderNameError): string {
  switch (error) {
    case 'empty':
      return 'Folder name must not be empty'
    case 'dot':
      return 'Folder name cannot be "." or ".."'
    case 'separator':
      return 'Folder name cannot contain path separators'
    case 'nul':
      return 'Folder name contains a NUL character'
    case 'control':
      return 'Folder name cannot contain control characters'
    case 'tooLong':
      return `Folder name is longer than ${FOLDER_NAME_MAX_CHARS} characters`
    case 'windowsChars':
      return 'Folder name contains characters not allowed on Windows'
    case 'windowsTrailing':
      return 'Folder name cannot end with a period or space on Windows'
    case 'windowsReserved':
      return 'Folder name is reserved on Windows'
  }
}
