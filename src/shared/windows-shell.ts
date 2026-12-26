// Pure Windows shell and Git Bash path resolution helpers shared across host processes.
// Uses no Node.js built-ins so it stays compatible with src/shared's runtime-neutral tsconfig.

import type { Platform } from './platform'

export type WindowsShellCategory = 'git-bash' | 'powershell' | 'cmd' | 'wsl-bash' | 'other'
export type ShellSyntaxKind = 'posix' | 'powershell' | 'cmd'

/** Environment defaults that keep Git Bash / MSYS2 login shells in cwd with Windows PATH intact. */
export const WINDOWS_GIT_BASH_ENV: Readonly<Record<string, string>> = {
  CHERE_INVOKING: '1',
  MSYS2_PATH_TYPE: 'inherit',
}

const WSL_BASH_RE = /(?:^|[\\/])windows[\\/](?:system32|sysnative|syswow64)[\\/]bash(?:\.exe)?$/i
const GIT_BASH_GUI_RE = /^git-bash(?:\.exe)?$/i
const BASH_LIKE_BASENAME_RE = /^(?:bash|sh|zsh)(?:\.exe)?$/i
const POWERSHELL_BASENAME_RE = /^(?:pwsh(?:-preview)?|powershell)(?:\.exe)?$/i
const CMD_BASENAME_RE = /^(?:cmd|git-cmd)(?:\.exe)?$/i
const WINDOWS_DRIVE_OR_UNC_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/
const WINDOWS_EXE_PREFIX_RE = /^(.+?\.(?:exe|com|cmd|bat))(?=$|\s)/i

/**
 * The arguments that run `script` in Windows PowerShell, without the user's profile. The script goes
 * in as text anyone can read, never through `-EncodedCommand`: security software takes an encoded
 * command from an app for malware hiding what it runs, and may stop and remove the app (#11266).
 * Node.js quotes it as one argument, so quotes and line breaks in it arrive unchanged.
 */
export function powerShellScriptArgs(script: string): string[] {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]
}

/** Removes surrounding whitespace and one matching pair of double or single quotes. */
export function stripOuterQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/** Whether `value` is a POSIX absolute path (such as `/usr/bin/bash`, excluding UNC `//server`). */
export function isPosixStyleShellPath(value: string): boolean {
  const cleaned = stripOuterQuotes(value)
  return cleaned.startsWith('/') && !cleaned.startsWith('//')
}

/**
 * Normalizes a Windows shell path: strips matching outer quotes and converts forward slashes to
 * backslashes for drive/UNC paths while leaving POSIX-style paths intact for caller detection.
 */
export function normalizeWindowsShellPath(raw: string): string {
  const cleaned = stripOuterQuotes(raw)
  if (!cleaned) return ''
  if (isPosixStyleShellPath(cleaned)) return cleaned
  if (cleaned.startsWith('//')) {
    const rest = cleaned.slice(2).replace(/[\\/]+/g, '\\')
    return `\\\\${rest}`
  }
  if (!WINDOWS_DRIVE_OR_UNC_RE.test(cleaned)) {
    return cleaned.replace(/\//g, '\\')
  }
  if (cleaned.startsWith('\\\\')) {
    const rest = cleaned.slice(2).replace(/[\\/]+/g, '\\')
    return `\\\\${rest}`
  }
  const drive = cleaned.slice(0, 2)
  const rest = cleaned.slice(2).replace(/[\\/]+/g, '\\')
  return `${drive}${rest}`
}

/** Basename of a Windows or POSIX path without requiring node:path. */
export function shellBasename(filePath: string): string {
  const trimmed = stripOuterQuotes(filePath).replace(/[\\/]+$/, '')
  const sep = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  return sep >= 0 ? trimmed.slice(sep + 1) : trimmed
}

/** Parent directory of a normalized Windows path (preserving drive roots such as `C:\`). */
export function windowsDirname(filePath: string): string {
  const normalized = normalizeWindowsShellPath(filePath).replace(/\\+$/, '')
  if (/^[A-Za-z]:$/.test(normalized)) return `${normalized}\\`
  const sep = normalized.lastIndexOf('\\')
  if (sep < 0) return ''
  if (sep === 2 && /^[A-Za-z]:/.test(normalized)) return `${normalized.slice(0, 2)}\\`
  return normalized.slice(0, sep)
}

/** Joins Windows path segments without requiring node:path. */
export function windowsJoin(...parts: string[]): string {
  const clean = parts.map((part) => part.trim()).filter((part) => part.length > 0)
  if (clean.length === 0) return ''
  let out = normalizeWindowsShellPath(clean[0]!)
  for (let i = 1; i < clean.length; i++) {
    const segment = clean[i]!.replace(/\//g, '\\').replace(/^\\+/, '')
    if (!segment) continue
    out = out.endsWith('\\') ? `${out}${segment}` : `${out}\\${segment}`
  }
  return out
}

/** Whether `filePath` is the legacy Windows WSL launcher (`System32\bash.exe`), not Git Bash. */
export function isWslBashPath(filePath: string): boolean {
  const normalized = normalizeWindowsShellPath(filePath)
  return normalized !== '' && WSL_BASH_RE.test(normalized)
}

/** Whether `filePath` is Git for Windows's GUI Mintty wrapper (`git-bash.exe`). */
export function isWindowsGitBashGuiLauncher(filePath: string): boolean {
  const base = shellBasename(filePath)
  return base !== '' && GIT_BASH_GUI_RE.test(base)
}

/** Whether `filePath` refers to Git Bash / MSYS2 / Cygwin bash (or a POSIX bash path on Windows). */
export function isWindowsBashPath(filePath: string): boolean {
  const normalized = normalizeWindowsShellPath(filePath)
  if (!normalized || isWslBashPath(normalized)) return false
  const base = shellBasename(normalized)
  return GIT_BASH_GUI_RE.test(base) || BASH_LIKE_BASENAME_RE.test(base)
}

/** Classifies a Windows shell executable path into its behavioral family. */
export function classifyWindowsShell(filePath: string | null | undefined): WindowsShellCategory {
  if (!filePath) return 'other'
  const normalized = normalizeWindowsShellPath(filePath)
  if (!normalized) return 'other'
  if (isWslBashPath(normalized)) return 'wsl-bash'
  if (isWindowsBashPath(normalized)) return 'git-bash'
  const base = shellBasename(normalized)
  if (POWERSHELL_BASENAME_RE.test(base)) return 'powershell'
  if (CMD_BASENAME_RE.test(base)) return 'cmd'
  return 'other'
}

/** Determines the command-quoting syntax expected by `shellPath` on `platform`. */
export function shellKindForPath(
  shellPath: string | null | undefined,
  platform: Platform,
): ShellSyntaxKind {
  if (platform !== 'win32') {
    const base = shellPath ? shellBasename(shellPath) : ''
    return POWERSHELL_BASENAME_RE.test(base) ? 'powershell' : 'posix'
  }
  const category = classifyWindowsShell(shellPath)
  if (category === 'git-bash' || category === 'wsl-bash') return 'posix'
  if (category === 'cmd') return 'cmd'
  return 'powershell'
}

/** Builds argv for launching Git Bash interactively or for one-shot commands. */
export function buildWindowsBashArgs(
  mode: 'interactive' | 'command' | 'login-command',
  command?: string,
): string[] {
  if (mode === 'interactive') return ['--login', '-i']
  if (mode === 'login-command') return ['-l', '-c', command ?? '']
  return ['-c', command ?? '']
}

function dedupeWindowsPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const candidate of paths) {
    const normalized = normalizeWindowsShellPath(candidate)
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
  }
  return out
}

/**
 * Derives candidate console `bash.exe` paths from a Git Bash launcher, `usr\bin\bash.exe`,
 * `bin\bash.exe`, or `git.exe` path. When `preferBinWrapper` is true, `<gitRoot>\bin\bash.exe`
 * precedes `<gitRoot>\usr\bin\bash.exe` because Git's wrapper sets MSYS/MinGW PATH even for `-c`.
 */
export function gitBashCandidatesFromPath(
  rawPath: string,
  options: { preferBinWrapper?: boolean } = {},
): string[] {
  const normalized = normalizeWindowsShellPath(rawPath)
  if (!normalized || isPosixStyleShellPath(normalized) || isWslBashPath(normalized)) return []
  const base = shellBasename(normalized).toLowerCase()

  if (GIT_BASH_GUI_RE.test(base)) {
    const root = windowsDirname(normalized)
    if (!root) return []
    return dedupeWindowsPaths([
      windowsJoin(root, 'bin', 'bash.exe'),
      windowsJoin(root, 'usr', 'bin', 'bash.exe'),
    ])
  }

  if (base === 'git.exe' || base === 'git') {
    const parent = windowsDirname(normalized)
    if (!parent) return []
    const parentBase = shellBasename(parent).toLowerCase()
    let root = parent
    if (parentBase === 'cmd' || parentBase === 'bin') {
      const grand = windowsDirname(parent)
      const grandBase = shellBasename(grand).toLowerCase()
      if (
        parentBase === 'bin' &&
        (grandBase === 'usr' ||
          grandBase === 'mingw64' ||
          grandBase === 'mingw32' ||
          grandBase === 'clangarm64')
      ) {
        root = windowsDirname(grand)
      } else {
        root = grand
      }
    }
    if (!root) return []
    return dedupeWindowsPaths([
      windowsJoin(root, 'bin', 'bash.exe'),
      windowsJoin(root, 'usr', 'bin', 'bash.exe'),
      windowsJoin(parent, 'bash.exe'),
    ])
  }

  if (BASH_LIKE_BASENAME_RE.test(base)) {
    const parent = windowsDirname(normalized)
    const parentBase = shellBasename(parent).toLowerCase()
    const grand = parent ? windowsDirname(parent) : ''
    const grandBase = grand ? shellBasename(grand).toLowerCase() : ''

    if (parentBase === 'bin' && grandBase === 'usr') {
      const root = windowsDirname(grand)
      const binWrapper = root ? windowsJoin(root, 'bin', 'bash.exe') : ''
      if (binWrapper) {
        return dedupeWindowsPaths(
          options.preferBinWrapper ? [binWrapper, normalized] : [normalized, binWrapper],
        )
      }
    }
    if (parentBase === 'bin' && grand) {
      return dedupeWindowsPaths([normalized, windowsJoin(grand, 'usr', 'bin', 'bash.exe')])
    }
    return [normalized]
  }

  return []
}

/**
 * Returns low-priority Windows PATH directories supporting `bashPath` (appended after System32 so
 * Unix tools like `find` or `sort` never shadow built-in Windows executables).
 */
export function gitBashSupportPathDirs(bashPath: string): string[] {
  const normalized = normalizeWindowsShellPath(bashPath)
  if (!normalized || isPosixStyleShellPath(normalized)) return []
  const parent = windowsDirname(normalized)
  if (!parent) return []
  const parentBase = shellBasename(parent).toLowerCase()
  const grand = windowsDirname(parent)
  const grandBase = grand ? shellBasename(grand).toLowerCase() : ''

  if (parentBase === 'bin' && grandBase === 'usr') {
    const root = windowsDirname(grand)
    return dedupeWindowsPaths([
      root ? windowsJoin(root, 'cmd') : '',
      root ? windowsJoin(root, 'bin') : '',
      parent,
    ])
  }
  if (parentBase === 'bin' && grand) {
    return dedupeWindowsPaths([windowsJoin(grand, 'cmd'), parent])
  }
  return [parent]
}

/** Case-insensitive lookup of a Windows environment variable. */
export function readWindowsEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const target = key.toUpperCase()
  const match = Object.keys(env).find((name) => name.toUpperCase() === target)
  return match === undefined ? undefined : env[match]
}

/** Expands `%NAME%` environment variable references case-insensitively on Windows. */
export function expandWindowsEnvVars(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => readWindowsEnv(env, name) ?? whole)
}

/** Extracts the executable path from a Windows Terminal `commandline` string. */
export function extractWindowsCommandExecutable(
  commandline: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string | null {
  const trimmed = commandline.trim()
  if (!trimmed) return null

  if (trimmed.startsWith('"')) {
    const close = trimmed.indexOf('"', 1)
    if (close <= 1) return null
    const expanded = expandWindowsEnvVars(trimmed.slice(1, close), env)
    const normalized = normalizeWindowsShellPath(expanded)
    return normalized || null
  }
  if (trimmed.startsWith("'")) {
    const close = trimmed.indexOf("'", 1)
    if (close <= 1) return null
    const expanded = expandWindowsEnvVars(trimmed.slice(1, close), env)
    const normalized = normalizeWindowsShellPath(expanded)
    return normalized || null
  }

  const expanded = expandWindowsEnvVars(trimmed, env).trim()
  if (!expanded) return null
  const exeMatch = WINDOWS_EXE_PREFIX_RE.exec(expanded)
  if (exeMatch?.[1]) return normalizeWindowsShellPath(exeMatch[1])
  const firstSpace = expanded.search(/\s/)
  const token = firstSpace >= 0 ? expanded.slice(0, firstSpace) : expanded
  return normalizeWindowsShellPath(token) || null
}

/** Strips JSONC line/block comments and trailing commas while preserving quoted strings. */
function stripJsonc(raw: string): string {
  let noComments = ''
  let inString = false
  let escaped = false
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]!
    const next = raw[i + 1]
    if (inString) {
      noComments += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      noComments += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < raw.length && raw[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++
      i += 2
      continue
    }
    noComments += ch
    i++
  }

  let out = ''
  inString = false
  escaped = false
  for (let idx = 0; idx < noComments.length; idx++) {
    const ch = noComments[idx]!
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let lookahead = idx + 1
      while (lookahead < noComments.length && /\s/.test(noComments[lookahead]!)) lookahead++
      const closing = noComments[lookahead]
      if (closing === '}' || closing === ']') continue
    }
    out += ch
  }
  return out
}

export interface WindowsTerminalDefaultProfile {
  executable: string | null
  isGitBash: boolean
  profileName: string | null
}

/**
 * Parses Windows Terminal `settings.json` (JSONC) to inspect whether `defaultProfile` points to
 * Git Bash, returning the expanded executable path when configured.
 */
export function parseWindowsTerminalDefaultProfile(
  rawJson: string,
  env: Readonly<Record<string, string | undefined>> = {},
): WindowsTerminalDefaultProfile | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonc(rawJson))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const root = parsed as Record<string, unknown>
  const defaultProfile = typeof root.defaultProfile === 'string' ? root.defaultProfile.trim() : ''
  if (!defaultProfile) return null

  const profilesRaw = root.profiles
  const list: unknown[] = Array.isArray(profilesRaw)
    ? profilesRaw
    : typeof profilesRaw === 'object' &&
        profilesRaw !== null &&
        Array.isArray((profilesRaw as Record<string, unknown>).list)
      ? ((profilesRaw as Record<string, unknown>).list as unknown[])
      : []

  const target = defaultProfile.toLowerCase()
  const match = list.find((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false
    const record = entry as Record<string, unknown>
    const guid = typeof record.guid === 'string' ? record.guid.trim().toLowerCase() : ''
    const name = typeof record.name === 'string' ? record.name.trim().toLowerCase() : ''
    return guid === target || name === target
  }) as Record<string, unknown> | undefined

  if (!match) return null
  const profileName = typeof match.name === 'string' ? match.name.trim() || null : null
  const source = typeof match.source === 'string' ? match.source.trim() : ''
  const commandline = typeof match.commandline === 'string' ? match.commandline : ''
  const executable = commandline ? extractWindowsCommandExecutable(commandline, env) : null
  const isGitBash =
    (executable !== null && isWindowsBashPath(executable)) ||
    /^git\.bash$/i.test(source) ||
    (profileName !== null && /\bgit\s*bash\b/i.test(profileName))

  return { executable, isGitBash, profileName }
}

/** Standard Windows Terminal settings.json locations on Windows 10/11 (Store, Preview, unpackaged). */
export function windowsTerminalSettingsPaths(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const localAppData = readWindowsEnv(env, 'LOCALAPPDATA')
  const clean = localAppData ? normalizeWindowsShellPath(localAppData) : ''
  if (!clean || !WINDOWS_DRIVE_OR_UNC_RE.test(clean)) return []
  return [
    windowsJoin(
      clean,
      'Packages',
      'Microsoft.WindowsTerminal_8wekyb3d8bbwe',
      'LocalState',
      'settings.json',
    ),
    windowsJoin(
      clean,
      'Packages',
      'Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe',
      'LocalState',
      'settings.json',
    ),
    windowsJoin(clean, 'Microsoft', 'Windows Terminal', 'settings.json'),
  ]
}
