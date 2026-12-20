// Diagnostics and PATH helper for crow-cli's default `crow-mcp` MCP server.
//
// crow-cli's default `~/.agents/crow/config.yaml` declares `mcpServers.crow-mcp` as
// `command: crow-cli, args: [mcp]`. When crow-cli is installed outside PATH (for example via
// Kettu's archive installer or a custom binary path), spawning bare `crow-cli` fails with
// `[Errno 2] ... 'crow-cli'`. On macOS, crow-cli's release build also crashes on `crow-cli mcp`
// with `ModuleNotFoundError: No module named 'crow_cli.mcp.execute'`, causing ACP `session/new`
// to fail with an opaque `Client failed to connect` or `Connection closed` error.

import path from 'node:path'
import { harnessOf, type AgentId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import { AgentRequestError } from '../connection'
import { stripAnsi } from '../exit-reason'
import { deleteEnv, pathEntries, type Env } from '../find-command'
import { t } from '../i18n'
import { ChildOutputDecoder } from '../stderr-decode'

export type CrowMcpFailureKind = 'missing-module' | 'binary-not-on-path' | 'mcp-connect-failed'

export interface AcpStderrTracker {
  /** Monotonic character offset at the current end of captured stderr. */
  mark(): number
  /** Captured stderr written after `offset`. */
  since(offset: number): string
  /**
   * Waits briefly for newly arriving stderr after `offset` when `match(text)` is not yet true,
   * resolving as soon as `match` returns true, the stream ends, or `timeoutMs` elapses.
   */
  waitUntil(offset: number, match: (text: string) => boolean, timeoutMs: number): Promise<string>
  /** Detaches listeners from the underlying stderr stream. */
  dispose(): void
}

export interface CrowMcpDiagnosticInput {
  errorMessage: string
  errorData?: unknown
  connectionClosed?: boolean
  authRequired?: boolean
  stderr?: string
}

export interface CrowMcpResolveOptions {
  agentId?: AgentId
  agentName?: string
  platform?: Platform
  stderr?: AcpStderrTracker
  stderrMark?: number
  settleMs?: number
}

const MAX_STDERR_CHARS = 32 * 1024
const MAX_DATA_DEPTH = 4
const MAX_DATA_TEXT_CHARS = 4_096

/**
 * Brief wait for an in-flight stderr chunk when `crow-cli` rejects `session/new` over stdout
 * slightly before libuv delivers the child MCP process's stderr traceback.
 */
export const DEFAULT_CROW_MCP_STDERR_SETTLE_MS = 50

const CROW_MCP_MISSING_MODULE_RE =
  /\bNo module named\s+['"`]crow_cli\.mcp(?:\.[A-Za-z0-9_]+)*['"`]/i

const CROW_CLI_NOT_FOUND_RE =
  /(?:(?:\[(?:Errno|WinError)\s*2\]|FileNotFoundError|ENOENT)[^\r\n]*['"`]crow-cli(?:\.exe)?['"`]|\bspawn\s+crow-cli(?:\.exe)?\s+ENOENT\b)/i

const CROW_MCP_NAME_RE = /\bcrow-mcp\b/i

const MCP_FAILURE_SIGNAL_RE =
  /\b(?:client failed to connect|connection closed|failed to (?:connect|start|initialize|launch|load)|error|exception|traceback|errno\s*2|enoent|not found|exited|closed|terminated|crashed|refused|unable)\b/i

const CROW_MCP_CANDIDATE_ERROR_RE =
  /(?:client failed to connect|connection closed|failed to (?:connect|initialize|start|create|open)(?:\s+(?:session|mcp|server|client))?|taskgroup|\bmcp\b|crow[-_]mcp|crow[-_]cli|errno\s*2|enoent|file\s*not\s*found|module\s*not\s*found|^(?:internal error|server error|unknown error|request failed|error)\.?$)/i

function pathKey(entry: string, platform: Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix
  const normalized = p.normalize(entry)
  const root = p.parse(normalized).root
  const trimmed =
    normalized.length > root.length
      ? normalized.replace(platform === 'win32' ? /[\\/]+$/ : /\/+$/, '')
      : normalized
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/**
 * Ensures the directory containing an absolute `command` binary is on `PATH` without reordering
 * `PATH` when that directory is already present and without ever adding a relative directory.
 */
export function ensureBinaryDirOnPath(env: Env, command: string, platform: Platform): Env {
  const p = platform === 'win32' ? path.win32 : path.posix
  if (!p.isAbsolute(command)) return env
  const dir = p.dirname(command)
  if (!dir) return env
  const existing = pathEntries(env, platform)
  const targetKey = pathKey(dir, platform)
  if (existing.some((entry) => pathKey(entry, platform) === targetKey)) return env
  const sep = platform === 'win32' ? ';' : ':'
  const nextPath = existing.length > 0 ? [dir, ...existing].join(sep) : dir
  const pathVarName =
    platform === 'win32'
      ? (Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'Path')
      : 'PATH'
  const out: Env = { ...env }
  deleteEnv(out, 'PATH', platform)
  out[pathVarName] = nextPath
  return out
}

/**
 * Attaches a non-intrusive bounded stderr tracker to a spawned child's stderr stream.
 * Keeps the stream in raw Buffer mode so other listeners (such as `spawnAgent`) are unaffected.
 */
export function createAcpStderrTracker(
  stream: NodeJS.ReadableStream | null | undefined,
  options: { platform?: Platform; env?: Env } = {},
): AcpStderrTracker | undefined {
  if (!stream || typeof stream.on !== 'function') return undefined
  const platform = options.platform ?? (process.platform as Platform)
  const decoder = new ChildOutputDecoder({ platform, ...(options.env ? { env: options.env } : {}) })
  let buffer = ''
  let baseOffset = 0
  let closed = false
  let disposed = false
  const waiters = new Set<() => void>()

  const notify = (): void => {
    for (const wake of [...waiters]) wake()
  }

  const append = (text: string): void => {
    if (!text) return
    buffer += text
    if (buffer.length > MAX_STDERR_CHARS) {
      const drop = buffer.length - MAX_STDERR_CHARS
      buffer = buffer.slice(drop)
      baseOffset += drop
    }
    notify()
  }

  const onData = (chunk: Buffer | string): void => {
    append(decoder.push(chunk))
  }

  const detach = (): void => {
    if (disposed) return
    disposed = true
    stream.removeListener?.('data', onData)
    stream.removeListener?.('end', onEnd)
    stream.removeListener?.('close', onEnd)
  }

  const onEnd = (): void => {
    if (closed) return
    closed = true
    append(decoder.flush())
    detach()
    notify()
  }

  stream.on('data', onData)
  stream.once('end', onEnd)
  stream.once('close', onEnd)

  const since = (offset: number): string => {
    const start = Math.max(0, offset - baseOffset)
    return buffer.slice(start)
  }

  return {
    mark: () => baseOffset + buffer.length,
    since,
    waitUntil: (offset, match, timeoutMs) => {
      const immediate = since(offset)
      if (match(immediate) || closed || timeoutMs <= 0) return Promise.resolve(immediate)
      return new Promise<string>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer)
          waiters.delete(check)
          resolve(since(offset))
        }
        const check = (): void => {
          if (closed || match(since(offset))) finish()
        }
        const timer = setTimeout(finish, timeoutMs)
        timer.unref?.()
        waiters.add(check)
      })
    },
    dispose: () => {
      if (!closed) {
        closed = true
        detach()
        notify()
      } else {
        detach()
      }
    },
  }
}

function collectErrorStrings(
  value: unknown,
  out: string[],
  acc: { chars: number },
  depth: number,
  seen: Set<unknown>,
): void {
  if (
    value === null ||
    value === undefined ||
    depth > MAX_DATA_DEPTH ||
    acc.chars >= MAX_DATA_TEXT_CHARS
  ) {
    return
  }
  if (typeof value === 'string') {
    const remaining = MAX_DATA_TEXT_CHARS - acc.chars
    if (remaining <= 0 || value === '') return
    const piece = value.length > remaining ? value.slice(0, remaining) : value
    out.push(piece)
    acc.chars += piece.length
    return
  }
  if (typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      if (acc.chars >= MAX_DATA_TEXT_CHARS) break
      collectErrorStrings(item, out, acc, depth + 1, seen)
    }
    return
  }
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (acc.chars >= MAX_DATA_TEXT_CHARS) break
    collectErrorStrings(entry, out, acc, depth + 1, seen)
  }
}

function combinedRpcText(errorMessage: string, errorData: unknown): string {
  const parts: string[] = []
  if (errorMessage) parts.push(errorMessage)
  if (errorData !== undefined) {
    collectErrorStrings(errorData, parts, { chars: 0 }, 0, new Set())
  }
  return stripAnsi(parts.join('\n'))
}

function isCrowMcpCandidateError(input: CrowMcpDiagnosticInput, rpcText: string): boolean {
  if (input.authRequired) return false
  if (input.connectionClosed) return true
  const trimmed = rpcText.trim()
  if (trimmed === '') return true
  return CROW_MCP_CANDIDATE_ERROR_RE.test(trimmed)
}

function hasExplicitCrowMcpFailureLine(text: string): boolean {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (CROW_MCP_NAME_RE.test(line) && MCP_FAILURE_SIGNAL_RE.test(line)) return true
  }
  return false
}

/**
 * Classifies a `crow-cli` session failure as a known default `crow-mcp` startup failure when the
 * RPC payload or recent process stderr carries an explicit `crow-mcp` / `crow_cli.mcp.*` /
 * missing-`crow-cli` signature. Returns null for unrelated connection closes or other failures.
 */
export function detectCrowMcpFailure(input: CrowMcpDiagnosticInput): CrowMcpFailureKind | null {
  if (input.authRequired) return null
  const rpcText = combinedRpcText(input.errorMessage, input.errorData)

  if (CROW_MCP_MISSING_MODULE_RE.test(rpcText)) return 'missing-module'
  if (CROW_CLI_NOT_FOUND_RE.test(rpcText)) return 'binary-not-on-path'
  if (
    CROW_MCP_NAME_RE.test(rpcText) &&
    (input.connectionClosed === true || MCP_FAILURE_SIGNAL_RE.test(rpcText))
  ) {
    return 'mcp-connect-failed'
  }

  if (!input.stderr || !isCrowMcpCandidateError(input, rpcText)) return null
  const cleanStderr = stripAnsi(input.stderr)
  if (CROW_MCP_MISSING_MODULE_RE.test(cleanStderr)) return 'missing-module'
  if (CROW_CLI_NOT_FOUND_RE.test(cleanStderr)) return 'binary-not-on-path'
  if (hasExplicitCrowMcpFailureLine(cleanStderr)) return 'mcp-connect-failed'

  return null
}

/** Localized, actionable error explaining a failing default `crow-mcp` server in `crow-cli`. */
export function formatCrowMcpFailure(
  kind: CrowMcpFailureKind,
  options: { agentName?: string; platform?: Platform } = {},
): string {
  const agent = options.agentName ?? 'crow-cli'
  const platform = options.platform ?? (process.platform as Platform)
  switch (kind) {
    case 'missing-module':
      return t('agent.crowMcpMissingModule', { agent })
    case 'binary-not-on-path':
      return t('agent.crowMcpBinaryNotOnPath', { agent })
    case 'mcp-connect-failed':
      return t(
        platform === 'darwin' ? 'agent.crowMcpConnectFailedMacos' : 'agent.crowMcpConnectFailed',
        { agent },
      )
  }
}

/**
 * Translates an opaque `crow-cli` session-open failure (`Client failed to connect`, `Connection
 * closed`, `Internal error`, or process close) into an actionable localized error when the RPC
 * payload or this attempt's stderr identifies the failing default `crow-mcp` server.
 */
export async function resolveCrowMcpSessionError(
  error: AgentRequestError,
  options: CrowMcpResolveOptions,
): Promise<AgentRequestError> {
  if (!options.agentId || harnessOf(options.agentId) !== 'crow-cli') return error
  if (error.kind === 'auth_required') return error

  const mark = options.stderrMark ?? 0
  const baseInput: Omit<CrowMcpDiagnosticInput, 'stderr'> = {
    errorMessage: error.message,
    errorData: error.data,
    connectionClosed: error.kind === 'closed',
    authRequired: false,
  }

  let kind = detectCrowMcpFailure({
    ...baseInput,
    stderr: options.stderr?.since(mark),
  })

  if (kind === null && options.stderr) {
    const rpcText = combinedRpcText(error.message, error.data)
    if (isCrowMcpCandidateError(baseInput, rpcText)) {
      const settledStderr = await options.stderr.waitUntil(
        mark,
        (text) => detectCrowMcpFailure({ ...baseInput, stderr: text }) !== null,
        options.settleMs ?? DEFAULT_CROW_MCP_STDERR_SETTLE_MS,
      )
      kind = detectCrowMcpFailure({ ...baseInput, stderr: settledStderr })
    }
  }

  if (kind === null) return error
  return new AgentRequestError(
    'agent_error',
    formatCrowMcpFailure(kind, {
      ...(options.agentName ? { agentName: options.agentName } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    }),
    error.code,
    error.data,
  )
}
