// Detects and normalizes Windows Git Bash paths and environment variables so coding agents run
// shell commands through console bash.exe instead of failing on git-bash.exe / POSIX SHELL paths
// or falling back to PowerShell.

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  classifyWindowsShell,
  gitBashCandidatesFromPath,
  gitBashSupportPathDirs,
  isPosixStyleShellPath,
  isWindowsBashPath,
  isWindowsGitBashGuiLauncher,
  normalizeWindowsShellPath,
  parseWindowsTerminalDefaultProfile,
  WINDOWS_GIT_BASH_ENV,
  windowsTerminalSettingsPaths,
  type WindowsTerminalDefaultProfile,
} from '@shared/windows-shell'
import { deleteEnv, getEnv, pathEntries, type Env } from './find-command'

/** Injectable filesystem interface so Windows Git Bash resolution can be tested on any OS. */
export interface WindowsGitBashFs {
  isFile(filePath: string): Promise<boolean>
  isDir(dirPath: string): Promise<boolean>
  readFile(filePath: string): Promise<string | null>
}

export const DEFAULT_WINDOWS_GIT_BASH_FS: WindowsGitBashFs = {
  isFile: async (filePath) => {
    try {
      return (await stat(filePath)).isFile()
    } catch {
      return false
    }
  },
  isDir: async (dirPath) => {
    try {
      return (await stat(dirPath)).isDirectory()
    } catch {
      return false
    }
  },
  readFile: async (filePath) => {
    try {
      return await readFile(filePath, 'utf8')
    } catch {
      return null
    }
  },
}

export type WindowsGitBashSource =
  'settings' | 'claude-env' | 'shell-env' | 'windows-terminal' | 'detected' | 'none'

export interface WindowsGitBashResolution {
  /** Verified runnable console bash.exe path, or null when no usable Git Bash is installed. */
  bashPath: string | null
  /** True when the user configured Git Bash as the default/preferred shell on Windows. */
  preferred: boolean
  /** Where the resolved path or preference originated. */
  source: WindowsGitBashSource
  /** Existing low-priority PATH directories needed alongside bashPath. */
  pathDirs: string[]
  /** Actionable diagnostic message when a configured Git Bash path was broken or missing. */
  warning: string | null
}

export interface WindowsGitBashOptions {
  /** Kettu Settings -> Terminal -> Default shell (`terminal.shellPath`), when configured. */
  terminalShellPath?: string | null
  /** Filesystem implementation; defaults to host disk access. */
  fs?: WindowsGitBashFs
}

function pathKey(entry: string): string {
  return entry.toLowerCase().replace(/[\\/]+$/, '')
}

function envDir(env: Env, name: string): string | null {
  const raw = getEnv(env, name, 'win32')
  if (!raw) return null
  const normalized = normalizeWindowsShellPath(raw)
  if (!normalized || !path.win32.isAbsolute(normalized)) return null
  return normalized
}

function systemDriveRoot(env: Env): string {
  const drive = getEnv(env, 'SystemDrive', 'win32')?.trim()
  if (drive && /^[A-Za-z]:$/.test(drive)) return `${drive}\\`
  const systemRoot = envDir(env, 'SystemRoot')
  return systemRoot ? path.win32.parse(systemRoot).root : 'C:\\'
}

function uniquePaths(paths: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const candidate of paths) {
    if (!candidate) continue
    const normalized = normalizeWindowsShellPath(candidate)
    if (!normalized) continue
    const key = pathKey(normalized)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
  }
  return out
}

async function firstExistingFile(
  candidates: readonly string[],
  fs: WindowsGitBashFs,
): Promise<string | null> {
  for (const candidate of candidates) {
    if (await fs.isFile(candidate)) return candidate
  }
  return null
}

async function existingSupportDirs(bashPath: string, fs: WindowsGitBashFs): Promise<string[]> {
  const dirs = gitBashSupportPathDirs(bashPath)
  const checks = await Promise.all(dirs.map((dir) => fs.isDir(dir)))
  return dirs.filter((_, index) => checks[index])
}

/** Collects standard Git for Windows / MSYS2 console bash.exe candidates in priority order. */
export function standardWindowsGitBashCandidates(env: Env): string[] {
  const candidates: string[] = []

  // 1. Derive Git root from PATH entries (e.g. C:\Program Files\Git\cmd or custom Git installs).
  for (const entry of pathEntries(env, 'win32')) {
    const normalized = normalizeWindowsShellPath(entry)
    if (!normalized) continue
    const lower = normalized.toLowerCase()
    if (lower.includes('git') || lower.includes('msys') || lower.includes('cygwin')) {
      candidates.push(...gitBashCandidatesFromPath(path.win32.join(normalized, 'git.exe')))
      candidates.push(path.win32.join(normalized, 'bash.exe'))
    }
  }

  // 2. Standard Git for Windows and package manager install locations.
  const programFiles = envDir(env, 'ProgramFiles')
  const programFilesX86 = envDir(env, 'ProgramFiles(x86)')
  const localAppData = envDir(env, 'LOCALAPPDATA')
  const userProfile = envDir(env, 'USERPROFILE')
  const scoop = envDir(env, 'SCOOP')
  const chocolatey = envDir(env, 'ChocolateyInstall')
  const drive = systemDriveRoot(env)

  const roots = uniquePaths([
    programFiles ? path.win32.join(programFiles, 'Git') : null,
    programFilesX86 ? path.win32.join(programFilesX86, 'Git') : null,
    localAppData ? path.win32.join(localAppData, 'Programs', 'Git') : null,
    scoop ? path.win32.join(scoop, 'apps', 'git', 'current') : null,
    userProfile ? path.win32.join(userProfile, 'scoop', 'apps', 'git', 'current') : null,
    chocolatey ? path.win32.join(chocolatey, 'lib', 'git', 'tools') : null,
    path.win32.join(drive, 'Git'),
  ])

  for (const root of roots) {
    candidates.push(path.win32.join(root, 'bin', 'bash.exe'))
    candidates.push(path.win32.join(root, 'usr', 'bin', 'bash.exe'))
  }

  // 3. Fallback to standalone MSYS2 installation.
  candidates.push(path.win32.join(drive, 'msys64', 'usr', 'bin', 'bash.exe'))

  return uniquePaths(candidates)
}

/** Finds the first runnable Git Bash console executable installed on Windows. */
export async function findInstalledWindowsGitBash(
  env: Env,
  fs: WindowsGitBashFs = DEFAULT_WINDOWS_GIT_BASH_FS,
): Promise<string | null> {
  return firstExistingFile(standardWindowsGitBashCandidates(env), fs)
}

/** Reads Windows Terminal's settings.json to inspect its default profile, if present. */
export async function readWindowsTerminalDefaultProfile(
  env: Env,
  fs: WindowsGitBashFs = DEFAULT_WINDOWS_GIT_BASH_FS,
): Promise<WindowsTerminalDefaultProfile | null> {
  for (const settingsPath of windowsTerminalSettingsPaths(env)) {
    const raw = await fs.readFile(settingsPath)
    if (raw === null) continue
    const profile = parseWindowsTerminalDefaultProfile(raw, env)
    if (profile) return profile
  }
  return null
}

async function resolveCandidatePath(rawPath: string, fs: WindowsGitBashFs): Promise<string | null> {
  const candidates = gitBashCandidatesFromPath(rawPath, { preferBinWrapper: true })
  return firstExistingFile(candidates, fs)
}

/**
 * Resolves the runnable Windows Git Bash console executable (`bash.exe`) and whether the user
 * selected Git Bash as their default shell (via Kettu settings, `SHELL`, or Windows Terminal).
 */
export async function resolveWindowsGitBash(
  env: Env,
  options: WindowsGitBashOptions = {},
): Promise<WindowsGitBashResolution> {
  const fs = options.fs ?? DEFAULT_WINDOWS_GIT_BASH_FS
  const warnings: string[] = []

  const settingsShell = options.terminalShellPath?.trim() ?? ''
  const settingsCategory = settingsShell ? classifyWindowsShell(settingsShell) : null
  const settingsExplicitNonBash = settingsCategory !== null && settingsCategory !== 'git-bash'

  const claudeEnvRaw = getEnv(env, 'CLAUDE_CODE_GIT_BASH_PATH', 'win32')?.trim() ?? ''
  const shellEnvRaw = getEnv(env, 'SHELL', 'win32')?.trim() ?? ''

  let preferred = false
  let bashPath: string | null = null
  let source: WindowsGitBashSource = 'none'

  // 1. Explicit Kettu terminal.shellPath pointing to Git Bash (including git-bash.exe wrapper).
  if (settingsShell && settingsCategory === 'git-bash') {
    preferred = true
    const resolved = isPosixStyleShellPath(settingsShell)
      ? await findInstalledWindowsGitBash(env, fs)
      : await resolveCandidatePath(settingsShell, fs)
    if (resolved) {
      bashPath = resolved
      source = 'settings'
    } else {
      warnings.push(
        `Configured terminal shell "${settingsShell}" does not point to a runnable Git Bash executable.`,
      )
    }
  }

  // 2. Existing CLAUDE_CODE_GIT_BASH_PATH (normalized & unwrapped from git-bash.exe if needed).
  if (!bashPath && claudeEnvRaw) {
    const resolved = isPosixStyleShellPath(claudeEnvRaw)
      ? await findInstalledWindowsGitBash(env, fs)
      : await resolveCandidatePath(claudeEnvRaw, fs)
    if (resolved) {
      bashPath = resolved
      source = 'claude-env'
    } else {
      warnings.push(
        `CLAUDE_CODE_GIT_BASH_PATH="${claudeEnvRaw}" does not point to a runnable bash.exe.`,
      )
    }
  }

  // 3. Inherited Windows SHELL variable pointing to Git Bash or POSIX /usr/bin/bash.
  if (shellEnvRaw && isWindowsBashPath(shellEnvRaw)) {
    if (!settingsExplicitNonBash) preferred = true
    if (!bashPath) {
      const resolved = isPosixStyleShellPath(shellEnvRaw)
        ? null
        : await resolveCandidatePath(shellEnvRaw, fs)
      if (resolved) {
        bashPath = resolved
        source = 'shell-env'
      } else if (!isPosixStyleShellPath(shellEnvRaw)) {
        warnings.push(`SHELL="${shellEnvRaw}" does not point to a runnable bash.exe.`)
      }
    }
  }

  // 4. Windows 11 Windows Terminal default profile (skipped only if Kettu explicitly picks pwsh/cmd).
  if (!settingsExplicitNonBash) {
    const wtProfile = await readWindowsTerminalDefaultProfile(env, fs)
    if (wtProfile?.isGitBash) {
      preferred = true
      if (!bashPath && wtProfile.executable) {
        const resolved = await resolveCandidatePath(wtProfile.executable, fs)
        if (resolved) {
          bashPath = resolved
          source = 'windows-terminal'
        } else {
          warnings.push(
            `Windows Terminal default Git Bash profile executable "${wtProfile.executable}" was not found.`,
          )
        }
      }
    }
  }

  // 5. Auto-discover Git for Windows installation (needed by Claude Code on Windows and as fallback
  //    for POSIX SHELL=/usr/bin/bash or Windows Terminal's dynamic Git.Bash profile).
  if (!bashPath) {
    const detected = await findInstalledWindowsGitBash(env, fs)
    if (detected) {
      bashPath = detected
      source = preferred ? (source === 'none' ? 'detected' : source) : 'detected'
    }
  }

  const pathDirs = bashPath ? await existingSupportDirs(bashPath, fs) : []
  return {
    bashPath,
    preferred,
    source,
    pathDirs,
    warning: warnings.length > 0 ? warnings.join(' ') : null,
  }
}

function appendWindowsPathDirs(env: Env, dirs: readonly string[]): Env {
  if (dirs.length === 0) return env
  const existing = pathEntries(env, 'win32')
  const known = new Set(existing.map(pathKey))
  const additions = dirs.filter((dir) => !known.has(pathKey(dir)))
  if (additions.length === 0) return env

  const name = Object.keys(env).find((candidate) => candidate.toUpperCase() === 'PATH') ?? 'Path'
  const out = { ...env }
  deleteEnv(out, 'PATH', 'win32')
  out[name] = [...existing, ...additions].join(';')
  return out
}

function setWindowsEnvKey(env: Env, key: string, value: string): void {
  deleteEnv(env, key, 'win32')
  env[key] = value
}

/**
 * Applies Windows Git Bash normalization to an agent environment:
 * - Populates or repairs `CLAUDE_CODE_GIT_BASH_PATH` with a verified console `bash.exe`;
 * - When Git Bash is the user's preferred/default shell (or when `SHELL` holds an unrunnable
 *   `git-bash.exe` / POSIX `/usr/bin/bash` value), sets `SHELL` to the console `bash.exe` and
 *   sets `CHERE_INVOKING=1` + `MSYS2_PATH_TYPE=inherit` so `bash -lc` keeps cwd and Windows PATH;
 * - Appends Git Bash support directories to the end of Windows `PATH` without shadowing System32;
 * - Strips broken `git-bash.exe` / POSIX `SHELL` values when no Git Bash is installed.
 */
export async function withWindowsGitBashEnv(
  env: Env,
  options: WindowsGitBashOptions = {},
): Promise<{ env: Env; resolution: WindowsGitBashResolution }> {
  const resolution = await resolveWindowsGitBash(env, options)
  const fs = options.fs ?? DEFAULT_WINDOWS_GIT_BASH_FS
  let out: Env = { ...env }
  let mutated = false

  const existingClaudeBash = getEnv(out, 'CLAUDE_CODE_GIT_BASH_PATH', 'win32')?.trim() ?? ''
  const existingShell = getEnv(out, 'SHELL', 'win32')?.trim() ?? ''
  const existingShellIsBrokenGitBash =
    existingShell !== '' &&
    isWindowsBashPath(existingShell) &&
    (isPosixStyleShellPath(existingShell) ||
      isWindowsGitBashGuiLauncher(existingShell) ||
      existingShell.startsWith('"') ||
      existingShell.startsWith("'") ||
      existingShell.includes('/') ||
      !(await fs.isFile(normalizeWindowsShellPath(existingShell))))

  if (resolution.bashPath) {
    const claudeNeedsUpdate =
      !existingClaudeBash ||
      isPosixStyleShellPath(existingClaudeBash) ||
      isWindowsGitBashGuiLauncher(existingClaudeBash) ||
      existingClaudeBash.startsWith('"') ||
      existingClaudeBash.startsWith("'") ||
      existingClaudeBash.includes('/') ||
      !(await fs.isFile(normalizeWindowsShellPath(existingClaudeBash)))

    if (claudeNeedsUpdate) {
      setWindowsEnvKey(out, 'CLAUDE_CODE_GIT_BASH_PATH', resolution.bashPath)
      mutated = true
    }

    if (resolution.preferred || existingShellIsBrokenGitBash) {
      if (existingShell !== resolution.bashPath) {
        setWindowsEnvKey(out, 'SHELL', resolution.bashPath)
        mutated = true
      }
      for (const [key, value] of Object.entries(WINDOWS_GIT_BASH_ENV)) {
        if (getEnv(out, key, 'win32') === undefined) {
          out[key] = value
          mutated = true
        }
      }
    }

    const withDirs = appendWindowsPathDirs(out, resolution.pathDirs)
    if (withDirs !== out) {
      out = withDirs
      mutated = true
    }
  } else {
    if (existingShellIsBrokenGitBash) {
      deleteEnv(out, 'SHELL', 'win32')
      mutated = true
    }
    if (
      existingClaudeBash &&
      (isPosixStyleShellPath(existingClaudeBash) ||
        isWindowsGitBashGuiLauncher(existingClaudeBash) ||
        !(await fs.isFile(normalizeWindowsShellPath(existingClaudeBash))))
    ) {
      deleteEnv(out, 'CLAUDE_CODE_GIT_BASH_PATH', 'win32')
      mutated = true
    }
  }

  return { env: mutated ? out : env, resolution }
}
