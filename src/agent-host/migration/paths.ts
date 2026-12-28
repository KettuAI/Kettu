// Normalizes paths arriving in migration plans so Windows drive roots keep their trailing
// backslash (`D:\`) and bare drive letters (`D:`) become valid absolute paths (`D:\`).

import path from 'node:path'
import type { Platform } from '@shared/platform'
import { normalizeLocalPath } from '../paths'

const BARE_WINDOWS_DRIVE = /^[A-Za-z]:$/
const WINDOWS_DRIVE_ROOT = /^([A-Za-z]):[\\/]+$/

/**
 * Normalizes a folder path from a migration plan for `platform`:
 * - Decodes `file://` URIs and Windows URL pathnames via `normalizeLocalPath`.
 * - On Windows, promotes bare drive-root paths (`D:`) to `D:\`, preserves the trailing backslash
 *   on drive roots (`D:\`, `D:/`, `D:\\` -> `D:\`), and trims excess trailing separators from
 *   non-root paths without ever stripping the root separator.
 */
export function normalizeMigrationPath(value: string, platform: Platform): string {
  const trimmed = value.trim()
  if (!trimmed) return trimmed
  const local = normalizeLocalPath(trimmed, platform)
  if (platform !== 'win32') return local
  if (BARE_WINDOWS_DRIVE.test(local)) return `${local}\\`
  const rootMatch = WINDOWS_DRIVE_ROOT.exec(local)
  if (rootMatch) return `${rootMatch[1]}:\\`
  const root = path.win32.parse(local).root
  let end = local.length
  while (end > root.length && (local[end - 1] === '\\' || local[end - 1] === '/')) {
    end--
  }
  return local.slice(0, end)
}
