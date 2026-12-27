// Opens an existing local regular file in the system's default app. Untrusted paths from the
// renderer are checked before Electron's shell.openPath runs so directories, missing files,
// network shares, and executable programs or scripts cannot be launched by mistake.

import type { Stats } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { shell } from 'electron'
import type { Platform } from '@shared/platform'
import { normalizeWindowsUrlPathname } from '@shared/windows-path'
import { normalizeWslUncPath, stripWindowsExtendedPrefix } from '@shared/wsl-path'
import type { Env } from '../agent-host/find-command'
import { statOutsidePath } from '../agent-host/outside-path'
import { isInside, samePath } from '../agent-host/paths'
import { isBlockedExecutablePath, isLocalAbsolutePath } from './executable-path'
import { t } from './i18n'
import { isMacosFinderAlias } from './macos-alias'

export { isBlockedExecutablePath } from './executable-path'

const OPEN_FILE_MAX_CHARS = 4_096
const POSIX_EXEC_MASK = 0o111

export interface OpenLocalFileOptions {
  platform?: Platform
  env?: Env
  /** Optional root directory that the resolved realpath must lie strictly inside. */
  withinRoot?: unknown
  /** Lowercased registered local WSL 2 distribution names allowed on Windows. */
  allowedWslDistros?: ReadonlySet<string>
  stat?(file: string): Promise<Pick<Stats, 'isFile' | 'isDirectory' | 'mode'>>
  realpath?(file: string): Promise<string>
  isMacosAlias?(file: string): Promise<boolean>
  openPath?(file: string): Promise<string>
}

export interface ShowLocalItemOptions {
  platform?: Platform
  /** Optional root directory that the resolved realpath must lie within (equal or strictly inside). */
  withinRoot?: unknown
  /** Lowercased registered local WSL 2 distribution names allowed on Windows. */
  allowedWslDistros?: ReadonlySet<string>
  realpath?(file: string): Promise<string>
  showItemInFolder?(file: string): void
}

function pathApiFor(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Validates an untrusted path argument and ensures it is a local absolute path. */
function validateLocalPath(
  value: unknown,
  platform: Platform,
  allowedWslDistros?: ReadonlySet<string>,
): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > OPEN_FILE_MAX_CHARS) {
    throw new Error(`A path must be a string of 1 to ${OPEN_FILE_MAX_CHARS} characters`)
  }
  if (value.includes('\0')) throw new Error('A path must not contain a NUL character')
  const normalized = platform === 'win32' ? normalizeWindowsUrlPathname(value) : value
  if (normalized.length === 0 || normalized.length > OPEN_FILE_MAX_CHARS) {
    throw new Error(`A path must be a string of 1 to ${OPEN_FILE_MAX_CHARS} characters`)
  }
  if (normalized.includes('\0')) throw new Error('A path must not contain a NUL character')
  if (!isLocalAbsolutePath(normalized, platform, { allowedWslDistros })) {
    throw new Error('A path must be a local absolute path')
  }
  return normalized
}

function normalizeResolvedLocalPath(
  resolved: string,
  platform: Platform,
  allowedWslDistros?: ReadonlySet<string>,
): string {
  if (platform !== 'win32') return resolved
  if (allowedWslDistros && allowedWslDistros.size > 0) {
    return normalizeWslUncPath(resolved, allowedWslDistros)
  }
  return stripWindowsExtendedPrefix(resolved)
}

/**
 * Opens an existing local regular file in the system's default app.
 * Rejects relative paths, UNC/remote paths, missing paths, directories, and executable files/scripts.
 */
export async function openLocalFile(
  target: unknown,
  options: OpenLocalFileOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const statFn = options.stat ?? stat
  const realpathFn = options.realpath ?? realpath
  const openPathFn = options.openPath ?? ((file: string) => shell.openPath(file))

  const checked = validateLocalPath(target, platform, options.allowedWslDistros)
  const pathApi = pathApiFor(platform)
  const name = pathApi.basename(checked) || checked

  let resolved: string
  try {
    resolved = normalizeResolvedLocalPath(
      await realpathFn(checked),
      platform,
      options.allowedWslDistros,
    )
  } catch (error) {
    if (isMissingError(error)) {
      throw new Error(t('shell.notFound', { name }), { cause: error })
    }
    throw new Error(t('shell.openFailed', { name, reason: messageOf(error) }), { cause: error })
  }

  if (
    !isLocalAbsolutePath(resolved, platform, {
      allowedWslDistros: options.allowedWslDistros,
      allowLegacyWslPrefix: true,
    })
  ) {
    throw new Error(t('shell.notFile', { name }))
  }

  if (options.withinRoot !== undefined) {
    const checkedRoot = validateLocalPath(options.withinRoot, platform, options.allowedWslDistros)
    let canonicalRoot: string
    try {
      canonicalRoot = normalizeResolvedLocalPath(
        await realpathFn(checkedRoot),
        platform,
        options.allowedWslDistros,
      )
    } catch (error) {
      throw new Error(t('shell.openFailed', { name, reason: messageOf(error) }), { cause: error })
    }
    if (
      !isLocalAbsolutePath(canonicalRoot, platform, {
        allowedWslDistros: options.allowedWslDistros,
        allowLegacyWslPrefix: true,
      }) ||
      !isInside(resolved, canonicalRoot, platform)
    ) {
      throw new Error(t('shell.notFile', { name }))
    }
  }

  let info: Pick<Stats, 'isFile' | 'isDirectory' | 'mode'>
  try {
    info = await statFn(resolved)
  } catch (error) {
    if (isMissingError(error)) {
      throw new Error(t('shell.notFound', { name }), { cause: error })
    }
    throw new Error(t('shell.openFailed', { name, reason: messageOf(error) }), { cause: error })
  }

  if (!info.isFile()) {
    throw new Error(t('shell.notFile', { name }))
  }

  // Check both the requested path and its resolved real path so symlinks cannot disguise blocked
  // extensions, and refuse files with POSIX execute bits on macOS/Linux.
  const hasPosixExecBit = platform !== 'win32' && (info.mode & POSIX_EXEC_MASK) !== 0
  if (
    hasPosixExecBit ||
    isBlockedExecutablePath(checked, platform, env) ||
    isBlockedExecutablePath(resolved, platform, env)
  ) {
    throw new Error(t('shell.executable', { name }))
  }

  // On macOS, realpath() does not resolve Finder aliases, whereas shell.openPath() follows them
  // via Launch Services and can launch arbitrary apps or scripts. Fail closed on Finder aliases.
  if (platform === 'darwin') {
    const checkMacosAlias =
      options.isMacosAlias ?? (options.stat === undefined ? isMacosFinderAlias : undefined)
    if (checkMacosAlias) {
      let isAlias: boolean
      try {
        isAlias = await checkMacosAlias(resolved)
      } catch (error) {
        if (isMissingError(error)) {
          throw new Error(t('shell.notFound', { name }), { cause: error })
        }
        throw new Error(t('shell.openFailed', { name, reason: messageOf(error) }), {
          cause: error,
        })
      }
      if (isAlias) {
        throw new Error(t('shell.executable', { name }))
      }
    }
  }

  let failure: string
  try {
    failure = await openPathFn(resolved)
  } catch (error) {
    throw new Error(t('shell.openFailed', { name, reason: messageOf(error) }), { cause: error })
  }
  if (failure) {
    throw new Error(t('shell.openFailed', { name, reason: failure }))
  }
}

/**
 * Reveals a local file or folder in the system file manager. When `options.withinRoot` is
 * provided, enforces canonical realpath containment so symlinks or traversal paths cannot escape
 * the authorized root.
 */
export async function showLocalItem(
  target: unknown,
  options: ShowLocalItemOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const realpathFn = options.realpath ?? realpath
  const showFn = options.showItemInFolder ?? ((file: string) => shell.showItemInFolder(file))

  const checked = validateLocalPath(target, platform, options.allowedWslDistros)
  if (options.withinRoot === undefined) {
    showFn(checked)
    return
  }

  const pathApi = pathApiFor(platform)
  const name = pathApi.basename(checked) || checked
  const checkedRoot = validateLocalPath(options.withinRoot, platform, options.allowedWslDistros)

  let canonicalRoot: string
  let resolved: string
  try {
    canonicalRoot = normalizeResolvedLocalPath(
      await realpathFn(checkedRoot),
      platform,
      options.allowedWslDistros,
    )
    resolved = normalizeResolvedLocalPath(
      await realpathFn(checked),
      platform,
      options.allowedWslDistros,
    )
  } catch (error) {
    if (isMissingError(error)) {
      throw new Error(t('shell.notFound', { name }), { cause: error })
    }
    throw new Error(t('shell.openFailed', { name, reason: messageOf(error) }), { cause: error })
  }

  if (
    !isLocalAbsolutePath(canonicalRoot, platform, {
      allowedWslDistros: options.allowedWslDistros,
      allowLegacyWslPrefix: true,
    }) ||
    !isLocalAbsolutePath(resolved, platform, {
      allowedWslDistros: options.allowedWslDistros,
      allowLegacyWslPrefix: true,
    }) ||
    (!samePath(resolved, canonicalRoot, platform) && !isInside(resolved, canonicalRoot, platform))
  ) {
    throw new Error(t('shell.notFile', { name }))
  }
  showFn(resolved)
}

/**
 * Selects a file or folder outside any project in the system file manager. The path comes from a
 * reply, so it is checked again here. `showItemInFolder` selects the item in its parent folder on
 * every platform, for folders, app bundles, executables and shortcuts alike; `openPath` would run
 * or enter them.
 */
export async function locateOutsideItem(target: unknown): Promise<void> {
  if (typeof target !== 'string') throw new Error('A path must be a string')
  const found = await statOutsidePath(target, process.platform as Platform)
  if (found === null) {
    const name = pathApiFor(process.platform as Platform).basename(target) || target
    throw new Error(t('shell.gone', { name }))
  }
  shell.showItemInFolder(found.path)
}
