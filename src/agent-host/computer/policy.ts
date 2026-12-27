// What computer use never touches: Kettu itself, password managers, system settings, terminals
// and browsers, and the shortcuts and menu items that quit apps, log out, lock or empty the trash.
// Apps are matched by the identity and name the driver reports for a process, never by the agent's.

import {
  normalizeComputerAppId,
  normalizeComputerAppPublisher,
  normalizeComputerAppRoot,
  sameComputerAppId,
  type ComputerApp,
} from '@shared/computer-use'
import type { Platform } from '@shared/platform'

/** An app as the driver's `list_apps` reports it. */
export interface DriverApp {
  pid: number
  name: string
  bundleId: string | null
  /** The app bundle on macOS; the executable elsewhere. */
  launchPath: string | null
  /** Verified publisher signature identity (e.g. Authenticode signer subject), when available. */
  publisher?: string | null
}

export type BlockReason = 'kettu' | 'password_manager' | 'system' | 'terminal' | 'browser' | 'user'

/** The last segment of a path in either separator style. */
function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

const MSIX_PACKAGE_RE = /^([^_]+)_\d+(?:\.\d+)+_[^_]*_[^_]*_([a-z0-9]+)$/i
const APPIMAGE_MOUNT_RE = /^(\.mount_.{6})[A-Za-z0-9]{6}$/
const PURE_VERSION_SEGMENT_RE =
  /^(?:(?:app|v|ver|version|release|build)[-_.\s]?)?\d+\.\d+(?:[._-]\d+)*(?:[-+][a-z0-9._-]+)?$/i
const NAMED_VERSION_SEGMENT_RE =
  /^([a-z0-9][a-z0-9._\s-]*?)[-_\s]v?\d+\.\d+(?:[._-]\d+)*(?:[-+][a-z0-9._-]+)?$/i
const VERSION_PREFIX_WORDS = new Set(['app', 'v', 'ver', 'version', 'release', 'build'])

const SHARED_POSIX_CONTAINERS = new Set([
  '/',
  '/bin',
  '/sbin',
  '/tmp',
  '/var',
  '/var/tmp',
  '/usr',
  '/usr/bin',
  '/usr/sbin',
  '/usr/local',
  '/usr/local/bin',
  '/opt',
  '/home',
  '/root',
])

/**
 * Whether `root` is a shared system or user-level parent container where stripping a child version
 * directory would over-broaden grants to unrelated sibling directories.
 */
function isSharedContainerRoot(root: string): boolean {
  const lower = root.toLowerCase()
  if (SHARED_POSIX_CONTAINERS.has(lower)) return true
  if (
    /^\/home\/[^/]+(?:\/(?:downloads|desktop|documents|bin|\.local|\.local\/bin|\.local\/share))?$/.test(
      lower,
    )
  ) {
    return true
  }
  if (/^[a-z]:\/?$/.test(lower)) return true
  if (
    /^[a-z]:\/(?:windows|windows\/system32|windows\/syswow64|program files|program files \(x86\)|programdata|users|temp|tmp)$/.test(
      lower,
    )
  ) {
    return true
  }
  if (
    /^[a-z]:\/users\/[^/]+(?:\/(?:downloads|desktop|documents|appdata|appdata\/local|appdata\/local\/programs|appdata\/local\/temp|appdata\/roaming))?$/.test(
      lower,
    )
  ) {
    return true
  }
  return false
}

function joinNormalizedRoot(
  kind: 'unc' | 'drive' | 'posix' | 'relative',
  drive: string,
  segments: readonly string[],
): string {
  if (kind === 'unc') return normalizeComputerAppRoot(`//${segments.join('/')}`)
  if (kind === 'drive') {
    return normalizeComputerAppRoot(
      segments.length > 0 ? `${drive}/${segments.join('/')}` : `${drive}/`,
    )
  }
  if (kind === 'posix') {
    return normalizeComputerAppRoot(segments.length > 0 ? `/${segments.join('/')}` : '/')
  }
  return normalizeComputerAppRoot(segments.join('/'))
}

/**
 * Derives a stable install root prefix from a Windows or Linux executable path so versioned
 * subdirectories (Squirrel `app-*`, MSIX `WindowsApps`, Snap, Flatpak, AppImage mounts, semver
 * dirs) keep matching across updates while unrelated executables in other locations get distinct
 * roots and cannot share a grant.
 */
export function installRootFromPath(launchPath: string, platform: Platform): string | null {
  let text = launchPath.trim()
  if (!text) return null
  if (/^\\\\\?\\unc\\/i.test(text)) {
    text = `//${text.slice(8)}`
  } else if (/^\\\\\?\\[a-z]:[\\/]/i.test(text)) {
    text = text.slice(4)
  }
  const unc = text.startsWith('\\\\') || text.startsWith('//')
  const slashed = text.replace(/\\/g, '/')
  const driveMatch = /^([a-z]:)(?:\/|$)/i.exec(slashed)
  const kind: 'unc' | 'drive' | 'posix' | 'relative' = unc
    ? 'unc'
    : driveMatch
      ? 'drive'
      : slashed.startsWith('/')
        ? 'posix'
        : 'relative'
  const drive = driveMatch ? driveMatch[1]!.toLowerCase() : ''
  const rawBody = unc ? slashed.replace(/^\/+/, '') : driveMatch ? slashed.slice(2) : slashed
  const rawParts = rawBody.split('/').filter((part) => part.length > 0 && part !== '.')
  if (rawParts.length === 0) return null

  const minDepth = kind === 'unc' ? 2 : 0
  const resolved: string[] = []
  for (const part of rawParts) {
    if (part === '..') {
      if (resolved.length > minDepth) resolved.pop()
      continue
    }
    resolved.push(part)
  }
  // Drop the executable basename itself; need a parent location for an install root.
  if (resolved.length <= minDepth) return null
  const dirs = resolved.slice(0, -1)
  if (kind === 'relative' && dirs.length === 0) return null

  const caseInsensitive = platform === 'win32' || kind === 'drive' || kind === 'unc'
  const normDirs = caseInsensitive ? dirs.map((seg) => seg.toLowerCase()) : dirs

  // 1. Windows MSIX / Store apps under WindowsApps: bind to the Package Family Name.
  for (let i = 0; i < normDirs.length - 1; i++) {
    if (normDirs[i]!.toLowerCase() === 'windowsapps') {
      const msix = MSIX_PACKAGE_RE.exec(normDirs[i + 1]!)
      if (msix) {
        const family = `${msix[1]!.toLowerCase()}__${msix[2]!.toLowerCase()}`
        return joinNormalizedRoot(kind, drive, [...normDirs.slice(0, i + 1), family])
      }
    }
  }

  // 2. Linux Snap packages: `/snap/<name>/<rev>/...` -> `/snap/<name>`.
  if (
    kind === 'posix' &&
    normDirs[0] === 'snap' &&
    normDirs.length >= 3 &&
    /^(?:\d+|current)$/.test(normDirs[2]!)
  ) {
    return joinNormalizedRoot(kind, drive, normDirs.slice(0, 2))
  }

  // 3. Linux Flatpak packages: `.../flatpak/app/<app-id>/...` -> `.../flatpak/app/<app-id>`.
  for (let i = 0; i < normDirs.length - 2; i++) {
    if (normDirs[i] === 'flatpak' && normDirs[i + 1] === 'app') {
      return joinNormalizedRoot(kind, drive, normDirs.slice(0, i + 3))
    }
  }

  // 4. Linux AppImage FUSE mounts: `/tmp/.mount_<6prefix><6random>/...` -> `/tmp/.mount_<6prefix>`.
  if (kind === 'posix' && normDirs[0] === 'tmp' && normDirs.length >= 2) {
    const mount = APPIMAGE_MOUNT_RE.exec(normDirs[1]!)
    if (mount) {
      return joinNormalizedRoot(kind, drive, ['tmp', mount[1]!])
    }
  }

  // 5. Versioned install directories (Squirrel `app-1.0.x`, semver dirs, `MyApp-1.2.3`).
  for (let i = 0; i < normDirs.length; i++) {
    const seg = normDirs[i]!
    if (PURE_VERSION_SEGMENT_RE.test(seg)) {
      if (i > minDepth) {
        const prefix = joinNormalizedRoot(kind, drive, normDirs.slice(0, i))
        if (prefix && !isSharedContainerRoot(prefix)) return prefix
      }
      continue
    }
    const named = NAMED_VERSION_SEGMENT_RE.exec(seg)
    if (named) {
      const base = named[1]!.trim()
      if (
        base.length >= 2 &&
        /[a-z]/i.test(base) &&
        !VERSION_PREFIX_WORDS.has(base.toLowerCase())
      ) {
        return joinNormalizedRoot(kind, drive, [...normDirs.slice(0, i), base])
      }
    }
  }

  return joinNormalizedRoot(kind, drive, normDirs) || null
}

/**
 * The identity approvals are kept under: the bundle id on macOS, the executable's file name
 * elsewhere, lowercased, with Windows/Linux approvals additionally bound to the install root
 * prefix and publisher signature when available; the name when the driver reports neither.
 */
export function appIdentity(app: DriverApp, platform: Platform): ComputerApp | null {
  const name = app.name.trim()
  const bundle = app.bundleId ? normalizeComputerAppId(app.bundleId) : ''
  const rawPath = app.launchPath?.trim() ?? ''
  const file = rawPath ? normalizeComputerAppId(baseName(rawPath)) : ''
  const id = platform === 'darwin' ? bundle || file : file || bundle
  const identity = id || normalizeComputerAppId(name)
  if (!identity) return null
  if (platform === 'darwin' && bundle) {
    return { id: identity, name: name || identity }
  }
  const installRoot = rawPath ? installRootFromPath(rawPath, platform) : null
  const publisher = app.publisher ? normalizeComputerAppPublisher(app.publisher) : ''
  return {
    id: identity,
    name: name || identity,
    ...(installRoot ? { installRoot } : {}),
    ...(publisher ? { publisher } : {}),
    ...(rawPath ? { path: rawPath } : {}),
  }
}

/** macOS bundle ids and Windows and Linux executables of each kind, lowercased. */
const IDS: Record<Exclude<BlockReason, 'kettu' | 'user'>, readonly string[]> = {
  password_manager: [
    'com.1password.1password',
    'com.agilebits.onepassword7',
    'com.agilebits.onepassword-osx',
    'com.bitwarden.desktop',
    'com.lastpass.lastpassmacdesktop',
    'com.nordpass.macos.nordpass',
    'me.proton.pass.electron',
    'org.keepassxc.keepassxc',
    'com.apple.keychainaccess',
    'com.apple.passwords',
    '1password.exe',
    'bitwarden.exe',
    'keepassxc.exe',
    'keepass.exe',
    'nordpass.exe',
    'proton pass.exe',
    '1password',
    'bitwarden',
    'keepassxc',
    'seahorse',
  ],
  system: [
    'com.apple.systempreferences',
    'com.apple.securityagent',
    'com.apple.loginwindow',
    'com.apple.coreservices.uiagent',
    'systemsettings.exe',
    'control.exe',
    'consent.exe',
    'mmc.exe',
    'regedit.exe',
    'taskmgr.exe',
    'gnome-control-center',
    'systemsettings',
    'polkit-gnome-authentication-agent-1',
    'polkit-kde-authentication-agent-1',
  ],
  terminal: [
    'com.apple.terminal',
    'com.googlecode.iterm2',
    'com.mitchellh.ghostty',
    'dev.warp.warp-stable',
    'net.kovidgoyal.kitty',
    'com.github.wez.wezterm',
    'org.alacritty',
    'co.zeit.hyper',
    'org.tabby',
    'windowsterminal.exe',
    'wt.exe',
    'cmd.exe',
    'powershell.exe',
    'pwsh.exe',
    'conhost.exe',
    'openconsole.exe',
    'wezterm-gui.exe',
    'alacritty.exe',
    'mintty.exe',
    'gnome-terminal-server',
    'gnome-terminal',
    'konsole',
    'xterm',
    'kitty',
    'alacritty',
    'wezterm-gui',
    'tilix',
    'terminator',
    'foot',
    'ptyxis',
    'xfce4-terminal',
    'lxterminal',
    'ghostty',
    'warp-terminal',
  ],
  browser: [
    'com.google.chrome',
    'com.google.chrome.canary',
    'com.apple.safari',
    'com.apple.safaritechnologypreview',
    'com.microsoft.edgemac',
    'org.mozilla.firefox',
    'org.mozilla.firefoxdeveloperedition',
    'company.thebrowser.browser',
    'company.thebrowser.dia',
    'com.brave.browser',
    'com.operasoftware.opera',
    'com.vivaldi.vivaldi',
    'org.chromium.chromium',
    'app.zen-browser.zen',
    'com.kagi.kagimacos',
    'chrome.exe',
    'msedge.exe',
    'firefox.exe',
    'brave.exe',
    'opera.exe',
    'vivaldi.exe',
    'arc.exe',
    'iexplore.exe',
    'chrome',
    'google-chrome',
    'chromium',
    'chromium-browser',
    'firefox',
    'firefox-esr',
    'brave',
    'brave-browser',
    'opera',
    'vivaldi-bin',
    'microsoft-edge',
    'msedge',
  ],
}

/** App names of each kind, lowercased, for apps whose identity is not on the lists above. */
const NAMES: Record<Exclude<BlockReason, 'kettu' | 'user'>, readonly string[]> = {
  password_manager: [
    '1password',
    '1password 7',
    'bitwarden',
    'dashlane',
    'lastpass',
    'nordpass',
    'proton pass',
    'keepassxc',
    'keepass',
    'keychain access',
    'passwords',
    'enpass',
    'roboform',
    'keeper password manager',
  ],
  system: ['system settings', 'system preferences', 'settings', 'control panel'],
  terminal: [
    'terminal',
    'iterm',
    'iterm2',
    'ghostty',
    'warp',
    'kitty',
    'wezterm',
    'alacritty',
    'hyper',
    'tabby',
    'windows terminal',
    'command prompt',
    'windows powershell',
    'powershell',
    'konsole',
    'xterm',
    'tilix',
    'terminator',
    'ptyxis',
  ],
  browser: [
    'google chrome',
    'chrome',
    'safari',
    'safari technology preview',
    'microsoft edge',
    'firefox',
    'arc',
    'brave browser',
    'opera',
    'vivaldi',
    'chromium',
    'orion',
  ],
}

const KINDS = Object.keys(IDS) as Exclude<BlockReason, 'kettu' | 'user'>[]

/** What Kettu's own processes are, for blocking them. */
export interface SelfApp {
  pids: readonly number[]
  ids: readonly string[]
}

/**
 * Why computer use never touches the app, or null when the user may allow it.
 * Checks the immutable built-in denylist first, then the user's blocked apps by normalized id.
 */
export function blockedApp(
  app: ComputerApp,
  pid: number,
  self: SelfApp,
  userBlocked: readonly ComputerApp[] = [],
): BlockReason | null {
  const id = normalizeComputerAppId(app.id)
  if (self.pids.includes(pid) || self.ids.some((own) => sameComputerAppId(own, app.id))) {
    return 'kettu'
  }
  const name = app.name.trim().toLowerCase()
  for (const kind of KINDS) {
    if (IDS[kind].includes(id) || NAMES[kind].includes(name)) return kind
  }
  if (userBlocked.some((entry) => sameComputerAppId(entry.id, app.id))) {
    return 'user'
  }
  return null
}

/** Each modifier's spellings, by the one name the refused shortcuts use. */
const MODIFIERS: Record<string, string> = {
  cmd: 'cmd',
  command: 'cmd',
  meta: 'cmd',
  super: 'cmd',
  win: 'cmd',
  windows: 'cmd',
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  shift: 'shift',
}

const KEYS: Record<string, string> = {
  esc: 'escape',
  del: 'delete',
  backspace: 'delete',
  forwarddelete: 'delete',
}

/** Shortcuts that quit an app, log out, lock, force quit or empty the trash on macOS. */
const REFUSED_ON_MAC = new Set([
  'cmd+q',
  'cmd+shift+q',
  'cmd+alt+shift+q',
  'cmd+ctrl+q',
  'cmd+alt+escape',
  'cmd+shift+delete',
  'cmd+alt+shift+delete',
])

/** The same on Windows and Linux, where Win or Super with L locks and Ctrl+Q quits many apps. */
const REFUSED_ELSEWHERE = new Set([
  'alt+f4',
  'ctrl+q',
  'cmd+l',
  'ctrl+alt+delete',
  'ctrl+shift+escape',
])

const ORDER = ['cmd', 'ctrl', 'alt', 'shift']

/** A key press as one string: its modifiers in a fixed order, then the other keys. */
export function shortcut(keys: readonly string[]): string {
  const mods = new Set<string>()
  const rest: string[] = []
  for (const raw of keys) {
    const key = raw.trim().toLowerCase()
    const mod = MODIFIERS[key]
    if (mod) mods.add(mod)
    else rest.push(KEYS[key] ?? key)
  }
  return [...ORDER.filter((mod) => mods.has(mod)), ...rest].join('+')
}

/** Whether a key press quits an app, logs out, locks, force quits or empties the trash. */
export function refusedShortcut(keys: readonly string[], platform: Platform): boolean {
  return (platform === 'darwin' ? REFUSED_ON_MAC : REFUSED_ELSEWHERE).has(shortcut(keys))
}

const REFUSED_MENU = [
  'quit',
  'exit',
  'log out',
  'logout',
  'sign out',
  'shut down',
  'restart',
  'lock screen',
  'force quit',
  'empty trash',
  'empty bin',
  '退出',
  '注销',
  '登出',
  '关机',
  '重新启动',
  '锁定屏幕',
  '强制退出',
  '清倒废纸篓',
]

/** Whether a menu item quits, logs out, shuts down, locks or empties the trash. */
export function refusedMenuItem(path: readonly string[]): boolean {
  const last = path[path.length - 1]
  if (last === undefined) return false
  const item = last
    .trim()
    .toLowerCase()
    .replace(/(\.\.\.|…)$/, '')
  return REFUSED_MENU.some((word) => item.startsWith(word))
}
