// Discovers local WSL distributions on Windows via `wsl.exe` for Add host's WSL tab.
// Handles both UTF-16LE (default wsl.exe output) and UTF-8, localized headers/states,
// distribution names with spaces, and filters internal container runtime distros.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  parseWslDistroName,
  sameWslDistro,
  type KnownHost,
  type WslDistro,
  type WslDistroState,
  type WslDistros,
} from '@shared/remote/hosts'

/** How long a single `wsl.exe` discovery query may run before timing out. */
export const WSL_LIST_TIMEOUT_MS = 10_000

/** Internal runtime distributions (Docker/Rancher) that are not user development environments. */
const INTERNAL_DISTROS: ReadonlySet<string> = new Set([
  'docker-desktop',
  'docker-desktop-data',
  'rancher-desktop',
  'rancher-desktop-data',
])

export function isInternalWslDistro(name: string): boolean {
  return INTERNAL_DISTROS.has(name.trim().toLowerCase())
}

/**
 * Resolves the trusted system `wsl.exe` path on Windows (`%SystemRoot%\System32\wsl.exe`),
 * avoiding PATH hijacking by a project-local `wsl.exe`, falling back to `wsl.exe` if absent.
 */
export function resolveWslExecutable(
  env: NodeJS.ProcessEnv = process.env,
  hasFile: (target: string) => boolean = existsSync,
): string {
  const systemRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows'
  const candidate = path.win32.join(systemRoot, 'System32', 'wsl.exe')
  return hasFile(candidate) ? candidate : 'wsl.exe'
}

/**
 * Decodes raw stdout/stderr from `wsl.exe`, which emits UTF-16LE by default on Windows unless
 * `WSL_UTF8=1` is honored by a modern Store WSL build.
 */
export function decodeWslOutput(data: Buffer | string): string {
  if (typeof data === 'string') {
    return data
      .replace(/^\uFEFF/, '')
      .replaceAll('\0', '')
      .replace(/\r\n?/g, '\n')
  }
  if (data.length === 0) return ''
  const hasUtf16LeBom = data.length >= 2 && data[0] === 0xff && data[1] === 0xfe
  const hasNulByte = data.includes(0)
  const decoded = hasUtf16LeBom || hasNulByte ? data.toString('utf16le') : data.toString('utf8')
  return decoded
    .replace(/^\uFEFF/, '')
    .replaceAll('\0', '')
    .replace(/\r\n?/g, '\n')
}

function classifyWslState(
  raw: string,
  runningNames?: ReadonlySet<string>,
  name?: string,
): WslDistroState {
  if (runningNames && name) {
    if (runningNames.has(name.toLowerCase())) return 'running'
  }
  const normalized = raw.trim().toLowerCase()
  if (
    normalized === 'running' ||
    normalized === '正在运行' ||
    normalized === '実行中' ||
    normalized === '실행 중' ||
    normalized === 'wird ausgeführt' ||
    normalized === 'en cours'
  ) {
    return 'running'
  }
  if (
    normalized === 'stopped' ||
    normalized === '已停止' ||
    normalized === '停止' ||
    normalized === '중지됨' ||
    normalized === 'beendet' ||
    normalized === 'arrêté'
  ) {
    return 'stopped'
  }
  if (
    normalized === 'installing' ||
    normalized === '正在安装' ||
    normalized === 'インストール中' ||
    normalized === '설치 중'
  ) {
    return 'installing'
  }
  return runningNames ? 'stopped' : 'other'
}

/** Parses `wsl.exe --list --quiet` output into trimmed non-empty distro names. */
export function parseWslQuietList(text: string): string[] {
  const names: string[] = []
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const parsed = parseWslDistroName(trimmed)
    if (parsed) names.push(parsed)
  }
  return names
}

/**
 * Parses `wsl.exe --list --verbose` output across locales and distro names containing spaces.
 * Optionally cross-references `runningNames` (from `wsl.exe --list --running --quiet`) so
 * non-English Windows state words are classified accurately as `running` vs `stopped`.
 */
export function parseWslVerboseOutput(
  text: string,
  runningNames?: ReadonlySet<string>,
): WslDistro[] {
  const lines = text
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim().length > 0)
  if (lines.length === 0) return []

  const distros: WslDistro[] = []
  const seen = new Set<string>()
  // Skip header lines: only lines ending with `<state> <version 1|2>` are distribution rows.
  for (const line of lines) {
    const match =
      /^\s*(\*?)\s+(.+?)\s{2,}(.+?)\s+([12])\s*$/.exec(line) ??
      /^\s*(\*?)\s*(\S+)\s+(\S+)\s+([12])\s*$/.exec(line)
    if (!match) continue
    const isDefault = match[1] === '*'
    const rawName = match[2]!.trim()
    const rawState = match[3]!.trim()
    const version = Number(match[4]) as 1 | 2
    const name = parseWslDistroName(rawName)
    if (!name || isInternalWslDistro(name)) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    distros.push({
      name,
      state: classifyWslState(rawState, runningNames, name),
      version,
      isDefault,
    })
  }
  return distros
}

export interface WslExecResult {
  code: number | null
  stdout: Buffer
  stderr: Buffer
  missing?: boolean
}

export type WslExecFn = (args: string[], timeoutMs: number) => Promise<WslExecResult>

function defaultExec(program: string): WslExecFn {
  return (args, timeoutMs) =>
    new Promise((resolve) => {
      execFile(
        program,
        args,
        {
          encoding: 'buffer',
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          env: { ...process.env, WSL_UTF8: '1' },
        },
        (error, stdout, stderr) => {
          const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '')
          const err = Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? '')
          if (!error) {
            resolve({ code: 0, stdout: out, stderr: err })
            return
          }
          const errno = error as NodeJS.ErrnoException & { code?: number | string }
          if (errno.code === 'ENOENT') {
            resolve({ code: null, stdout: out, stderr: err, missing: true })
            return
          }
          resolve({
            code: typeof errno.code === 'number' ? errno.code : 1,
            stdout: out,
            stderr: err,
          })
        },
      )
    })
}

const NO_DISTRO_PATTERNS = [
  /has no installed distributions/i,
  /没有已安装的分发/,
  /沒有已安裝的發佈版本/,
  /インストールされているディストリビューションはありません/,
  /설치된 배포판이 없습니다/,
]

const WSL_NOT_INSTALLED_PATTERNS = [
  /not recognized as an internal or external command/i,
  /wsl is not installed/i,
  /windows subsystem for linux has no/i,
  /0x8007019e/i, // WSL optional component not enabled
  /0x80040326/i, // WSL service not installed
]

export interface ListWslDistrosOptions {
  platform?: NodeJS.Platform
  known?: readonly KnownHost[]
  exec?: WslExecFn
  program?: string
}

/**
 * Discovers local WSL distributions on Windows and annotates any that are already managed as
 * Kettu WSL hosts.
 */
export async function listWslDistros(options: ListWslDistrosOptions = {}): Promise<WslDistros> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { state: 'failed', reason: 'unsupported_platform' }
  }

  const exec = options.exec ?? defaultExec(options.program ?? resolveWslExecutable())
  const verbose = await exec(['--list', '--verbose'], WSL_LIST_TIMEOUT_MS)
  if (verbose.missing) {
    return { state: 'failed', reason: 'wsl_missing' }
  }

  const stdoutText = decodeWslOutput(verbose.stdout)
  const stderrText = decodeWslOutput(verbose.stderr)
  const combined = `${stdoutText}\n${stderrText}`.trim()

  if (verbose.code !== 0) {
    if (NO_DISTRO_PATTERNS.some((re) => re.test(combined))) {
      return { state: 'ok', distros: [] }
    }
    if (WSL_NOT_INSTALLED_PATTERNS.some((re) => re.test(combined))) {
      return { state: 'failed', reason: 'wsl_missing', detail: combined.slice(0, 512) }
    }
    return {
      state: 'failed',
      reason: 'failed',
      ...(combined ? { detail: combined.slice(0, 512) } : {}),
    }
  }

  if (NO_DISTRO_PATTERNS.some((re) => re.test(stdoutText))) {
    return { state: 'ok', distros: [] }
  }

  let distros = parseWslVerboseOutput(stdoutText)
  if (distros.some((d) => d.state === 'other')) {
    const running = await exec(['--list', '--running', '--quiet'], WSL_LIST_TIMEOUT_MS)
    if (running.code === 0) {
      const runningNames = new Set(
        parseWslQuietList(decodeWslOutput(running.stdout)).map((n) => n.toLowerCase()),
      )
      distros = parseWslVerboseOutput(stdoutText, runningNames)
    }
  }

  const knownWsl = (options.known ?? []).filter(
    (host): host is KnownHost & { wsl: NonNullable<KnownHost['wsl']> } =>
      !host.removed && host.wsl !== undefined,
  )

  const annotated: WslDistro[] = distros
    .map((distro) => {
      const existing = knownWsl.find((host) => sameWslDistro(host.wsl, { distro: distro.name }))
      return existing ? { ...distro, hostId: existing.id } : distro
    })
    .sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
      if (a.version !== b.version) return b.version - a.version
      if ((a.state === 'running') !== (b.state === 'running')) {
        return a.state === 'running' ? -1 : 1
      }
      return a.name.localeCompare(b.name)
    })

  return { state: 'ok', distros: annotated }
}
