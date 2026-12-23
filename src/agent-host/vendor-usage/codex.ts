// Codex's rate-limit reset credits and Enterprise usage supplement, read from the ChatGPT
// backend the Codex CLI itself asks (CLI 0.170.0+), with the ChatGPT sign-in the CLI keeps in its
// auth.json. The token is read in memory for the requests and dropped.

import { createHash } from 'node:crypto'
import path from 'node:path'
import type { PlanResets, ResetSpendCode } from '@shared/agent-host'
import { mapRateLimitsResponse, type MappedRateLimits } from '../codex/account'
import type {
  CreditsSnapshot,
  RateLimitSnapshot,
  RateLimitWindow,
  SpendControlLimitSnapshot,
} from '../codex/protocol'
import { t } from '../i18n'
import { number, object, time } from './common'
import {
  askVendor,
  parseSignIn,
  readSignInFile,
  UsageReadError,
  type SignInPlace,
} from './stored-sign-in'

const VENDOR = 'ChatGPT'
const ORIGIN = 'https://chatgpt.com'
export const CODEX_ORIGINS = [ORIGIN] as const
const API = `${ORIGIN}/backend-api/wham`

/** The CLI version these requests and replies were checked on. */
export const CODEX_RESETS_VERSION = '0.170.0'

/** The details are worth a short wait only: the count alone still shows. */
const DETAILS_MS = 4_000

const SPEND_CODES: readonly ResetSpendCode[] = [
  'reset',
  'nothing_to_reset',
  'no_credit',
  'already_redeemed',
]

/** Where a Codex read finds the sign-in: the CLI's own folder, and the version that asks. */
export interface CodexPlace extends SignInPlace {
  /** The CLI's folder: `CODEX_HOME`, or `.codex` in the home folder. */
  folder: string
  version: string
}

interface SignIn {
  token: string
  account: string
}

/** The claims of a JWT, unverified: only what the CLI itself reads from its own token. */
function claims(jwt: unknown): Record<string, unknown> | null {
  if (typeof jwt !== 'string') return null
  const payload = jwt.split('.')[1]
  if (!payload) return null
  try {
    return object(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
  } catch {
    return null
  }
}

/** The tokens in the CLI's auth.json; null when it keeps none there. */
async function storedTokens(folder: string): Promise<Record<string, unknown> | null> {
  const text = await readSignInFile(path.join(folder, 'auth.json'))
  return text === null ? null : object(object(parseSignIn(text))?.tokens)
}

/** The workspace the CLI's sign-in is for, by the vendor's own id. */
function workspaceOf(tokens: Record<string, unknown> | null): string | null {
  // 多工作空间（含 Enterprise）登录时，CLI 在 `tokens.account_id` 记录当前选中的工作空间 ID。
  const accountFromTokens =
    typeof tokens?.account_id === 'string' && tokens.account_id.trim()
      ? tokens.account_id.trim()
      : null
  const accountFromClaims = object(
    claims(tokens?.id_token)?.['https://api.openai.com/auth'],
  )?.chatgpt_account_id
  return (
    accountFromTokens ??
    (typeof accountFromClaims === 'string' && accountFromClaims.trim()
      ? accountFromClaims.trim()
      : null)
  )
}

/**
 * `AgentAccount.id` of the sign-in: a hash of the email and the workspace, since an email may have
 * several workspaces and a workspace several members. Null when the folder keeps no sign-in of
 * `email`, as with one in the system's credential store; the email alone tells the account then.
 */
export async function readCodexAccountId(
  folder: string | null,
  email: string | null,
): Promise<string | null> {
  const owner = email?.trim().toLowerCase()
  if (!folder || !owner) return null
  try {
    const tokens = await storedTokens(folder)
    const workspace = workspaceOf(tokens)
    if (!workspace) return null
    const signedIn = claims(tokens?.id_token)?.email
    // A file left from before the sign-in moved elsewhere may be another account's.
    if (typeof signedIn === 'string' && signedIn.trim().toLowerCase() !== owner) return null
    return createHash('sha256').update(['codex', owner, workspace].join('\0')).digest('hex')
  } catch {
    return null
  }
}

/** The ChatGPT sign-in the CLI keeps; null when it keeps none there, as on an API key. */
async function signIn(place: CodexPlace): Promise<SignIn | null> {
  const tokens = await storedTokens(place.folder)
  const token = typeof tokens?.access_token === 'string' ? tokens.access_token.trim() : ''
  const account = workspaceOf(tokens)
  if (!token || !account) return null
  return { token, account }
}

function ask(
  signedIn: SignIn,
  place: CodexPlace,
  request: { path: string; body?: string; timeoutMs?: number },
): Promise<unknown> {
  return askVendor(
    {
      vendor: VENDOR,
      origins: CODEX_ORIGINS,
      url: `${API}${request.path}`,
      method: request.body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${signedIn.token}`,
        'chatgpt-account-id': signedIn.account,
        originator: 'codex_cli_rs',
        'user-agent': `codex_cli_rs/${place.version}`,
        ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(request.body === undefined ? {} : { body: request.body }),
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    },
    place,
  )
}

function stringOrNumberText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function parseWhamWindow(raw: unknown, now: number): RateLimitWindow | null {
  const win = object(raw)
  if (!win) return null
  const usedPercent = number(win.used_percent ?? win.usedPercent)
  if (usedPercent === null) return null
  const windowSeconds = number(win.limit_window_seconds ?? win.limitWindowSeconds)
  const windowMins =
    windowSeconds !== null && windowSeconds > 0
      ? Math.round(windowSeconds / 60)
      : number(win.window_duration_mins ?? win.windowDurationMins)
  const resetAtMs = time(win.reset_at ?? win.resets_at ?? win.resetsAt)
  const resetAfterSeconds = number(win.reset_after_seconds ?? win.resetAfterSeconds)
  const resetsAt =
    resetAtMs !== null
      ? Math.floor(resetAtMs / 1000)
      : resetAfterSeconds !== null && resetAfterSeconds > 0
        ? Math.floor(now / 1000) + Math.round(resetAfterSeconds)
        : null
  return {
    usedPercent,
    windowDurationMins: windowMins !== null && windowMins > 0 ? windowMins : null,
    resetsAt,
  }
}

function parseWhamCredits(raw: unknown): CreditsSnapshot | null {
  const credits = object(raw)
  if (!credits) return null
  const hasCredits = credits.has_credits === true || credits.hasCredits === true
  const unlimited = credits.unlimited === true
  const balance = stringOrNumberText(credits.balance)
  const overageLimitReached =
    credits.overage_limit_reached === true || credits.overageLimitReached === true
  return {
    hasCredits,
    unlimited,
    balance,
    ...(overageLimitReached ? { overageLimitReached } : {}),
  }
}

function parseWhamSpendControl(raw: unknown): {
  reached: boolean | null
  individualLimit: SpendControlLimitSnapshot | null
} {
  const control = object(raw)
  if (!control) return { reached: null, individualLimit: null }
  const reached = typeof control.reached === 'boolean' ? control.reached : null
  const individual = object(control.individual_limit ?? control.individualLimit)
  if (!individual) return { reached, individualLimit: null }

  const limitText = stringOrNumberText(individual.limit)
  let usedText = stringOrNumberText(individual.used)
  const limitNum = number(individual.limit)
  const remainingNum = number(individual.remaining)
  if (usedText === null && limitNum !== null && remainingNum !== null && limitNum >= remainingNum) {
    usedText = String(Math.max(0, limitNum - remainingNum))
  }
  const usedNum = number(usedText)
  let remainingPercent = number(individual.remaining_percent ?? individual.remainingPercent)
  if (remainingPercent === null) {
    const usedPercent = number(individual.used_percent ?? individual.usedPercent)
    if (usedPercent !== null) {
      remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent))
    } else if (usedNum !== null && limitNum !== null && limitNum > 0) {
      remainingPercent = Math.max(0, Math.min(100, Math.round((1 - usedNum / limitNum) * 100)))
    }
  }
  if (remainingPercent === null) return { reached, individualLimit: null }

  const resetMs = time(individual.reset_at ?? individual.resets_at ?? individual.resetsAt)
  const unit =
    typeof individual.unit === 'string' && individual.unit.trim() ? individual.unit.trim() : null
  return {
    reached,
    individualLimit: {
      unit,
      limit: limitText ?? '',
      used: usedText ?? '',
      remainingPercent,
      resetsAt: resetMs === null ? null : Math.floor(resetMs / 1000),
    },
  }
}

/** `/backend-api/wham/usage` 解析出的套餐标识、窗口限额与余额补充信息。 */
export interface CodexWhamUsage extends MappedRateLimits {
  planType: string | null
}

/** 解析 `/backend-api/wham/usage` 响应中的企业版与通用限额、消费控制及积分余额。 */
export function parseCodexWhamUsage(usage: unknown, now: number): CodexWhamUsage | null {
  const root = object(usage)
  if (!root) return null
  const planType =
    typeof root.plan_type === 'string' && root.plan_type.trim()
      ? root.plan_type.trim()
      : typeof root.planType === 'string' && root.planType.trim()
        ? root.planType.trim()
        : null
  const rateLimit = object(root.rate_limit ?? root.rateLimit)
  const allowed = typeof rateLimit?.allowed === 'boolean' ? rateLimit.allowed : null
  const limitReached =
    typeof rateLimit?.limit_reached === 'boolean'
      ? rateLimit.limit_reached
      : typeof rateLimit?.limitReached === 'boolean'
        ? rateLimit.limitReached
        : null
  const credits = parseWhamCredits(root.credits)
  const spendControl = parseWhamSpendControl(root.spend_control ?? root.spendControl)
  const reachedType =
    typeof root.rate_limit_reached_type === 'string'
      ? root.rate_limit_reached_type
      : typeof root.rateLimitReachedType === 'string'
        ? root.rateLimitReachedType
        : null
  const additional = Array.isArray(root.additional_rate_limits) ? root.additional_rate_limits : []

  if (
    planType === null &&
    rateLimit === null &&
    credits === null &&
    spendControl.individualLimit === null &&
    spendControl.reached === null &&
    additional.length === 0
  ) {
    return null
  }

  const primarySnapshot: RateLimitSnapshot = {
    limitId: 'codex',
    limitName: null,
    planType,
    primary: parseWhamWindow(rateLimit?.primary_window ?? rateLimit?.primaryWindow, now),
    secondary: parseWhamWindow(rateLimit?.secondary_window ?? rateLimit?.secondaryWindow, now),
    ...(credits ? { credits } : {}),
    ...(spendControl.individualLimit ? { individualLimit: spendControl.individualLimit } : {}),
    ...(spendControl.reached !== null ? { spendControlReached: spendControl.reached } : {}),
    ...(reachedType ? { rateLimitReachedType: reachedType } : {}),
    ...(allowed !== null ? { allowed } : {}),
    ...(limitReached !== null ? { limitReached } : {}),
  }

  const byId: Record<string, RateLimitSnapshot | undefined> = { codex: primarySnapshot }
  for (const rawEntry of additional) {
    const entry = object(rawEntry)
    if (!entry) continue
    const entryRateLimit = object(entry.rate_limit ?? entry.rateLimit)
    const entryAllowed =
      typeof entryRateLimit?.allowed === 'boolean' ? entryRateLimit.allowed : null
    const entryLimitReached =
      typeof entryRateLimit?.limit_reached === 'boolean'
        ? entryRateLimit.limit_reached
        : typeof entryRateLimit?.limitReached === 'boolean'
          ? entryRateLimit.limitReached
          : null
    const limitId =
      typeof entry.metered_feature === 'string' && entry.metered_feature.trim()
        ? entry.metered_feature.trim()
        : typeof entry.limit_id === 'string' && entry.limit_id.trim()
          ? entry.limit_id.trim()
          : typeof entry.limitId === 'string' && entry.limitId.trim()
            ? entry.limitId.trim()
            : typeof entry.limit_name === 'string' && entry.limit_name.trim()
              ? entry.limit_name.trim()
              : null
    if (!limitId) continue
    const limitName =
      typeof entry.limit_name === 'string' && entry.limit_name.trim()
        ? entry.limit_name.trim()
        : typeof entry.limitName === 'string' && entry.limitName.trim()
          ? entry.limitName.trim()
          : null
    byId[limitId] = {
      limitId,
      limitName,
      planType,
      primary: parseWhamWindow(
        entryRateLimit?.primary_window ?? entryRateLimit?.primaryWindow,
        now,
      ),
      secondary: parseWhamWindow(
        entryRateLimit?.secondary_window ?? entryRateLimit?.secondaryWindow,
        now,
      ),
      ...(entryAllowed !== null ? { allowed: entryAllowed } : {}),
      ...(entryLimitReached !== null ? { limitReached: entryLimitReached } : {}),
    }
  }

  const mapped = mapRateLimitsResponse(
    {
      rateLimits: primarySnapshot,
      rateLimitsByLimitId: Object.keys(byId).length > 1 ? byId : null,
    },
    now,
    // ChatGPT wham/usage 省略 spend_control.individual_limit.unit 时默认按 credit 计价（对齐官方 Codex CLI）。
    { defaultSpendUnit: 'credits' },
  )
  return {
    planType,
    ...mapped,
    authoritativeSpendControl: true,
  }
}

/** How many credits the account holds, from its usage; null when the reply names none. */
export function parseCodexResetCount(usage: unknown): number | null {
  const count = number(object(object(usage)?.rate_limit_reset_credits)?.available_count)
  return count !== null && Number.isInteger(count) && count >= 0 ? count : null
}

/**
 * The available credits, the soonest to run out first and those that never do last. Null when
 * the reply cannot be read or lists another number of them than `count`: while one is being spent
 * the two disagree, and a wrong expiry must not be paired with a credit.
 */
export function parseCodexResetCredits(reply: unknown, count: number): PlanResets['each'] | null {
  const listed = object(reply)?.credits
  if (!Array.isArray(listed)) return null
  const each: NonNullable<PlanResets['each']> = []
  for (const item of listed) {
    const credit = object(item)
    if (credit?.status !== 'available') continue
    if (typeof credit.id !== 'string' || !credit.id) return null
    const until = credit.expires_at === null ? null : time(credit.expires_at)
    if (credit.expires_at !== null && until === null) return null
    each.push({ id: credit.id, until })
  }
  if (each.length !== count) return null
  return each.sort((a, b) =>
    a.until === null ? (b.until === null ? 0 : 1) : b.until === null ? -1 : a.until - b.until,
  )
}

/** What a read of the credits found, and how the read of their expiries went. */
export interface CodexResetsRead {
  resets: PlanResets | null
  details: 'read' | 'failed' | 'sign-in-expired'
  /** 同一次 `/backend-api/wham/usage` 返回的企业版/通用限额与余额补充。 */
  usage?: CodexWhamUsage
}

/**
 * Reads the credits the account holds: their number from the usage read, then each one's expiry,
 * asked only when there are any. Null when the CLI keeps no ChatGPT sign-in. A failed details read
 * leaves the number alone, its expiries unknown.
 */
export async function readCodexResets(place: CodexPlace): Promise<CodexResetsRead | null> {
  const signedIn = await signIn(place)
  if (!signedIn) return null
  const rawUsage = await ask(signedIn, place, { path: '/usage' })
  const usage = parseCodexWhamUsage(rawUsage, place.now)
  const count = parseCodexResetCount(rawUsage)
  if (count === null) {
    // 企业版工作空间通常不返回 `rate_limit_reset_credits`，只要 usage 本身合法即正常收敛。
    if (usage !== null) return { resets: null, details: 'read', usage }
    throw new UsageReadError(t('usageRead.noResets', { vendor: VENDOR }))
  }
  if (count === 0) {
    return {
      resets: { count, each: [], observedAt: place.now },
      details: 'read',
      ...(usage ? { usage } : {}),
    }
  }
  let each: PlanResets['each'] | null = null
  let expired = false
  try {
    each = parseCodexResetCredits(
      await ask(signedIn, place, { path: '/rate-limit-reset-credits', timeoutMs: DETAILS_MS }),
      count,
    )
  } catch (error) {
    if (!(error instanceof UsageReadError)) throw error
    expired = error.status === 401
  }
  return {
    resets: { count, ...(each ? { each } : {}), observedAt: place.now },
    details: each ? 'read' : expired ? 'sign-in-expired' : 'failed',
    ...(usage ? { usage } : {}),
  }
}

/**
 * Spends one credit, which cannot be undone. `requestId` is the vendor's idempotency key: asking
 * again with the same one spends the same credit, never a second.
 */
export async function spendCodexReset(
  place: CodexPlace,
  creditId: string,
  requestId: string,
): Promise<ResetSpendCode> {
  const signedIn = await signIn(place)
  if (!signedIn) throw new UsageReadError(t('usageRead.notSignedIn', { vendor: VENDOR }))
  const reply = await ask(signedIn, place, {
    path: '/rate-limit-reset-credits/consume',
    body: JSON.stringify({ credit_id: creditId, redeem_request_id: requestId }),
  })
  const code = object(reply)?.code
  const known = SPEND_CODES.find((item) => item === code)
  if (!known) throw new UsageReadError(t('usageRead.unknownAnswer', { vendor: VENDOR }))
  return known
}
