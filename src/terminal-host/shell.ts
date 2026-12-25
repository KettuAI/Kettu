import { spawn, type ChildProcess } from 'node:child_process'
import { access, constants, lstat, readFile, readlink, stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { withLongPaths } from '@shared/git'
import type { Platform } from '@shared/platform'
import {
  isUnusableSavedCustomProxyUrl,
  normalizeCustomProxyUrl,
  type ProxySettings,
} from '@shared/settings'
import {
  buildWindowsBashArgs,
  gitBashCandidatesFromPath,
  isPosixStyleShellPath,
  isWindowsBashPath,
  isWindowsGitBashGuiLauncher,
  isWslBashPath,
  normalizeWindowsShellPath,
  parseWindowsTerminalDefaultProfile,
  WINDOWS_GIT_BASH_ENV,
  windowsTerminalSettingsPaths,
} from '@shared/windows-shell'

export interface ShellSpec {
  file: string
  args: string[]
  name: string // the program name, such as "zsh" or "pwsh"
  /** Shell-specific environment defaults applied only when unset in the inherited environment. */
  env?: Record<string, string>
}

export interface ResolveShellOptions {
  /** Overrides file existence checks (used in unit tests across platforms). */
  isFile?: (filePath: string) => Promise<boolean>
  /** Overrides reading text files such as Windows Terminal settings.json. */
  readFile?: (filePath: string) => Promise<string | null>
}

export type Environment = Record<string, string | undefined>

/** Finds a program on PATH, returning its full path; injected so tests need no real PATH. */
export type FindOnPath = (program: string) => Promise<string | null>

export type ShellLogLevel = 'info' | 'warn'

export type ShellLog = (
  level: ShellLogLevel,
  message: string,
  data?: Record<string, unknown>,
) => void

export interface FileStatsLike {
  isFile(): boolean
  isSymbolicLink(): boolean
  isDirectory(): boolean
  size?: number
}

export interface AliasProbeResult {
  ok: boolean
  detail?: string
  reason?: string
}

export type ProbeWindowsAlias = (candidate: string, program: string) => Promise<AliasProbeResult>

export interface PathLookupOptions {
  stat?: (path: string) => Promise<Pick<FileStatsLike, 'isFile' | 'size'>>
  lstat?: (path: string) => Promise<FileStatsLike>
  access?: (path: string, mode?: number) => Promise<void>
  readlink?: (path: string) => Promise<string>
  probeAlias?: ProbeWindowsAlias
  log?: ShellLog
}

export interface ProbeWindowsAliasOptions {
  timeoutMs?: number
  readlink?: (path: string) => Promise<string>
  spawn?: (
    file: string,
    args: string[],
    options: { stdio: ['ignore', 'pipe', 'pipe']; windowsHide: true },
  ) => Pick<ChildProcess, 'stdout' | 'stderr' | 'once' | 'kill'>
}

// Error codes Node.js/libuv surfaces when stat() follows a Windows App Execution Alias
// (IO_REPARSE_TAG_APPEXECLINK) whose target lives under ACL-protected WindowsApps storage.
const WINDOWS_ALIAS_STAT_ERRORS = new Set([
  'EACCES',
  'EPERM',
  'EISDIR',
  'UNKNOWN',
  'EINVAL',
  'ENOSYS',
])

const ALIAS_PROBE_TIMEOUT_MS = 3000
const ALIAS_PROBE_MAX_BYTES = 4096
const WINDOWS_STORE_REDIRECTOR_RE = /(?:^|[\\/])AppInstaller[^\\/]*Redirector\.exe$/i
const PWSH_NAME_RE = /^pwsh(?:-preview)?$/i

function pathFor(platform: Platform): typeof posix {
  return platform === 'win32' ? win32 : posix
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const { code } = error as { code: unknown }
  return typeof code === 'string' ? code : undefined
}

function appendBounded(current: string, chunk: Buffer | string): string {
  if (current.length >= ALIAS_PROBE_MAX_BYTES) return current
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  return (current + text).slice(0, ALIAS_PROBE_MAX_BYTES)
}

function summarizeOutput(text: string): string {
  const compact = text.trim().replace(/\s+/g, ' ')
  return compact.length > 160 ? `${compact.slice(0, 160)}...` : compact
}

/** Reads an environment variable the way the platform does: case-insensitively on Windows. */
export function readEnv(env: Environment, key: string, platform: Platform): string | undefined {
  if (platform !== 'win32') return env[key]
  const match = Object.keys(env).find((name) => name.toUpperCase() === key.toUpperCase())
  return match === undefined ? undefined : env[match]
}

export function programName(file: string, platform: Platform): string {
  const base = pathFor(platform).basename(file)
  return platform === 'win32' ? base.replace(/\.(exe|com|cmd|bat)$/i, '') : base
}

/**
 * Whether `candidate` sits in a Windows App Execution Alias location: a `.exe` directly inside
 * `WindowsApps` or one package folder beneath it (`%LOCALAPPDATA%\Microsoft\WindowsApps`).
 */
export function isWindowsAppExecutionAliasPath(candidate: string): boolean {
  if (win32.extname(candidate).toLowerCase() !== '.exe') return false
  const segments = win32
    .dirname(candidate)
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0)
  const parent = segments.at(-1)?.toLowerCase()
  const grandParent = segments.at(-2)?.toLowerCase()
  return parent === 'windowsapps' || grandParent === 'windowsapps'
}

/**
 * Verifies a Windows App Execution Alias is runnable without triggering a Microsoft Store prompt
 * or hanging. Passing `--version` avoids Store redirector UI (which only opens on zero arguments)
 * and exits immediately on PowerShell 7 without loading user profiles.
 */
export async function probeWindowsAppExecutionAlias(
  candidate: string,
  program: string,
  options: ProbeWindowsAliasOptions = {},
): Promise<AliasProbeResult> {
  const readlinkFn = options.readlink ?? readlink
  const target = await readlinkFn(candidate).catch(() => null)
  if (target && WINDOWS_STORE_REDIRECTOR_RE.test(target)) {
    return { ok: false, reason: 'Windows Store install redirector stub' }
  }

  const spawnFn = options.spawn ?? spawn
  const timeoutMs = options.timeoutMs ?? ALIAS_PROBE_TIMEOUT_MS
  const expectsPowerShell = PWSH_NAME_RE.test(programName(program || candidate, 'win32'))

  return new Promise<AliasProbeResult>((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let child: Pick<ChildProcess, 'stdout' | 'stderr' | 'once' | 'kill'> | null = null
    let timer: NodeJS.Timeout | null = null

    const finish = (result: AliasProbeResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      timer = null
      resolve(result)
    }

    try {
      child = spawnFn(candidate, ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      finish({ ok: false, reason: (error as Error).message })
      return
    }

    timer = setTimeout(() => {
      try {
        child?.kill()
      } catch {
        // Ignore kill failures on already-exited processes.
      }
      finish({ ok: false, reason: `probe timed out after ${timeoutMs}ms` })
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout = appendBounded(stdout, chunk)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = appendBounded(stderr, chunk)
    })
    child.once('error', (error: Error) => {
      finish({ ok: false, reason: error.message })
    })
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      const out = summarizeOutput(stdout)
      const err = summarizeOutput(stderr)
      if (code === 0) {
        if (expectsPowerShell && !/\bPowerShell\b/i.test(out)) {
          finish({
            ok: false,
            reason: out ? `unexpected version output: ${out}` : 'empty version output',
          })
          return
        }
        finish({ ok: true, ...(out ? { detail: out } : {}) })
        return
      }
      const status = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`
      const detail = err || out
      finish({ ok: false, reason: detail ? `${status}: ${detail}` : status })
    })
  })
}

async function defaultIsFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile()
  } catch {
    return false
  }
}

async function defaultReadTextFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

function windowsGitBashFallbackCandidates(env: Environment): string[] {
  const candidates: string[] = []
  const pathVal = readEnv(env, 'PATH', 'win32') ?? ''
  for (const rawEntry of pathVal.split(';')) {
    const entry = normalizeWindowsShellPath(rawEntry)
    if (!entry || !win32.isAbsolute(entry)) continue
    const lower = entry.toLowerCase()
    if (lower.includes('git') || lower.includes('msys') || lower.includes('cygwin')) {
      candidates.push(...gitBashCandidatesFromPath(win32.join(entry, 'git.exe')))
      candidates.push(win32.join(entry, 'bash.exe'))
    }
  }
  const drive = (readEnv(env, 'SystemDrive', 'win32')?.trim() || 'C:').replace(/\\+$/, '')
  const roots = [
    readEnv(env, 'ProgramFiles', 'win32')
      ? win32.join(normalizeWindowsShellPath(readEnv(env, 'ProgramFiles', 'win32')!), 'Git')
      : null,
    readEnv(env, 'ProgramFiles(x86)', 'win32')
      ? win32.join(normalizeWindowsShellPath(readEnv(env, 'ProgramFiles(x86)', 'win32')!), 'Git')
      : null,
    readEnv(env, 'LOCALAPPDATA', 'win32')
      ? win32.join(
          normalizeWindowsShellPath(readEnv(env, 'LOCALAPPDATA', 'win32')!),
          'Programs',
          'Git',
        )
      : null,
    readEnv(env, 'SCOOP', 'win32')
      ? win32.join(
          normalizeWindowsShellPath(readEnv(env, 'SCOOP', 'win32')!),
          'apps',
          'git',
          'current',
        )
      : null,
    readEnv(env, 'USERPROFILE', 'win32')
      ? win32.join(
          normalizeWindowsShellPath(readEnv(env, 'USERPROFILE', 'win32')!),
          'scoop',
          'apps',
          'git',
          'current',
        )
      : null,
    win32.join(`${drive}\\`, 'Git'),
  ]
  for (const root of roots) {
    if (!root) continue
    candidates.push(win32.join(root, 'bin', 'bash.exe'))
    candidates.push(win32.join(root, 'usr', 'bin', 'bash.exe'))
  }
  const seen = new Set<string>()
  return candidates.filter((candidate) => {
    const key = candidate.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

async function firstRunnableFile(
  candidates: readonly string[],
  isFile: (filePath: string) => Promise<boolean>,
): Promise<string | null> {
  for (const candidate of candidates) {
    if (await isFile(candidate)) return candidate
  }
  return null
}

function windowsBashShellSpec(file: string): ShellSpec {
  return {
    file,
    args: buildWindowsBashArgs('interactive'),
    name: programName(file, 'win32'),
    env: { ...WINDOWS_GIT_BASH_ENV },
  }
}

async function resolveWindowsOverride(
  rawOverride: string,
  env: Environment,
  log: ShellLog | undefined,
  options: ResolveShellOptions,
): Promise<ShellSpec> {
  const normalized = normalizeWindowsShellPath(rawOverride)
  const checkDisk = options.isFile !== undefined || process.platform === 'win32'
  const isFile = options.isFile ?? defaultIsFile

  if (isWslBashPath(normalized)) {
    return { file: normalized, args: [], name: programName(normalized, 'win32') }
  }

  if (isWindowsGitBashGuiLauncher(normalized)) {
    const candidates = gitBashCandidatesFromPath(normalized, { preferBinWrapper: true })
    if (!checkDisk && candidates[0]) {
      return windowsBashShellSpec(candidates[0])
    }
    const resolved = await firstRunnableFile(candidates, isFile)
    if (resolved) {
      log?.('info', 'Resolved Windows git-bash.exe launcher to console bash.exe', {
        override: normalized,
        file: resolved,
      })
      return windowsBashShellSpec(resolved)
    }
    throw new Error(
      `Configured Git Bash launcher "${normalized}" opens a separate GUI window and cannot run inside an embedded terminal, and no console bash.exe was found beside it.`,
    )
  }

  if (isWindowsBashPath(normalized)) {
    if (isPosixStyleShellPath(normalized)) {
      const detected = checkDisk
        ? await firstRunnableFile(windowsGitBashFallbackCandidates(env), isFile)
        : null
      if (detected) {
        log?.('info', 'Resolved POSIX bash path to installed Windows Git Bash', {
          override: normalized,
          file: detected,
        })
        return windowsBashShellSpec(detected)
      }
      throw new Error(
        `Configured POSIX shell path "${normalized}" cannot run directly on Windows and no Git Bash installation was found.`,
      )
    }
    if (checkDisk) {
      if (await isFile(normalized)) {
        return windowsBashShellSpec(normalized)
      }
      throw new Error(`Configured Git Bash executable was not found: "${normalized}".`)
    }
    return windowsBashShellSpec(normalized)
  }

  return { file: normalized, args: [], name: programName(normalized, 'win32') }
}

async function resolveWindowsTerminalDefaultGitBash(
  env: Environment,
  log: ShellLog | undefined,
  options: ResolveShellOptions,
): Promise<ShellSpec | null> {
  const shouldRead = options.readFile !== undefined || process.platform === 'win32'
  if (!shouldRead) return null
  const settingsPaths = windowsTerminalSettingsPaths(env)
  if (settingsPaths.length === 0) return null

  const readText = options.readFile ?? defaultReadTextFile
  const isFile = options.isFile ?? defaultIsFile

  for (const settingsPath of settingsPaths) {
    const raw = await readText(settingsPath)
    if (raw === null) continue
    const profile = parseWindowsTerminalDefaultProfile(raw, env)
    if (!profile) continue
    if (!profile.isGitBash) return null

    const candidates = [
      ...(profile.executable
        ? gitBashCandidatesFromPath(profile.executable, { preferBinWrapper: true })
        : []),
      ...windowsGitBashFallbackCandidates(env),
    ]
    const resolved = await firstRunnableFile(candidates, isFile)
    if (resolved) {
      log?.('info', 'Resolved Windows default shell from Windows Terminal Git Bash profile', {
        settingsPath,
        profile: profile.profileName,
        file: resolved,
      })
      return windowsBashShellSpec(resolved)
    }
    log?.(
      'warn',
      'Windows Terminal default profile is Git Bash but no runnable bash.exe was found; falling back to PowerShell',
      { settingsPath, executable: profile.executable },
    )
    return null
  }
  return null
}

/**
 * The shell a new terminal runs: the program picked in Settings, else `$SHELL` as a login shell
 * on macOS and Linux, else Windows Terminal's Git Bash profile when set, else pwsh when it is on
 * PATH and Windows PowerShell otherwise.
 */
export async function resolveShell(
  platform: Platform,
  env: Environment,
  override: string | null,
  findOnPath: FindOnPath,
  log?: ShellLog,
  options: ResolveShellOptions = {},
): Promise<ShellSpec> {
  const loginArgs = platform === 'win32' ? [] : ['-l']
  if (override) {
    if (platform === 'win32') return resolveWindowsOverride(override, env, log, options)
    return { file: override, args: loginArgs, name: programName(override, platform) }
  }
  if (platform === 'win32') {
    const wtGitBash = await resolveWindowsTerminalDefaultGitBash(env, log, options)
    if (wtGitBash) return wtGitBash
    const pwsh = await findOnPath('pwsh.exe')
    if (pwsh) {
      log?.('info', 'Resolved Windows default shell to pwsh.exe', { file: pwsh })
      return { file: pwsh, args: [], name: programName(pwsh, platform) }
    }
    const systemRoot = readEnv(env, 'SystemRoot', platform) ?? 'C:\\Windows'
    const file = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    log?.('info', 'Falling back to Windows PowerShell 5.1: pwsh.exe was not found on PATH', {
      file,
    })
    return { file, args: [], name: programName(file, platform) }
  }
  const fallback = platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
  const shell = env.SHELL && posix.isAbsolute(env.SHELL) ? env.SHELL : fallback
  return { file: shell, args: loginArgs, name: programName(shell, platform) }
}

async function verifyWindowsAlias(
  candidate: string,
  program: string,
  statCode: string,
  probeAlias: ProbeWindowsAlias,
  log?: ShellLog,
): Promise<boolean> {
  const result: AliasProbeResult = await probeAlias(candidate, program).catch((error: unknown) => ({
    ok: false,
    reason: (error as Error).message,
  }))
  if (result.ok) {
    log?.('info', 'Verified Windows App Execution Alias', {
      candidate,
      statCode,
      ...(result.detail ? { detail: result.detail } : {}),
    })
    return true
  }
  log?.('warn', 'Skipped unusable Windows App Execution Alias', {
    candidate,
    statCode,
    reason: result.reason ?? 'probe failed',
  })
  return false
}

async function isRunnableCandidate(
  candidate: string,
  program: string,
  platform: Platform,
  options: PathLookupOptions,
): Promise<boolean> {
  const statFn = options.stat ?? stat
  const accessFn = options.access ?? access
  const lstatFn = options.lstat ?? lstat
  const probeAlias: ProbeWindowsAlias =
    options.probeAlias ??
    ((file, name) =>
      probeWindowsAppExecutionAlias(file, name, {
        ...(options.readlink ? { readlink: options.readlink } : {}),
      }))
  const { log } = options

  if (platform !== 'win32') {
    try {
      if (!(await statFn(candidate)).isFile()) return false
      await accessFn(candidate, constants.X_OK)
      return true
    } catch {
      return false
    }
  }

  let statError: unknown
  try {
    const info = await statFn(candidate)
    if (!info.isFile()) return false
    // A 0-byte .exe under WindowsApps is either an App Execution Alias surfaced by stat or a
    // placeholder/broken stub; probe it before accepting.
    if (info.size === 0 && isWindowsAppExecutionAliasPath(candidate)) {
      return await verifyWindowsAlias(candidate, program, 'stat-zero-byte', probeAlias, log)
    }
    return true
  } catch (error) {
    statError = error
  }

  const code = errorCode(statError)
  if (!code || !WINDOWS_ALIAS_STAT_ERRORS.has(code)) return false

  if (!isWindowsAppExecutionAliasPath(candidate)) {
    log?.('warn', 'Skipped unreadable Windows PATH candidate', { candidate, statCode: code })
    return false
  }

  let linkInfo: FileStatsLike
  try {
    linkInfo = await lstatFn(candidate)
  } catch (error) {
    log?.('warn', 'Skipped WindowsApps candidate: lstat failed', {
      candidate,
      statCode: code,
      lstatCode: errorCode(error) ?? (error as Error).message,
    })
    return false
  }

  if (linkInfo.isDirectory() || !linkInfo.isSymbolicLink()) {
    log?.('warn', 'Skipped WindowsApps candidate: not an App Execution Alias reparse point', {
      candidate,
      statCode: code,
      isDirectory: linkInfo.isDirectory(),
      isSymbolicLink: linkInfo.isSymbolicLink(),
    })
    return false
  }

  return await verifyWindowsAlias(candidate, program, code, probeAlias, log)
}

/**
 * Looks a program up on PATH as the platform's shell would. On Windows, handles Microsoft Store
 * App Execution Aliases whose `stat()` fails with EACCES by inspecting `lstat()` and verifying
 * the alias is runnable before returning it.
 */
export function pathLookup(
  env: Environment,
  platform: Platform,
  options: PathLookupOptions = {},
): FindOnPath {
  const path = pathFor(platform)
  const entries = (readEnv(env, 'PATH', platform) ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry))
  return async (program) => {
    for (const entry of entries) {
      const candidate = path.join(entry, program)
      if (await isRunnableCandidate(candidate, program, platform, options)) return candidate
    }
    return null
  }
}

/**
 * The environment of a shell: main's own without Electron's variables, plus what terminal
 * programs look for. LANG is set on macOS when unset, as it is for apps started from the Dock,
 * so programs print UTF-8.
 */
export function shellEnvironment(
  base: Environment,
  platform: Platform,
  appVersion: string,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || key.toUpperCase().startsWith('ELECTRON_')) continue
    env[key] = value
  }
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  env.TERM_PROGRAM = 'Kettu'
  env.TERM_PROGRAM_VERSION = appVersion
  if (platform === 'darwin' && !env.LANG) env.LANG = 'en_US.UTF-8'
  return withLongPaths(env, platform)
}

const PROXY_ENV_NAMES = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'ZCODE_HTTP_PROXY',
  'ZCODE_NO_PROXY',
] as const
const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1'] as const

function deleteEnvKey(env: Record<string, string>, name: string, platform: Platform): void {
  if (platform !== 'win32') {
    delete env[name]
    return
  }
  const target = name.toUpperCase()
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === target) delete env[key]
  }
}

/** 合并用户 NO_PROXY 与本机回环地址，确保浏览器 OAuth 回调（如 localhost:1455）始终直连。 */
function mergeLoopbackNoProxy(noProxy: string): string {
  const entries: string[] = []
  const seen = new Set<string>()
  const add = (value: string): void => {
    const trimmed = value.trim()
    if (!trimmed) return
    const normalized = trimmed.toLowerCase()
    if (seen.has(normalized)) return
    seen.add(normalized)
    entries.push(trimmed)
  }
  for (const entry of noProxy.split(/[,;\r\n]+/)) add(entry)
  for (const loopback of LOOPBACK_NO_PROXY) add(loopback)
  return entries.join(',')
}

/**
 * 为 Agent 登录终端注入 Kettu 自定义代理变量：仅通过子进程环境变量透传，不暴露到命令行文本与历史，
 * 同时保证本机回环地址在 NO_PROXY 中，避免本地 OAuth 回调被错误转发到代理。
 */
export function applyTerminalProxy(
  env: Record<string, string>,
  proxy: ProxySettings,
  platform: Platform,
): Record<string, string> {
  if (proxy.mode === 'off') {
    const out = { ...env }
    for (const name of [...PROXY_ENV_NAMES, 'ZCODE_HTTP_PROXY', 'ZCODE_NO_PROXY']) {
      deleteEnvKey(out, name, platform)
      deleteEnvKey(out, name.toLowerCase(), platform)
    }
    return out
  }
  if (proxy.mode !== 'custom') return env
  const rawUrl = proxy.url.trim()
  if (!rawUrl) return env
  if (isUnusableSavedCustomProxyUrl(rawUrl)) {
    const out = { ...env }
    for (const name of [...PROXY_ENV_NAMES, 'ZCODE_HTTP_PROXY', 'ZCODE_NO_PROXY']) {
      deleteEnvKey(out, name, platform)
      deleteEnvKey(out, name.toLowerCase(), platform)
    }
    return out
  }
  const url = normalizeCustomProxyUrl(rawUrl)
  const out = { ...env }
  for (const name of PROXY_ENV_NAMES) {
    deleteEnvKey(out, name, platform)
    deleteEnvKey(out, name.toLowerCase(), platform)
  }
  const noProxy = mergeLoopbackNoProxy(proxy.noProxy)
  const values: [string, string][] = [
    ['HTTP_PROXY', url],
    ['HTTPS_PROXY', url],
    ['NO_PROXY', noProxy],
  ]
  if (/^socks/i.test(url)) values.push(['ALL_PROXY', url])
  for (const [name, value] of values) {
    out[name] = value
    if (platform !== 'win32') out[name.toLowerCase()] = value
  }
  // ZCode CLI 启动时会主动清洗标准 HTTP_PROXY/HTTPS_PROXY，仅读取 ZCODE_HTTP_PROXY 与 ZCODE_NO_PROXY。
  out.ZCODE_HTTP_PROXY = url
  out.ZCODE_NO_PROXY = noProxy
  return out
}
