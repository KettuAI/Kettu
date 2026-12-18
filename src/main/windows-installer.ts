// Windows NSIS update installer handoff with explicit native confirmation reporting.
// Keeps Windows' own UAC / SmartScreen elevation flow intact while letting the host notify
// remote clients before blocking on system confirmation and sync the outcome (launched,
// cancelled, or failed) while remote access is still online.

import { randomUUID } from 'node:crypto'
import { constants as fsConstants, open, unlink, type FileHandle } from 'node:fs/promises'
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { dirname, join } from 'node:path'

export type WindowsSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface WindowsInstallOptions {
  installerPath: string
  isSilent: boolean
  isForceRunAfter: boolean
  isAdminRightsRequired: boolean
  installDirectory?: string | null
  packagePath?: string | null
  /** Executable path of the running app; used to detect per-machine non-writable installs. */
  execPath?: string
  /** Directory containing Electron's bundled `elevate.exe`. */
  resourcesPath?: string
  /** Called right before invoking Windows' native confirmation/elevation prompt. */
  onAwaitingHostConfirmation?: () => Promise<void> | void
  /** Test seam for directory writability checks. */
  canWriteDir?: (dir: string) => Promise<boolean>
  /** Test seam for spawning installer / elevate processes. */
  spawn?: WindowsSpawn
}

export type WindowsInstallResult =
  | { kind: 'launched'; elevated: boolean; pid?: number }
  | { kind: 'cancelled'; code: 'host_confirmation_cancelled'; exitCode?: number; message: string }
  | {
      kind: 'failed'
      code: 'host_confirmation_failed' | 'install_failed'
      exitCode?: number
      message: string
    }

// Windows Win32 ERROR_CANCELLED (1223 / 0x4c7): user declined UAC or SmartScreen prompt.
export const WIN32_ERROR_CANCELLED = 1223
// Windows Win32 ERROR_ELEVATION_REQUIRED (740 / 0x2e4): CreateProcess requires UAC elevation.
export const WIN32_ERROR_ELEVATION_REQUIRED = 740

const CANCEL_TEXT =
  /\b(?:1223|0x4c7|ecanceled|error_cancelled)\b|cancell?ed by the user|user rejected|operation was cancell?ed/i

function errorCodeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
}

function errorErrnoOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'errno' in error
    ? (error as { errno?: unknown }).errno
    : undefined
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Whether a Windows installer launch error or exit code indicates the user cancelled system confirmation. */
export function isWindowsCancelError(error: unknown, exitCode?: number | null): boolean {
  if (exitCode === WIN32_ERROR_CANCELLED) return true
  const code = errorCodeOf(error)
  if (code === 'ECANCELED' || code === WIN32_ERROR_CANCELLED) return true
  const errno = errorErrnoOf(error)
  if (errno === WIN32_ERROR_CANCELLED || errno === -WIN32_ERROR_CANCELLED) return true
  return error !== null && error !== undefined && CANCEL_TEXT.test(errorText(error))
}

/** Whether a direct installer spawn failed because Windows requires UAC elevation. */
export function isWindowsElevationRequired(error: unknown): boolean {
  const code = errorCodeOf(error)
  if (
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'UNKNOWN' ||
    code === WIN32_ERROR_ELEVATION_REQUIRED
  ) {
    return true
  }
  const errno = errorErrnoOf(error)
  if (errno === WIN32_ERROR_ELEVATION_REQUIRED || errno === -WIN32_ERROR_ELEVATION_REQUIRED) {
    return true
  }
  return /\b(?:740|0x2e4|requires elevation)\b/i.test(errorText(error))
}

/** Trims trailing path separators from a non-root Windows install directory for NSIS `/D=`. */
function normalizeNsisInstallDir(dir: string): string {
  const trimmed = dir.trim()
  if (!trimmed) return ''
  // NSIS /D= cannot contain double quotes or control characters (newlines/NUL break verbatim args).
  if (/[\0\r\n"]/.test(trimmed)) return ''
  // Preserve bare drive roots (e.g. `D:\`) while trimming trailing slashes from normal folders.
  if (/^[A-Za-z]:[\\/]+$/.test(trimmed)) return `${trimmed.slice(0, 2)}\\`
  return trimmed.replace(/[\\/]+$/, '')
}

/** Quotes a single Windows command-line argument per Win32 CommandLineToArgvW rules. */
export function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""'
  if (!/[\s"]/.test(arg)) return arg
  let out = '"'
  let backslashes = 0
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1
    } else if (ch === '"') {
      out += `${'\\'.repeat(backslashes * 2 + 1)}"`
      backslashes = 0
    } else {
      if (backslashes > 0) {
        out += '\\'.repeat(backslashes)
        backslashes = 0
      }
      out += ch
    }
  }
  if (backslashes > 0) out += '\\'.repeat(backslashes * 2)
  out += '"'
  return out
}

/**
 * Prepares Windows `spawn` arguments and options so a trailing NSIS `/D=<installDir>` with
 * whitespace is passed verbatim without quotes (NSIS requires `/D=` last and unquoted), while
 * `argv0` and all preceding arguments stay properly quoted.
 */
export function buildWindowsSpawnCall(
  command: string,
  args: readonly string[],
  baseOptions: SpawnOptions,
): { command: string; args: readonly string[]; options: SpawnOptions } {
  const last = args.at(-1)
  if (!last || !last.startsWith('/D=') || !/\s/.test(last)) {
    return { command, args, options: baseOptions }
  }
  const verbatimArgs = [...args.slice(0, -1).map(quoteWindowsArg), last]
  const quotedCommand = quoteWindowsArg(command)
  return {
    command,
    args: verbatimArgs,
    options: {
      ...baseOptions,
      windowsVerbatimArguments: true,
      ...(quotedCommand !== command ? { argv0: quotedCommand } : {}),
    },
  }
}

/** Builds the NSIS installer arguments matching electron-updater's NsisUpdater.doInstall. */
export function buildNsisArgs(options: {
  isSilent: boolean
  isForceRunAfter: boolean
  installDirectory?: string | null
  packagePath?: string | null
}): string[] {
  const args = ['--updated']
  if (options.isSilent) args.push('/S')
  if (options.isForceRunAfter) args.push('--force-run')
  if (options.packagePath) args.push(`--package-file=${options.packagePath}`)
  // NSIS requires /D= to be the very last command-line argument (everything after /D= is parsed
  // as the install path, including spaces, without quotes).
  const installDir = options.installDirectory
    ? normalizeNsisInstallDir(options.installDirectory)
    : ''
  if (installDir) args.push(`/D=${installDir}`)
  return args
}

export interface WriteProbeOps {
  open?: (path: string, flags: number, mode?: number) => Promise<Pick<FileHandle, 'close'>>
  unlink?: (path: string) => Promise<void>
}

/**
 * Whether the current user can write to `dir` without UAC elevation.
 * Uses an exclusive file creation probe instead of `fs.access(..., W_OK)` because Windows CRT
 * `_waccess_s` ignores NTFS ACLs and falsely reports protected folders like Program Files writable.
 */
export async function canWriteInstallDir(dir: string, ops?: WriteProbeOps): Promise<boolean> {
  const openFile = ops?.open ?? open
  const unlinkFile = ops?.unlink ?? unlink
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
  let current = dir

  for (;;) {
    const probePath = join(current, `.kettu-write-probe-${randomUUID()}`)
    let handle: Pick<FileHandle, 'close'> | null = null
    try {
      handle = await openFile(probePath, flags, 0o600)
      return true
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return false
      if (code === 'ENOENT') {
        const parent = dirname(current)
        if (parent && parent !== current) {
          current = parent
          continue
        }
      }
      // Missing or inaccessible path outside permission errors should not falsely force elevation.
      return true
    } finally {
      if (handle) {
        // Close the handle before unlinking so Windows does not reject deletion with EBUSY/EPERM.
        await handle.close().catch(() => undefined)
        await unlinkFile(probePath).catch(() => undefined)
      }
    }
  }
}

/**
 * Spawns `elevate.exe <installerPath> <args...>` so Windows runs its native UAC confirmation
 * flow, and waits for `elevate.exe` to exit with the confirmation result.
 */
function runElevated(
  elevatePath: string,
  installerPath: string,
  args: readonly string[],
  spawn: WindowsSpawn,
): Promise<WindowsInstallResult> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: WindowsInstallResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }

    let child: ChildProcess
    try {
      const call = buildWindowsSpawnCall(elevatePath, [installerPath, ...args], {
        stdio: 'ignore',
        windowsHide: true,
      })
      child = spawn(call.command, call.args, call.options)
    } catch (error) {
      if (isWindowsCancelError(error)) {
        finish({
          kind: 'cancelled',
          code: 'host_confirmation_cancelled',
          message: 'Windows system confirmation was cancelled on the host',
        })
      } else {
        finish({
          kind: 'failed',
          code: 'host_confirmation_failed',
          message: errorText(error),
        })
      }
      return
    }

    child.once('error', (error) => {
      if (isWindowsCancelError(error)) {
        finish({
          kind: 'cancelled',
          code: 'host_confirmation_cancelled',
          message: 'Windows system confirmation was cancelled on the host',
        })
      } else {
        finish({
          kind: 'failed',
          code: 'host_confirmation_failed',
          message: errorText(error),
        })
      }
    })

    child.once('close', (exitCode) => {
      if (exitCode === 0) {
        finish({ kind: 'launched', elevated: true })
        return
      }
      if (isWindowsCancelError(null, exitCode)) {
        finish({
          kind: 'cancelled',
          code: 'host_confirmation_cancelled',
          exitCode: exitCode ?? undefined,
          message: 'Windows system confirmation was cancelled on the host',
        })
        return
      }
      finish({
        kind: 'failed',
        code: 'host_confirmation_failed',
        exitCode: exitCode ?? undefined,
        message:
          exitCode === null
            ? 'Windows system confirmation did not complete'
            : `Windows installer elevation exited with code ${exitCode}`,
      })
    })
  })
}

/**
 * Attempts to launch the NSIS installer directly without elevation. Resolves to `'launched'` once
 * the OS has created the process, `'needs_elevation'` when Windows requires UAC, or a terminal
 * cancelled/failed result.
 */
function runDirect(
  installerPath: string,
  args: readonly string[],
  spawn: WindowsSpawn,
): Promise<WindowsInstallResult | { kind: 'needs_elevation' }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: WindowsInstallResult | { kind: 'needs_elevation' }): void => {
      if (settled) return
      settled = true
      resolve(result)
    }

    let child: ChildProcess
    try {
      const call = buildWindowsSpawnCall(installerPath, args, {
        stdio: 'ignore',
        detached: true,
      })
      child = spawn(call.command, call.args, call.options)
    } catch (error) {
      if (isWindowsElevationRequired(error)) {
        finish({ kind: 'needs_elevation' })
      } else if (isWindowsCancelError(error)) {
        finish({
          kind: 'cancelled',
          code: 'host_confirmation_cancelled',
          message: 'Windows system confirmation was cancelled on the host',
        })
      } else {
        finish({
          kind: 'failed',
          code: 'install_failed',
          message: errorText(error),
        })
      }
      return
    }

    child.once('error', (error) => {
      if (isWindowsElevationRequired(error)) {
        finish({ kind: 'needs_elevation' })
      } else if (isWindowsCancelError(error)) {
        finish({
          kind: 'cancelled',
          code: 'host_confirmation_cancelled',
          message: 'Windows system confirmation was cancelled on the host',
        })
      } else {
        finish({
          kind: 'failed',
          code: 'install_failed',
          message: errorText(error),
        })
      }
    })

    child.once('spawn', () => {
      child.unref()
      const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : undefined
      finish(
        pid !== undefined
          ? { kind: 'launched', elevated: false, pid }
          : { kind: 'launched', elevated: false },
      )
    })
  })
}

/**
 * Launches the downloaded Windows NSIS installer while keeping Windows' native confirmation flow
 * untouched. Whenever elevation / system confirmation is required, notifies
 * `onAwaitingHostConfirmation` first (so remote clients show that confirmation is required on the
 * Windows host) and returns the final outcome once confirmation succeeds, cancels, or fails.
 */
export async function runWindowsInstaller(
  options: WindowsInstallOptions,
): Promise<WindowsInstallResult> {
  const spawn = options.spawn ?? nodeSpawn
  const canWrite = options.canWriteDir ?? canWriteInstallDir
  const args = buildNsisArgs({
    isSilent: options.isSilent,
    isForceRunAfter: options.isForceRunAfter,
    installDirectory: options.installDirectory,
    packagePath: options.packagePath,
  })
  const targetDir = options.installDirectory || (options.execPath ? dirname(options.execPath) : '')
  const needsElevation =
    options.isAdminRightsRequired || (targetDir.length > 0 && !(await canWrite(targetDir)))
  const elevatePath = join(options.resourcesPath ?? process.resourcesPath ?? '', 'elevate.exe')

  if (needsElevation) {
    await options.onAwaitingHostConfirmation?.()
    return runElevated(elevatePath, options.installerPath, args, spawn)
  }

  const direct = await runDirect(options.installerPath, args, spawn)
  if (direct.kind !== 'needs_elevation') return direct

  await options.onAwaitingHostConfirmation?.()
  return runElevated(elevatePath, options.installerPath, args, spawn)
}
