/** The values of Node.js's `process.platform`, usable where Node.js types are not. */
export type Platform =
  | 'aix'
  | 'android'
  | 'cygwin'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'netbsd'
  | 'openbsd'
  | 'sunos'
  | 'win32'

/** System logo family derived from a host or device platform string. */
export type PlatformFamily = 'apple' | 'windows' | 'linux' | 'android'

const OS_NAMES: Readonly<Record<string, string>> = {
  ios: 'iOS',
  ipados: 'iPadOS',
  android: 'Android',
  darwin: 'macOS',
  macos: 'macOS',
  win32: 'Windows',
  windows: 'Windows',
  linux: 'Linux',
  chromeos: 'ChromeOS',
  cros: 'ChromeOS',
  web: 'Web',
}

// Earlier web clients sent hardware labels ("Mac", "iPhone", "iPad") instead of OS names.
// Only normalize them when standalone so values like "Mac OS X" or "iPhone 17" stay intact.
const LEGACY_EXACT_NAMES: Readonly<Record<string, string>> = {
  iphone: 'iOS',
  ipad: 'iPadOS',
  mac: 'macOS',
}

const LINUX_DISTROS: ReadonlySet<string> = new Set([
  'alpine',
  'almalinux',
  'arch',
  'bazzite',
  'cachyos',
  'centos',
  'debian',
  'deepin',
  'elementary',
  'endeavouros',
  'fedora',
  'garuda',
  'gentoo',
  'kali',
  'kubuntu',
  'lubuntu',
  'mageia',
  'manjaro',
  'mint',
  'nixos',
  'nobara',
  'opensuse',
  'pop!_os',
  'raspbian',
  'rhel',
  'rocky',
  'slackware',
  'solus',
  'steamos',
  'suse',
  'ubuntu',
  'void',
  'xubuntu',
  'zorin',
])

// Windows 11 keeps the 10.0 NT version prefix starting at build 22000.
export const WINDOWS_11_MIN_BUILD = 22000
const WINDOWS_10_MAX_BUILD = 19045
const WINDOWS_NT_10_REST_RE = /^10\.0\.(\d+)(?:\.\d+)?(?:\s+(.+))?$/

function formatWindowsRelease(rest: string): string {
  const match = WINDOWS_NT_10_REST_RE.exec(rest)
  if (!match) return `Windows ${rest}`

  const build = Number.parseInt(match[1]!, 10)
  if (!Number.isSafeInteger(build) || build <= 0) return `Windows ${rest}`

  // No Windows 10 has a build between the two, but Windows Server 2022 does.
  const major = build >= WINDOWS_11_MIN_BUILD ? ' 11' : build <= WINDOWS_10_MAX_BUILD ? ' 10' : ''
  const suffix = match[2]?.trim() ?? ''
  if (!suffix) return `Windows${major} (${build})`

  const paren = /^\(([^()]*)\)$/.exec(suffix)
  if (paren) {
    const detail = paren[1]!.trim()
    return detail ? `Windows${major} (${build}, ${detail})` : `Windows${major} (${build})`
  }

  return `Windows${major} (${build}) ${suffix}`
}

/**
 * Human-readable OS name for a host or device platform value, keeping any OS version.
 * Handles canonical values ("macOS 27.0.1", "iOS 26.1", "Android 15", "Windows 11 (26300)", "Web")
 * as well as raw `process.platform` and legacy client values ("ios", "android 15", "darwin",
 * "Windows 10.0.26300", "Mac").
 */
export function platformName(platform: Platform | string): string {
  const trimmed = platform.trim()
  if (trimmed === '') return ''
  const match = /^(\S+)(?:\s+(.+))?$/.exec(trimmed)
  if (!match) return trimmed
  const head = match[1]!.toLowerCase()
  const rest = match[2]?.trim() ?? ''
  const named = OS_NAMES[head]
  if (named) {
    if (!rest) return named
    return named === 'Windows' ? formatWindowsRelease(rest) : `${named} ${rest}`
  }
  if (!rest) {
    const legacy = LEGACY_EXACT_NAMES[head]
    if (legacy) return legacy
  }
  return trimmed
}

/** The logo family a host or device platform names, or null when none applies. */
export function platformFamily(platform: Platform | string): PlatformFamily | null {
  const canonical = platformName(platform)
  if (canonical === '') return null
  const lower = canonical.toLowerCase()
  const head = lower.split(/\s+/, 1)[0] ?? ''
  if (head === 'ios' || head === 'ipados' || head === 'macos' || lower.startsWith('mac os')) {
    return 'apple'
  }
  if (head === 'windows') return 'windows'
  if (head === 'android') return 'android'
  if (
    head === 'linux' ||
    /\blinux\b/.test(lower) ||
    lower.startsWith('red hat') ||
    LINUX_DISTROS.has(head)
  ) {
    return 'linux'
  }
  return null
}
