// Detects third-party Windows processes holding file handles inside Kettu's installation
// directory before launching the NSIS update installer, using Windows Restart Manager (rstrtmgr.dll).
// Kept Electron-free so detection, filtering, and message formatting run in fast unit tests.

import { execFile as nodeExecFile, type ExecFileOptions } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { extname, join, win32 } from 'node:path'

export interface WindowsFileLock {
  /** Path of the locked file inside the installation directory. */
  file: string
  /** Locking process identifier. */
  pid: number
  /** Executable basename when known (e.g. `DeltaForceClient-Win64-Shipping.exe`). */
  processName: string | null
  /** Restart Manager friendly application name when available. */
  appName: string | null
  /** Restart Manager Windows service short name when applicable. */
  serviceName: string | null
  /** Full executable path of the locking process when readable. */
  executablePath: string | null
}

export interface WindowsLockedFilesCheckResult {
  /** External (non-Kettu) file locks detected. Empty when clear or when probing is unavailable. */
  locks: WindowsFileLock[]
  /** Candidate installation files that were inspected. */
  checkedFiles: string[]
  /** Non-fatal diagnostic reason if the probe itself failed (callers fail open). */
  probeError?: string
}

export type WindowsLockedFilesExecFile = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>

export interface DetectWindowsLockedFilesOptions {
  installDir: string
  execPath?: string
  /** PIDs belonging to the running Kettu instance (main, renderer, GPU, utility hosts). */
  excludePids?: readonly number[]
  /** Platform override for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Environment variables used to locate PowerShell; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Maximum time to wait for the Restart Manager probe (ms). */
  timeoutMs?: number
  /** Test seam for enumerating candidate files under `installDir`. */
  collectFiles?: (installDir: string, execPath?: string) => Promise<string[]>
  /** Test seam for running the PowerShell Restart Manager probe. */
  execFile?: WindowsLockedFilesExecFile
}

export interface LockedFilesSummary {
  /** Concise localized message naming the locked file(s) and locking process(es). */
  summary: string
  /** Multi-line localized detail listing full locked file paths and processes. */
  detail: string
}

export interface LockedFilesMessages {
  listSeparator: string
  single: (params: { file: string; process: string }) => string
  multiple: (params: { items: string }) => string
  item: (params: { file: string; process: string }) => string
  more: (params: { count: number }) => string
  detail: (params: { lines: string }) => string
}

const DEFAULT_TIMEOUT_MS = 4_000
const MAX_BUFFER_BYTES = 2 * 1024 * 1024
const MAX_CANDIDATE_FILES = 40
const MAX_DISPLAY_ITEMS = 5
const MAX_UNPACKED_SCAN_DEPTH = 4
const TOP_LEVEL_LOCK_EXTENSIONS = new Set(['.exe', '.dll', '.pak', '.dat', '.bin', '.asar'])
const UNPACKED_LOCK_EXTENSIONS = new Set(['.node', '.dll', '.exe'])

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

function isPosixAbsolutePath(raw: string): boolean {
  const trimmed = raw.trim()
  return trimmed.startsWith('/') && !trimmed.startsWith('//')
}

function normalizePath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (isPosixAbsolutePath(trimmed)) {
    return trimmed === '/' ? '/' : trimmed.replace(/\/+$/, '')
  }
  const win = trimmed.replace(/\//g, '\\')
  // Preserve bare drive roots (e.g. `C:\`) while stripping trailing backslashes from normal paths.
  if (/^[A-Za-z]:\\+$/.test(win)) return `${win.slice(0, 2)}\\`
  return win.replace(/\\+$/, '')
}

function normalizeForComparison(raw: string): string {
  const trimmed = raw.trim().replace(/\//g, '\\')
  if (!trimmed) return ''
  if (/^[A-Za-z]:\\+$/.test(trimmed)) return `${trimmed.slice(0, 2)}\\`.toLowerCase()
  if (/^\\+$/.test(trimmed)) return '\\'
  return trimmed.replace(/\\+$/, '').toLowerCase()
}

function readWindowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return undefined
}

/** Resolves the built-in Windows PowerShell 5.1 executable path from `SystemRoot` / `windir`. */
export function resolveWindowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = readWindowsEnv(env, 'SystemRoot') ?? readWindowsEnv(env, 'windir')
  return systemRoot
    ? win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
}

/**
 * Whether `filePath` resides inside `dirPath` under Windows case-insensitive path rules,
 * requiring a directory boundary so `C:\Program Files\Kettu2` never matches `C:\Program Files\Kettu`.
 */
export function isPathInsideWindowsDir(filePath: string, dirPath: string): boolean {
  const normFile = normalizeForComparison(filePath)
  const normDir = normalizeForComparison(dirPath)
  if (!normFile || !normDir) return false
  if (normFile === normDir) return true
  const prefix = normDir.endsWith('\\') ? normDir : `${normDir}\\`
  return normFile.startsWith(prefix)
}

/** Returns a concise path relative to `installDir` when possible, otherwise the normalized path. */
export function displayLockedFilePath(filePath: string, installDir?: string): string {
  const normFile = normalizePath(filePath)
  if (!normFile) return filePath
  if (installDir) {
    const normDir = normalizePath(installDir)
    if (normDir && isPathInsideWindowsDir(normFile, normDir)) {
      const hasTrailingSep = normDir.endsWith('\\') || normDir.endsWith('/')
      const prefixLen = hasTrailingSep ? normDir.length : normDir.length + 1
      const rel = normFile.slice(prefixLen)
      if (rel) return rel
    }
  }
  return normFile
}

function executableBasename(pathOrName: string | null | undefined): string | null {
  if (!pathOrName) return null
  const trimmed = pathOrName.trim()
  if (!trimmed) return null
  const base = trimmed.split(/[\\/]/).pop()?.trim() ?? ''
  return base || null
}

function stripExeSuffix(name: string): string {
  return name.replace(/\.exe$/i, '').toLowerCase()
}

/** Formats a locking process entry clearly with friendly name, executable name, and PID. */
export function formatLockingProcessLabel(
  lock: Pick<WindowsFileLock, 'pid' | 'processName' | 'appName' | 'serviceName' | 'executablePath'>,
): string {
  const exe = executableBasename(lock.processName) ?? executableBasename(lock.executablePath)
  const appName = lock.appName?.trim() || null
  const serviceName = lock.serviceName?.trim() || null
  const pidPart = `PID ${lock.pid}`

  if (exe && appName) {
    if (stripExeSuffix(appName) === stripExeSuffix(exe)) {
      return `${exe} (${pidPart})`
    }
    return `${appName} (${exe}, ${pidPart})`
  }
  if (exe) return `${exe} (${pidPart})`
  if (appName) return `${appName} (${pidPart})`
  if (serviceName) return `${serviceName} (${pidPart})`
  return pidPart
}

function lockPriority(filePath: string, installDir?: string): number {
  const rel = displayLockedFilePath(filePath, installDir).replace(/\//g, '\\').toLowerCase()
  if (rel === 'kettu.exe') return 0
  if (rel === 'resources\\app.asar') return 1
  if (rel.endsWith('.exe') && !rel.includes('\\')) return 2
  return 3
}

/**
 * Filters out Kettu's own processes (by PID or executable path under `installDir`) and deduplicates
 * repeated handle entries from the same process for the same file.
 */
export function filterExternalFileLocks(
  locks: readonly WindowsFileLock[],
  options: { installDir: string; excludePids?: readonly number[] },
): WindowsFileLock[] {
  const excluded = new Set<number>()
  for (const pid of options.excludePids ?? []) {
    if (Number.isInteger(pid) && pid > 0) excluded.add(pid)
  }

  const deduped = new Map<string, WindowsFileLock>()
  for (const raw of locks) {
    const file = normalizePath(raw.file)
    if (!file) continue
    if (!Number.isInteger(raw.pid) || raw.pid <= 0) continue
    if (excluded.has(raw.pid)) continue
    if (raw.executablePath && isPathInsideWindowsDir(raw.executablePath, options.installDir)) {
      continue
    }

    const entry: WindowsFileLock = {
      file,
      pid: raw.pid,
      processName: executableBasename(raw.processName),
      appName: raw.appName?.trim() || null,
      serviceName: raw.serviceName?.trim() || null,
      executablePath: raw.executablePath ? normalizePath(raw.executablePath) : null,
    }

    const key = `${normalizeForComparison(file)}\0${entry.pid}`
    const existing = deduped.get(key)
    if (!existing) {
      deduped.set(key, entry)
    } else {
      deduped.set(key, {
        file: existing.file,
        pid: existing.pid,
        processName: existing.processName ?? entry.processName,
        appName: existing.appName ?? entry.appName,
        serviceName: existing.serviceName ?? entry.serviceName,
        executablePath: existing.executablePath ?? entry.executablePath,
      })
    }
  }

  return [...deduped.values()].sort((a, b) => {
    const pa = lockPriority(a.file, options.installDir)
    const pb = lockPriority(b.file, options.installDir)
    if (pa !== pb) return pa - pb
    const fileCmp = a.file.toLowerCase().localeCompare(b.file.toLowerCase())
    if (fileCmp !== 0) return fileCmp
    return a.pid - b.pid
  })
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/** Parses the JSON array emitted by the Windows Restart Manager PowerShell probe. */
export function parseRestartManagerOutput(stdout: string): WindowsFileLock[] {
  const cleaned = stdout.replace(/^\uFEFF/, '').trim()
  if (!cleaned) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    // Tolerate stray non-JSON PowerShell warning lines before or after the JSON array.
    const start = cleaned.indexOf('[')
    const end = cleaned.lastIndexOf(']')
    if (start === -1 || end <= start) return []
    try {
      parsed = JSON.parse(cleaned.slice(start, end + 1))
    } catch {
      return []
    }
  }

  if (!Array.isArray(parsed)) return []
  const result: WindowsFileLock[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const file = nullableString(record.file)
    const pid =
      typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0
        ? record.pid
        : null
    if (!file || pid === null) continue
    result.push({
      file,
      pid,
      processName: nullableString(record.processName),
      appName: nullableString(record.appName),
      serviceName: nullableString(record.serviceName),
      executablePath: nullableString(record.executablePath),
    })
  }
  return result
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function scanDirectoryBinaries(
  dir: string,
  depth: number,
  seen: Set<string>,
  out: string[],
  limit: number,
  joinPath: (...parts: string[]) => string,
): Promise<void> {
  if (depth < 0 || out.length >= limit) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (out.length >= limit) return
    const full = joinPath(dir, entry.name)
    if (entry.isDirectory()) {
      if (depth > 0) {
        await scanDirectoryBinaries(full, depth - 1, seen, out, limit, joinPath)
      }
      continue
    }
    if (!entry.isFile()) continue
    const ext = extname(entry.name).toLowerCase()
    if (!UNPACKED_LOCK_EXTENSIONS.has(ext)) continue
    const key = normalizeForComparison(full)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(full)
  }
}

/**
 * Collects key existing files inside `installDir` to probe with Restart Manager, prioritizing
 * `Kettu.exe` and `resources\app.asar` followed by top-level binaries and unpacked native modules.
 */
export async function collectWindowsUpdateTargetFiles(
  installDir: string,
  execPath?: string,
): Promise<string[]> {
  const normDir = normalizePath(installDir)
  if (!normDir) return []

  const joinPath = isPosixAbsolutePath(normDir) ? join : win32.join
  const seen = new Set<string>()
  const out: string[] = []
  const addIfExists = async (candidate: string): Promise<void> => {
    if (out.length >= MAX_CANDIDATE_FILES) return
    const normalized = normalizePath(candidate)
    if (!normalized) return
    const key = normalizeForComparison(normalized)
    if (seen.has(key)) return
    if (await fileExists(normalized)) {
      seen.add(key)
      out.push(normalized)
    }
  }

  if (execPath && isPathInsideWindowsDir(execPath, normDir)) {
    await addIfExists(execPath)
  }
  await addIfExists(joinPath(normDir, 'Kettu.exe'))
  await addIfExists(joinPath(normDir, 'resources', 'app.asar'))
  await addIfExists(joinPath(normDir, 'Uninstall Kettu.exe'))
  await addIfExists(joinPath(normDir, 'resources', 'elevate.exe'))
  await addIfExists(joinPath(normDir, 'resources', 'cua-driver', 'cua-driver.exe'))
  await addIfExists(joinPath(normDir, 'resources', 'remote-desktop', 'kettu-remote-desktop.exe'))

  try {
    const topEntries = await readdir(normDir, { withFileTypes: true })
    topEntries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of topEntries) {
      if (out.length >= MAX_CANDIDATE_FILES) break
      if (!entry.isFile()) continue
      const ext = extname(entry.name).toLowerCase()
      if (!TOP_LEVEL_LOCK_EXTENSIONS.has(ext)) continue
      const full = joinPath(normDir, entry.name)
      const key = normalizeForComparison(full)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(full)
    }
  } catch {
    // Directory unreadable; keep whatever prioritized files were already verified.
  }

  for (const sub of [
    joinPath(normDir, 'resources', 'app.asar.unpacked'),
    joinPath(normDir, 'resources', 'helpers'),
  ]) {
    if (out.length >= MAX_CANDIDATE_FILES) break
    await scanDirectoryBinaries(
      sub,
      MAX_UNPACKED_SCAN_DEPTH,
      seen,
      out,
      MAX_CANDIDATE_FILES,
      joinPath,
    )
  }

  return out
}

// Strict C# 5.0 P/Invoke helper for Windows PowerShell 5.1 (.NET Framework 4.x).
// Reads file paths and filters from environment variables to avoid shell quoting issues.
const RESTART_MANAGER_PS_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "$src = @'",
  'using System;',
  'using System.Collections.Generic;',
  'using System.Diagnostics;',
  'using System.IO;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class KettuRestartManagerProbe {',
  '  private const int ERROR_SUCCESS = 0;',
  '  private const int ERROR_MORE_DATA = 234;',
  '  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct RM_FILETIME {',
  '    public uint dwLowDateTime;',
  '    public uint dwHighDateTime;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct RM_UNIQUE_PROCESS {',
  '    public int dwProcessId;',
  '    public RM_FILETIME ProcessStartTime;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  public struct RM_PROCESS_INFO {',
  '    public RM_UNIQUE_PROCESS Process;',
  '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]',
  '    public string strAppName;',
  '    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]',
  '    public string strServiceShortName;',
  '    public uint ApplicationType;',
  '    public uint AppStatus;',
  '    public uint TSSessionId;',
  '    [MarshalAs(UnmanagedType.Bool)]',
  '    public bool bRestartable;',
  '  }',
  '  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]',
  '  private static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, StringBuilder strSessionKey);',
  '  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]',
  '  private static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFileNames, uint nApplications, IntPtr rgApplications, uint nServices, IntPtr rgsServiceNames);',
  '  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]',
  '  private static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);',
  '  [DllImport("rstrtmgr.dll")]',
  '  private static extern int RmEndSession(uint pSessionHandle);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  private static extern bool CloseHandle(IntPtr hObject);',
  '  private static string QueryExePath(int pid) {',
  '    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);',
  '    if (h == IntPtr.Zero) return null;',
  '    try {',
  '      StringBuilder sb = new StringBuilder(1024);',
  '      int size = sb.Capacity;',
  '      if (QueryFullProcessImageNameW(h, 0, sb, ref size) && size > 0) return sb.ToString();',
  '      return null;',
  '    } finally {',
  '      CloseHandle(h);',
  '    }',
  '  }',
  '  private static string QueryProcessName(int pid, string exePath) {',
  '    if (!string.IsNullOrEmpty(exePath)) {',
  '      try { string name = Path.GetFileName(exePath); if (!string.IsNullOrEmpty(name)) return name; } catch {}',
  '    }',
  '    try {',
  '      Process p = Process.GetProcessById(pid);',
  '      if (p != null && !string.IsNullOrEmpty(p.ProcessName)) return p.ProcessName + ".exe";',
  '    } catch {}',
  '    return null;',
  '  }',
  '  private static bool IsInsideDir(string path, string dirPrefix) {',
  '    if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(dirPrefix)) return false;',
  '    string norm = path.Replace("/", "\\\\");',
  '    return norm.StartsWith(dirPrefix, StringComparison.OrdinalIgnoreCase);',
  '  }',
  '  private static List<RM_PROCESS_INFO> QueryFiles(string[] files) {',
  '    List<RM_PROCESS_INFO> result = new List<RM_PROCESS_INFO>();',
  '    if (files == null || files.Length == 0) return result;',
  '    uint session = 0;',
  '    StringBuilder key = new StringBuilder(64);',
  '    if (RmStartSession(out session, 0, key) != ERROR_SUCCESS) return result;',
  '    try {',
  '      if (RmRegisterResources(session, (uint)files.Length, files, 0, IntPtr.Zero, 0, IntPtr.Zero) != ERROR_SUCCESS) return result;',
  '      uint needed = 0;',
  '      uint count = 0;',
  '      uint reasons = 0;',
  '      int res = RmGetList(session, out needed, ref count, null, ref reasons);',
  '      if (res != ERROR_MORE_DATA || needed == 0) return result;',
  '      for (int attempt = 0; attempt < 3 && res == ERROR_MORE_DATA; attempt++) {',
  '        uint cap = needed + 8;',
  '        if (cap > 256) cap = 256;',
  '        RM_PROCESS_INFO[] apps = new RM_PROCESS_INFO[cap];',
  '        count = cap;',
  '        res = RmGetList(session, out needed, ref count, apps, ref reasons);',
  '        if (res == ERROR_SUCCESS) {',
  '          for (int i = 0; i < count; i++) result.Add(apps[i]);',
  '          return result;',
  '        }',
  '      }',
  '      return result;',
  '    } finally {',
  '      RmEndSession(session);',
  '    }',
  '  }',
  '  private static string JsonStr(string value) {',
  '    if (value == null) return "null";',
  '    StringBuilder sb = new StringBuilder(value.Length + 8);',
  "    sb.Append('\"');",
  '    for (int i = 0; i < value.Length; i++) {',
  '      char c = value[i];',
  '      if (c == \'\\\\\') sb.Append("\\\\\\\\");',
  '      else if (c == \'"\') sb.Append("\\\\\\"");',
  '      else if (c == \'\\r\') sb.Append("\\\\r");',
  '      else if (c == \'\\n\') sb.Append("\\\\n");',
  '      else if (c == \'\\t\') sb.Append("\\\\t");',
  '      else if (c < 0x20) sb.Append("\\\\u").Append(((int)c).ToString("x4"));',
  '      else sb.Append(c);',
  '    }',
  "    sb.Append('\"');",
  '    return sb.ToString();',
  '  }',
  '  public static string Run(string[] files, string installDir, HashSet<int> excludePids) {',
  '    string dirPrefix = string.IsNullOrEmpty(installDir) ? "" : installDir.Replace("/", "\\\\").TrimEnd(\'\\\\\') + "\\\\";',
  '    Dictionary<int, string> exeCache = new Dictionary<int, string>();',
  '    List<RM_PROCESS_INFO> batch = QueryFiles(files);',
  '    bool hasExternal = false;',
  '    for (int i = 0; i < batch.Count; i++) {',
  '      int pid = batch[i].Process.dwProcessId;',
  '      if (pid <= 0 || excludePids.Contains(pid)) continue;',
  '      string exePath;',
  '      if (!exeCache.TryGetValue(pid, out exePath)) {',
  '        exePath = QueryExePath(pid);',
  '        exeCache[pid] = exePath;',
  '      }',
  '      if (IsInsideDir(exePath, dirPrefix)) continue;',
  '      hasExternal = true;',
  '      break;',
  '    }',
  '    if (!hasExternal) return "[]";',
  '    StringBuilder json = new StringBuilder();',
  '    json.Append("[");',
  '    bool first = true;',
  '    for (int f = 0; f < files.Length; f++) {',
  '      string file = files[f];',
  '      List<RM_PROCESS_INFO> entries = QueryFiles(new string[] { file });',
  '      for (int i = 0; i < entries.Count; i++) {',
  '        RM_PROCESS_INFO info = entries[i];',
  '        int pid = info.Process.dwProcessId;',
  '        if (pid <= 0 || excludePids.Contains(pid)) continue;',
  '        string exePath;',
  '        if (!exeCache.TryGetValue(pid, out exePath)) {',
  '          exePath = QueryExePath(pid);',
  '          exeCache[pid] = exePath;',
  '        }',
  '        if (IsInsideDir(exePath, dirPrefix)) continue;',
  '        string procName = QueryProcessName(pid, exePath);',
  '        string appName = string.IsNullOrEmpty(info.strAppName) ? null : info.strAppName.Trim();',
  '        string svcName = string.IsNullOrEmpty(info.strServiceShortName) ? null : info.strServiceShortName.Trim();',
  '        if (!first) json.Append(",");',
  '        first = false;',
  '        json.Append("{\\"file\\":"); json.Append(JsonStr(file));',
  '        json.Append(",\\"pid\\":"); json.Append(pid);',
  '        json.Append(",\\"processName\\":"); json.Append(JsonStr(procName));',
  '        json.Append(",\\"appName\\":"); json.Append(JsonStr(appName));',
  '        json.Append(",\\"serviceName\\":"); json.Append(JsonStr(svcName));',
  '        json.Append(",\\"executablePath\\":"); json.Append(JsonStr(exePath));',
  '        json.Append("}");',
  '      }',
  '    }',
  '    json.Append("]");',
  '    return json.ToString();',
  '  }',
  '}',
  "'@",
  'Add-Type -TypeDefinition $src -Language CSharp',
  '$rawFiles = $env:KETTU_RM_FILES',
  'if ([string]::IsNullOrWhiteSpace($rawFiles)) { Write-Output "[]"; exit 0 }',
  '$files = @($rawFiles -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })',
  '$exclude = New-Object "System.Collections.Generic.HashSet[int]"',
  '[void]$exclude.Add([int]$PID)',
  'if (-not [string]::IsNullOrWhiteSpace($env:KETTU_RM_EXCLUDE_PIDS)) {',
  '  foreach ($tok in ($env:KETTU_RM_EXCLUDE_PIDS -split ",")) {',
  '    $parsed = 0',
  '    if ([int]::TryParse($tok.Trim(), [ref]$parsed) -and $parsed -gt 0) { [void]$exclude.Add($parsed) }',
  '  }',
  '}',
  '[Console]::WriteLine([KettuRestartManagerProbe]::Run($files, $env:KETTU_RM_INSTALL_DIR, $exclude))',
].join('\n')

/** Returns the raw PowerShell + C# Restart Manager probe script (exported for testing). */
export function buildRestartManagerScript(): string {
  return RESTART_MANAGER_PS_SCRIPT
}

/**
 * Checks whether any external (non-Kettu) process currently holds an open handle to key files
 * inside Kettu's Windows installation directory.
 *
 * Fails open on non-Windows platforms, missing directories, timeouts, or PowerShell policy blocks
 * so the check never prevents an otherwise working update.
 */
export async function detectWindowsLockedFiles(
  options: DetectWindowsLockedFilesOptions,
): Promise<WindowsLockedFilesCheckResult> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { locks: [], checkedFiles: [] }
  }

  const installDir = normalizePath(options.installDir)
  if (!installDir) {
    return { locks: [], checkedFiles: [] }
  }

  const collect = options.collectFiles ?? collectWindowsUpdateTargetFiles
  const checkedFiles = await collect(installDir, options.execPath)
  if (checkedFiles.length === 0) {
    return { locks: [], checkedFiles: [] }
  }

  const excludePids = [
    ...new Set((options.excludePids ?? []).filter((pid) => Number.isInteger(pid) && pid > 0)),
  ]
  const env = options.env ?? process.env
  const powershell = resolveWindowsPowerShellPath(env)
  const encoded = Buffer.from(RESTART_MANAGER_PS_SCRIPT, 'utf16le').toString('base64')
  const execFileFn = options.execFile ?? defaultExecFile

  try {
    const { stdout } = await execFileFn(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: MAX_BUFFER_BYTES,
        env: {
          ...env,
          KETTU_RM_FILES: checkedFiles.join('\n'),
          KETTU_RM_INSTALL_DIR: installDir,
          KETTU_RM_EXCLUDE_PIDS: excludePids.join(','),
        },
      },
    )
    const parsed = parseRestartManagerOutput(stdout)
    const locks = filterExternalFileLocks(parsed, { installDir, excludePids })
    return { locks, checkedFiles }
  } catch (error) {
    return {
      locks: [],
      checkedFiles,
      probeError: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Formats detected Windows file locks into a localized one-line summary and a multi-line detail
 * block naming each locked file and the process(es) holding it.
 */
export function formatLockedFilesSummary(
  locks: readonly WindowsFileLock[],
  installDir: string | undefined,
  messages: LockedFilesMessages,
): LockedFilesSummary {
  const listSep = messages.listSeparator
  // Group processes by file while preserving prioritized file order.
  const byFile = new Map<string, { fullPath: string; displayPath: string; processes: string[] }>()
  for (const lock of locks) {
    const norm = normalizePath(lock.file)
    if (!norm) continue
    const key = normalizeForComparison(norm)
    const procLabel = formatLockingProcessLabel(lock)
    const existing = byFile.get(key)
    if (!existing) {
      byFile.set(key, {
        fullPath: norm,
        displayPath: displayLockedFilePath(norm, installDir),
        processes: [procLabel],
      })
    } else if (!existing.processes.includes(procLabel)) {
      existing.processes.push(procLabel)
    }
  }

  const groups = [...byFile.values()]
  if (groups.length === 0) {
    return { summary: '', detail: '' }
  }

  let summary: string
  if (groups.length === 1) {
    const only = groups[0]!
    const visibleProcs = only.processes.slice(0, MAX_DISPLAY_ITEMS)
    const hiddenProcs = only.processes.length - visibleProcs.length
    const processText =
      hiddenProcs > 0
        ? `${visibleProcs.join(listSep)} ${messages.more({ count: hiddenProcs })}`
        : visibleProcs.join(listSep)
    summary = messages.single({
      file: only.displayPath,
      process: processText,
    })
  } else {
    const visibleGroups = groups.slice(0, MAX_DISPLAY_ITEMS)
    const hiddenGroups = groups.length - visibleGroups.length
    const items = visibleGroups.map((group) =>
      messages.item({
        file: group.displayPath,
        process: group.processes.slice(0, 2).join(listSep),
      }),
    )
    const itemsText =
      hiddenGroups > 0
        ? `${items.join(listSep)} ${messages.more({ count: hiddenGroups })}`
        : items.join(listSep)
    summary = messages.multiple({ items: itemsText })
  }

  const detailLines = groups
    .slice(0, MAX_DISPLAY_ITEMS)
    .map(
      (group) => `${group.fullPath} — ${group.processes.slice(0, MAX_DISPLAY_ITEMS).join(listSep)}`,
    )
  if (groups.length > MAX_DISPLAY_ITEMS) {
    detailLines.push(messages.more({ count: groups.length - MAX_DISPLAY_ITEMS }))
  }
  const detail = messages.detail({
    lines: detailLines.join('\n'),
  })

  return { summary, detail }
}
