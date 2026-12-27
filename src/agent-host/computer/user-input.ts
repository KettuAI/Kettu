// Platform helper for measuring time since the last real user keyboard/mouse input.
// Used by ComputerUse pause-on-use checks so programmatic foreground switches (such as
// SetForegroundWindow on Windows) do not falsely trigger user takeover when the user is idle.

import { execFile as nodeExecFile, type ExecFileOptions } from 'node:child_process'
import { win32 } from 'node:path'
import type { Platform } from '@shared/platform'
import { powerShellScriptArgs } from '@shared/windows-shell'

/** Maximum time to wait for an OS user-input idle probe before failing open. */
export const USER_IDLE_PROBE_MS = 4_000
const MAX_BUFFER_BYTES = 64 * 1024

const WINDOWS_LAST_INPUT_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
  "$src = @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class KettuLastInputProbe {',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  private struct LASTINPUTINFO {',
  '    public uint cbSize;',
  '    public uint dwTime;',
  '  }',
  '  [DllImport("user32.dll")]',
  '  private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
  '  [DllImport("kernel32.dll")]',
  '  private static extern uint GetTickCount();',
  '  public static long IdleMs() {',
  '    LASTINPUTINFO info = new LASTINPUTINFO();',
  '    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));',
  '    if (!GetLastInputInfo(ref info)) return -1;',
  '    uint now = GetTickCount();',
  '    return (long)unchecked(now - info.dwTime);',
  '  }',
  '}',
  "'@",
  'Add-Type -TypeDefinition $src -Language CSharp',
  '[Console]::WriteLine([KettuLastInputProbe]::IdleMs())',
].join('\n')

export type UserIdleExecFile = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>

export interface ReadUserIdleOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /** Override for `process.platform` when testing cross-platform guards. */
  hostPlatform?: NodeJS.Platform
  execFile?: UserIdleExecFile
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

function readEnvInsensitive(env: NodeJS.ProcessEnv, name: string): string | null {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return null
}

/** Built-in Windows PowerShell executable path derived from SystemRoot/windir. */
export function resolveWindowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const root =
    readEnvInsensitive(env, 'SystemRoot') ?? readEnvInsensitive(env, 'windir') ?? 'C:\\Windows'
  return win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** Returns the Windows PowerShell GetLastInputInfo probe script (exported for testing). */
export function buildWindowsLastInputScript(): string {
  return WINDOWS_LAST_INPUT_SCRIPT
}

/** Parses non-negative millisecond output from the Windows GetLastInputInfo probe. */
export function parseWindowsIdleMs(stdout: string): number | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const last = lines[lines.length - 1]
  if (!last || !/^\d+$/.test(last)) return null
  const ms = Number(last)
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null
}

/** Parses `HIDIdleTime` (nanoseconds) from `ioreg -r -c IOHIDSystem -d 1` into milliseconds. */
export function parseMacHidIdleMs(stdout: string): number | null {
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout)
  if (!match) return null
  try {
    const ms = Number(BigInt(match[1]!) / 1_000_000n)
    return Number.isSafeInteger(ms) && ms >= 0 ? ms : null
  } catch {
    return null
  }
}

/** Parses non-negative millisecond output from `xprintidle`. */
export function parseLinuxIdleMs(stdout: string): number | null {
  const trimmed = stdout.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const ms = Number(trimmed)
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null
}

/**
 * Reads milliseconds elapsed since the last real user keyboard/mouse input on this host.
 * Returns null when probing is unsupported, unavailable, or fails so callers can fail open.
 */
export async function readUserIdleMs(
  platform: Platform = process.platform as Platform,
  options: ReadUserIdleOptions = {},
): Promise<number | null> {
  const hostPlatform = options.hostPlatform ?? process.platform
  if (!options.execFile && hostPlatform !== platform) return null

  const env = options.env ?? process.env
  const timeout = options.timeoutMs ?? USER_IDLE_PROBE_MS
  const execFileFn = options.execFile ?? defaultExecFile

  try {
    if (platform === 'win32') {
      const { stdout } = await execFileFn(
        resolveWindowsPowerShellPath(env),
        powerShellScriptArgs(WINDOWS_LAST_INPUT_SCRIPT),
        { timeout, windowsHide: true, maxBuffer: MAX_BUFFER_BYTES },
      )
      return parseWindowsIdleMs(stdout)
    }

    if (platform === 'darwin') {
      const { stdout } = await execFileFn(
        '/usr/sbin/ioreg',
        ['-r', '-c', 'IOHIDSystem', '-d', '1'],
        {
          timeout,
          maxBuffer: MAX_BUFFER_BYTES,
        },
      )
      return parseMacHidIdleMs(stdout)
    }

    if (platform === 'linux') {
      // xprintidle only observes X11 events; on Wayland it can report stale idle times under
      // XWayland even while the user actively interacts with native Wayland windows.
      const isWayland = env.XDG_SESSION_TYPE === 'wayland' || Boolean(env.WAYLAND_DISPLAY)
      if (isWayland || !env.DISPLAY) return null
      const { stdout } = await execFileFn('xprintidle', [], {
        timeout,
        maxBuffer: MAX_BUFFER_BYTES,
        env,
      })
      return parseLinuxIdleMs(stdout)
    }
  } catch {
    return null
  }

  return null
}
