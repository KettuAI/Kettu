// A small ACP router for an adapter that keeps one live session per process: it speaks ACP on its
// stdio, runs one adapter process per session, and starts an on-demand control process for
// control requests that retires after an idle period so no extra adapter process sits idle.
//
// Run as `<node> <router> <node> <adapter entry>`: the words after the router are the command line
// of every child. With `--folder-per-session` first, each session's child starts in the folder the
// session names, for a program that works in the folder it started in whatever the session says.
// With `--session-flag=<flag>`, a session the host asks for starts with `<flag>` added, once the
// program's `--help` lists it, as agy's own full access does. A load or resume that names a parent
// session goes to the parent's process, where the program runs its sub-agents. It imports Node's
// built-ins only, so its bundle is one file.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

type JsonRpcId = string | number
interface RpcError {
  code: number
  message: string
  data?: unknown
}
interface RpcMessage {
  jsonrpc?: string
  id?: JsonRpcId
  method?: string
  params?: unknown
  result?: unknown
  error?: RpcError
}

/** A failure the host words in the user's language by the `data.reason` it carries. */
class RouterError extends Error {
  readonly data: { reason: string; folder?: string }

  constructor(message: string, data: { reason: string; folder?: string }) {
    super(message)
    this.data = data
  }
}

function failureOf(error: unknown): RpcError {
  return {
    code: INTERNAL_ERROR,
    message: (error as Error).message,
    ...(error instanceof RouterError ? { data: error.data } : {}),
  }
}

interface Deferred {
  resolve(message: RpcMessage): void
  reject(error: Error): void
}

/** A child adapter process, its stdio lines and the requests waiting for its answers. */
class Child {
  /** Set before the router ends it, so its exit is not a crash. */
  ending = false
  exited = false
  /** Whether the router took its exit into account, so a later event is ignored. */
  gone = false
  /** Resolves once the child's stderr pipe has finished draining to `process.stderr`. */
  stderrDone: Promise<void> = Promise.resolve()
  /** Child-initiated requests forwarded to the host that are still awaiting a response. */
  pendingHostRequests = 0
  /** Fallback SIGKILL timer armed while waiting for an ending child to exit. */
  killTimer: ReturnType<typeof setTimeout> | null = null
  readonly outgoing = new Map<JsonRpcId, Deferred>()
  readonly proc: ChildProcess
  /** Record child start timestamp so the host can bound per-session process trees. */
  readonly startedAt: number
  /** Non-null when this child serves a scoped control slot (e.g. per-store `session/list`). */
  readonly scopedControlKey: string | null
  /** Set when child stderr indicates an empty/poisoned startup model table (e.g. agy offline start). */
  poisonedModelTable = false

  constructor(proc: ChildProcess, startedAt = Date.now(), scopedControlKey: string | null = null) {
    this.proc = proc
    this.startedAt = startedAt
    this.scopedControlKey = scopedControlKey
  }
}

interface ControlSlot {
  readonly key: string
  readonly extra: readonly string[]
  child: Child | null
  starting: Promise<Child> | null
  active: number
  idleTimer: ReturnType<typeof setTimeout> | null
}

/** JSON-RPC error codes the router reports. */
const INVALID_REQUEST = -32600
const INVALID_PARAMS = -32602
const INTERNAL_ERROR = -32603
const SESSION_NOT_FOUND = -32002

/** How long a released session's child may take to exit before the router kills it. */
const CLOSE_KILL_MS = 5_000
/** How long an import's or a delete's child may take to exit before the router kills it. */
const REPLACE_KILL_MS = 2_000
/** How long the router waits for its children once its own input ends. */
const STOP_MS = 1_500
/** How long the idle control child stays alive after its last control request finishes. */
const CONTROL_IDLE_MS = 10_000
/** How long the program's `--help` may take, and how much of it is read. */
const HELP_MS = 10_000
const HELP_CHARS = 256 * 1024
/** Delay before the first background `--help` retry after a transient `initialize` probe failure. */
const HELP_RETRY_MS = 2_000
/** Maximum background `--help` retry attempts (on-demand flag/arg requests still retry anytime). */
const HELP_MAX_RETRIES = 4
/** Grace period after SIGTERM before force-killing a hung `--help` process. */
const HELP_KILL_GRACE_MS = 1_000

// cmd.exe quoting for a `.cmd` or `.bat` child, which Node.js refuses to spawn without a shell.
const CMD_UNSAFE = /[\s&|<>()^"%!,;=]/

function quoteCmd(arg: string): string {
  return arg !== '' && !CMD_UNSAFE.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`
}

/** The flag that starts each session's child in the session's folder. */
const FOLDER_PER_SESSION = '--folder-per-session'
/** The router's flag naming the flag a session's child may start with. */
const SESSION_FLAG = '--session-flag='
/** The router's flag naming a value flag (`--flag <value>`) a session's child may start with. */
const SESSION_ARG = '--session-arg='
/** Optional router flag setting the idle timeout (in ms) before retiring the control child. */
const CONTROL_IDLE_FLAG = '--control-idle-ms='
/** Optional router flag setting the timeout (in ms) for probing `--help`. */
const HELP_TIMEOUT_FLAG = '--help-timeout-ms='
/** Optional router flag setting the base retry delay (in ms) after a transient `--help` timeout. */
const HELP_RETRY_FLAG = '--help-retry-ms='
// Where `initialize`'s answer names the session flag the program lists, and where `session/new`,
// `session/load` and `session/resume` ask for it, as `SESSION_FLAG_META` in the host's connection.
const SESSION_FLAG_META = 'sh.kettu/session-flag'
// Set in `initialize`'s answer when `--help` failed transiently so the host does not permanently
// lock flag-gated capabilities off while background and on-demand retries remain possible.
const SESSION_FLAG_PENDING_META = 'sh.kettu/session-flag-pending'
// Where `initialize`'s answer lists supported value flags, and where `session/new`, `session/load`,
// `session/resume`, `session/fork`, or control requests like `session/list` pass per-request flag
// values (e.g. `{ '--app-data-dir': 'antigravity' }`).
const SESSION_ARGS_META = 'sh.kettu/session-args'
// Set in `initialize`'s answer when `--help` failed transiently for configured value flags.
const SESSION_ARGS_PENDING_META = 'sh.kettu/session-args-pending'
// Router-to-host JSON-RPC notification emitted once a deferred `--help` probe finishes cleanly.
const ROUTER_CAPABILITIES_NOTIFICATION = '_kettu/router_capabilities'
// Where `session/load` and `session/resume` name the session whose process runs the one they open,
// as `PARENT_SESSION_META` in the host's agy sub-agents.
const PARENT_SESSION_META = 'sh.kettu/parent-session'
// 供 `session/close` 要求路由器等待子进程彻底退出后再返回结果，确保随后外部清理不会命中活跃会话锁。
const WAIT_EXIT_META = 'sh.kettu/wait-exit'
// 在 `session/new`、`session/load`、`session/resume`、`session/fork` 响应的 `_meta` 中回传当前会话所属子进程的 `{ pid, startedAt }`。
const SESSION_PROCESS_META = 'sh.kettu/session-process'
// 供 `session/new` 要求复用已存在的活跃会话子进程来创建临时 guest 会话（绝不拉起新进程）。
const REUSE_CHILD_META = 'sh.kettu/reuse-child'
// Safe single-segment value for per-session value flags (no path traversal or shell metacharacters).
const SAFE_SESSION_ARG_VALUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const BROKEN_PIPE_CODES = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ECONNRESET',
])

/** 判断流错误是否属于对端管道已关闭/销毁导致的断管异常。 */
function isBrokenPipeError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && BROKEN_PIPE_CODES.has(code)
}

interface LineReader {
  close(): void
}

/**
 * Splits a UTF-8 readable stream strictly on `\n` (stripping a preceding `\r`),
 * preserving Unicode line/paragraph separators (`U+2028` / `U+2029`) intact for NDJSON.
 */
function readLines(
  stream: Readable,
  onLine: (line: string) => void,
  onClose?: () => void,
): LineReader {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let closed = false

  const emitLine = (raw: string): void => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    onLine(line)
  }

  const drain = (text: string): void => {
    if (text === '' || closed) return
    buffer += text
    let start = 0
    for (;;) {
      if (closed) return
      const nl = buffer.indexOf('\n', start)
      if (nl === -1) break
      emitLine(buffer.slice(start, nl))
      start = nl + 1
    }
    if (start > 0) buffer = buffer.slice(start)
  }

  const cleanup = (): void => {
    stream.off('data', onData)
    stream.off('end', onEnd)
    stream.off('close', onStreamClose)
  }

  const finish = (): void => {
    if (closed) return
    closed = true
    const tail = decoder.end()
    if (tail) {
      buffer += tail
      let start = 0
      for (;;) {
        const nl = buffer.indexOf('\n', start)
        if (nl === -1) break
        emitLine(buffer.slice(start, nl))
        start = nl + 1
      }
      if (start > 0) buffer = buffer.slice(start)
    }
    if (buffer.length > 0) {
      const remaining = buffer
      buffer = ''
      emitLine(remaining)
    }
    cleanup()
    onClose?.()
  }

  const onData = (chunk: Buffer | string): void => {
    if (closed) return
    drain(typeof chunk === 'string' ? chunk : decoder.write(chunk))
  }

  const onEnd = (): void => {
    finish()
  }

  const onStreamClose = (): void => {
    finish()
  }

  stream.on('data', onData)
  stream.on('end', onEnd)
  stream.on('close', onStreamClose)

  return {
    close(): void {
      if (closed) return
      closed = true
      cleanup()
      stream.pause()
    },
  }
}

/** Escapes U+2028/U+2029 when writing NDJSON so downstream adapters using readline stay intact. */
function serializeJsonLine(message: RpcMessage): string {
  return `${JSON.stringify(message)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}\n`
}

/** 安全向标准错误输出写入诊断信息，避免宿主 stderr 管道已断开时二次抛出 EPIPE。 */
function writeProcessStderr(text: string): void {
  if (process.stderr.destroyed || process.stderr.writableEnded || !process.stderr.writable) return
  try {
    process.stderr.write(text, () => {})
  } catch {
    // 宿主 stderr 管道已关闭时忽略写入失败。
  }
}

/** Takes the ask for the session flag out of a request: the request to pass on, and the ask. */
function takeFlag(params: unknown): { params: unknown; flagged: boolean } {
  if (typeof params !== 'object' || params === null) return { params, flagged: false }
  const meta = (params as { _meta?: unknown })._meta
  if (typeof meta !== 'object' || meta === null || !(SESSION_FLAG_META in meta)) {
    return { params, flagged: false }
  }
  const { [SESSION_FLAG_META]: asked, ...rest } = meta as Record<string, unknown>
  const forward: Record<string, unknown> = { ...(params as Record<string, unknown>) }
  if (Object.keys(rest).length > 0) forward._meta = rest
  else delete forward._meta
  return { params: forward, flagged: asked === true }
}

/** Takes per-session value flags out of a request so internal metadata never reaches the adapter. */
function takeSessionArgs(params: unknown): {
  params: unknown
  args: Record<string, unknown> | null
  invalid: boolean
} {
  if (typeof params !== 'object' || params === null) return { params, args: null, invalid: false }
  const meta = (params as { _meta?: unknown })._meta
  if (typeof meta !== 'object' || meta === null || !(SESSION_ARGS_META in meta)) {
    return { params, args: null, invalid: false }
  }
  const { [SESSION_ARGS_META]: asked, ...rest } = meta as Record<string, unknown>
  const forward: Record<string, unknown> = { ...(params as Record<string, unknown>) }
  if (Object.keys(rest).length > 0) forward._meta = rest
  else delete forward._meta
  if (typeof asked !== 'object' || asked === null || Array.isArray(asked)) {
    return { params: forward, args: null, invalid: true }
  }
  return { params: forward, args: asked as Record<string, unknown>, invalid: false }
}

/** Takes the parent session out of a request: the request to pass on, and the parent, or null. */
function takeParent(params: unknown): { params: unknown; parent: string | null } {
  if (typeof params !== 'object' || params === null) return { params, parent: null }
  const meta = (params as { _meta?: unknown })._meta
  if (typeof meta !== 'object' || meta === null || !(PARENT_SESSION_META in meta)) {
    return { params, parent: null }
  }
  const { [PARENT_SESSION_META]: parent, ...rest } = meta as Record<string, unknown>
  const forward: Record<string, unknown> = { ...(params as Record<string, unknown>) }
  if (Object.keys(rest).length > 0) forward._meta = rest
  else delete forward._meta
  return { params: forward, parent: typeof parent === 'string' && parent !== '' ? parent : null }
}

/** 从请求中剥离 `sh.kettu/wait-exit` 内部元信息，避免透传给底层适配器。 */
function takeWaitExit(params: unknown): { params: unknown; waitExit: boolean } {
  if (typeof params !== 'object' || params === null) return { params, waitExit: false }
  const meta = (params as { _meta?: unknown })._meta
  if (typeof meta !== 'object' || meta === null || !(WAIT_EXIT_META in meta)) {
    return { params, waitExit: false }
  }
  const { [WAIT_EXIT_META]: asked, ...rest } = meta as Record<string, unknown>
  const forward: Record<string, unknown> = { ...(params as Record<string, unknown>) }
  if (Object.keys(rest).length > 0) forward._meta = rest
  else delete forward._meta
  return { params: forward, waitExit: asked === true }
}

/** 从请求中剥离 `sh.kettu/reuse-child` 内部元信息，避免透传给底层适配器。 */
function takeReuseChild(params: unknown): { params: unknown; reuseChild: boolean } {
  if (typeof params !== 'object' || params === null) return { params, reuseChild: false }
  const meta = (params as { _meta?: unknown })._meta
  if (typeof meta !== 'object' || meta === null || !(REUSE_CHILD_META in meta)) {
    return { params, reuseChild: false }
  }
  const { [REUSE_CHILD_META]: asked, ...rest } = meta as Record<string, unknown>
  const forward: Record<string, unknown> = { ...(params as Record<string, unknown>) }
  if (Object.keys(rest).length > 0) forward._meta = rest
  else delete forward._meta
  return { params: forward, reuseChild: asked === true }
}

/** Whether a program's help lists `flag` as a word of its own. */
function listsFlag(help: string, flag: string): boolean {
  return help.split(/[\s,=]+/).includes(flag)
}

/** The absolute folder a `session/new`, `session/load` or `session/resume` names, or null. */
function folderOf(params: unknown): string | null {
  if (typeof params !== 'object' || params === null) return null
  const cwd = (params as { cwd?: unknown }).cwd
  return typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null
}

function isFolder(file: string): boolean {
  try {
    return statSync(file).isDirectory()
  } catch {
    return false
  }
}

/** The `sessionId` a message names, or null. */
function sessionIdOf(params: unknown): string | null {
  if (typeof params !== 'object' || params === null) return null
  const id = (params as { sessionId?: unknown }).sessionId
  return typeof id === 'string' ? id : null
}

/** Adds `sessionCapabilities.close` on ACP v1; in v2 `session/close` is baseline under `capabilities.session`. */
function withClose(result: unknown): unknown {
  if (typeof result !== 'object' || result === null) return result
  const response = result as Record<string, unknown>
  if (typeof response.protocolVersion === 'number' && response.protocolVersion >= 2) {
    return response
  }
  const capabilities =
    typeof response.agentCapabilities === 'object' && response.agentCapabilities !== null
      ? (response.agentCapabilities as Record<string, unknown>)
      : {}
  const sessions =
    typeof capabilities.sessionCapabilities === 'object' &&
    capabilities.sessionCapabilities !== null
      ? (capabilities.sessionCapabilities as Record<string, unknown>)
      : {}
  capabilities.sessionCapabilities = { ...sessions, close: sessions.close ?? {} }
  response.agentCapabilities = capabilities
  return response
}

/** Names supported (or transiently unverified) session flags and value flags in `initialize`'s answer. */
function withFlag(
  result: unknown,
  flag: string | null,
  sessionArgs: readonly string[],
  pending: { flag: string | null; sessionArgs: readonly string[] } | null = null,
): unknown {
  const hasPending = pending !== null && (pending.flag !== null || pending.sessionArgs.length > 0)
  if (
    (flag === null && sessionArgs.length === 0 && !hasPending) ||
    typeof result !== 'object' ||
    result === null
  ) {
    return result
  }
  const response = result as Record<string, unknown>
  const meta =
    typeof response._meta === 'object' && response._meta !== null
      ? (response._meta as Record<string, unknown>)
      : {}
  response._meta = {
    ...meta,
    ...(flag !== null ? { [SESSION_FLAG_META]: flag } : {}),
    ...(sessionArgs.length > 0 ? { [SESSION_ARGS_META]: [...sessionArgs] } : {}),
    ...(pending?.flag ? { [SESSION_FLAG_PENDING_META]: pending.flag } : {}),
    ...(pending && pending.sessionArgs.length > 0
      ? { [SESSION_ARGS_PENDING_META]: [...pending.sessionArgs] }
      : {}),
  }
  return response
}

/** 在会话打开/恢复/分支响应的 `_meta` 中附带该会话所属子进程身份，便于宿主限定后台任务停止子树。 */
function withSessionProcess(result: unknown, child: Child): unknown {
  const pid = child.proc.pid
  if (typeof pid !== 'number' || pid <= 0 || typeof result !== 'object' || result === null) {
    return result
  }
  const response = result as Record<string, unknown>
  const meta =
    typeof response._meta === 'object' && response._meta !== null
      ? (response._meta as Record<string, unknown>)
      : {}
  return {
    ...response,
    _meta: {
      ...meta,
      [SESSION_PROCESS_META]: { pid, startedAt: child.startedAt },
    },
  }
}

function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (check()) {
      resolve(true)
      return
    }
    const started = Date.now()
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer)
        resolve(true)
      } else if (Date.now() - started >= ms) {
        clearInterval(timer)
        resolve(false)
      }
    }, 10)
    timer.unref?.()
  })
}

export class SessionRouter {
  private readonly childCommand: string
  private readonly childArgs: string[]
  private readonly folderPerSession: boolean
  /** The flag a session's child may start with, once the program's help lists it. */
  private readonly sessionFlag: string | null
  /** Value flags (`--flag <value>`) a session's child may start with, once help lists them. */
  private readonly sessionArgs: readonly string[]
  private readonly sessionArgSet: ReadonlySet<string>
  /** Idle duration before retiring the control child when no control request is active. */
  private readonly controlIdleMs: number
  private readonly helpTimeoutMs: number
  private readonly helpRetryDelayMs: number
  private helpOutput: Promise<string | null> | null = null
  private resolvedHelp: string | null = null
  private helpPendingNotified = false
  private helpRetryTimer: ReturnType<typeof setTimeout> | null = null
  private helpRetryAttempts = 0
  private helpProc: ChildProcess | null = null
  private readonly children = new Set<Child>()
  /** Each live session's child, by the session id it opened. */
  private readonly sessions = new Map<string, Child>()
  /** Sessions that run in another session's child, such as its sub-agents, by their id. */
  private readonly guests = new Map<string, Child>()
  /** Guest sessions created via `sh.kettu/reuse-child` that forward `session/close` to their host. */
  private readonly closeableGuests = new Set<string>()
  /** The requests the router made to the host for its children, by the id it gave them. */
  private readonly hostRequests = new Map<JsonRpcId, { child: Child; deferred: Deferred }>()
  private control: Child | null = null
  private controlStarting: Promise<Child> | null = null
  private controlActive = 0
  private controlIdleTimer: ReturnType<typeof setTimeout> | null = null
  /** Idle-retired auxiliary control children keyed by validated per-request CLI args. */
  private readonly scopedControls = new Map<string, ControlSlot>()
  private initializeParams: unknown = null
  private protocolVersion = 1
  private nextId = 1
  private stopping = false
  private stopped = false
  private hostStdoutClosed = false
  private hostInput: LineReader | null = null

  constructor(
    command: string,
    args: string[],
    options: {
      folderPerSession?: boolean
      sessionFlag?: string | null
      sessionArgs?: readonly string[]
      controlIdleMs?: number
      helpTimeoutMs?: number
      helpRetryDelayMs?: number
    } = {},
  ) {
    this.childCommand = command
    this.childArgs = args
    this.folderPerSession = options.folderPerSession ?? false
    this.sessionFlag = options.sessionFlag ?? null
    this.sessionArgs = options.sessionArgs ?? []
    this.sessionArgSet = new Set(this.sessionArgs)
    this.controlIdleMs = options.controlIdleMs ?? CONTROL_IDLE_MS
    this.helpTimeoutMs = options.helpTimeoutMs ?? HELP_MS
    this.helpRetryDelayMs = options.helpRetryDelayMs ?? HELP_RETRY_MS
  }

  start(): void {
    process.stdout.on('error', (error: NodeJS.ErrnoException) => {
      if (isBrokenPipeError(error)) {
        this.hostStdoutClosed = true
        this.stop()
        return
      }
      writeProcessStderr(`session-router: stdout error: ${error.message}\n`)
      this.finish(1)
    })
    if (process.stderr.listenerCount('error') === 0) {
      process.stderr.on('error', (error: NodeJS.ErrnoException) => {
        if (isBrokenPipeError(error)) return
        throw error
      })
    }
    process.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (isBrokenPipeError(error)) {
        this.stop()
        return
      }
      writeProcessStderr(`session-router: stdin error: ${error.message}\n`)
      this.finish(1)
    })
    this.hostInput = readLines(
      process.stdin,
      (line) => this.receiveHost(line),
      () => this.stop(),
    )
  }

  // The host's messages.

  private receiveHost(line: string): void {
    if (line.trim() === '') return
    const parsed = parseJson(line)
    if (!parsed.ok) {
      writeProcessStderr(
        `session-router: failed to parse host JSON-RPC line (length=${line.length}): ${parsed.error}\n`,
      )
      return
    }
    const raw = parsed.value
    if (raw === null) return
    if (Array.isArray(raw)) {
      this.sendHost({
        jsonrpc: '2.0',
        id: null as unknown as JsonRpcId,
        error: { code: INVALID_REQUEST, message: 'JSON-RPC batch requests are not supported' },
      })
      return
    }
    if (typeof raw !== 'object') return
    const message = raw as RpcMessage
    if (message.method !== undefined) {
      if (message.id === null) {
        this.sendHost({
          jsonrpc: '2.0',
          id: null as unknown as JsonRpcId,
          error: { code: INVALID_REQUEST, message: 'Request id must not be null' },
        })
        return
      }
      if (message.id !== undefined)
        void this.hostRequest(message.id, message.method, message.params)
      else this.hostNotification(message.method, message.params)
    } else if (message.id !== undefined) {
      this.hostResponse(message)
    }
  }

  private unknownSessionError(sessionId: string): RpcError {
    if (this.protocolVersion >= 2) {
      return {
        code: SESSION_NOT_FOUND,
        message: `Unknown session ${sessionId}`,
        data: { sessionId },
      }
    }
    return { code: INVALID_PARAMS, message: `Unknown session ${sessionId}` }
  }

  private async hostRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    try {
      if (method === 'initialize') {
        return await this.initializeControl(id, params)
      }
      if (method === 'session/new') return await this.newSession(id, params)
      if (method === 'session/fork') return await this.forkSession(id, params)
      if (method === 'session/load' || method === 'session/resume') {
        return await this.loadSession(id, method, params)
      }
      if (method === 'session/close') return await this.closeSession(id, params)
      if (method === 'session/delete') return await this.deleteSession(id, params)
      const sessionId = sessionIdOf(params)
      if (sessionId !== null) {
        const child = this.childOf(sessionId)
        if (!child) {
          return this.sendError(id, this.unknownSessionError(sessionId))
        }
        const answer = await this.request(child, method, params)
        return answer.error ? this.sendError(id, answer.error) : this.sendResult(id, answer.result)
      }
      const answer = await this.requestControl(method, params)
      return answer.error ? this.sendError(id, answer.error) : this.sendResult(id, answer.result)
    } catch (error) {
      this.sendError(id, failureOf(error))
    }
  }

  private async initializeControl(id: JsonRpcId, params: unknown): Promise<void> {
    this.controlActive += 1
    this.clearControlIdle()
    try {
      if (this.controlStarting) await this.controlStarting.catch(() => {})
      if (!this.control || this.control.ending || this.control.gone) {
        this.control = this.spawnChild()
      }
      const control = this.control
      let initSettled = false
      const initPromise = this.request(control, 'initialize', params).finally(() => {
        initSettled = true
      })
      const helpPromise = (async (): Promise<string | null> => {
        const first = await this.readHelp()
        // If `--help` timed out while `control`'s initialize is still running, start a second
        // attempt immediately without extending initialize beyond `control`'s own reply.
        if (first === null && this.needsHelp && !initSettled && !this.stopping && !this.stopped) {
          const retry = this.readHelp()
          return await Promise.race([
            retry,
            initPromise.then(
              () => null,
              () => null,
            ),
          ])
        }
        return first
      })()
      const [answer, help] = await Promise.all([initPromise, helpPromise])
      if (answer.error) return this.sendError(id, answer.error)
      this.initializeParams = params
      const negotiated = (answer.result as { protocolVersion?: unknown } | null)?.protocolVersion
      if (typeof negotiated === 'number') this.protocolVersion = negotiated
      const effectiveHelp = help ?? this.resolvedHelp
      const helpPending = effectiveHelp === null && this.needsHelp
      const { flag: listedFlag, args: listedArgs } = this.listedCapabilities(effectiveHelp)
      this.sendResult(
        id,
        withFlag(
          withClose(answer.result),
          listedFlag,
          listedArgs,
          helpPending ? { flag: this.sessionFlag, sessionArgs: this.sessionArgs } : null,
        ),
      )
      if (helpPending) {
        this.helpPendingNotified = true
        this.helpRetryAttempts = 0
        if (this.helpOutput !== null) {
          void this.helpOutput.then((result) => {
            if (result === null && !this.stopping && !this.stopped && this.resolvedHelp === null) {
              this.scheduleHelpRetry()
            }
          })
        } else {
          this.scheduleHelpRetry()
        }
      }
      return
    } finally {
      this.controlActive -= 1
      this.scheduleControlIdle()
    }
  }

  private async requestControl(method: string, params: unknown): Promise<RpcMessage> {
    const sessionArgs = takeSessionArgs(params)
    if (sessionArgs.invalid || sessionArgs.args !== null) {
      const extra = await this.argsFor(sessionArgs)
      if (extra.length > 0) {
        return await this.requestScopedControl(extra, method, sessionArgs.params)
      }
    }
    this.controlActive += 1
    this.clearControlIdle()
    try {
      const control = await this.ensureControl()
      return await this.request(control, method, sessionArgs.params)
    } finally {
      this.controlActive -= 1
      this.scheduleControlIdle()
    }
  }

  private async requestScopedControl(
    extra: readonly string[],
    method: string,
    params: unknown,
  ): Promise<RpcMessage> {
    const key = JSON.stringify(extra)
    let slot = this.scopedControls.get(key)
    if (!slot) {
      slot = { key, extra, child: null, starting: null, active: 0, idleTimer: null }
      this.scopedControls.set(key, slot)
    }
    slot.active += 1
    this.clearScopedControlIdle(slot)
    try {
      const child = await this.ensureScopedControl(slot)
      return await this.request(child, method, params)
    } finally {
      slot.active -= 1
      this.scheduleScopedControlIdle(slot)
      this.pruneScopedControl(slot)
    }
  }

  /**
   * Returns a live auxiliary control child for `slot.extra`, starting and initializing one on
   * demand. Concurrent requests targeting the same CLI args share one startup.
   */
  private ensureScopedControl(slot: ControlSlot): Promise<Child> {
    if (slot.child && !slot.child.ending && !slot.child.gone) {
      return Promise.resolve(slot.child)
    }
    if (slot.starting) return slot.starting
    if (this.initializeParams === null) {
      return Promise.reject(new Error('The router is not initialized'))
    }
    const initParams = this.initializeParams
    const starting = (async (): Promise<Child> => {
      const child = this.spawnChild(undefined, [...slot.extra], slot.key)
      try {
        const answer = await this.request(child, 'initialize', initParams)
        if (answer.error) {
          this.retireChild(child)
          throw new Error(answer.error.message)
        }
        if (this.stopping || this.stopped || child.ending || child.gone) {
          this.retireChild(child)
          throw new Error('The router is stopping')
        }
        slot.child = child
        return child
      } catch (error) {
        if (!child.ending && !child.gone) this.retireChild(child)
        throw error
      }
    })().finally(() => {
      if (slot.starting === starting) slot.starting = null
      this.pruneScopedControl(slot)
    })
    slot.starting = starting
    return starting
  }

  private clearScopedControlIdle(slot: ControlSlot): void {
    if (!slot.idleTimer) return
    clearTimeout(slot.idleTimer)
    slot.idleTimer = null
  }

  private scheduleScopedControlIdle(slot: ControlSlot): void {
    this.clearScopedControlIdle(slot)
    if (this.stopping || this.stopped) return
    const child = slot.child
    if (!child || child.ending || child.gone) return
    if (slot.active > 0 || slot.starting !== null) return
    if (child.outgoing.size > 0 || child.pendingHostRequests > 0) return
    if (child.poisonedModelTable) {
      this.retireScopedControl(slot)
      return
    }
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null
      this.retireScopedControl(slot)
    }, this.controlIdleMs)
    slot.idleTimer.unref?.()
  }

  private retireScopedControl(slot: ControlSlot): void {
    const child = slot.child
    if (!child || child.ending || child.gone) return
    if (slot.active > 0 || slot.starting !== null) return
    if (child.outgoing.size > 0 || child.pendingHostRequests > 0) return
    slot.child = null
    this.pruneScopedControl(slot)
    this.retireChild(child)
  }

  private pruneScopedControl(slot: ControlSlot): void {
    if (
      slot.active === 0 &&
      slot.child === null &&
      slot.starting === null &&
      this.scopedControls.get(slot.key) === slot
    ) {
      this.clearScopedControlIdle(slot)
      this.scopedControls.delete(slot.key)
    }
  }

  /**
   * Returns the live control child, or starts and initializes a fresh one on demand if the
   * previous control child retired while idle. Concurrent callers share one startup.
   */
  private ensureControl(): Promise<Child> {
    if (this.control && !this.control.ending && !this.control.gone) {
      return Promise.resolve(this.control)
    }
    if (this.controlStarting) return this.controlStarting
    if (this.initializeParams === null) {
      return Promise.reject(new Error('The router is not initialized'))
    }
    const initParams = this.initializeParams
    const starting = (async (): Promise<Child> => {
      const child = this.spawnChild()
      try {
        const answer = await this.request(child, 'initialize', initParams)
        if (answer.error) {
          this.retireChild(child)
          throw new Error(answer.error.message)
        }
        if (this.stopping || this.stopped || child.ending || child.gone) {
          this.retireChild(child)
          throw new Error('The router is stopping')
        }
        this.control = child
        return child
      } catch (error) {
        if (!child.ending && !child.gone) this.retireChild(child)
        throw error
      }
    })().finally(() => {
      if (this.controlStarting === starting) this.controlStarting = null
    })
    this.controlStarting = starting
    return starting
  }

  private clearControlIdle(): void {
    if (!this.controlIdleTimer) return
    clearTimeout(this.controlIdleTimer)
    this.controlIdleTimer = null
  }

  private scheduleControlIdle(): void {
    this.clearControlIdle()
    if (this.stopping || this.stopped) return
    const control = this.control
    if (!control || control.ending || control.gone) return
    if (this.controlActive > 0 || this.controlStarting !== null) return
    if (control.outgoing.size > 0 || control.pendingHostRequests > 0) return
    if (control.poisonedModelTable) {
      this.retireControl()
      return
    }
    this.controlIdleTimer = setTimeout(() => {
      this.controlIdleTimer = null
      this.retireControl()
    }, this.controlIdleMs)
    this.controlIdleTimer.unref?.()
  }

  private retireControl(): void {
    const control = this.control
    if (!control || control.ending || control.gone) return
    if (this.controlActive > 0 || this.controlStarting !== null) return
    if (control.outgoing.size > 0 || control.pendingHostRequests > 0) return
    this.control = null
    this.retireChild(control)
  }

  private hostNotification(method: string, params: unknown): void {
    const sessionId = sessionIdOf(params)
    if (sessionId !== null) {
      const child = this.childOf(sessionId)
      // A notification for a session without a child is dropped.
      if (child) this.send(child, { jsonrpc: '2.0', method, params })
      return
    }
    if (this.control && !this.control.ending && !this.control.gone) {
      this.send(this.control, { jsonrpc: '2.0', method, params })
      this.scheduleControlIdle()
      return
    }
    if (this.controlStarting) {
      void this.controlStarting
        .then((control) => {
          if (!control.ending && !control.gone) {
            this.send(control, { jsonrpc: '2.0', method, params })
            this.scheduleControlIdle()
          }
        })
        .catch(() => {})
    }
  }

  private hostResponse(message: RpcMessage): void {
    const entry = this.hostRequests.get(message.id!)
    if (!entry) return
    this.hostRequests.delete(message.id!)
    entry.child.pendingHostRequests = Math.max(0, entry.child.pendingHostRequests - 1)
    entry.deferred.resolve(message)
    if (entry.child === this.control) this.scheduleControlIdle()
    else if (entry.child.scopedControlKey !== null) {
      const slot = this.scopedControls.get(entry.child.scopedControlKey)
      if (slot) this.scheduleScopedControlIdle(slot)
    }
  }

  // Sessions.

  /** The child a session runs in: its own, or the one of the session it was loaded under. */
  private childOf(sessionId: string): Child | undefined {
    return this.sessions.get(sessionId) ?? this.guests.get(sessionId)
  }

  /** Forgets the sessions that ran in `child`, which went or is going. */
  private dropGuests(child: Child): void {
    for (const [id, host] of this.guests) {
      if (host === child) {
        this.guests.delete(id)
        this.closeableGuests.delete(id)
      }
    }
  }

  private async newSession(id: JsonRpcId, params: unknown): Promise<void> {
    const reuse = takeReuseChild(params)
    if (reuse.reuseChild) {
      const clean = takeSessionArgs(takeFlag(reuse.params).params).params
      return this.newGuest(id, clean)
    }
    let child: Child | null = null
    try {
      const flag = takeFlag(params)
      const sessionArgs = takeSessionArgs(flag.params)
      const extra = [...(await this.flagFor(flag.flagged)), ...(await this.argsFor(sessionArgs))]
      child = await this.startSessionChild(params, extra)
      const answer = await this.request(child, 'session/new', sessionArgs.params)
      if (answer.error) {
        this.retireChild(child)
        return this.sendError(id, answer.error)
      }
      const sessionId = (answer.result as { sessionId?: unknown } | null)?.sessionId
      if (typeof sessionId !== 'string') {
        this.retireChild(child)
        return this.sendError(id, {
          code: INTERNAL_ERROR,
          message: 'session/new answered with no session id',
        })
      }
      this.sessions.set(sessionId, child)
      this.sendResult(id, withSessionProcess(answer.result, child))
    } catch (error) {
      if (child) this.retireChild(child)
      this.sendError(id, failureOf(error))
    }
  }

  /** 在独立子进程中执行 `session/fork`，注册新分支会话并保持原会话进程不受打断。 */
  private async forkSession(id: JsonRpcId, params: unknown): Promise<void> {
    const sourceId = sessionIdOf(params)
    if (sourceId === null || sourceId === '') {
      return this.sendError(id, {
        code: INVALID_PARAMS,
        message: 'session/fork names no session',
      })
    }
    let child: Child | null = null
    try {
      const flag = takeFlag(params)
      const sessionArgs = takeSessionArgs(flag.params)
      const extra = [...(await this.flagFor(flag.flagged)), ...(await this.argsFor(sessionArgs))]
      child = await this.startSessionChild(params, extra)
      const answer = await this.request(child, 'session/fork', sessionArgs.params)
      if (answer.error) {
        this.retireChild(child)
        return this.sendError(id, answer.error)
      }
      const forkedId = (answer.result as { sessionId?: unknown } | null)?.sessionId
      if (typeof forkedId !== 'string' || forkedId === '') {
        this.retireChild(child)
        return this.sendError(id, {
          code: INTERNAL_ERROR,
          message: 'session/fork answered with no session id',
        })
      }
      if (child.gone) {
        return this.sendError(id, {
          code: INTERNAL_ERROR,
          message: 'The agent process exited',
        })
      }
      this.guests.delete(forkedId)
      this.sessions.set(forkedId, child)
      this.sendResult(id, withSessionProcess(answer.result, child))
    } catch (error) {
      if (child) this.retireChild(child)
      this.sendError(id, failureOf(error))
    }
  }

  private async loadSession(
    id: JsonRpcId,
    method: 'session/load' | 'session/resume',
    params: unknown,
  ): Promise<void> {
    const sessionId = sessionIdOf(params)
    if (sessionId === null) {
      return this.sendError(id, {
        code: INVALID_PARAMS,
        message: `${method} names no session`,
      })
    }
    const parented = takeParent(params)
    if (parented.parent !== null) {
      const clean = takeSessionArgs(takeFlag(parented.params).params).params
      return this.loadGuest(id, method, sessionId, parented.parent, clean)
    }
    let child: Child | null = null
    try {
      const flag = takeFlag(params)
      const sessionArgs = takeSessionArgs(flag.params)
      // 在终止原会话子进程前完成参数与目录校验，避免无效请求误杀仍在运行的原进程。
      const extra = [...(await this.flagFor(flag.flagged)), ...(await this.argsFor(sessionArgs))]
      const cwd = this.sessionFolder(params)
      this.guests.delete(sessionId)
      const existing = this.sessions.get(sessionId)
      if (existing) {
        this.sessions.delete(sessionId)
        this.dropGuests(existing)
        await this.endChildAndWait(existing, REPLACE_KILL_MS)
      }
      child = await this.startSessionChild(params, extra, cwd)
      const answer = await this.request(child, method, sessionArgs.params)
      if (answer.error) {
        this.retireChild(child)
        return this.sendError(id, answer.error)
      }
      this.sessions.set(sessionId, child)
      this.sendResult(id, withSessionProcess(answer.result, child))
    } catch (error) {
      if (child) this.retireChild(child)
      this.sendError(id, failureOf(error))
    }
  }

  /**
   * Creates a temporary guest session inside an already-running session child without spawning a
   * new adapter process (used for in-process `/usage` quota reads during busy sessions).
   */
  private async newGuest(id: JsonRpcId, params: unknown): Promise<void> {
    let host: Child | null = null
    for (const candidate of this.sessions.values()) {
      if (!candidate.ending && !candidate.gone && !candidate.poisonedModelTable) {
        host = candidate
        break
      }
    }
    if (!host) {
      return this.sendError(id, {
        code: SESSION_NOT_FOUND,
        message: 'No active session process to reuse',
      })
    }
    try {
      const answer = await this.request(host, 'session/new', params)
      if (answer.error) return this.sendError(id, answer.error)
      const sessionId = (answer.result as { sessionId?: unknown } | null)?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        return this.sendError(id, {
          code: INTERNAL_ERROR,
          message: 'session/new answered with no session id',
        })
      }
      if (host.ending || host.gone) {
        return this.sendError(id, {
          code: INTERNAL_ERROR,
          message: 'The agent process exited',
        })
      }
      this.guests.set(sessionId, host)
      this.closeableGuests.add(sessionId)
      this.sendResult(id, withSessionProcess(answer.result, host))
    } catch (error) {
      this.sendError(id, failureOf(error))
    }
  }

  /**
   * Opens a session in the child of `parent`, which runs it, such as a sub-agent the parent's
   * program started: no process starts or ends for it, and its messages go through that child.
   */
  private async loadGuest(
    id: JsonRpcId,
    method: 'session/load' | 'session/resume',
    sessionId: string,
    parent: string,
    params: unknown,
  ): Promise<void> {
    const host = this.childOf(parent)
    if (!host || this.sessions.has(sessionId)) {
      return this.sendError(id, {
        code: INVALID_PARAMS,
        message: host ? `${sessionId} has a process of its own` : `Unknown session ${parent}`,
      })
    }
    try {
      const answer = await this.request(host, method, params)
      if (answer.error) return this.sendError(id, answer.error)
      if (!host.ending && !host.gone) this.guests.set(sessionId, host)
      this.sendResult(id, withSessionProcess(answer.result, host))
    } catch (error) {
      this.sendError(id, failureOf(error))
    }
  }

  private async closeSession(id: JsonRpcId, params: unknown): Promise<void> {
    const { params: cleanParams, waitExit } = takeWaitExit(params)
    const sessionId = sessionIdOf(cleanParams)
    // A session in another's process is only forgotten: ending the process would end its host.
    if (sessionId !== null && this.guests.has(sessionId)) {
      const host = this.guests.get(sessionId)
      this.guests.delete(sessionId)
      const shouldForwardClose = this.closeableGuests.delete(sessionId)
      if (shouldForwardClose && host && !host.ending && !host.gone) {
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          await Promise.race([
            this.request(host, 'session/close', cleanParams).catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, Math.min(CLOSE_KILL_MS, 2_000))
              timer.unref?.()
            }),
          ])
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      return this.sendResult(id, {})
    }
    const child = sessionId === null ? undefined : this.sessions.get(sessionId)
    if (sessionId !== null && child) {
      this.sessions.delete(sessionId)
      this.dropGuests(child)
      // Mark before sending v2 session/close so an adapter exiting on close is not treated as a crash.
      child.ending = true
      if (this.protocolVersion >= 2 && !child.gone) {
        // In v2, let the child emit final updates and idle `cancelled` state before shutting down.
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          await Promise.race([
            this.request(child, 'session/close', cleanParams).catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, CLOSE_KILL_MS)
              timer.unref?.()
            }),
          ])
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      if (waitExit) {
        // 等待子进程彻底退出，避免后续外部清理撞上活跃会话锁或未落盘状态。
        await this.endChildAndWait(child, REPLACE_KILL_MS)
      } else {
        // Its stdin closes, so the child exits; a child that does not is killed after the limit.
        this.retireChild(child)
      }
    }
    this.sendResult(id, {})
  }

  private async deleteSession(id: JsonRpcId, params: unknown): Promise<void> {
    const sessionId = sessionIdOf(params)
    const child = sessionId === null ? undefined : this.sessions.get(sessionId)
    if (sessionId !== null) {
      this.guests.delete(sessionId)
      this.closeableGuests.delete(sessionId)
    }
    try {
      if (sessionId !== null && child) {
        this.sessions.delete(sessionId)
        this.dropGuests(child)
        // Wait for it to exit, so nothing writes the session again before the delete.
        await this.endChildAndWait(child, REPLACE_KILL_MS)
      }
      const answer = await this.requestControl('session/delete', params)
      return answer.error ? this.sendError(id, answer.error) : this.sendResult(id, answer.result)
    } catch (error) {
      this.sendError(id, failureOf(error))
    }
  }

  /** The session flag, as the words a child that asked for it adds; it throws when not listed. */
  private async flagFor(flagged: boolean): Promise<string[]> {
    if (!flagged) return []
    const help = await this.readHelp()
    if (this.sessionFlag === null || help === null || !listsFlag(help, this.sessionFlag)) {
      throw new RouterError('The agent has no session flag to start with', {
        reason: 'no_session_flag',
      })
    }
    return [this.sessionFlag]
  }

  /** Validated per-session value flags as CLI arguments; throws on unknown or unsafe entries. */
  private async argsFor(request: {
    args: Record<string, unknown> | null
    invalid: boolean
  }): Promise<string[]> {
    if (request.invalid) {
      throw new RouterError('Invalid per-session arguments', { reason: 'invalid_session_arg' })
    }
    if (!request.args) return []
    const entries = Object.entries(request.args)
    if (entries.length === 0) return []
    const help = await this.readHelp()
    const out: string[] = []
    for (const [flag, value] of entries) {
      if (!this.sessionArgSet.has(flag)) {
        throw new RouterError(`The agent does not allow session argument ${flag}`, {
          reason: 'invalid_session_arg',
        })
      }
      if (
        typeof value !== 'string' ||
        value === '.' ||
        value === '..' ||
        !SAFE_SESSION_ARG_VALUE.test(value)
      ) {
        throw new RouterError(`Unsafe value for session argument ${flag}`, {
          reason: 'invalid_session_arg',
        })
      }
      if (help === null || !listsFlag(help, flag)) {
        throw new RouterError(`The agent does not support session argument ${flag}`, {
          reason: 'no_session_arg',
        })
      }
      out.push(flag, value)
    }
    return out
  }

  private get needsHelp(): boolean {
    return this.sessionFlag !== null || this.sessionArgs.length > 0
  }

  private listedCapabilities(help: string | null): { flag: string | null; args: string[] } {
    const flag =
      help !== null && this.sessionFlag !== null && listsFlag(help, this.sessionFlag)
        ? this.sessionFlag
        : null
    const args = help !== null ? this.sessionArgs.filter((entry) => listsFlag(help, entry)) : []
    return { flag, args }
  }

  private clearHelpRetry(): void {
    if (!this.helpRetryTimer) return
    clearTimeout(this.helpRetryTimer)
    this.helpRetryTimer = null
  }

  private killHelpProc(): void {
    const proc = this.helpProc
    this.helpProc = null
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
    try {
      proc.kill()
    } catch {
      // Already exited.
    }
  }

  private notifyCapabilities(help: string): void {
    if (this.stopping || this.stopped) return
    const { flag, args } = this.listedCapabilities(help)
    this.sendHost({
      jsonrpc: '2.0',
      method: ROUTER_CAPABILITIES_NOTIFICATION,
      params: {
        [SESSION_FLAG_META]: flag,
        [SESSION_ARGS_META]: args,
      },
    })
  }

  private scheduleHelpRetry(): void {
    this.clearHelpRetry()
    if (this.stopping || this.stopped || this.resolvedHelp !== null || !this.needsHelp) return
    if (this.helpRetryAttempts >= HELP_MAX_RETRIES) return
    const delay = this.helpRetryDelayMs * 2 ** this.helpRetryAttempts
    this.helpRetryAttempts += 1
    this.helpRetryTimer = setTimeout(() => {
      this.helpRetryTimer = null
      void this.retryHelpInBackground()
    }, delay)
    this.helpRetryTimer.unref?.()
  }

  private async retryHelpInBackground(): Promise<void> {
    if (this.stopping || this.stopped || this.resolvedHelp !== null || !this.needsHelp) return
    const result = await this.readHelp()
    if (result === null && !this.stopping && !this.stopped && this.resolvedHelp === null) {
      this.scheduleHelpRetry()
    }
  }

  /**
   * Reads the program's `--help` output once when any session flag or value flag is configured.
   * Timeouts and abnormal exits clear the cache so a transient slowdown can retry later.
   */
  private readHelp(): Promise<string | null> {
    if (!this.needsHelp) return Promise.resolve(null)
    if (this.helpOutput) return this.helpOutput
    let failedSync = false
    const check = new Promise<string | null>((resolve) => {
      const { command, args } = this.spawnWords(this.childCommand, [...this.childArgs, '--help'])
      let help = ''
      let timedOut = false
      let settled = false
      let killTimer: ReturnType<typeof setTimeout> | null = null
      let proc: ChildProcess | null = null
      const finish = (value: string | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (killTimer) {
          clearTimeout(killTimer)
          killTimer = null
        }
        if (proc && this.helpProc === proc) this.helpProc = null
        if (value === null) {
          failedSync = true
          if (this.helpOutput === check) this.helpOutput = null
          resolve(null)
          return
        }
        this.resolvedHelp = value
        this.clearHelpRetry()
        resolve(value)
        if (this.helpPendingNotified) {
          this.helpPendingNotified = false
          this.notifyCapabilities(value)
        }
      }
      const timer = setTimeout(() => {
        timedOut = true
        if (!proc) return
        try {
          proc.kill()
        } catch {
          // Already exited.
        }
        killTimer = setTimeout(() => {
          killTimer = null
          try {
            proc?.kill('SIGKILL')
          } catch {
            // Already exited.
          }
        }, HELP_KILL_GRACE_MS)
        killTimer.unref?.()
      }, this.helpTimeoutMs)
      timer.unref?.()
      try {
        proc = spawn(command, args, {
          env: this.childEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: this.childShell,
          windowsHide: true,
        })
      } catch {
        finish(null)
        return
      }
      this.helpProc = proc
      const read = (data: Buffer) => {
        if (help.length < HELP_CHARS) help += data.toString()
      }
      proc.stdout?.on('data', read)
      proc.stdout?.on('error', () => {})
      proc.stderr?.on('data', read)
      proc.stderr?.on('error', () => {})
      proc.on('error', () => finish(null))
      proc.on('close', (code) => {
        const declared = [...(this.sessionFlag ? [this.sessionFlag] : []), ...this.sessionArgs]
        const foundAll = declared.length > 0 && declared.every((flag) => listsFlag(help, flag))
        // Clear cache on timeout, signal exit, or empty non-zero exit unless every declared flag
        // already appeared, so transient slowdowns or truncated output retry later.
        if (!foundAll && (timedOut || code === null || (code !== 0 && help.trim() === ''))) {
          finish(null)
          return
        }
        finish(help)
      })
    })
    if (!failedSync) this.helpOutput = check
    return check
  }

  /** 在按目录隔离模式下校验并解析会话工作目录，避免目录无效时启动或替换子进程。 */
  private sessionFolder(params: unknown): string | undefined {
    if (!this.folderPerSession) return undefined
    const folder = folderOf(params)
    if (folder === null || !isFolder(folder)) {
      throw new RouterError(`The session's folder ${folder ?? '(none)'} does not exist`, {
        reason: 'folder_missing',
        ...(folder === null ? {} : { folder }),
      })
    }
    return folder
  }

  /**
   * A child for a session, initialized with the parameters the host gave the control child, with
   * `extra` added to its arguments, and started in the session's folder when the router was asked.
   */
  private async startSessionChild(
    params: unknown,
    extra: string[] = [],
    resolvedFolder?: string,
  ): Promise<Child> {
    if (this.initializeParams === null) throw new Error('The router is not initialized')
    const cwd = resolvedFolder ?? this.sessionFolder(params)
    const child = this.spawnChild(cwd, extra)
    const answer = await this.request(child, 'initialize', this.initializeParams)
    if (answer.error) {
      this.retireChild(child)
      throw new Error(answer.error.message)
    }
    return child
  }

  // Child processes.

  /** A child's environment: the router's, without what must reach no child. */
  private childEnv(): NodeJS.ProcessEnv {
    const base = { ...process.env }
    // The runtime the router runs on may be Electron as Node.js; a program of another kind must
    // not pass that on to the commands it runs.
    if (path.resolve(this.childCommand) !== path.resolve(process.execPath)) {
      delete base.ELECTRON_RUN_AS_NODE
    }
    return base
  }

  private spawnChild(
    cwd = process.cwd(),
    extra: string[] = [],
    scopedControlKey: string | null = null,
  ): Child {
    const { command, args } = this.spawnWords(this.childCommand, [...this.childArgs, ...extra])
    const startedAt = Date.now()
    const proc = spawn(command, args, {
      cwd,
      env: this.childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: this.childShell,
      windowsHide: true,
    })
    const child = new Child(proc, startedAt, scopedControlKey)
    this.children.add(child)
    if (proc.stdout) {
      proc.stdout.on('error', () => {})
      readLines(proc.stdout, (line) => this.receiveChild(child, line))
    }
    if (proc.stderr) {
      child.stderrDone = new Promise<void>((resolve) => {
        readLines(
          proc.stderr!,
          (line) => {
            if (/FetchAvailableModels\s+failed|failed\s+to\s+get\s+model\s+config/i.test(line)) {
              child.poisonedModelTable = true
            }
            writeProcessStderr(`${line}\n`)
          },
          resolve,
        )
        proc.stderr?.on('error', () => resolve())
      })
    }
    proc.stdin?.on('error', () => {})
    proc.on('exit', (code, signal) => this.childGone(child, code, signal))
    proc.on('error', (error) => {
      writeProcessStderr(`session-router: ${error.message}\n`)
      this.childGone(child, null, null)
    })
    return child
  }

  private get childShell(): boolean {
    return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(this.childCommand)
  }

  /** The command and arguments to spawn: a `.cmd` or `.bat` goes through cmd.exe as one line. */
  private spawnWords(command: string, args: string[]): { command: string; args: string[] } {
    if (!this.childShell) return { command, args }
    return { command: [command, ...args].map(quoteCmd).join(' '), args: [] }
  }

  private receiveChild(child: Child, line: string): void {
    if (line.trim() === '') return
    const parsed = parseJson(line)
    if (!parsed.ok) {
      writeProcessStderr(
        `session-router: failed to parse child JSON-RPC line (length=${line.length}): ${parsed.error}\n`,
      )
      return
    }
    const raw = parsed.value
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
    const message = raw as RpcMessage
    if (message.method !== undefined) {
      if (message.id !== undefined)
        this.forwardChildRequest(child, message.id, message.method, message.params)
      // Reserve router capability notifications for the router itself.
      else if (message.method !== ROUTER_CAPABILITIES_NOTIFICATION)
        this.sendHost({ jsonrpc: '2.0', method: message.method, params: message.params })
      return
    }
    if (message.id === undefined) return
    const deferred = child.outgoing.get(message.id)
    if (!deferred) return
    child.outgoing.delete(message.id)
    deferred.resolve(message)
  }

  /** A request a child makes, such as a permission request, with an id the router owns. */
  private forwardChildRequest(
    child: Child,
    childId: JsonRpcId,
    method: string,
    params: unknown,
  ): void {
    const id = this.nextId++
    child.pendingHostRequests += 1
    if (child === this.control) this.clearControlIdle()
    else if (child.scopedControlKey !== null) {
      const slot = this.scopedControls.get(child.scopedControlKey)
      if (slot) this.clearScopedControlIdle(slot)
    }
    this.hostRequests.set(id, {
      child,
      deferred: {
        resolve: (answer) =>
          this.send(child, {
            jsonrpc: '2.0',
            id: childId,
            ...(answer.error ? { error: answer.error } : { result: answer.result }),
          }),
        reject: () => {},
      },
    })
    this.sendHost({ jsonrpc: '2.0', id, method, params })
  }

  private request(child: Child, method: string, params: unknown): Promise<RpcMessage> {
    const id = this.nextId++
    return new Promise<RpcMessage>((resolve, reject) => {
      child.outgoing.set(id, { resolve, reject })
      this.send(child, { jsonrpc: '2.0', id, method, params })
    })
  }

  private send(child: Child, message: RpcMessage): void {
    const input = child.proc.stdin
    if (!input || input.destroyed || input.writableEnded || !input.writable) return
    try {
      input.write(serializeJsonLine(message), () => {
        // A write to an exited child fails with EPIPE; its exit is what reports it.
      })
    } catch {
      // A write to an exited child fails with EPIPE; its exit is what reports it.
    }
  }

  private sendHost(message: RpcMessage): void {
    if (this.stopped || this.hostStdoutClosed) return
    if (process.stdout.destroyed || process.stdout.writableEnded || !process.stdout.writable) {
      this.hostStdoutClosed = true
      this.stop()
      return
    }
    try {
      process.stdout.write(serializeJsonLine(message), (error) => {
        if (!error) return
        if (isBrokenPipeError(error)) {
          this.hostStdoutClosed = true
          this.stop()
        }
      })
    } catch (error) {
      if (isBrokenPipeError(error)) {
        this.hostStdoutClosed = true
        this.stop()
      }
    }
  }

  private sendResult(id: JsonRpcId, result: unknown): void {
    this.sendHost({ jsonrpc: '2.0', id, result: result ?? {} })
  }

  private sendError(id: JsonRpcId, error: RpcError): void {
    this.sendHost({ jsonrpc: '2.0', id, error })
  }

  /** Ends a child without waiting: its stdin closes, and it may be killed after a limit. */
  private endChild(child: Child): void {
    child.ending = true
    const input = child.proc.stdin
    if (!input || input.destroyed || input.writableEnded) return
    try {
      input.end()
    } catch {
      // 忽略向已退出子进程关闭 stdin 时的断管错误。
    }
  }

  /** Gracefully ends a child and arms a fallback SIGKILL timer in case it ignores EOF. */
  private retireChild(child: Child): void {
    this.endChild(child)
    if (child.exited || child.killTimer) return
    const timer = setTimeout(() => {
      child.killTimer = null
      void this.killChild(child)
    }, CLOSE_KILL_MS)
    timer.unref?.()
    child.killTimer = timer
  }

  private async endChildAndWait(child: Child, ms: number): Promise<void> {
    this.endChild(child)
    if (await waitFor(() => child.exited, ms)) return
    await this.killChild(child)
    await waitFor(() => child.exited, REPLACE_KILL_MS)
  }

  private killChild(child: Child): Promise<void> {
    if (child.exited || !child.proc.pid) return Promise.resolve()
    if (process.platform === 'win32') {
      const root = process.env.SystemRoot
      const taskkill = root ? path.win32.join(root, 'System32', 'taskkill.exe') : 'taskkill'
      const killer = spawn(taskkill, ['/PID', String(child.proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => {})
      return Promise.resolve()
    }
    return killPosixTree(
      child.proc.pid,
      () => child.exited || child.proc.exitCode !== null || child.proc.signalCode !== null,
    )
  }

  /**
   * A child exited. An ending one is the router's own doing; any other means the adapter crashed,
   * so the router ends the rest and exits with the child's non-zero code (or 1), which the host
   * takes as a crash.
   */
  private childGone(
    child: Child,
    code: number | null = null,
    signal: NodeJS.Signals | null = null,
  ): void {
    if (child.gone) return
    child.gone = true
    child.exited = true
    if (child.killTimer) {
      clearTimeout(child.killTimer)
      child.killTimer = null
    }
    this.children.delete(child)
    this.dropGuests(child)
    for (const [id, entry] of this.hostRequests) {
      if (entry.child === child) this.hostRequests.delete(id)
    }
    child.pendingHostRequests = 0
    for (const deferred of child.outgoing.values()) {
      deferred.reject(new Error('The agent process exited'))
    }
    child.outgoing.clear()
    if (child === this.control) {
      this.control = null
      this.clearControlIdle()
    }
    if (child.scopedControlKey !== null) {
      const slot = this.scopedControls.get(child.scopedControlKey)
      if (slot && slot.child === child) {
        slot.child = null
        this.clearScopedControlIdle(slot)
        this.pruneScopedControl(slot)
      }
      // Auxiliary scoped control children are isolated so a failing store probe never tears down live sessions.
      if (this.stopping && this.children.size === 0) this.finish(0)
      return
    }
    if (child.ending) {
      if (this.stopping && this.children.size === 0) this.finish(0)
      return
    }
    this.clearControlIdle()
    const kills: Promise<void>[] = []
    for (const other of this.children) {
      other.ending = true
      kills.push(this.killChild(other))
    }
    const exitCode = code !== null && code > 0 && code <= 255 ? code : 1
    // Briefly wait for the crashed child's stderr pipe to flush so the host sees its last lines.
    const waitStderr = Promise.race([
      child.stderrDone,
      new Promise<void>((resolve) => setTimeout(resolve, 50).unref?.()),
    ])
    void Promise.allSettled([waitStderr, ...kills]).finally(() => {
      if (signal) writeProcessStderr(`session-router: process stopped by ${signal}\n`)
      this.finish(exitCode)
    })
  }

  /** Its own input ended: every child goes, and the router exits once they have or after the limit. */
  private stop(): void {
    if (this.stopping) return
    this.stopping = true
    this.hostInput?.close()
    this.clearControlIdle()
    this.clearHelpRetry()
    this.killHelpProc()
    for (const slot of this.scopedControls.values()) this.clearScopedControlIdle(slot)
    this.scopedControls.clear()
    if (this.children.size === 0) {
      this.finish(0)
      return
    }
    for (const child of this.children) this.endChild(child)
    const timer = setTimeout(() => {
      void Promise.allSettled([...this.children].map((child) => this.killChild(child))).finally(
        () => this.finish(0),
      )
    }, STOP_MS)
    timer.unref?.()
  }

  private finish(code: number): void {
    if (this.stopped) return
    this.stopped = true
    process.exit(code)
  }
}

export interface KillPosixTreeDeps {
  selfPid?: number
  readPs?: () => Promise<string>
  kill?: (pid: number, signal: NodeJS.Signals) => void
}

/** Kills `rootPid` and any live POSIX descendants without changing process groups. */
export async function killPosixTree(
  rootPid: number,
  isExited: () => boolean = () => false,
  deps: KillPosixTreeDeps = {},
): Promise<void> {
  if (isExited()) return
  const selfPid = deps.selfPid ?? process.pid
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal))
  const readPs =
    deps.readPs ??
    (() =>
      new Promise<string>((resolve, reject) => {
        execFile(
          '/bin/ps',
          ['-A', '-o', 'pid=,ppid='],
          {
            encoding: 'utf8',
            timeout: 1_500,
            maxBuffer: 4 * 1024 * 1024,
          },
          (error, stdout) => {
            if (error) reject(error)
            else resolve(stdout)
          },
        )
      }))
  const descendants: number[] = []
  let rootVerified = true
  try {
    const out = await readPs()
    if (isExited()) return
    const byParent = new Map<number, number[]>()
    for (const line of out.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      const ppid = Number(match[2])
      if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue
      const list = byParent.get(ppid)
      if (list) list.push(pid)
      else byParent.set(ppid, [pid])
    }
    rootVerified = byParent.get(selfPid)?.includes(rootPid) ?? false
    if (rootVerified) {
      const queue = [rootPid]
      const seen = new Set<number>([rootPid, selfPid])
      while (queue.length > 0) {
        const parent = queue.shift()!
        for (const childPid of byParent.get(parent) ?? []) {
          if (seen.has(childPid)) continue
          seen.add(childPid)
          descendants.push(childPid)
          queue.push(childPid)
        }
      }
    }
  } catch {
    // Fall back to killing the direct child when `ps` is unavailable or times out.
  }
  if (isExited() || !rootVerified) return
  for (const pid of [rootPid, ...descendants]) {
    if (pid === rootPid && isExited()) continue
    try {
      kill(pid, 'SIGKILL')
    } catch {
      // Already exited or not permitted.
    }
  }
}

function parseJson(line: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(line) as unknown }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  const self = fileURLToPath(import.meta.url)
  try {
    return realpathSync(entry) === realpathSync(self)
  } catch {
    return path.resolve(entry) === path.resolve(self)
  }
}

if (isDirectEntry()) {
  const onEarlyStdoutError = (error: NodeJS.ErrnoException): void => {
    if (isBrokenPipeError(error)) {
      process.exit(0)
    }
    throw error
  }
  process.stdout.on('error', onEarlyStdoutError)
  process.stderr.on('error', (error: NodeJS.ErrnoException) => {
    if (isBrokenPipeError(error)) return
    throw error
  })

  // The host starts this file as
  // `<node> <router> [--folder-per-session] [--session-flag=<flag>] [--session-arg=<flag>...] [--control-idle-ms=<ms>] [--help-timeout-ms=<ms>] [--help-retry-ms=<ms>] <command> <args>`.
  const words = process.argv.slice(2)
  let folderPerSession = false
  let sessionFlag: string | null = null
  const sessionArgs: string[] = []
  let emptySessionArg = false
  let controlIdleMs: number | undefined
  let invalidControlIdle = false
  let helpTimeoutMs: number | undefined
  let invalidHelpTimeout = false
  let helpRetryDelayMs: number | undefined
  let invalidHelpRetry = false
  for (;;) {
    if (words[0] === FOLDER_PER_SESSION) folderPerSession = true
    else if (words[0]?.startsWith(SESSION_FLAG)) sessionFlag = words[0].slice(SESSION_FLAG.length)
    else if (words[0]?.startsWith(SESSION_ARG)) {
      const arg = words[0].slice(SESSION_ARG.length)
      if (arg === '') emptySessionArg = true
      else sessionArgs.push(arg)
    } else if (words[0]?.startsWith(CONTROL_IDLE_FLAG)) {
      const raw = words[0].slice(CONTROL_IDLE_FLAG.length)
      const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
      if (Number.isSafeInteger(parsed) && parsed <= 2_147_483_647) controlIdleMs = parsed
      else invalidControlIdle = true
    } else if (words[0]?.startsWith(HELP_TIMEOUT_FLAG)) {
      const raw = words[0].slice(HELP_TIMEOUT_FLAG.length)
      const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
      if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647)
        helpTimeoutMs = parsed
      else invalidHelpTimeout = true
    } else if (words[0]?.startsWith(HELP_RETRY_FLAG)) {
      const raw = words[0].slice(HELP_RETRY_FLAG.length)
      const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
      if (Number.isSafeInteger(parsed) && parsed <= 2_147_483_647) helpRetryDelayMs = parsed
      else invalidHelpRetry = true
    } else break
    words.shift()
  }
  const command = words[0]
  if (
    !command ||
    sessionFlag === '' ||
    emptySessionArg ||
    invalidControlIdle ||
    invalidHelpTimeout ||
    invalidHelpRetry
  ) {
    writeProcessStderr(
      `session-router: ${
        !command
          ? 'no agent command line'
          : invalidControlIdle
            ? 'an invalid control idle timeout'
            : invalidHelpTimeout
              ? 'an invalid help timeout'
              : invalidHelpRetry
                ? 'an invalid help retry delay'
                : 'an empty session flag'
      }\n`,
    )
    process.exit(1)
  }
  process.stdout.off('error', onEarlyStdoutError)
  new SessionRouter(command, words.slice(1), {
    folderPerSession,
    sessionFlag,
    sessionArgs,
    ...(controlIdleMs !== undefined ? { controlIdleMs } : {}),
    ...(helpTimeoutMs !== undefined ? { helpTimeoutMs } : {}),
    ...(helpRetryDelayMs !== undefined ? { helpRetryDelayMs } : {}),
  }).start()
}
