// What the remote desktop host asks of the computer it runs on, through Electron and direct OS probes.

import { execFile as nodeExecFile, type ExecFileOptions } from 'node:child_process'
import { clipboard, powerMonitor, powerSaveBlocker } from 'electron'
import { powerShellScriptArgs } from '@shared/windows-shell'
import { resolveWindowsPowerShellPath } from '../windows-locked-files'
import { ownClipboard } from './clipboard'
import type { DisplaySleepBlocker } from './display-wake'
import { isMacScreenLocked } from './screen-lock'

const WINDOWS_LOCK_PROBE_TIMEOUT_MS = 4_000
const WINDOWS_LOCK_PROBE_MAX_BUFFER = 256 * 1024

export type WindowsScreenLockExecFile = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>

type LockSignalState = 'locked' | 'unlocked' | 'unknown'

const WINDOWS_SCREEN_LOCK_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$src = @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class KettuWinScreenLockProbe {',
  '  private const uint DESKTOP_READOBJECTS = 0x0001;',
  '  private const int UOI_NAME = 2;',
  '  private const int ERROR_ACCESS_DENIED = 5;',
  '  private const int WTS_CURRENT_SESSION = -1;',
  '  private const int WTS_SESSION_INFO_EX = 25;',
  '  private const int WTS_DISCONNECTED = 4;',
  '  private const int WTS_SESSIONSTATE_LOCK = 0;',
  '  private const int WTS_SESSIONSTATE_UNLOCK = 1;',
  '  [DllImport("user32.dll", SetLastError = true)]',
  '  private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);',
  '  [DllImport("user32.dll", SetLastError = true)]',
  '  private static extern bool CloseDesktop(IntPtr hDesktop);',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, byte[] pvInfo, uint nLength, out uint lpnLengthNeeded);',
  '  [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  private static extern bool WTSQuerySessionInformationW(IntPtr hServer, int sessionId, int wtsInfoClass, out IntPtr ppBuffer, out uint pBytesReturned);',
  '  [DllImport("wtsapi32.dll")]',
  '  private static extern void WTSFreeMemory(IntPtr pMemory);',
  '  [DllImport("kernel32.dll")]',
  '  private static extern uint GetCurrentProcessId();',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  private static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);',
  '  private static string QuerySession() {',
  '    uint currentSession = 0;',
  '    bool hasSession = ProcessIdToSessionId(GetCurrentProcessId(), out currentSession);',
  '    IntPtr buf = IntPtr.Zero;',
  '    uint bytes = 0;',
  '    if (!WTSQuerySessionInformationW(IntPtr.Zero, WTS_CURRENT_SESSION, WTS_SESSION_INFO_EX, out buf, out bytes) || buf == IntPtr.Zero) {',
  '      return "unknown";',
  '    }',
  '    try {',
  '      if (bytes < 20) return "unknown";',
  '      int level = Marshal.ReadInt32(buf, 0);',
  '      if (level != 1) return "unknown";',
  '      int dataOffset = 8;',
  '      if (hasSession) {',
  '        uint idAt8 = (uint)Marshal.ReadInt32(buf, 8);',
  '        if (idAt8 != currentSession) {',
  '          if (currentSession > 0 && (uint)Marshal.ReadInt32(buf, 4) == currentSession) {',
  '            dataOffset = 4;',
  '          } else {',
  '            return "unknown";',
  '          }',
  '        }',
  '      }',
  '      if (bytes < (uint)(dataOffset + 12)) return "unknown";',
  '      int state = Marshal.ReadInt32(buf, dataOffset + 4);',
  '      int flags = Marshal.ReadInt32(buf, dataOffset + 8);',
  '      if (state == WTS_DISCONNECTED) return "locked";',
  '      if (flags == WTS_SESSIONSTATE_LOCK) return "locked";',
  '      if (flags == WTS_SESSIONSTATE_UNLOCK) return "unlocked";',
  '      return "unknown";',
  '    } finally {',
  '      WTSFreeMemory(buf);',
  '    }',
  '  }',
  '  private static string QueryDesktop() {',
  '    IntPtr desk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);',
  '    if (desk == IntPtr.Zero) {',
  '      return Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED ? "locked" : "unknown";',
  '    }',
  '    try {',
  '      byte[] buf = new byte[512];',
  '      uint needed = 0;',
  '      if (!GetUserObjectInformationW(desk, UOI_NAME, buf, (uint)buf.Length, out needed) || needed < 2) {',
  '        return "unknown";',
  '      }',
  '      int len = (int)Math.Min(needed, (uint)buf.Length);',
  '      string name = Encoding.Unicode.GetString(buf, 0, len);',
  "      int nul = name.IndexOf('\\0');",
  '      if (nul >= 0) name = name.Substring(0, nul);',
  '      name = name.Trim();',
  '      if (name.Length == 0) return "unknown";',
  '      return string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase) ? "unlocked" : "locked";',
  '    } finally {',
  '      CloseDesktop(desk);',
  '    }',
  '  }',
  '  public static string Run() {',
  '    return "{\\"session\\":\\"" + QuerySession() + "\\",\\"desktop\\":\\"" + QueryDesktop() + "\\"}";',
  '  }',
  '}',
  "'@",
  'Add-Type -TypeDefinition $src -Language CSharp',
  '[Console]::WriteLine([KettuWinScreenLockProbe]::Run())',
].join('\n')

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, [...args], { ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        reject(error)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

function normalizeLockSignal(value: unknown): LockSignalState {
  return value === 'locked' || value === 'unlocked' ? value : 'unknown'
}

/** Returns the raw PowerShell + Win32 probe script (exported for testing). */
export function buildWindowsScreenLockScript(): string {
  return WINDOWS_SCREEN_LOCK_PS_SCRIPT
}

/**
 * Combines direct Windows session (`WTSSessionInfoEx`) and active input desktop (`OpenInputDesktop`)
 * signals into a tri-state lock answer. Either signal reporting locked wins (covering Windows
 * 10/11 LockApp curtains over `Default` as well as screen savers and secure desktops).
 */
export function parseWindowsScreenLockOutput(stdout: string): boolean | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const parsed = JSON.parse(line) as { session?: unknown; desktop?: unknown }
      const session = normalizeLockSignal(parsed.session)
      const desktop = normalizeLockSignal(parsed.desktop)
      if (session === 'locked' || desktop === 'locked') return true
      if (session === 'unlocked' || desktop === 'unlocked') return false
      return null
    } catch {
      // Keep scanning earlier lines in case trailing output was non-JSON noise.
    }
  }
  return null
}

let inFlightWindowsProbe: Promise<boolean | null> | null = null

export interface WindowsScreenLockOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  execFile?: WindowsScreenLockExecFile
}

/**
 * Directly queries Windows Terminal Services (`WTSSessionInfoEx`) and the active input desktop
 * (`OpenInputDesktop` / `UOI_NAME`), bypassing Electron's cached `powerMonitor.getSystemIdleState`
 * state that can remain stuck as `'locked'` after Modern Standby wake.
 */
export async function isWindowsScreenLocked(
  options: WindowsScreenLockOptions = {},
): Promise<boolean | null> {
  const useShared =
    !options.execFile && options.env === undefined && options.timeoutMs === undefined
  if (useShared && inFlightWindowsProbe) return inFlightWindowsProbe
  const run = (async (): Promise<boolean | null> => {
    const env = options.env ?? process.env
    const powershell = resolveWindowsPowerShellPath(env)
    const execFileFn = options.execFile ?? defaultExecFile
    try {
      const { stdout } = await execFileFn(
        powershell,
        powerShellScriptArgs(WINDOWS_SCREEN_LOCK_PS_SCRIPT),
        {
          timeout: options.timeoutMs ?? WINDOWS_LOCK_PROBE_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: WINDOWS_LOCK_PROBE_MAX_BUFFER,
          env,
        },
      )
      return parseWindowsScreenLockOutput(stdout)
    } catch {
      return null
    }
  })()
  if (!useShared) return run
  inFlightWindowsProbe = run
  try {
    return await run
  } finally {
    if (inFlightWindowsProbe === run) inFlightWindowsProbe = null
  }
}

export interface ResolveHostScreenLockedDeps {
  platform?: NodeJS.Platform
  isMacScreenLocked?: () => Promise<boolean | null>
  isWindowsScreenLocked?: () => Promise<boolean | null>
  getSystemIdleState?: (idleThreshold: number) => 'active' | 'idle' | 'locked' | 'unknown'
}

/** Resolves whether the local host session is locked across macOS, Windows, and Linux. */
export async function resolveHostScreenLocked(
  deps: ResolveHostScreenLockedDeps = {},
): Promise<boolean | null> {
  const platform = deps.platform ?? process.platform
  if (platform === 'darwin') return (deps.isMacScreenLocked ?? isMacScreenLocked)()
  if (platform === 'win32') {
    const direct = await (deps.isWindowsScreenLocked ?? isWindowsScreenLocked)()
    if (direct !== null) return direct
  }
  const getIdleState =
    deps.getSystemIdleState ?? ((threshold: number) => powerMonitor.getSystemIdleState(threshold))
  const state = getIdleState(1)
  return state === 'unknown' ? null : state === 'locked'
}

export const hostSystem = {
  clipboard: ownClipboard(clipboard),
  displaySleepBlocker: {
    start: () => powerSaveBlocker.start('prevent-display-sleep'),
    stop: (id) => powerSaveBlocker.stop(id),
    isStarted: (id) => powerSaveBlocker.isStarted(id),
  } satisfies DisplaySleepBlocker,
  isScreenLocked: (): Promise<boolean | null> => resolveHostScreenLocked(),
}

/** Has `changed` called as the OS session is locked and unlocked. */
export function followScreenLock(changed: (locked: boolean) => void): void {
  powerMonitor.on('lock-screen', () => changed(true))
  powerMonitor.on('unlock-screen', () => changed(false))
}
