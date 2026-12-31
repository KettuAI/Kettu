// Detects whether a Windows shell has a non-helper child process running, using a single
// Win32 process snapshot instead of node-pty's private _getConsoleProcessList (whose helper
// process attaches itself to the console and inflates the count even for an idle shell).
//
// Queries reuse a single on-demand hidden helper process backed by Win32
// CreateToolhelp32Snapshot (auto-exiting after idle) so repeated polls avoid the 250-450 ms
// cold-start cost of spawning powershell.exe + WMI on every check.

import { execFile, spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { type Environment, readEnv } from './shell'

export interface WindowsProcess {
  pid: number
  parentPid: number
  name: string
}

// Console infrastructure processes attached to ConPTY or WinPTY sessions are not user commands.
const CONSOLE_HELPERS = new Set([
  'conhost',
  'openconsole',
  'winpty-agent',
  'conpty_console_list_agent',
])

const REMOTE_CLIENTS = new Set(['ssh', 'plink', 'wsl', 'docker', 'podman', 'kubectl'])

// Must finish well under QuitFlow's BUSY_TIMEOUT_MS (2000 ms) even when WMI is slow.
const PROCESS_LIST_TIMEOUT_MS = 1500
const MAX_BUFFER_BYTES = 4 * 1024 * 1024
const PERSISTENT_IDLE_MS = 30_000
const END_MARKER_PREFIX = '__KETTU_PROC_END__\t'

// Single-quoted fallback command used only if the persistent helper cannot run.
const LIST_PROCESSES_COMMAND =
  "$ProgressPreference='SilentlyContinue'; " +
  'Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name | ' +
  "ForEach-Object { '{0}{1}{2}{1}{3}' -f $_.ProcessId,[char]9,$_.ParentProcessId,$_.Name }"

// Persistent Win32 Toolhelp32 snapshot loop compatible with Windows PowerShell 5.1 (.NET 4.x C# 5.0).
// Falls back to Get-CimInstance within the same warm process if Add-Type is blocked by policy.
const PERSISTENT_HELPER_SCRIPT = [
  "$ProgressPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  '$useNative=$false',
  'try {',
  '  Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class KettuProcSnap {',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  public struct PROCESSENTRY32W {',
  '    public uint dwSize;',
  '    public uint cntUsage;',
  '    public uint th32ProcessID;',
  '    public IntPtr th32DefaultHeapID;',
  '    public uint th32ModuleID;',
  '    public uint cntThreads;',
  '    public uint th32ParentProcessID;',
  '    public int pcPriClassBase;',
  '    public uint dwFlags;',
  '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]',
  '    public string szExeFile;',
  '  }',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W entry);',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W entry);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern bool CloseHandle(IntPtr handle);',
  '  public static string Dump() {',
  '    IntPtr snap = CreateToolhelp32Snapshot(2, 0);',
  '    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return "";',
  '    try {',
  '      var sb = new StringBuilder(8192);',
  '      var entry = new PROCESSENTRY32W();',
  '      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));',
  '      if (Process32FirstW(snap, ref entry)) {',
  '        do {',
  '          sb.Append(entry.th32ProcessID).Append((char)9)',
  '            .Append(entry.th32ParentProcessID).Append((char)9)',
  '            .Append(entry.szExeFile).Append((char)10);',
  '        } while (Process32NextW(snap, ref entry));',
  '      }',
  '      return sb.ToString();',
  '    } finally { CloseHandle(snap); }',
  '  }',
  '}',
  '"@ -ErrorAction Stop',
  '  $useNative=$true',
  '} catch { $useNative=$false }',
  'while (($token = [Console]::In.ReadLine()) -ne $null) {',
  '  if ($token -eq "QUIT") { break }',
  '  if ($useNative) {',
  '    $out = [KettuProcSnap]::Dump()',
  '    if ($out) { [Console]::Out.Write($out) }',
  '  } else {',
  '    Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name |',
  "      ForEach-Object { [Console]::Out.WriteLine('{0}{1}{2}{1}{3}' -f $_.ProcessId,[char]9,$_.ParentProcessId,$_.Name) }",
  '  }',
  `  [Console]::Out.WriteLine('${END_MARKER_PREFIX}' + $token)`,
  '  [Console]::Out.Flush()',
  '}',
].join('\n')

function normalizedProcessName(name: string): string {
  const base = name.trim().toLowerCase().split(/[\\/]/).pop() ?? ''
  return base.replace(/\.(exe|com|cmd|bat)$/i, '')
}

/** Whether `name` is a Windows console host helper rather than a command running in the shell. */
export function isConsoleHelper(name: string): boolean {
  return CONSOLE_HELPERS.has(normalizedProcessName(name))
}

/**
 * Parses tab-separated `pid\tparentPid\tname` lines from the Windows process snapshot. Returns
 * null when no valid process entries were produced (indicating enumeration failed).
 */
export function parseWindowsProcesses(output: string): WindowsProcess[] | null {
  const processes: WindowsProcess[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const [pidText, parentPidText, ...rest] = line.split('\t')
    if (pidText === undefined || parentPidText === undefined) continue
    const pid = Number(pidText)
    const parentPid = Number(parentPidText)
    if (!Number.isSafeInteger(pid) || pid < 0) continue
    if (!Number.isSafeInteger(parentPid) || parentPid < 0) continue
    processes.push({ pid, parentPid, name: rest.join('\t').trim() })
  }
  return processes.length > 0 ? processes : null
}

/** Whether `name` is a client whose commands run elsewhere, out of Windows' process table. */
export function isRemoteClient(name: string): boolean {
  return REMOTE_CLIENTS.has(normalizedProcessName(name))
}

/**
 * The descendants of `shellPid` other than Windows console helpers and those in `background`. Both
 * are traversed transparently so commands underneath them are still detected, and cycles caused by
 * PID reuse terminate safely.
 */
export function commandProcesses(
  shellPid: number,
  processes: readonly WindowsProcess[],
  background?: ReadonlySet<number>,
): WindowsProcess[] {
  const found: WindowsProcess[] = []
  if (!Number.isSafeInteger(shellPid) || shellPid <= 0) return found
  const childrenByParent = new Map<number, WindowsProcess[]>()
  for (const proc of processes) {
    if (!Number.isSafeInteger(proc.pid) || proc.pid <= 0) continue
    if (!Number.isSafeInteger(proc.parentPid) || proc.parentPid <= 0) continue
    if (proc.pid === proc.parentPid) continue
    const list = childrenByParent.get(proc.parentPid)
    if (list) list.push(proc)
    else childrenByParent.set(proc.parentPid, [proc])
  }
  const visited = new Set<number>([shellPid])
  const queue: number[] = [shellPid]
  for (let head = 0; head < queue.length; head++) {
    for (const child of childrenByParent.get(queue[head]!) ?? []) {
      if (visited.has(child.pid)) continue
      visited.add(child.pid)
      queue.push(child.pid)
      if (!isConsoleHelper(child.name) && !background?.has(child.pid)) found.push(child)
    }
  }
  return found
}

/** Whether `shellPid` runs anything besides console helpers and what is in `background`. */
export function hasRunningChildProcess(
  shellPid: number,
  processes: readonly WindowsProcess[],
  background?: ReadonlySet<number>,
): boolean {
  return commandProcesses(shellPid, processes, background).length > 0
}

function resolvePowerShellPath(env: Environment): string {
  const systemRoot =
    readEnv(env, 'SystemRoot', 'win32') ?? readEnv(env, 'windir', 'win32') ?? 'C:\\Windows'
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function encodedPowerShellArgs(script: string): string[] {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
}

export interface WindowsProcessHelperChild {
  readonly stdin: {
    write(chunk: string): boolean
    end(): void
    on?(event: 'error', listener: (...args: unknown[]) => void): unknown
    removeAllListeners?(event?: string): unknown
  }
  readonly stdout: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
    removeAllListeners?(event?: string): unknown
  }
  on(event: 'exit' | 'error', listener: (...args: unknown[]) => void): unknown
  removeAllListeners?(event?: string): unknown
  kill(): unknown
}

export interface WindowsProcessReaderOptions {
  /** Overrides helper process spawning for deterministic tests. */
  spawnHelper?: (powershell: string, args: string[]) => WindowsProcessHelperChild
  /** Overrides fallback one-shot query for deterministic tests. */
  fallbackQuery?: (powershell: string, timeoutMs: number) => Promise<WindowsProcess[] | null>
  /** Idle timeout before gracefully exiting the warm helper process (default 30 s). */
  idleMs?: number
}

export interface WindowsProcessReader {
  list(env?: Environment, timeoutMs?: number): Promise<WindowsProcess[] | null>
  dispose(): void
}

function defaultSpawnHelper(powershell: string, args: string[]): WindowsProcessHelperChild {
  return spawn(powershell, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
}

function defaultFallbackQuery(
  powershell: string,
  timeoutMs: number,
): Promise<WindowsProcess[] | null> {
  return new Promise((resolve) => {
    execFile(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', LIST_PROCESSES_COMMAND],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: MAX_BUFFER_BYTES },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        resolve(parseWindowsProcesses(String(stdout)))
      },
    )
  })
}

/**
 * Creates a persistent Windows process-table reader backed by a single warm Win32
 * `CreateToolhelp32Snapshot` helper process with in-flight request coalescing, idle exit, and
 * one-shot fallback.
 */
export function createWindowsProcessReader(
  options: WindowsProcessReaderOptions = {},
): WindowsProcessReader {
  const spawnHelper = options.spawnHelper ?? defaultSpawnHelper
  const fallbackQuery = options.fallbackQuery ?? defaultFallbackQuery
  const idleMs = options.idleMs ?? PERSISTENT_IDLE_MS

  let helper: WindowsProcessHelperChild | null = null
  let helperExe: string | null = null
  let stdoutBuf = ''
  let seq = 0
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let activeQuery: {
    token: string
    lines: string[]
    bytes: number
    resolve: (result: WindowsProcess[] | null) => void
  } | null = null
  let inFlight: Promise<WindowsProcess[] | null> | null = null

  const clearIdleTimer = (): void => {
    if (!idleTimer) return
    clearTimeout(idleTimer)
    idleTimer = null
  }

  const teardownHelper = (graceful: boolean): void => {
    clearIdleTimer()
    const current = helper
    helper = null
    helperExe = null
    stdoutBuf = ''
    if (activeQuery) {
      const pending = activeQuery
      activeQuery = null
      pending.resolve(null)
    }
    if (!current) return
    current.stdout.removeAllListeners?.('data')
    current.stdin.removeAllListeners?.('error')
    current.stdin.on?.('error', () => {})
    current.removeAllListeners?.('exit')
    current.removeAllListeners?.('error')
    if (graceful) {
      try {
        current.stdin.write('QUIT\n')
        current.stdin.end()
      } catch {
        // Fall through to kill below if stdin is already broken.
      }
    }
    try {
      current.kill()
    } catch {
      // Process already exited.
    }
  }

  const scheduleIdleExit = (): void => {
    clearIdleTimer()
    if (!helper || idleMs <= 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (!activeQuery) teardownHelper(true)
    }, idleMs)
    idleTimer.unref?.()
  }

  const ensureHelper = (powershell: string): WindowsProcessHelperChild | null => {
    if (helper && helperExe === powershell) return helper
    if (helper) teardownHelper(true)
    try {
      const child = spawnHelper(powershell, encodedPowerShellArgs(PERSISTENT_HELPER_SCRIPT))
      helper = child
      helperExe = powershell
      stdoutBuf = ''
      child.stdin.on?.('error', () => {
        if (helper === child) teardownHelper(false)
      })
      child.stdout.on('data', (chunk) => {
        if (helper !== child) return
        stdoutBuf += String(chunk)
        let nl = stdoutBuf.indexOf('\n')
        while (nl !== -1) {
          const line = stdoutBuf.slice(0, nl).replace(/\r$/, '')
          stdoutBuf = stdoutBuf.slice(nl + 1)
          if (activeQuery) {
            if (line === `${END_MARKER_PREFIX}${activeQuery.token}`) {
              const done = activeQuery
              activeQuery = null
              done.resolve(parseWindowsProcesses(done.lines.join('\n')))
              scheduleIdleExit()
            } else {
              activeQuery.bytes += line.length + 1
              if (activeQuery.bytes > MAX_BUFFER_BYTES) {
                teardownHelper(false)
                return
              }
              activeQuery.lines.push(line)
            }
          }
          nl = stdoutBuf.indexOf('\n')
        }
      })
      const onGone = (): void => {
        if (helper !== child) return
        teardownHelper(false)
      }
      child.on('exit', onGone)
      child.on('error', onGone)
      return child
    } catch {
      return null
    }
  }

  const queryViaHelper = (
    powershell: string,
    timeoutMs: number,
  ): Promise<{ ok: boolean; processes: WindowsProcess[] | null }> => {
    const child = ensureHelper(powershell)
    if (!child) return Promise.resolve({ ok: false, processes: null })
    clearIdleTimer()
    const token = String(++seq)
    return new Promise((resolve) => {
      let settled = false
      const finish = (ok: boolean, processes: WindowsProcess[] | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok, processes })
      }
      const timer = setTimeout(() => {
        if (activeQuery?.token === token) teardownHelper(false)
        finish(false, null)
      }, timeoutMs)
      timer.unref?.()
      activeQuery = {
        token,
        lines: [],
        bytes: 0,
        resolve: (processes) => finish(processes !== null, processes),
      }
      try {
        child.stdin.write(`${token}\n`)
      } catch {
        teardownHelper(false)
        finish(false, null)
      }
    })
  }

  return {
    list(env: Environment = process.env, timeoutMs = PROCESS_LIST_TIMEOUT_MS) {
      if (inFlight) return inFlight
      const powershell = resolvePowerShellPath(env)
      const startedAt = Date.now()
      const task = (async (): Promise<WindowsProcess[] | null> => {
        const fast = await queryViaHelper(powershell, timeoutMs)
        if (fast.ok) return fast.processes
        const remaining = timeoutMs - (Date.now() - startedAt)
        if (remaining < 200) return null
        return fallbackQuery(powershell, remaining)
      })().finally(() => {
        if (inFlight === task) inFlight = null
      })
      inFlight = task
      return task
    },
    dispose() {
      teardownHelper(true)
    },
  }
}

const sharedReader = createWindowsProcessReader()

/** Returns the persistent helper script (exported for tests verifying PS 5.1 compatibility). */
export function getPersistentHelperScript(): string {
  return PERSISTENT_HELPER_SCRIPT
}

/** Disposes the shared warm Windows process reader when terminal-host shuts down. */
export function disposeWindowsProcessReader(): void {
  sharedReader.dispose()
}

/** Reads the Windows process table via the warm Toolhelp32 helper; null on any failure. */
export function listWindowsProcesses(
  env: Environment = process.env,
  timeoutMs = PROCESS_LIST_TIMEOUT_MS,
): Promise<WindowsProcess[] | null> {
  return sharedReader.list(env, timeoutMs)
}
