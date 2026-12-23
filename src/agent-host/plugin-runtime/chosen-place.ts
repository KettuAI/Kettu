// A folder or file the user chose in one of a plugin's own settings, as a place for the plugin's
// file calls. It is what the setting holds at the moment of the call and nothing else: not a
// default, not what a link put there later leads to, and never a place as wide as the home folder.

import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { canonicalizePath, isInside, samePath } from '../paths'

/** What a setting of a plugin holds, and where that was when the user chose it. */
export interface ChosenTarget {
  type: 'folder' | 'file'
  /** The whole path in the setting; '' for none. */
  path: string
  /** Null for one that opens nothing, undefined for one the user did not choose. */
  real: string | null | undefined
}

const realOf = (value: string, platform: Platform): Promise<string | null> =>
  canonicalizePath(value, platform, (at) => realpath(at)).catch(() => null)

/**
 * Whether the real path `real` is more than a choice hands over: a path of the network, or for a
 * folder a whole disk, the home folder or one around it.
 */
async function opensNothing(
  type: ChosenTarget['type'],
  real: string,
  homeDir: string,
  platform: Platform,
): Promise<boolean> {
  if (platform === 'win32' && /^[\\/]{2}/.test(real)) return true
  if (type === 'file') return false
  const p = platform === 'win32' ? path.win32 : path.posix
  if (samePath(real, p.parse(real).root, platform)) return true
  const home = (await realOf(homeDir, platform)) ?? homeDir
  if (samePath(real, home, platform) || isInside(home, real, platform)) return true
  if (isInside(real, home, platform)) return false
  // A disk that shows as a folder, as an external one does.
  const found = await Promise.all([stat(real), stat(p.dirname(real))]).catch(() => null)
  return found !== null && found[0].dev !== found[1].dev
}

/** Where the path in a setting really is, to be kept with it; null for one that opens nothing. */
export async function chosenReal(
  type: ChosenTarget['type'],
  value: string,
  homeDir: string,
  platform: Platform,
): Promise<string | null> {
  const real = await realOf(value, platform)
  if (real === null) return null
  return (await opensNothing(type, real, homeDir, platform)) ? null : real
}

/** The folder a choice opens, and the one file of it for the choice of a file. */
export async function chosenFolder(
  key: string,
  target: ChosenTarget,
  homeDir: string,
  platform: Platform,
): Promise<{ root: string; only?: string }> {
  const { type, path: value, real } = target
  const p = platform === 'win32' ? path.win32 : path.posix
  if (value === '') throw new Error(`The user has chosen no ${type} in the setting "${key}"`)
  if (real === undefined) {
    throw new Error(
      `The setting "${key}" holds a ${type} the user did not choose; it opens once they choose it`,
    )
  }
  if (real === null || (await opensNothing(type, real, homeDir, platform))) {
    throw new Error(
      `The setting "${key}" holds the home folder, a whole disk or a network path, which opens ` +
        'nothing: ask the user for a folder in it',
    )
  }
  const now = await realOf(value, platform)
  const elsewhere = new Error(
    `What the user chose in the setting "${key}" is somewhere else now: ask them to choose it again`,
  )
  if (now !== null && !samePath(now, real, platform)) throw elsewhere
  if (type === 'folder') {
    if (now === null || !(await isKind(real, 'folder'))) {
      throw new Error(`The folder the user chose in the setting "${key}" is not there now`)
    }
    return { root: real }
  }
  // The file itself may be gone, and be made again.
  const root = p.dirname(real)
  const above = await realOf(root, platform)
  if (above === null) {
    throw new Error(`The folder of the file in the setting "${key}" is not there now`)
  }
  if (!samePath(above, root, platform)) throw elsewhere
  if (now !== null && !(await isKind(real, 'file'))) {
    throw new Error(`There is no file any more at what the setting "${key}" holds`)
  }
  return { root, only: p.basename(real) }
}

async function isKind(real: string, kind: 'folder' | 'file'): Promise<boolean> {
  const info = await stat(real).catch(() => null)
  return kind === 'folder' ? info?.isDirectory() === true : info?.isFile() === true
}
