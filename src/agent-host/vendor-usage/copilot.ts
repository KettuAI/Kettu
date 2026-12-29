import { createHash } from 'node:crypto'
import type { AgentAccount } from '@shared/agent-host'
import { amountLimit, number, object, percentLimit, time, type VendorUsage } from './common'
import { isInvalidParamsError, isMethodNotFoundError, requestBatchOverStdio } from './stdio-rpc'

/** 官方 Copilot SDK 启动 stdio JSON-RPC 服务所需的无头参数。 */
export const COPILOT_RPC_ARGS = ['--headless', '--no-auto-update', '--stdio'] as const

const DEFAULT_COPILOT_TIMEOUT_MS = 20_000
const COPILOT_CLIENT_NAME = 'Kettu'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const STDERR_SECRET_PATTERN =
  /\b(?:gh[pouasr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{8,})\b|Bearer\s+\S+/gi
const MAX_STDERR_LOG_CHARS = 300

/** 清理 Copilot RPC 子进程 stderr 诊断文本：脱敏常见凭据并压成定长单行。 */
export function sanitizeCopilotStderr(stderr: string): string {
  const cleaned = stderr.replace(STDERR_SECRET_PATTERN, '<redacted>').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= MAX_STDERR_LOG_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_STDERR_LOG_CHARS)}…`
}

export interface CopilotAuthSnapshot {
  account: AgentAccount | null
  signedOut: boolean
  /** `authInfo.copilotUser` 透传对象（不含凭据），必要时可作为配额快照回退来源。 */
  copilotUser: Record<string, unknown> | null
}

export interface CopilotStatusRead {
  usage: VendorUsage | null
  account: AgentAccount | null
  signedOut: boolean
  quotaError: string | null
  stderr: string
}

export interface CopilotStatusOptions {
  timeoutMs?: number
  appVersion?: string
}

function resolveCopilotOptions(timeoutOrOptions?: number | CopilotStatusOptions): {
  timeoutMs: number
  appVersion?: string
} {
  if (typeof timeoutOrOptions === 'number') {
    return { timeoutMs: timeoutOrOptions }
  }
  return {
    timeoutMs: timeoutOrOptions?.timeoutMs ?? DEFAULT_COPILOT_TIMEOUT_MS,
    appVersion: timeoutOrOptions?.appVersion,
  }
}

/**
 * 构造新版 GitHub Copilot CLI（1.0.112+ / 1.0.121+）`connect` 握手请求参数。
 * 官方协议仅接受 `editorName` / `editorVersion` / `extensionName` / `extensionVersion`。
 */
export function buildCopilotConnectParams(appVersion?: string): Record<string, unknown> {
  const version = nonEmptyString(appVersion)
  const clientInfo: Record<string, string> = { editorName: COPILOT_CLIENT_NAME }
  if (version) clientInfo.editorVersion = version
  return {
    clientInfo,
    supportedTaskKinds: ['agent'],
  }
}

/** 构造旧版 `clientInfo: { name, version }` 结构的兼容回退参数。 */
function buildLegacyCopilotConnectParams(appVersion?: string): Record<string, unknown> {
  const version = nonEmptyString(appVersion)
  const clientInfo: Record<string, string> = { name: COPILOT_CLIENT_NAME }
  if (version) clientInfo.version = version
  return {
    clientInfo,
    supportedTaskKinds: ['agent'],
  }
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** 将 Copilot 套餐标识或 SKU 规整为易读名称。 */
function formatCopilotPlan(planValue: unknown, skuValue: unknown): string | null {
  const rawPlan = nonEmptyString(planValue)?.toLowerCase() ?? ''
  const rawSku = nonEmptyString(skuValue)?.toLowerCase() ?? ''
  const combined = rawPlan || rawSku
  if (!combined) return null
  if (
    rawPlan === 'free' ||
    rawPlan === 'free_limited' ||
    rawSku.includes('free_limited') ||
    rawSku.includes('copilot_free')
  ) {
    return 'Copilot Free'
  }
  if (
    rawPlan === 'pro_plus' ||
    rawPlan === 'individual_pro_plus' ||
    rawPlan === 'pro+' ||
    rawSku.includes('pro_plus')
  ) {
    return 'Copilot Pro+'
  }
  if (
    rawPlan === 'individual' ||
    rawPlan === 'pro' ||
    rawPlan === 'individual_pro' ||
    rawSku.includes('individual_pro')
  ) {
    return 'Copilot Pro'
  }
  if (rawPlan === 'business' || rawSku.includes('business')) {
    return 'Copilot Business'
  }
  if (rawPlan === 'enterprise' || rawSku.includes('enterprise')) {
    return 'Copilot Enterprise'
  }
  if (!rawPlan) return null
  const titled = rawPlan
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
  return titled.toLowerCase().startsWith('copilot') ? titled : `Copilot ${titled}`
}

/** 构造启动 Copilot stdio RPC 的参数列表，移除 `--acp` 并去重补齐官方无头参数。 */
export function copilotRpcArgs(baseArgs: string[]): string[] {
  const cleaned = baseArgs.filter((arg) => arg !== '--acp')
  const result = [...cleaned]
  for (const flag of COPILOT_RPC_ARGS) {
    if (!result.includes(flag)) result.push(flag)
  }
  return result
}

/**
 * 解析 `account.getCurrentAuth` 响应中的非敏感展示信息（套餐、登录方式与用户名/邮箱）。
 * 严禁读取、保留或透传 `token`、`apiKey`、`hmac` 等凭据字段。
 */
export function parseCopilotAuth(value: unknown): CopilotAuthSnapshot | null {
  const body = object(value)
  if (!body) return null
  const authInfo = object(body.authInfo)
  if (!authInfo) {
    if ('authInfo' in body || 'authErrors' in body || Object.keys(body).length === 0) {
      return { account: null, signedOut: true, copilotUser: null }
    }
    return null
  }

  const type = nonEmptyString(authInfo.type)
  const copilotUser = object(authInfo.copilotUser)
  const rawLogin = nonEmptyString(authInfo.login) ?? nonEmptyString(copilotUser?.login)
  const cleanedLogin = rawLogin?.replace(/^@+/, '') ?? null
  const email = cleanedLogin && EMAIL_PATTERN.test(cleanedLogin) ? cleanedLogin : null
  const handle = cleanedLogin && !email ? `@${cleanedLogin}` : null
  const accountId = cleanedLogin
    ? createHash('sha256').update(['copilot', cleanedLogin.toLowerCase()].join('\0')).digest('hex')
    : undefined

  if (type === 'api-key') {
    return {
      account: {
        kind: 'api_key',
        label: 'API key',
        email,
        ...(accountId ? { id: accountId } : {}),
      },
      signedOut: false,
      copilotUser,
    }
  }

  const plan = formatCopilotPlan(copilotUser?.copilot_plan, copilotUser?.access_type_sku)
  if (plan) {
    return {
      account: {
        kind: 'account',
        label: handle ? `${plan} · ${handle}` : plan,
        email,
        ...(accountId ? { id: accountId } : {}),
      },
      signedOut: false,
      copilotUser,
    }
  }

  const envVar = nonEmptyString(authInfo.envVar)
  let source: string
  if (type === 'gh-cli') {
    source = 'GitHub CLI'
  } else if (type === 'env') {
    source = envVar ?? 'GitHub Token'
  } else if (
    type === 'token' ||
    type === 'token-provider' ||
    type === 'copilot-api-token' ||
    type === 'hmac'
  ) {
    source = 'GitHub Token'
  } else {
    source = 'GitHub'
  }

  if (!type && !handle && !email) return null
  return {
    account: {
      kind: 'external',
      label: handle ? `${source} · ${handle}` : source,
      email,
      ...(accountId ? { id: accountId } : {}),
    },
    signedOut: false,
    copilotUser,
  }
}

/**
 * 解析 Copilot 配额快照：同时兼容 Copilot SDK `account.getQuota` 的 camelCase 结构
 * （`quotaSnapshots` / `entitlementRequests` / `usedRequests` / `resetDate`）
 * 以及旧版/透传的 snake_case 结构（`quota_snapshots` / `entitlement` / `quota_remaining`）。
 */
export function parseCopilotQuota(value: unknown, now: number): VendorUsage | null {
  const body = object(value)
  if (!body) return null
  const quota =
    object(body.quotaSnapshots) ?? object(body.quota_snapshots) ?? object(body.quota) ?? body
  const premium = object(quota.premium_interactions) ?? object(quota.premiumRequests)
  const credits = object(quota.ai_credits) ?? object(quota.aiCredits)

  const isUnlimited = (snapshot: Record<string, unknown> | null): boolean => {
    if (!snapshot) return false
    if (snapshot.isUnlimitedEntitlement === true || snapshot.unlimited === true) return true
    const entitlement = number(snapshot.entitlementRequests ?? snapshot.entitlement)
    return entitlement !== null && entitlement < 0
  }

  const selected = premium && (!isUnlimited(premium) || !credits) ? premium : credits
  if (!selected) return null
  const unit = selected === credits ? 'credits' : 'requests'

  if (isUnlimited(selected)) {
    return { limits: [], balances: [], authoritativeEmpty: true }
  }

  const resetsAt = time(
    selected.resetDate ??
      selected.reset_date ??
      selected.quota_reset_at ??
      body.quota_reset_date_utc ??
      body.quota_reset_date ??
      body.resetDate,
  )
  const total = number(
    selected.entitlementRequests ?? selected.entitlement ?? selected.total ?? selected.limit,
  )
  const remainingPercent = number(selected.remainingPercentage ?? selected.percent_remaining)
  const used =
    number(selected.usedRequests ?? selected.used ?? selected.consumed) ??
    (() => {
      const remaining = number(selected.quota_remaining ?? selected.remaining)
      if (total !== null && remaining !== null) return Math.max(0, total - remaining)
      if (total !== null && total > 0 && remainingPercent !== null) {
        return Math.max(0, Math.min(total, Math.round(total * (1 - remainingPercent / 100))))
      }
      return null
    })()

  if (used !== null && total !== null && total > 0) {
    return {
      limits: [amountLimit('monthly', 'Monthly', used, total, unit, now, resetsAt)],
      balances: [],
    }
  }
  if (remainingPercent !== null) {
    return {
      limits: [percentLimit('monthly', 'Monthly', 100 - remainingPercent, now, resetsAt)],
      balances: [],
    }
  }
  return null
}

/**
 * 通过单次短生命周期 `--headless --no-auto-update --stdio` JSON-RPC 会话，
 * 一次性读取 GitHub Copilot 当前登录账号信息与月度套餐配额。
 */
export async function readCopilotStatus(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  now: number,
  timeoutOrOptions?: number | CopilotStatusOptions,
): Promise<CopilotStatusRead> {
  const { timeoutMs, appVersion } = resolveCopilotOptions(timeoutOrOptions)
  const { results, stderr } = await requestBatchOverStdio(
    command,
    copilotRpcArgs(args),
    env,
    [
      {
        method: 'connect',
        params: buildCopilotConnectParams(appVersion),
        fallbacks: [
          {
            method: 'connect',
            params: buildLegacyCopilotConnectParams(appVersion),
            when: isInvalidParamsError,
          },
          {
            method: 'connect',
            params: {},
            when: isInvalidParamsError,
          },
          {
            method: 'ping',
            params: {},
            when: (error) => isMethodNotFoundError(error) || isInvalidParamsError(error),
          },
        ],
      },
      { method: 'account.getCurrentAuth', params: {}, optional: true },
      { method: 'account.getQuota', params: {}, optional: true },
    ],
    timeoutMs,
  )

  const authStep = results[1]
  const quotaStep = results[2]
  const auth = authStep?.ok ? parseCopilotAuth(authStep.result) : null
  const quotaError = quotaStep && !quotaStep.ok ? quotaStep.error.message : null

  let usage: VendorUsage | null = null
  if (quotaStep?.ok) {
    usage = parseCopilotQuota(quotaStep.result, now)
  }
  if (!usage && auth?.copilotUser) {
    usage = parseCopilotQuota(auth.copilotUser, now)
  }

  const account = auth?.account ?? null
  if (usage && account) {
    usage = { ...usage, account }
  } else if (!usage && account?.kind === 'api_key') {
    // 非 GitHub BYOM API Key 认证无 Copilot 套餐配额，直接返回空配额与账号信息。
    usage = { account, limits: [], balances: [] }
  }

  return {
    usage,
    account,
    signedOut: auth?.signedOut === true && !usage,
    quotaError,
    stderr,
  }
}

/** 兼容入口：仅返回包含配额与账号信息的 `VendorUsage`。 */
export async function readCopilotQuota(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  now: number,
  timeoutOrOptions?: number | CopilotStatusOptions,
): Promise<VendorUsage | null> {
  const status = await readCopilotStatus(command, args, env, now, timeoutOrOptions)
  if (status.usage) return status.usage
  if (status.quotaError) throw new Error(status.quotaError)
  return null
}
