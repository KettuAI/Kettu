// Windows launch helpers for Pi: safely unwraps transparent `.cmd`/`.bat` shims (such as npm or
// pnpm's `pi.cmd`) into direct `node.exe <cli.js>` or `.exe` launches without `cmd.exe`, and
// enforces Windows command-line length budgets before spawning.

import { open, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { findCommand, isExecutableFile, needsShell, type Env } from '../find-command'
import { batchCommandLine } from '../windows-batch'

/** Safe ceiling for `cmd.exe` command lines (leaves headroom below 8,191 for `/d /s /c` and `%*`). */
export const WINDOWS_CMD_SAFE_LIMIT = 7_500
/** Safe ceiling for direct Win32 `CreateProcessW` command lines (hard limit 32,767 chars). */
export const WINDOWS_CREATE_PROCESS_SAFE_LIMIT = 32_000

const SHIM_READ_LIMIT = 64 * 1024
const MAX_SHIM_DEPTH = 3
const NODE_RUNNER_BASENAME = /^node(?:\.exe)?$/i

export interface WindowsShimDeps {
  readText(file: string, limit: number): Promise<string>
  isFile(file: string): Promise<boolean>
  isExecutable?(file: string): Promise<boolean>
}

export interface ParsedWindowsShim {
  kind: 'executable' | 'node-script' | 'shim'
  target: string
}

export interface ResolvedPiCommand {
  command: string
  args: string[]
  shell: boolean
}

async function readHead(file: string, limit: number): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const buf = Buffer.alloc(limit)
    const { bytesRead } = await handle.read(buf, 0, limit, 0)
    return buf.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
}

const DEFAULT_SHIM_DEPS: WindowsShimDeps = {
  readText: readHead,
  isFile: async (file) => (await stat(file).catch(() => null))?.isFile() ?? false,
  isExecutable: (file) => isExecutableFile(file, 'win32'),
}

/** Rejects shims that set custom environment variables (e.g. `NODE_PATH` or `PI_CODING_AGENT_DIR`). */
function hasCustomSet(lines: readonly string[]): boolean {
  for (const raw of lines) {
    const line = raw.trim()
    const match = /^@?set\s+"?([A-Za-z_][A-Za-z0-9_]*)\s*=/i.exec(line)
    if (!match) continue
    const name = match[1]!.toUpperCase()
    if (name !== 'DP0' && name !== '_PROG' && name !== 'PATHEXT') return true
  }
  return false
}

/** Extracts the command segment after the last unquoted `&` or `||` on a batch line. */
function lastCommandSegment(line: string): string {
  let inQuotes = false
  let splitAt = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (inQuotes) continue
    if (ch === '&') {
      splitAt = i + 1
    } else if (ch === '|' && line[i + 1] === '|') {
      splitAt = i + 2
      i++
    }
  }
  return line.slice(splitAt).trim()
}

function splitBatchTokens(segment: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i]!)) i++
    if (i >= segment.length) break
    let token = ''
    let inQuotes = false
    while (i < segment.length) {
      const ch = segment[i]!
      if (ch === '"') {
        inQuotes = !inQuotes
        i++
        continue
      }
      if (!inQuotes && /\s/.test(ch)) break
      token += ch
      i++
    }
    if (token !== '') tokens.push(token)
  }
  return tokens
}

function expandDp0(token: string, dp0: string): string {
  return token.replace(/%~dp0|%dp0%/gi, dp0)
}

function resolveBatchPath(token: string, shimDir: string, dp0: string): string | null {
  const expanded = expandDp0(token, dp0)
  if (expanded === '' || expanded.includes('%')) return null
  return path.win32.isAbsolute(expanded)
    ? path.win32.normalize(expanded)
    : path.win32.resolve(shimDir, expanded)
}

function isNodeRunnerToken(token: string, dp0: string): boolean {
  if (/^%_prog%$/i.test(token)) return true
  const expanded = expandDp0(token, dp0)
  if (expanded === '' || expanded.includes('%')) return false
  return NODE_RUNNER_BASENAME.test(path.win32.basename(expanded))
}

function parseForwardingLine(
  rawLine: string,
  shimDir: string,
  dp0: string,
): ParsedWindowsShim | null {
  const segment = lastCommandSegment(rawLine)
    .replace(/^@+/, '')
    .replace(/^call\s+/i, '')
    .trim()
  const tokens = splitBatchTokens(segment)
  if (tokens.length < 2 || tokens.at(-1) !== '%*') return null
  const beforeStar = tokens.slice(0, -1)

  if (beforeStar.length === 1) {
    const target = resolveBatchPath(beforeStar[0]!, shimDir, dp0)
    if (!target) return null
    if (/\.(?:exe|com)$/i.test(target)) return { kind: 'executable', target }
    if (/\.(?:cmd|bat)$/i.test(target)) return { kind: 'shim', target }
    return null
  }

  if (beforeStar.length === 2) {
    const [runnerToken, targetToken] = beforeStar
    if (!isNodeRunnerToken(runnerToken!, dp0)) return null
    const target = resolveBatchPath(targetToken!, shimDir, dp0)
    if (!target || !/\.(?:cjs|mjs|js)$/i.test(target)) return null
    return { kind: 'node-script', target }
  }

  return null
}

/**
 * Parses a transparent Windows `.cmd`/`.bat` shim (such as npm, pnpm, Yarn, or Scoop shims) that
 * forwards `%*` directly to a Node JS entry script, `.exe`/`.com`, or nested `.cmd` without
 * setting custom environment variables or injecting extra flags. Returns null for custom wrappers.
 */
export function parseTransparentWindowsShim(
  text: string,
  shimPath: string,
): ParsedWindowsShim | null {
  const lines = text.split(/\r?\n/)
  if (hasCustomSet(lines)) return null
  const shimDir = path.win32.dirname(shimPath)
  const dp0 = shimDir.endsWith('\\') ? shimDir : `${shimDir}\\`

  let resolved: ParsedWindowsShim | null = null
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || /^@?rem\b/i.test(line) || line.startsWith('::')) continue
    if (!line.includes('%*')) continue
    const parsed = parseForwardingLine(line, shimDir, dp0)
    if (!parsed) return null
    if (resolved) {
      if (
        resolved.kind !== parsed.kind ||
        resolved.target.toLowerCase() !== parsed.target.toLowerCase()
      ) {
        return null
      }
    } else {
      resolved = parsed
    }
  }
  return resolved
}

/**
 * On Windows, unwraps a transparent `.cmd`/`.bat` Pi shim to direct `node.exe <cli.js>` or
 * `<target.exe>` execution so spawning bypasses `cmd.exe` and its 8,191-character limit.
 * Custom wrappers or unresolvable shims fall back untouched to launching through `cmd.exe`.
 */
export async function resolvePiWindowsCommand(
  command: string,
  args: readonly string[],
  env: Env,
  platform: Platform,
  deps: WindowsShimDeps = DEFAULT_SHIM_DEPS,
): Promise<ResolvedPiCommand> {
  if (platform !== 'win32' || !needsShell(command, platform)) {
    return { command, args: [...args], shell: false }
  }

  let current = command
  const visited = new Set<string>()
  const shimDirs: string[] = []

  for (let depth = 0; depth < MAX_SHIM_DEPTH; depth++) {
    const key = current.toLowerCase()
    if (visited.has(key)) break
    visited.add(key)
    shimDirs.push(path.win32.dirname(current))

    const text = await deps.readText(current, SHIM_READ_LIMIT).catch(() => null)
    if (text === null) break
    const parsed = parseTransparentWindowsShim(text, current)
    if (!parsed) break
    if (!(await deps.isFile(parsed.target))) break

    if (parsed.kind === 'shim') {
      current = parsed.target
      continue
    }
    if (parsed.kind === 'executable') {
      return { command: parsed.target, args: [...args], shell: false }
    }

    // `node-script`: prefer `node.exe` beside the leaf shim (matching npm/pnpm shims), else PATH.
    let nodeRunner: string | null = null
    for (const dir of [...shimDirs].reverse()) {
      const beside = path.win32.join(dir, 'node.exe')
      if (await deps.isFile(beside)) {
        nodeRunner = beside
        break
      }
    }
    if (!nodeRunner) {
      const found = await findCommand('node', {
        platform: 'win32',
        env,
        isExecutable: deps.isExecutable ?? deps.isFile,
      })
      if (found && !needsShell(found, 'win32')) {
        nodeRunner = found
      }
    }
    if (nodeRunner) {
      return { command: nodeRunner, args: [parsed.target, ...args], shell: false }
    }
    break
  }

  return { command, args: [...args], shell: true }
}

/** Quotes one argument the way Node/libuv builds a Win32 `CreateProcessW` command line. */
function quoteWin32Arg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

/** Estimates the Windows command-line character length for either `cmd.exe` or direct `CreateProcessW`. */
export function estimateWindowsCommandLineLength(
  command: string,
  args: readonly string[],
  shell: boolean,
): number {
  if (shell) return batchCommandLine(command, args).length
  return [command, ...args].map(quoteWin32Arg).join(' ').length
}

export type WindowsCommandBudgetResult =
  | { ok: true; length: number; limit: number; shell: boolean }
  | { ok: false; length: number; limit: number; shell: boolean }

/** Checks whether `(command, args)` fits within the Windows `cmd.exe` or `CreateProcessW` budget. */
export function checkWindowsCommandLineBudget(
  command: string,
  args: readonly string[],
  platform: Platform,
): WindowsCommandBudgetResult {
  if (platform !== 'win32') {
    return { ok: true, length: 0, limit: Number.POSITIVE_INFINITY, shell: false }
  }
  const shell = needsShell(command, platform)
  const limit = shell ? WINDOWS_CMD_SAFE_LIMIT : WINDOWS_CREATE_PROCESS_SAFE_LIMIT
  const length = estimateWindowsCommandLineLength(command, args, shell)
  return length <= limit ? { ok: true, length, limit, shell } : { ok: false, length, limit, shell }
}
