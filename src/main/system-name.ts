import { readFile } from 'node:fs/promises'
import os from 'node:os'
import { platformName, WINDOWS_11_MIN_BUILD, type Platform } from '@shared/platform'
import { MAX_DEVICE_FIELD } from '@shared/remote/device'

/** A `PRETTY_NAME` line's value, quoted or bare. */
function prettyName(text: string): string | null {
  const line = /^PRETTY_NAME=(.*)$/m.exec(text)?.[1]?.trim()
  if (!line) return null
  const quoted = /^(["'])(.*)\1$/.exec(line)
  return (quoted?.[2] ?? line) || null
}

/**
 * Windows as its own product name says it, without the edition: the build alone does not tell a
 * server from the Windows of the same build.
 */
function windowsRelease(version: string, product: string | null): string {
  const build = Number(/^\d+\.\d+\.(\d+)/.exec(version)?.[1] ?? 0)
  const named = /^(?:Microsoft )?Windows (Server(?: \d{4})?(?: R2)?|\d+(?:\.\d+)?)(?![\w.])/i
  let name = named.exec(product?.trim() ?? '')?.[1] ?? ''
  // Windows 11 can still call itself Windows 10 there.
  if (name === '10' && build >= WINDOWS_11_MIN_BUILD) name = '11'
  return ['Windows', name, build > 0 ? `(${build})` : ''].filter(Boolean).join(' ')
}

/**
 * The system and its version, as a host lists this computer among its devices. `product` is what
 * the system calls itself: the text of a Linux os-release, or the product name of Windows.
 */
export function systemRelease(platform: Platform, version: string, product: string | null): string {
  const trimmed = version.trim()
  if (platform === 'darwin') return trimmed ? `macOS ${trimmed}` : 'macOS'
  if (platform === 'win32') return windowsRelease(trimmed, product)
  const release = platform === 'linux' && product ? prettyName(product) : null
  // A distribution's name carries its version; the kernel stands in when there is none.
  if (release) return release
  const name = platform === 'linux' ? 'Linux' : platform
  return trimmed ? `${name} ${trimmed}` : name
}

/**
 * The canonical device platform sent in hello and pairing requests: `systemRelease`, normalized
 * and capped to `MAX_DEVICE_FIELD` so long Linux `PRETTY_NAME` values still pass validation.
 */
export function devicePlatform(
  platform: Platform,
  version: string,
  product: string | null,
): string {
  const formatted = platformName(systemRelease(platform, version, product))
  const capped = formatted.slice(0, MAX_DEVICE_FIELD).trim()
  return capped || platformName(platform) || platform
}

/** The system as a bug report names it: the system and its version, then the architecture. */
export function systemName(
  platform: Platform,
  version: string,
  arch: string,
  product: string | null,
): string {
  const release = systemRelease(platform, version, product)
  const trimmedArch = arch.trim()
  if (!trimmedArch) return release
  // Merge arch into a trailing "(<build>)" group on Windows, e.g. "Windows 11 (26300, x64)".
  if (platform === 'win32' && /\([^()]+\)$/.test(release)) {
    return `${release.slice(0, -1)}, ${trimmedArch})`
  }
  return `${release} (${trimmedArch})`
}

let productForRun: Promise<string | null> | null = null

/** The system's name; what the system calls itself is read once per run. */
export async function systemNameForRun(): Promise<string> {
  productForRun ??= readProduct()
  return systemName(process.platform, process.getSystemVersion(), process.arch, await productForRun)
}

/** The system and its version, read once per run like `systemNameForRun`. */
export async function systemReleaseForRun(): Promise<string> {
  productForRun ??= readProduct()
  return systemRelease(process.platform, process.getSystemVersion(), await productForRun)
}

/** The canonical device platform for this run, read once per run like `systemReleaseForRun`. */
export async function devicePlatformForRun(): Promise<string> {
  productForRun ??= readProduct()
  return devicePlatform(process.platform, process.getSystemVersion(), await productForRun)
}

/** The macOS version in a SystemVersion.plist, or null when it names none. */
export function productVersion(plist: string): string | null {
  return /<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]?.trim() || null
}

/**
 * `systemNameForRun` under Node.js, which has no `process.getSystemVersion`: macOS's version from
 * its SystemVersion.plist, and the kernel's elsewhere, where a distribution names its own.
 */
export async function nodeSystemNameForRun(): Promise<string> {
  productForRun ??= readProduct()
  return systemName(process.platform, await nodeSystemVersion(), process.arch, await productForRun)
}

/** `systemReleaseForRun` under Node.js, read the same way as `nodeSystemNameForRun`. */
export async function nodeSystemReleaseForRun(): Promise<string> {
  productForRun ??= readProduct()
  return systemRelease(process.platform, await nodeSystemVersion(), await productForRun)
}

async function nodeSystemVersion(): Promise<string> {
  const plist =
    process.platform === 'darwin'
      ? await readFile('/System/Library/CoreServices/SystemVersion.plist', 'utf8').catch(() => '')
      : ''
  return productVersion(plist) ?? os.release()
}

async function readProduct(): Promise<string | null> {
  // Node.js reads it from the registry, as in "Windows Server 2022 Datacenter".
  if (process.platform === 'win32') {
    try {
      return os.version()
    } catch {
      return null
    }
  }
  let osRelease: string | null = null
  if (process.platform === 'linux') {
    for (const path of ['/etc/os-release', '/usr/lib/os-release']) {
      try {
        osRelease = await readFile(path, 'utf8')
        break
      } catch {
        // The next location, or the kernel's version.
      }
    }
  }
  return osRelease
}
