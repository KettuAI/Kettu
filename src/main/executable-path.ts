// Pure Node path safety predicates shared by openLocalFile and SSH config validation
// without pulling Electron into daemon-shared modules.

import path from 'node:path'
import type { Platform } from '@shared/platform'
import { parseWslUncPath } from '@shared/wsl-path'
import { getEnv, type Env } from '../agent-host/find-command'

const WINDOWS_DRIVE_PATH = /^[a-z]:[\\/]/i

// File extensions whose default OS handler executes code, launches an installer/app bundle, or
// redirects to an arbitrary target instead of opening a document in a viewer or editor.
const BLOCKED_EXTENSIONS = new Set([
  // Windows executables, scripts, installers, shortcuts, and registry/control handlers
  '.exe',
  '.com',
  '.bat',
  '.cmd',
  '.msi',
  '.msp',
  '.msu',
  '.msix',
  '.msixbundle',
  '.appx',
  '.appxbundle',
  '.appinstaller',
  '.scr',
  '.pif',
  '.vbs',
  '.vbe',
  '.jse',
  '.wsf',
  '.wsh',
  '.hta',
  '.cpl',
  '.msc',
  '.reg',
  '.lnk',
  '.ps1',
  '.psm1',
  '.psd1',
  '.appref-ms',
  '.inf',
  '.scf',
  '.gadget',
  '.application',
  // macOS app bundles, launchers, installers, configuration profiles, scripts, and internet location shortcuts
  '.app',
  '.command',
  '.tool',
  '.action',
  '.workflow',
  '.pkg',
  '.mpkg',
  '.dmg',
  '.mobileconfig',
  '.osx',
  '.terminal',
  '.scpt',
  '.scptd',
  '.applescript',
  '.inetloc',
  '.webloc',
  '.fileloc',
  // Unix/Linux/cross-platform shell scripts, launchers, and binaries
  '.sh',
  '.bash',
  '.zsh',
  '.ksh',
  '.csh',
  '.tcsh',
  '.fish',
  '.desktop',
  '.appimage',
  '.deb',
  '.rpm',
  '.run',
  '.bin',
  '.jar',
  '.jnlp',
  '.url',
])

// On Windows, these default to Windows Script Host (wscript.exe), HTML Help (hh.exe), or the
// Python launcher/interpreter, which execute the file directly instead of opening an editor.
const WINDOWS_EXTRA_BLOCKED_EXTENSIONS = new Set(['.js', '.chm', '.py', '.pyw', '.pyc', '.pyz'])

function pathApiFor(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

export interface LocalAbsolutePathOptions {
  /** Lowercased registered local WSL 2 distribution names permitted on Windows. */
  allowedWslDistros?: ReadonlySet<string>
  /** Permit canonical `\\wsl$\<distro>` / `\\?\UNC\...` prefixes returned by OS `realpath()`. */
  allowLegacyWslPrefix?: boolean
}

export function isLocalAbsolutePath(
  value: string,
  platform: Platform,
  options?: LocalAbsolutePathOptions,
): boolean {
  if (platform === 'win32') {
    if (WINDOWS_DRIVE_PATH.test(value)) return true
    if (!options?.allowedWslDistros || options.allowedWslDistros.size === 0) return false
    const parsed = parseWslUncPath(value, { allowLegacyPrefix: options.allowLegacyWslPrefix })
    return parsed !== null && options.allowedWslDistros.has(parsed.distro.toLowerCase())
  }
  return value.startsWith('/') && !value.startsWith('//')
}

function normalizedExtension(file: string, platform: Platform): string {
  const cleaned = platform === 'win32' ? file.trimEnd().replace(/\.+$/, '') : file
  return pathApiFor(platform).extname(cleaned).toLowerCase()
}

function pathextSet(env: Env): Set<string> {
  const value = getEnv(env, 'PATHEXT', 'win32')
  if (!value) return new Set()
  const extensions = new Set<string>()
  for (const raw of value.split(';')) {
    const ext = raw.trim().toLowerCase()
    if (ext.startsWith('.') && ext.length > 1) extensions.add(ext)
  }
  return extensions
}

/** Whether opening `file` via the OS default handler carries an execution risk on `platform`. */
export function isBlockedExecutablePath(
  file: string,
  platform: Platform,
  env: Env = process.env,
): boolean {
  const ext = normalizedExtension(file, platform)
  if (ext === '') return false
  if (BLOCKED_EXTENSIONS.has(ext)) return true
  if (platform === 'win32') {
    if (WINDOWS_EXTRA_BLOCKED_EXTENSIONS.has(ext)) return true
    if (pathextSet(env).has(ext)) return true
  }
  return false
}
