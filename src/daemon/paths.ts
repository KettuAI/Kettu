import os from 'node:os'
import path from 'node:path'

/** Names a data folder in place of the default, for tests and development. */
export const DATA_ENV = 'KETTU_DAEMON_DATA'

/** Thrown when a path depends on the user's home directory and neither HOME nor passwd provides it. */
export class HomeDirectoryError extends Error {
  constructor(message = `Cannot determine the home directory. Set HOME or ${DATA_ENV}.`) {
    super(message)
    this.name = 'HomeDirectoryError'
  }
}

/**
 * Resolves the user's home directory without throwing under arbitrary container UIDs that lack an
 * `/etc/passwd` entry. Tries `readHome()` (`os.homedir`) first, then falls back to `env.HOME`.
 */
export function safeHome(
  env: NodeJS.ProcessEnv = process.env,
  readHome: () => string = os.homedir,
): string | undefined {
  try {
    const resolved = readHome().trim()
    if (resolved) return resolved
  } catch {
    // Node throws ERR_SYSTEM_ERROR (uv_os_homedir ENOENT) when HOME is unset and UID has no passwd entry.
  }
  const fromEnv = env.HOME?.trim()
  return fromEnv || undefined
}

/** The login name; undefined where the UID has no `/etc/passwd` entry, as in some containers. */
export function safeSystemUser(
  readUserInfo: () => Pick<os.UserInfo<string>, 'username'> = os.userInfo,
): string | undefined {
  try {
    const name = readUserInfo().username.trim()
    return name || undefined
  } catch {
    return undefined
  }
}

/** The numeric UID, falling back cleanly when `process.getuid` is absent and `os.userInfo` throws. */
export function safeUid(
  getuid: (() => number) | null = process.getuid ?? null,
  readUserInfo: () => Pick<os.UserInfo<string>, 'uid'> = os.userInfo,
): number {
  if (typeof getuid === 'function') return getuid()
  try {
    return readUserInfo().uid
  } catch {
    return -1
  }
}

function isSafeSshUsername(value: string): boolean {
  if (!value) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return false
  }
  return true
}

/** Username for SSH pairing hints: `/etc/passwd` first, then sanitized `$USER`, else undefined. */
export function pairSshUser(
  env: NodeJS.ProcessEnv = process.env,
  readUserInfo: () => Pick<os.UserInfo<string>, 'username'> = os.userInfo,
): string | undefined {
  const fromPasswd = safeSystemUser(readUserInfo)
  if (fromPasswd) return fromPasswd
  const fromEnv = env.USER?.trim() ?? ''
  return isSafeSshUsername(fromEnv) ? fromEnv : undefined
}

export interface DataPathInput {
  platform: NodeJS.Platform
  home?: string
  env: NodeJS.ProcessEnv
  /** Where a relative override is resolved from. */
  cwd: string
}

/**
 * The daemon's data folder. It is not the desktop app's, so an app on the same computer stays a
 * host of its own, with its own identity and sessions.
 */
export function dataPath({ platform, home, env, cwd }: DataPathInput): string {
  const override = env[DATA_ENV]?.trim()
  if (override) return path.resolve(cwd, override)
  if (platform === 'darwin') {
    if (!home) throw new HomeDirectoryError()
    return path.join(home, 'Library', 'Application Support', 'Kettu Daemon')
  }
  // The XDG base directory spec ignores a relative path.
  const xdg = env.XDG_DATA_HOME?.trim()
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'kettu')
  if (!home) throw new HomeDirectoryError()
  return path.join(home, '.local', 'share', 'kettu')
}

// sun_path holds 104 bytes on macOS and 108 on Linux, its terminating NUL included.
const MAX_SOCKET_PATH = 103

/** The socket the CLI reaches the running daemon on, or null when the folder's path is too long. */
export function controlSocketPath(data: string): string | null {
  const socket = path.join(data, 'control.sock')
  return Buffer.byteLength(socket) <= MAX_SOCKET_PATH ? socket : null
}

/** The host's identity with its private key, where the desktop app keeps its own. */
export function keyPath(data: string): string {
  return path.join(data, 'remote', 'identity.json')
}

/** daemon 作为客户端出向连接其他主机时使用的独立设备私钥文件。 */
export function deviceKeyPath(data: string): string {
  return path.join(data, 'remote', 'device-key.json')
}

/** Where the macOS service writes the daemon's output, which launchd sends to a file. */
export function logPath(data: string): string {
  return path.join(data, 'logs', 'service-output.log')
}

/**
 * The daemon's log folder: the platform's place for logs, or the data folder's when one is named
 * in place of the default, so a test or development run keeps to its own.
 */
export function logFolderPath({ platform, home, env, cwd }: DataPathInput): string {
  const override = env[DATA_ENV]?.trim()
  if (override) return path.join(path.resolve(cwd, override), 'logs')
  if (platform === 'darwin') {
    if (!home) throw new HomeDirectoryError()
    return path.join(home, 'Library', 'Logs', 'Kettu Daemon')
  }
  const xdg = env.XDG_STATE_HOME?.trim()
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'kettu', 'logs')
  if (!home) throw new HomeDirectoryError()
  return path.join(home, '.local', 'state', 'kettu', 'logs')
}
