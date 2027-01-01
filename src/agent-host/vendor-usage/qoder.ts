import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { AgentAccount, PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { currentLocale, t } from '../i18n'
import {
  amountLimit,
  balance,
  number,
  object,
  percentLimit,
  time,
  vendorSpawnSpec,
  type VendorSpawnFn,
  type VendorUsage,
} from './common'
import { requestOverStdio } from './stdio-rpc'

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_STATUS_TIMEOUT_MS = 10_000
const DAEMON_PROTOCOL_VERSION = 2
const SDK_VERSION = '0.1.0'
const INITIALIZE_CAPABILITIES = ['multi_session_v2', 'daemon_queries_v1']
const QODERCLI_AUTH = { type: 'qodercli' } as const
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ANSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')
const QODER_EMPTY_PLAN_VALUES = new Set(['none', 'null', 'unknown', 'n/a', '-', '—'])
const QODER_PLAN_ACRONYMS: Readonly<Record<string, string>> = {
  ai: 'AI',
  byok: 'BYOK',
  cn: 'CN',
  vip: 'VIP',
}

export interface QoderStatusSnapshot {
  loggedIn: boolean
  account: AgentAccount | null
  tier?: string
  username?: string | null
}

export interface QoderStatusRead {
  account: AgentAccount | null
  usage: VendorUsage | null
  signedOut: boolean
  quotaError: string | null
}

export interface QoderCommandOutput {
  code: number | null
  stdout: string
  stderr: string
}

export type QoderStatusRunner = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<QoderCommandOutput>

export interface QoderSpawnRuntime {
  platform?: Platform
  spawn?: VendorSpawnFn
}

export interface ReadQoderStatusOptions extends QoderSpawnRuntime {
  timeoutMs?: number
  statusTimeoutMs?: number
  runStatus?: QoderStatusRunner
}

class ControlRpcError extends Error {
  readonly code?: string

  constructor(message: string, code?: string) {
    super(message)
    this.code = code
  }
}

class LegacyProtocolFallback extends Error {
  readonly reason: 'protocol' | 'exit' | 'timeout'
  readonly causeError: Error

  constructor(reason: 'protocol' | 'exit' | 'timeout', causeError: Error) {
    super(causeError.message)
    this.reason = reason
    this.causeError = causeError
  }
}

interface PendingControlRequest {
  id: string
  isInitialize: boolean
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

function needsExplicitAuthenticate(error: ControlRpcError): boolean {
  return error.code === 'AUTH_PAYLOAD_REQUIRED' || /daemon has no credentials/i.test(error.message)
}

function isLegacyFallbackErrorCode(code: string | undefined): boolean {
  return code === 'PROTOCOL_VERSION_UNSUPPORTED' || code === 'METHOD_NOT_FOUND'
}

/**
 * Queries Qoder's `--sdk` daemon over its v2 NDJSON control framing.
 *
 * Pre-handshake protocol mismatches, exits, or handshake timeouts throw
 * `LegacyProtocolFallback` so the caller can fall back to the legacy
 * Content-Length JSON-RPC transport.
 */
async function requestQoderControlUsage(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  handshakeTimeoutMs: number,
  runtime: QoderSpawnRuntime = {},
): Promise<unknown> {
  const {
    file,
    args: spawnArgs,
    windowsVerbatimArguments,
  } = vendorSpawnSpec(command, args, runtime.platform)
  let child: ChildProcess
  try {
    child = (runtime.spawn ?? spawn)(file, spawnArgs, {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      windowsVerbatimArguments,
    })
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error))
  }
  const { stdin, stdout } = child
  if (!stdin || !stdout) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill()
      } catch {
        // Process already exited or failed to start.
      }
    }
    throw new Error(t('usageRead.rpc.failed'))
  }
  const decoder = new StringDecoder('utf8')
  const deadline = Date.now() + timeoutMs

  let buffer = ''
  let nextRequestId = 0
  let initialized = false
  let pending: PendingControlRequest | null = null
  let failure: Error | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = (): void => {
    if (!timer) return
    clearTimeout(timer)
    timer = null
  }

  const failConnection = (error: Error): void => {
    if (failure) return
    failure = error
    clearTimer()
    const current = pending
    pending = null
    current?.reject(error)
  }

  const armTimer = (ms: number, onTimeout: () => Error): void => {
    clearTimer()
    timer = setTimeout(() => failConnection(onTimeout()), Math.max(1, ms))
  }

  const handleLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, '').trim()
    if (!line || failure) return

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      const badFrame = new Error(t('usageRead.rpc.badFrame'))
      failConnection(initialized ? badFrame : new LegacyProtocolFallback('protocol', badFrame))
      return
    }

    const frame = object(parsed)
    if (!frame) {
      const badFrame = new Error(t('usageRead.rpc.badFrame'))
      failConnection(initialized ? badFrame : new LegacyProtocolFallback('protocol', badFrame))
      return
    }

    if (!initialized && (frame.jsonrpc === '2.0' || frame.protocol_version === 1)) {
      failConnection(new LegacyProtocolFallback('protocol', new Error(t('usageRead.rpc.badFrame'))))
      return
    }

    if (frame.type === 'protocol_error') {
      const message =
        typeof frame.message === 'string' && frame.message.trim()
          ? frame.message.trim()
          : typeof frame.code === 'string' && frame.code.trim()
            ? frame.code.trim()
            : t('usageRead.rpc.badFrame')
      const protocolError = new Error(message)
      failConnection(
        initialized ? protocolError : new LegacyProtocolFallback('protocol', protocolError),
      )
      return
    }

    if (frame.type !== 'control_response') return

    const response = object(frame.response)
    if (!response) {
      const badFrame = new Error(t('usageRead.rpc.badFrame'))
      failConnection(initialized ? badFrame : new LegacyProtocolFallback('protocol', badFrame))
      return
    }

    const replyId = response.request_id ?? frame.request_id
    if (!pending || (typeof replyId !== 'string' && typeof replyId !== 'number')) return
    if (String(replyId) !== pending.id) return

    const current = pending
    pending = null

    if (response.subtype === 'success') {
      if (current.isInitialize) {
        initialized = true
        armTimer(deadline - Date.now(), () => new Error(t('usageRead.rpc.timedOut')))
      }
      current.resolve(response.response)
      return
    }

    if (response.subtype === 'error') {
      const message =
        typeof response.error === 'string' && response.error.trim()
          ? response.error.trim()
          : t('usageRead.rpc.failed')
      const code = typeof response.code === 'string' && response.code ? response.code : undefined
      const rpcError = new ControlRpcError(message, code)
      if (current.isInitialize && isLegacyFallbackErrorCode(code)) {
        current.reject(new LegacyProtocolFallback('protocol', rpcError))
      } else {
        current.reject(rpcError)
      }
      return
    }

    const badFrame = new Error(t('usageRead.rpc.badFrame'))
    failConnection(initialized ? badFrame : new LegacyProtocolFallback('protocol', badFrame))
  }

  const drainLines = (flush: boolean): void => {
    for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      handleLine(line)
      if (failure) return
    }
    if (flush) {
      buffer += decoder.end()
      if (buffer) {
        const tail = buffer
        buffer = ''
        handleLine(tail)
      }
    }
  }

  const sendRequest = (
    method: string,
    params: Record<string, unknown> = {},
    isInitialize = false,
  ): Promise<unknown> => {
    if (failure) return Promise.reject(failure)
    nextRequestId += 1
    const id = String(nextRequestId)
    const frame = {
      type: 'control_request',
      request_id: id,
      request: {
        type: method,
        ...params,
      },
    }
    return new Promise<unknown>((resolve, reject) => {
      pending = { id, isInitialize, resolve, reject }
      stdin.write(`${JSON.stringify(frame)}\n`)
    })
  }

  // Suppress EPIPE when the child exits before stdin finishes flushing; the close event reports it.
  stdin.on('error', () => {})
  stdout.on('data', (chunk: Buffer) => {
    buffer += decoder.write(chunk)
    drainLines(false)
  })
  stdout.once('end', () => {
    drainLines(true)
  })
  child.once('error', (error) => {
    failConnection(error)
  })
  child.once('close', (code) => {
    const exitError = new Error(t('usageRead.rpc.exited', { code: String(code) }))
    failConnection(initialized ? exitError : new LegacyProtocolFallback('exit', exitError))
  })

  armTimer(
    handshakeTimeoutMs,
    () => new LegacyProtocolFallback('timeout', new Error(t('usageRead.rpc.timedOut'))),
  )

  try {
    await sendRequest(
      'daemon.initialize',
      {
        daemon_protocol_version: DAEMON_PROTOCOL_VERSION,
        sdk_version: SDK_VERSION,
        capabilities: INITIALIZE_CAPABILITIES,
        auth: QODERCLI_AUTH,
      },
      true,
    )

    try {
      return await sendRequest('daemon.get_usage_info')
    } catch (error) {
      if (!(error instanceof ControlRpcError) || !needsExplicitAuthenticate(error)) throw error
      const authReply = object(await sendRequest('daemon.authenticate', { auth: QODERCLI_AUTH }))
      if (authReply?.authenticated === false) throw error
      return await sendRequest('daemon.get_usage_info')
    }
  } finally {
    clearTimer()
    stdin.end()
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill()
      } catch {
        // Process already exited or failed to start.
      }
    }
  }
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function booleanFlag(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'true' || normalized === 'yes' || normalized === '1') return true
    if (normalized === 'false' || normalized === 'no' || normalized === '0') return false
  }
  return null
}

/** 将 Qoder 的 `user_type` / `plan` 标识规整为易读套餐名称（保留已是友好展示名的原样）。 */
export function formatQoderPlan(value: unknown): string | undefined {
  const raw = nonEmptyString(value)
  if (!raw || QODER_EMPTY_PLAN_VALUES.has(raw.toLowerCase())) return undefined
  if (!/[_-]/.test(raw) && /[A-Z]/.test(raw)) return raw
  if (raw.includes(' ') && !raw.includes('_')) return raw
  const parts = raw
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase()
      if (QODER_PLAN_ACRONYMS[lower]) return QODER_PLAN_ACRONYMS[lower]!
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
    })
  return parts.length > 0 ? parts.join(' ') : raw
}

function buildQoderAccount(fields: {
  username: string | null
  email: string | null
  userType: unknown
  loginMethod: string | null
  authSource: string | null
}): { account: AgentAccount; tier?: string; username: string | null } {
  const tier = formatQoderPlan(fields.userType)
  const rawEmail = fields.email && EMAIL_PATTERN.test(fields.email) ? fields.email : null
  const usernameAsEmail =
    !rawEmail && fields.username && EMAIL_PATTERN.test(fields.username) ? fields.username : null
  const email = rawEmail ?? usernameAsEmail
  const username = usernameAsEmail ? null : fields.username

  const loginKind = `${fields.loginMethod ?? ''} ${fields.authSource ?? ''}`.toLowerCase()
  const isApiKey = /\b(api[_-]?key|apikey|byok)\b/.test(loginKind)
  if (isApiKey) {
    return {
      account: {
        kind: 'api_key',
        label: tier ? `${tier} · API key` : 'API key',
        email,
      },
      tier,
      username,
    }
  }

  let label: string
  if (email) {
    label = tier ?? username ?? 'Qoder'
  } else if (tier && username) {
    label = `${tier} · ${username}`
  } else {
    label = tier ?? username ?? 'Qoder'
  }

  const usernameId =
    !email && username
      ? createHash('sha256').update(['qoder', username.toLowerCase()].join('\0')).digest('hex')
      : undefined
  return {
    account: { kind: 'account', label, email, ...(usernameId ? { id: usernameId } : {}) },
    tier,
    username,
  }
}

/** 解析 `qodercli / qoderclicn status -o json` 输出的账号登录状态与身份信息。 */
export function parseQoderStatusJson(value: unknown): QoderStatusSnapshot | null {
  const root = object(value)
  if (!root) return null
  const body = object(root.data) ?? object(root.status) ?? root

  const loggedIn =
    booleanFlag(body.logged_in) ??
    booleanFlag(body.loggedIn) ??
    booleanFlag(body.is_logged_in) ??
    booleanFlag(body.isLoggedIn) ??
    booleanFlag(body.authenticated)
  if (loggedIn === false) {
    return { loggedIn: false, account: null }
  }

  const username =
    nonEmptyString(body.username) ??
    nonEmptyString(body.user_name) ??
    nonEmptyString(body.userName) ??
    nonEmptyString(body.nickname) ??
    nonEmptyString(body.name)
  const email =
    nonEmptyString(body.email) ?? nonEmptyString(body.user_email) ?? nonEmptyString(body.userEmail)
  const userType =
    body.user_type ??
    body.userType ??
    body.plan ??
    body.plan_name ??
    body.planName ??
    body.subscription_tier ??
    body.subscriptionTier ??
    body.tier
  const loginMethod = nonEmptyString(body.login_method) ?? nonEmptyString(body.loginMethod)
  const authSource = nonEmptyString(body.auth_source) ?? nonEmptyString(body.authSource)

  if (loggedIn !== true && !username && !email && !nonEmptyString(userType)) {
    return null
  }

  const built = buildQoderAccount({ username, email, userType, loginMethod, authSource })
  return {
    loggedIn: true,
    account: built.account,
    tier: built.tier,
    username: built.username,
  }
}

/** 解析旧版或无 `-o json` 时的纯文本 `qodercli / qoderclicn status` 输出。 */
export function parseQoderStatusText(raw: string): QoderStatusSnapshot | null {
  const clean = raw.replace(ANSI_PATTERN, '').replace(/\r\n?/g, '\n')
  if (!clean.trim()) return null
  if (
    /\b(?:not\s+logged\s+in|not\s+signed\s+in|unauthenticated|logged[\s_-]*in\s*[:=]\s*false)\b/i.test(
      clean,
    ) ||
    /未登录/.test(clean)
  ) {
    return { loggedIn: false, account: null }
  }

  let loggedIn: boolean | null = null
  let username: string | null = null
  let email: string | null = null
  let userType: string | null = null
  let loginMethod: string | null = null
  let authSource: string | null = null

  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim().replace(/^[-*•]\s+/, '')
    if (!line) continue
    const match = /^([A-Za-z][A-Za-z0-9 _-]{1,32})\s*:\s*(.+)$/.exec(line)
    if (!match) continue
    const key = match[1]!
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_')
    const val = match[2]!.trim()
    if (!val) continue
    if (key === 'logged_in' || key === 'authenticated') {
      loggedIn = booleanFlag(val)
    } else if (key === 'status') {
      if (/\b(?:logged\s+in|signed\s+in|authenticated)\b/i.test(val)) loggedIn = true
      else if (/\b(?:not\s+logged\s+in|not\s+signed\s+in|logged\s+out)\b/i.test(val)) {
        loggedIn = false
      }
    } else if (key === 'username' || key === 'user_name' || key === 'user' || key === 'account') {
      username = val
    } else if (key === 'email' || key === 'e_mail' || key === 'user_email') {
      email = val
    } else if (
      key === 'user_type' ||
      key === 'plan' ||
      key === 'plan_name' ||
      key === 'subscription_tier' ||
      key === 'tier'
    ) {
      userType = val
    } else if (key === 'login_method') {
      loginMethod = val
    } else if (key === 'auth_source') {
      authSource = val
    }
  }

  if (loggedIn === false) {
    return { loggedIn: false, account: null }
  }
  if (loggedIn !== true && !username && !email && !userType) {
    return null
  }

  const built = buildQoderAccount({ username, email, userType, loginMethod, authSource })
  return {
    loggedIn: true,
    account: built.account,
    tier: built.tier,
    username: built.username,
  }
}

/** 综合解析 `status` 子命令的退出码、stdout 与 stderr（优先 JSON，失败回退纯文本）。 */
export function parseQoderStatusOutput(run: QoderCommandOutput): QoderStatusSnapshot | null {
  const stdout = run.stdout.replace(ANSI_PATTERN, '').trim()
  if (stdout) {
    const start = stdout.indexOf('{')
    const end = stdout.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed = parseQoderStatusJson(JSON.parse(stdout.slice(start, end + 1)))
        if (parsed) return parsed
      } catch {
        // 非完整 JSON 时回退到纯文本键值解析。
      }
    }
    const textParsed = parseQoderStatusText(stdout)
    if (textParsed) return textParsed
  }
  if (
    run.code !== 0 &&
    /\b(?:not\s+logged\s+in|not\s+signed\s+in|unauthenticated)\b/i.test(run.stderr)
  ) {
    return { loggedIn: false, account: null }
  }
  return null
}

function defaultRunStatusCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  runtime: QoderSpawnRuntime = {},
): Promise<QoderCommandOutput> {
  return new Promise((resolve, reject) => {
    const {
      file,
      args: spawnArgs,
      windowsVerbatimArguments,
    } = vendorSpawnSpec(command, args, runtime.platform)
    let child: ChildProcess
    try {
      child = (runtime.spawn ?? spawn)(file, spawnArgs, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments,
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const stdoutStream = child.stdout
    const stderrStream = child.stderr
    if (!stdoutStream || !stderrStream) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill()
        } catch {
          // Process already exited or failed to start.
        }
      }
      reject(new Error(t('usageRead.rpc.failed')))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(
      () => {
        if (settled) return
        settled = true
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill()
          } catch {
            // Process already exited or failed to start.
          }
        }
        reject(new Error(t('usageRead.rpc.timedOut')))
      },
      Math.max(1, timeoutMs),
    )

    stdoutStream.setEncoding('utf8')
    stderrStream.setEncoding('utf8')
    stdoutStream.on('data', (chunk: string) => {
      stdout += chunk
    })
    stderrStream.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/**
 * 读取 `qodercli / qoderclicn status -o json`，旧版不支持 `-o json` 时自动回退到纯文本 `status`。
 * 任何命令执行失败均返回 `null`，确保不影响旧版 CLI 通过 `--sdk` 路径继续读取。
 */
export async function readQoderCliStatus(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = DEFAULT_STATUS_TIMEOUT_MS,
  runner?: QoderStatusRunner,
  runtime: QoderSpawnRuntime = {},
): Promise<QoderStatusSnapshot | null> {
  const execStatus: QoderStatusRunner =
    runner ??
    ((prog, runArgs, runEnv, runTimeoutMs) =>
      defaultRunStatusCommand(prog, runArgs, runEnv, runTimeoutMs, runtime))
  const deadline = Date.now() + timeoutMs
  const runOnce = async (extraArgs: string[]): Promise<QoderCommandOutput | null> => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return null
    try {
      return await execStatus(command, [...args, ...extraArgs], env, remaining)
    } catch {
      return null
    }
  }

  const jsonRun = await runOnce(['status', '-o', 'json'])
  if (jsonRun) {
    const parsed = parseQoderStatusOutput(jsonRun)
    if (parsed) return parsed
  }

  const plainRun = await runOnce(['status'])
  return plainRun ? parseQoderStatusOutput(plainRun) : null
}

function mergeQoderAccountAndUsage(
  status: QoderStatusSnapshot | null,
  usage: VendorUsage,
): VendorUsage {
  if (!status?.account) return usage
  if (status.account.kind !== 'account') {
    return { ...usage, account: status.account }
  }
  const tier = usage.tier ?? status.tier
  if (!tier) return { ...usage, account: status.account }
  const label = status.account.email
    ? tier
    : status.username
      ? `${tier} · ${status.username}`
      : tier
  return {
    ...usage,
    tier,
    account: { ...status.account, label },
  }
}

function firstTime(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = time(value)
    if (parsed !== null && parsed > 0) return parsed
  }
  return null
}

interface ParsedResourcePack {
  limit: PlanLimit | null
  fallbackBalance: ProviderBalance | null
  remaining: number | null
}

function parseResourcePack(
  raw: unknown,
  config: {
    window: string
    label: string
    balanceLabel: string
    fallbackUnit: string
    now: number
  },
): ParsedResourcePack {
  const pack = object(raw)
  if (!pack || booleanFlag(pack.available) === false) {
    return { limit: null, fallbackBalance: null, remaining: null }
  }

  const rawTotal = number(
    pack.total ??
      pack.cap ??
      pack.limit ??
      pack.credits_total ??
      pack.total_credits ??
      pack.totalCredits ??
      pack.creditsTotal,
  )
  const rawUsed = number(
    pack.used ?? pack.credits_used ?? pack.used_credits ?? pack.usedCredits ?? pack.consumed,
  )
  const rawRemaining = number(
    pack.remaining ?? pack.credits_remaining ?? pack.remaining_credits ?? pack.remainingCredits,
  )
  const packUnit = nonEmptyString(pack.unit) ?? config.fallbackUnit
  const packResetsAt = firstTime(
    pack.reset_at,
    pack.resetAt,
    pack.resets_at,
    pack.resetsAt,
    pack.expires_at,
    pack.expiresAt,
  )

  const total =
    rawTotal !== null && rawTotal > 0
      ? rawTotal
      : rawUsed !== null &&
          rawRemaining !== null &&
          rawUsed >= 0 &&
          rawRemaining >= 0 &&
          rawUsed + rawRemaining > 0
        ? rawUsed + rawRemaining
        : null

  if (total !== null) {
    let used: number | null =
      rawUsed !== null
        ? Math.max(0, rawUsed)
        : rawRemaining !== null
          ? Math.max(0, total - Math.max(0, rawRemaining))
          : null
    if (used === null) {
      const percent = number(
        pack.percentage ??
          pack.usagePercentage ??
          pack.usage_percentage ??
          pack.usedPercent ??
          pack.used_percent,
      )
      if (percent !== null) {
        used = Math.round((Math.max(0, Math.min(100, percent)) / 100) * total)
      }
    }
    if (used !== null) {
      const remaining =
        rawRemaining !== null ? Math.max(0, rawRemaining) : Math.max(0, total - used)
      return {
        limit: amountLimit(
          config.window,
          config.label,
          used,
          total,
          packUnit,
          config.now,
          packResetsAt,
        ),
        fallbackBalance: null,
        remaining,
      }
    }
  }

  if (rawRemaining !== null && rawRemaining > 0) {
    return {
      limit: null,
      fallbackBalance: balance(config.balanceLabel, rawRemaining, packUnit, packResetsAt),
      remaining: rawRemaining,
    }
  }

  return {
    limit: null,
    fallbackBalance: null,
    remaining: rawRemaining !== null ? Math.max(0, rawRemaining) : null,
  }
}

function pickLocalizedI18nText(map: Record<string, unknown>, locale: string): string | null {
  const lower = locale.toLowerCase()
  const entries = Object.entries(map)
  const findByKeys = (candidates: readonly string[]): string | null => {
    for (const candidate of candidates) {
      const target = candidate.toLowerCase()
      const hit = entries.find(([key]) => key.toLowerCase() === target)
      if (hit) {
        const text = nonEmptyString(hit[1])
        if (text) return text
      }
    }
    return null
  }
  const findByPrefix = (prefix: string): string | null => {
    for (const [key, val] of entries) {
      if (!key.toLowerCase().startsWith(prefix)) continue
      const text = nonEmptyString(val)
      if (text) return text
    }
    return null
  }

  if (lower.startsWith('zh')) {
    const zh = findByKeys(['zh-CN', 'zh-Hans', 'zh']) ?? findByPrefix('zh')
    if (zh) return zh
  } else {
    const en = findByKeys(['en-US', 'en']) ?? findByPrefix('en')
    if (en) return en
  }

  const enFallback = findByKeys(['en-US', 'en']) ?? findByPrefix('en')
  if (enFallback) return enFallback
  for (const [, val] of entries) {
    const text = nonEmptyString(val)
    if (text) return text
  }
  return null
}

function dedicatedPackageLabel(pkg: Record<string, unknown>): string {
  const labels = pkg.displayLabels ?? pkg.display_labels
  if (Array.isArray(labels)) {
    for (const item of labels) {
      const entry = object(item)
      if (!entry) continue
      if (nonEmptyString(entry.dimension)?.toLowerCase() !== 'title') continue
      const i18nMap = object(entry.valueI18n ?? entry.value_i18n)
      if (i18nMap) {
        const localized = pickLocalizedI18nText(i18nMap, currentLocale())
        if (localized) return localized
      }
      const rawValue = nonEmptyString(entry.value)
      if (rawValue) return rawValue
    }
  }
  return nonEmptyString(pkg.title) ?? nonEmptyString(pkg.name) ?? 'Dedicated credits'
}

function parseDedicatedResourcePackages(raw: unknown, fallbackUnit: string): ProviderBalance[] {
  if (!Array.isArray(raw)) return []
  const balances: ProviderBalance[] = []
  const seenIds = new Set<string>()
  const seenKeys = new Set<string>()

  for (const item of raw) {
    const pkg = object(item)
    if (!pkg || booleanFlag(pkg.available) !== true) continue
    const pkgId = nonEmptyString(pkg.id)
    if (pkgId) {
      if (seenIds.has(pkgId)) continue
      seenIds.add(pkgId)
    }

    const rawTotal = number(
      pkg.total ??
        pkg.cap ??
        pkg.limit ??
        pkg.credits_total ??
        pkg.total_credits ??
        pkg.totalCredits ??
        pkg.creditsTotal,
    )
    const rawUsed = number(
      pkg.used ?? pkg.credits_used ?? pkg.used_credits ?? pkg.usedCredits ?? pkg.consumed,
    )
    const rawRemaining = number(
      pkg.remaining ?? pkg.credits_remaining ?? pkg.remaining_credits ?? pkg.remainingCredits,
    )
    const total =
      rawTotal !== null && rawTotal > 0
        ? rawTotal
        : rawUsed !== null &&
            rawRemaining !== null &&
            rawUsed >= 0 &&
            rawRemaining >= 0 &&
            rawUsed + rawRemaining > 0
          ? rawUsed + rawRemaining
          : null
    if (total === null || total <= 0) continue

    const remaining =
      rawRemaining !== null
        ? Math.max(0, rawRemaining)
        : rawUsed !== null
          ? Math.max(0, total - Math.max(0, rawUsed))
          : total
    const pkgUnit = nonEmptyString(pkg.unit) ?? fallbackUnit
    const expiresAt = firstTime(pkg.expires_at, pkg.expiresAt, pkg.reset_at, pkg.resetAt)

    let label = dedicatedPackageLabel(pkg)
    const pkgName = nonEmptyString(pkg.name)
    if (seenKeys.has(`${label}/${pkgUnit}`) && pkgName && pkgName !== label) {
      label = `${label} · ${pkgName}`
    }
    seenKeys.add(`${label}/${pkgUnit}`)
    balances.push(balance(label, remaining, pkgUnit, expiresAt))
  }

  return balances
}

export function parseQoderUsage(value: unknown, now: number): VendorUsage | null {
  const body = object(value)
  const usage =
    object(body?.accountUsage) ??
    object(body?.account_usage) ??
    object(body?.usage) ??
    object(body?.quotaInfo) ??
    object(body?.quota_info) ??
    object(body?.data) ??
    body
  if (!usage) return null
  const quota =
    object(usage.userQuota) ??
    object(usage.user_quota) ??
    object(usage.quota) ??
    object(usage.creditsQuota) ??
    object(usage.credits_quota) ??
    object(usage.monthlyQuota) ??
    object(usage.monthly_quota) ??
    usage
  if (!quota) return null

  const rawTotal = number(
    quota.total ??
      quota.credits_total ??
      quota.total_credits ??
      quota.totalCredits ??
      quota.creditsTotal ??
      quota.limit,
  )
  const remainingQuota = number(
    quota.remaining ?? quota.credits_remaining ?? quota.remaining_credits ?? quota.remainingCredits,
  )
  const rawUsed = number(
    quota.used ?? quota.credits_used ?? quota.used_credits ?? quota.usedCredits ?? quota.consumed,
  )
  const total =
    rawTotal !== null && rawTotal > 0
      ? rawTotal
      : rawTotal === null &&
          rawUsed !== null &&
          remainingQuota !== null &&
          rawUsed >= 0 &&
          remainingQuota >= 0 &&
          rawUsed + remainingQuota > 0
        ? rawUsed + remainingQuota
        : rawTotal
  const used =
    rawUsed ??
    (total !== null && remainingQuota !== null ? Math.max(0, total - remainingQuota) : null)

  const unit = nonEmptyString(quota.unit) ?? 'credits'
  const resetsAt = firstTime(
    quota.reset_at,
    quota.resetAt,
    quota.resets_at,
    quota.resetsAt,
    usage.reset_at,
    usage.resetAt,
    usage.next_reset,
    usage.nextReset,
    quota.expires_at,
    quota.expiresAt,
    usage.expires_at,
    usage.expiresAt,
  )

  let monthlyLimit: PlanLimit | null = null
  if (used !== null && total !== null && total > 0) {
    monthlyLimit = amountLimit('monthly', 'Monthly', used, total, unit, now, resetsAt)
  } else if (total === null) {
    const percent = number(
      usage.totalUsagePercentage ??
        usage.total_usage_percentage ??
        quota.usagePercentage ??
        quota.usage_percentage ??
        quota.usedPercent ??
        quota.used_percent,
    )
    if (percent !== null) {
      monthlyLimit = percentLimit('monthly', 'Monthly', percent, now, resetsAt)
    }
  }

  const addOn = parseResourcePack(usage.addOnQuota ?? usage.add_on_quota, {
    window: 'resource_pack',
    label: 'Resource pack',
    balanceLabel: 'Add-on credits',
    fallbackUnit: unit,
    now,
  })
  const orgPack = parseResourcePack(usage.orgResourcePackage ?? usage.org_resource_package, {
    window: 'org_resource_pack',
    label: 'Org resource pack',
    balanceLabel: 'Org resource pack',
    fallbackUnit: unit,
    now,
  })

  // Dedicated product/model packages are excluded from general fallback availability.
  const isQuotaExceeded = booleanFlag(usage.isQuotaExceeded ?? usage.is_quota_exceeded) === true
  const hasGeneralFallback =
    (addOn.remaining !== null && addOn.remaining > 0) ||
    (orgPack.remaining !== null && orgPack.remaining > 0)

  const limits: PlanLimit[] = []
  if (monthlyLimit) {
    if (monthlyLimit.state === 'reached' && !isQuotaExceeded && hasGeneralFallback) {
      monthlyLimit = { ...monthlyLimit, extraUsage: true }
    }
    limits.push(monthlyLimit)
  }
  if (addOn.limit) limits.push(addOn.limit)
  if (orgPack.limit) limits.push(orgPack.limit)

  const balances: ProviderBalance[] = []
  if (addOn.fallbackBalance) balances.push(addOn.fallbackBalance)
  if (orgPack.fallbackBalance) balances.push(orgPack.fallbackBalance)
  balances.push(
    ...parseDedicatedResourcePackages(
      usage.dedicatedResourcePackages ?? usage.dedicated_resource_packages,
      unit,
    ),
  )

  const tier = formatQoderPlan(
    usage.plan ??
      usage.plan_name ??
      usage.planName ??
      usage.user_type ??
      usage.userType ??
      usage.subscription_tier ??
      usage.subscriptionTier ??
      body?.plan ??
      body?.user_type ??
      body?.userType,
  )

  if (limits.length === 0 && balances.length === 0 && !tier) return null
  return { ...(tier ? { tier } : {}), limits, balances }
}

export async function readQoderUsage(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  now: number,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  runtime: QoderSpawnRuntime = {},
): Promise<VendorUsage | null> {
  const deadline = Date.now() + timeoutMs
  const handshakeTimeoutMs = Math.min(timeoutMs, Math.max(1, Math.floor(timeoutMs * 0.6)))
  let reply: unknown
  try {
    reply = await requestQoderControlUsage(
      command,
      args,
      env,
      timeoutMs,
      handshakeTimeoutMs,
      runtime,
    )
  } catch (error) {
    if (!(error instanceof LegacyProtocolFallback)) throw error
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw error.causeError
    try {
      reply = await requestOverStdio(
        command,
        args,
        env,
        [{ method: 'daemon.initialize' }, { method: 'daemon.get_usage_info' }],
        remainingMs,
        runtime,
      )
    } catch (legacyError) {
      if (
        error.reason === 'timeout' &&
        legacyError instanceof Error &&
        legacyError.message === t('usageRead.rpc.badFrame')
      ) {
        throw error.causeError
      }
      throw legacyError
    }
  }
  const parsed = parseQoderUsage(reply, now)
  if (parsed) return parsed
  const usageError = object(reply)?.usage_error
  if (typeof usageError === 'string' && usageError.trim()) {
    throw new Error(usageError.trim())
  }
  return null
}

/**
 * 解耦读取 Qoder / Qoder CN 的登录账号状态（`status -o json` / `status`）与套餐配额
 * （`--sdk` `daemon.get_usage_info`）：
 * - 先识别已登录身份；明确未登录时直接返回 `signedOut: true`；
 * - 额度读取失败或当前套餐（如 `personal_standard`）无正数额度时，不破坏已确认的账号身份。
 */
export async function readQoderStatus(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  now: number,
  options: ReadQoderStatusOptions = {},
): Promise<QoderStatusRead> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const statusTimeoutMs =
    options.statusTimeoutMs !== undefined
      ? Math.min(timeoutMs, Math.max(1, options.statusTimeoutMs))
      : Math.min(DEFAULT_STATUS_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs * 0.4)))
  const runtime: QoderSpawnRuntime = {
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
  }
  const deadline = Date.now() + timeoutMs
  const status = await readQoderCliStatus(
    command,
    args,
    env,
    statusTimeoutMs,
    options.runStatus,
    runtime,
  )

  if (status && !status.loggedIn) {
    return { account: null, usage: null, signedOut: true, quotaError: null }
  }

  const remainingMs = Math.max(1, deadline - Date.now())
  let usage: VendorUsage | null = null
  let quotaError: string | null = null
  try {
    usage = await readQoderUsage(command, [...args, '--sdk'], env, now, remainingMs, runtime)
  } catch (error) {
    quotaError = error instanceof Error ? error.message : String(error)
  }

  if (usage) {
    const merged = mergeQoderAccountAndUsage(status, usage)
    return {
      account: merged.account ?? status?.account ?? null,
      usage: merged,
      signedOut: false,
      quotaError: null,
    }
  }

  if (status?.account && !quotaError) {
    // 账号已确认登录且 daemon 正常返回但当前套餐无正数配额（例如个人免费/标准套餐）。
    return {
      account: status.account,
      usage: {
        account: status.account,
        ...(status.tier ? { tier: status.tier } : {}),
        limits: [],
        balances: [],
        authoritativeEmpty: true,
      },
      signedOut: false,
      quotaError: null,
    }
  }

  return {
    account: status?.account ?? null,
    usage: null,
    signedOut: false,
    quotaError,
  }
}
