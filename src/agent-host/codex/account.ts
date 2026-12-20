// Codex 账号与套餐限额到 Kettu 领域模型的映射，套餐显示名与官方 Codex CLI / ChatGPT 保持同步。

import type { AgentAccount, PlanLimit, ProviderBalance } from '@shared/agent-host'
import { classifyTurnError, isNonLimitTurnError, windowParts } from '@shared/plan-limits'
import { matchesQuotaOrRateLimitErrorData } from '../errors'
import { t } from '../i18n'
import { isObject } from '../settings-file'
import type {
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  PlanType,
  RateLimitSnapshot,
  RateLimitWindow,
} from './protocol'

/** 官方 Codex CLI（0.174+）与 ChatGPT 订阅套餐枚举到展示名称的映射表。 */
const PLANS: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro 200',
  prolite: 'Pro 100',
  promax: 'Pro 500',
  team: 'Business',
  self_serve_business_prolite: 'Business Premium',
  self_serve_business_usage_based: 'Business',
  business: 'Enterprise',
  ent26: 'Enterprise',
  enterprise_cbp_automation: 'Enterprise (Automation)',
  enterprise_cbp_usage_based: 'Enterprise',
  enterprise: 'Enterprise',
  hc: 'Enterprise',
  edu: 'Edu',
  education: 'Education',
  edu_plus: 'Edu Plus',
  edu_pro: 'Edu Pro',
  sci: 'Academic Researchers',
  sci_plus: 'Academic Researchers Plus',
}

/** 将协议层 `planType` 规范化为展示名称；未知或空值返回 null。 */
export function planName(plan: PlanType | null | undefined): string | null {
  const normalized = plan?.trim().toLowerCase()
  if (!normalized || normalized === 'unknown') return null
  if (PLANS[normalized]) return PLANS[normalized]
  // 兼容未来新增的企业版 CBP 套餐变体（如 `enterprise_cbp_*`），统一归为 Enterprise。
  if (normalized.startsWith('enterprise_cbp_')) return 'Enterprise'
  // 未来新增的下划线风格枚举兜底转成空格分隔的首字母大写名称，避免直接暴露原始键名。
  return normalized
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** 将协议层 `planType` 拼接为完整的 ChatGPT 账号套餐标签（如 `ChatGPT Pro 200`）。 */
export function chatGptPlanLabel(plan: PlanType | null | undefined): string {
  const named = planName(plan)
  return named ? `ChatGPT ${named}` : 'ChatGPT'
}

export function mapAccount(response: GetAccountResponse): AgentAccount {
  const account = response.account
  if (!account) {
    return response.requiresOpenaiAuth
      ? { kind: 'none', label: t('codex.account.none'), email: null }
      : { kind: 'gateway', label: t('codex.account.gateway'), email: null }
  }
  switch (account.type) {
    case 'chatgpt':
      return { kind: 'account', label: chatGptPlanLabel(account.planType), email: account.email }
    case 'apiKey':
      return { kind: 'api_key', label: t('codex.account.apiKey'), email: null }
    case 'amazonBedrock':
      return { kind: 'external', label: 'AWS Bedrock', email: null }
    case 'gcp':
      return { kind: 'external', label: 'Google Cloud', email: null }
    default:
      return { kind: 'external', label: (account as { type: string }).type, email: null }
  }
}

const BUILTIN_NO_OPENAI_AUTH_PROVIDERS = new Set(['ollama', 'lmstudio'])

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * Resolves a non-OpenAI gateway account directly from Codex's parsed `config.toml` when the
 * active provider does not require OpenAI auth (explicit `requires_openai_auth = false` on the
 * active `[model_providers.<key>]` section, a custom provider section with a `base_url` that does
 * not set `requires_openai_auth = true`, or a built-in local provider such as `ollama`).
 */
export function configuredCodexAccount(config: Record<string, unknown>): AgentAccount | null {
  const profileName = nonEmptyString(config.profile)
  const profiles = isObject(config.profiles) ? config.profiles : null
  const activeProfile =
    profileName && profiles && isObject(profiles[profileName]) ? profiles[profileName] : null

  const provider =
    nonEmptyString(activeProfile?.model_provider) ??
    nonEmptyString(config.model_provider) ??
    'openai'
  const providers = isObject(config.model_providers) ? config.model_providers : null
  const providerEntry = providers && isObject(providers[provider]) ? providers[provider] : null

  if (providerEntry?.requires_openai_auth === true) return null
  if (providerEntry?.requires_openai_auth === false) {
    return { kind: 'gateway', label: t('codex.account.gateway'), email: null }
  }
  if (provider !== 'openai') {
    if (providerEntry && nonEmptyString(providerEntry.base_url) !== null) {
      return { kind: 'gateway', label: t('codex.account.gateway'), email: null }
    }
    if (!providerEntry && BUILTIN_NO_OPENAI_AUTH_PROVIDERS.has(provider.toLowerCase())) {
      return { kind: 'gateway', label: t('codex.account.gateway'), email: null }
    }
  }
  return null
}

const DAY_MINUTES = 24 * 60
const DEFAULT_POOL = 'codex'
const SAME_RESET_MS = 60_000

/** 限额映射选项，用于区分 app-server 与 `/backend-api/wham/usage` 的默认消费单位约定。 */
export interface MapRateLimitsOptions {
  /** 当 `individualLimit.unit` 缺失且金额字符串未携带货币符号时的兜底单位。 */
  defaultSpendUnit?: string
}

/** 单次或整包限额快照映射后的完整结果（包含窗口限额与余额条目）。 */
export interface MappedRateLimits {
  limits: PlanLimit[]
  balances: ProviderBalance[]
  /** 快照中是否显式携带了非空的 `credits` 对象，用于区分权威空余额与稀疏推送。 */
  hasCreditsField: boolean
  /** Snapshot explicitly confirms usable credits (positive balance or unlimited, not depleted/capped). */
  creditsAvailable?: boolean
  /** Snapshot explicitly confirms credits cannot cover overage (none, zero, depleted, or spend-capped). */
  creditsUnavailable?: boolean
  /** 快照是否显式表明计划已被速率限制阻断（如 wham/usage `allowed === false` 或 `limit_reached === true`）。 */
  planBlocked?: boolean
  /** 快照是否来自权威的完整 usage 响应（如 `/backend-api/wham/usage`），缺失消费上限时可清理旧的月限残留。 */
  authoritativeSpendControl?: boolean
}

interface ParsedAmount {
  value: number
  inferredUnit: 'USD' | 'credits' | null
}

/** 解析 Codex 返回的数字或金额/积分字符串（支持逗号、US$/$、USD 及 credits 后缀）。 */
function parseAmountString(raw: unknown): ParsedAmount | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? { value: raw, inferredUnit: null } : null
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let inferredUnit: 'USD' | 'credits' | null = null
  if (/^(?:US\$|\$|USD\b)/i.test(trimmed) || /\bUSD$/i.test(trimmed)) {
    inferredUnit = 'USD'
  } else if (/\bcredits?$/i.test(trimmed)) {
    inferredUnit = 'credits'
  }
  const cleaned = trimmed
    .replace(/^(?:US\$|\$|USD\s*)/i, '')
    .replace(/\s*(?:USD|credits?)$/i, '')
    .replace(/,/g, '')
    .trim()
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null
  const value = Number(cleaned)
  return Number.isFinite(value) && value >= 0 ? { value, inferredUnit } : null
}

function resolveSpendUnit(
  rawUnit: string | null | undefined,
  inferred: 'USD' | 'credits' | null,
  fallbackUnit: string,
): string {
  if (typeof rawUnit === 'string' && rawUnit.trim()) {
    const trimmed = rawUnit.trim()
    const lower = trimmed.toLowerCase()
    if (lower === 'usd' || lower === 'dollar' || lower === 'dollars' || lower === '$') return 'USD'
    if (lower === 'credit' || lower === 'credits') return 'credits'
    if (/^[a-z]{3}$/.test(lower)) return lower.toUpperCase()
    return trimmed
  }
  return inferred ?? fallbackUnit
}

function toResetsAtMs(raw: number | null | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
  return raw < 1e12 ? raw * 1000 : raw
}

function sameResetWindow(a: number | null, b: number | null): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return Math.abs(a - b) < SAME_RESET_MS
}

/** A window's id and label by its length, as Codex's own `/status` names it. */
function windowOf(minutes: number | null | undefined): { window: string; label: string } | null {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) {
    return null
  }
  if (minutes === 300) return { window: 'five_hour', label: t('planWindow.five_hour') }
  if (minutes === 7 * DAY_MINUTES) return { window: 'seven_day', label: t('planWindow.seven_day') }
  if (minutes < 60) return { window: `${minutes}_minute`, label: `${minutes}-minute` }
  if (minutes < DAY_MINUTES) {
    const hours = Math.round(minutes / 60)
    return { window: `${hours}_hour`, label: `${hours}-hour` }
  }
  if (minutes < 7 * DAY_MINUTES) {
    const days = Math.round(minutes / DAY_MINUTES)
    return { window: `${days}_day`, label: `${days}-day` }
  }
  if (minutes <= 31 * DAY_MINUTES) return { window: 'monthly', label: t('planWindow.monthly') }
  return { window: 'annual', label: t('planWindow.annual') }
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
}

function scopedWindowId(id: string, pool: string | null): string {
  return pool ? `${slug(pool)}_${id}` : id
}

function scopedWindowLabel(label: string, pool: string | null): string {
  return pool ? `${label} · ${pool}` : label
}

function mapWindow(
  window: RateLimitWindow | null,
  pool: string | null,
  fallbackWindow: { window: string; label: string },
  now: number,
): PlanLimit | null {
  if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) {
    return null
  }
  const named = windowOf(window.windowDurationMins) ?? fallbackWindow
  const used = Math.min(100, Math.max(0, window.usedPercent))
  return {
    window: scopedWindowId(named.window, pool),
    label: scopedWindowLabel(named.label, pool),
    usedPercent: used,
    resetsAt: toResetsAtMs(window.resetsAt),
    state: used >= 100 ? 'reached' : 'ok',
    observedAt: now,
  }
}

const INCLUDED_PLAN_WINDOW_KINDS = new Set([
  'five_hour',
  'seven_day',
  'daily',
  'minutes',
  'hours',
  'days',
])

export function isIncludedPlanLimit(limit: Pick<PlanLimit, 'window' | 'label'>): boolean {
  const kind = windowParts(limit).kind
  return kind !== null && INCLUDED_PLAN_WINDOW_KINDS.has(kind)
}

function isSpendControlLimit(limit: Pick<PlanLimit, 'window' | 'label'>): boolean {
  const kind = windowParts(limit).kind
  return kind === 'monthly' || kind === 'budget'
}

export function isExhaustedPlanLimit(limit: Pick<PlanLimit, 'state' | 'usedPercent'>): boolean {
  return limit.state === 'reached' || (limit.usedPercent !== null && limit.usedPercent >= 100)
}

function poolScopeKey(limit: Pick<PlanLimit, 'window' | 'label'>): string {
  return windowParts(limit).scope?.trim().toLowerCase() ?? ''
}

function hasIncludedWindowInPool(limits: readonly PlanLimit[], pool: string | null): boolean {
  const targetScope = pool?.trim().toLowerCase() ?? ''
  return limits.some((item) => poolScopeKey(item) === targetScope && isIncludedPlanLimit(item))
}

function hasAvailableIncludedWindowInPool(
  limits: readonly PlanLimit[],
  pool: string | null,
): boolean {
  const targetScope = pool?.trim().toLowerCase() ?? ''
  const included = limits.filter(
    (item) => poolScopeKey(item) === targetScope && isIncludedPlanLimit(item),
  )
  return included.length > 0 && included.every((item) => !isExhaustedPlanLimit(item))
}

function isPlanExplicitlyBlocked(snapshot: RateLimitSnapshot): boolean {
  return snapshot.allowed === false || snapshot.limitReached === true
}

function isPlanExplicitlyAllowed(snapshot: RateLimitSnapshot): boolean {
  return (
    snapshot.allowed === true &&
    snapshot.limitReached !== true &&
    !nonEmptyString(snapshot.rateLimitReachedType)
  )
}

function isSpendControlReached(snapshot: RateLimitSnapshot): boolean {
  return (
    snapshot.spendControlReached === true ||
    snapshot.rateLimitReachedType === 'workspace_member_usage_limit_reached' ||
    snapshot.rateLimitReachedType === 'workspace_owner_usage_limit_reached'
  )
}

function isCreditsDepleted(snapshot: RateLimitSnapshot): boolean {
  return (
    snapshot.credits?.overageLimitReached === true ||
    snapshot.rateLimitReachedType === 'workspace_member_credits_depleted' ||
    snapshot.rateLimitReachedType === 'workspace_owner_credits_depleted'
  )
}

function hasAvailableCredits(snapshot: RateLimitSnapshot): boolean {
  const credits = snapshot.credits
  if (
    !credits ||
    isCreditsDepleted(snapshot) ||
    isSpendControlReached(snapshot) ||
    nonEmptyString(snapshot.rateLimitReachedType) !== null
  ) {
    return false
  }
  if (credits.unlimited) return true
  if (!credits.hasCredits) return false
  const parsed = parseAmountString(credits.balance)
  // If balance is reported numerically, require > 0; if omitted while hasCredits is true, trust hasCredits.
  return parsed === null ? true : parsed.value > 0
}

function isCreditsExplicitlyUnavailable(snapshot: RateLimitSnapshot): boolean {
  if (isCreditsDepleted(snapshot) || isSpendControlReached(snapshot)) return true
  const credits = snapshot.credits
  if (!credits) return false
  if (credits.unlimited) return false
  if (!credits.hasCredits) return true
  const parsed = parseAmountString(credits.balance)
  return parsed !== null && parsed.value <= 0
}

/**
 * Covers exhausted included plan windows with `extraUsage: true` only when official quota data
 * confirms requests can continue on credits (explicitly allowed or unlimited credits) and neither
 * credits nor spend controls are depleted. Never suppresses blocks from a balance alone.
 */
function shouldCoverIncludedWithCredits(
  snapshot: RateLimitSnapshot,
  creditsAvailable: boolean,
): boolean {
  if (
    !creditsAvailable ||
    isPlanExplicitlyBlocked(snapshot) ||
    nonEmptyString(snapshot.rateLimitReachedType) !== null
  ) {
    return false
  }
  return isPlanExplicitlyAllowed(snapshot) || snapshot.credits?.unlimited === true
}

function applyCreditCoverage(limits: PlanLimit[]): void {
  for (let i = 0; i < limits.length; i += 1) {
    const item = limits[i]!
    if (isIncludedPlanLimit(item) && isExhaustedPlanLimit(item) && !item.extraUsage) {
      limits[i] = { ...item, state: 'reached', extraUsage: true }
    }
  }
}

const CODEX_LIMIT_ERROR_INFOS = new Set([
  'usageLimitExceeded',
  'rateLimitExceeded',
  'sessionBudgetExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
])

const CODEX_LIMIT_REJECTION_MESSAGE_RE =
  /\b(?:usage\s+limit(?:\s+(?:reached|exceeded))?|rate\s+limit(?:\s+(?:reached|exceeded))?|quota\s+(?:reached|exceeded|exhausted)|insufficient_quota|exceeded\s+your\s+current\s+quota|out\s+of\s+credits?|credits?\s+(?:depleted|exhausted)|overage\s+limit(?:\s+(?:reached|exceeded))?|weekly\s+limit|5[- ]?hour\s+limit)\b|已达.*限额|限额已用完|积分(?:已用完|不足|耗尽)/i

function collectErrorMeta(
  value: unknown,
  out: { infos: unknown[]; statuses: number[]; texts: string[] },
  depth = 0,
): void {
  if (depth > 3 || value === null || value === undefined) return
  if (typeof value === 'string') {
    if (value.trim()) out.texts.push(value)
    return
  }
  if (typeof value !== 'object') return
  const record = value as Record<string, unknown>
  if ('codexErrorInfo' in record && record.codexErrorInfo !== undefined) {
    out.infos.push(record.codexErrorInfo)
  }
  for (const statusKey of ['status', 'statusCode', 'httpStatusCode'] as const) {
    const status = record[statusKey]
    if (typeof status === 'number' && Number.isFinite(status)) out.statuses.push(status)
  }
  if (typeof record.message === 'string' && record.message.trim()) {
    out.texts.push(record.message)
  }
  if (record.data !== undefined) {
    collectErrorMeta(record.data, out, depth + 1)
  }
  if (record.error !== undefined && typeof record.error === 'object') {
    collectErrorMeta(record.error, out, depth + 1)
  }
}

function isCodexLimitErrorInfo(info: unknown): boolean {
  if (typeof info === 'string') return CODEX_LIMIT_ERROR_INFOS.has(info)
  if (typeof info === 'object' && info !== null && !Array.isArray(info)) {
    return Object.keys(info as Record<string, unknown>).some((key) =>
      CODEX_LIMIT_ERROR_INFOS.has(key),
    )
  }
  return false
}

/**
 * Recognizes genuine Codex quota, rate-limit, or credit-exhaustion turn rejections so active
 * extra-usage coverage is revoked immediately when the backend starts rejecting requests again.
 */
export function isCodexLimitRejectionError(
  error: unknown,
  mapped?: { code?: string; message?: string; data?: unknown },
): boolean {
  if (mapped?.code === 'auth_required') return false
  const meta = { infos: [] as unknown[], statuses: [] as number[], texts: [] as string[] }
  collectErrorMeta(error, meta)
  if (mapped) collectErrorMeta(mapped, meta)

  const combined = meta.texts.join('\n')
  const classified = classifyTurnError({
    message: combined,
    code: mapped?.code ?? null,
    data: mapped?.data ?? error,
  })
  if (
    classified.kind === 'content_restricted' ||
    classified.kind === 'concurrency_limit' ||
    classified.kind === 'account_disabled_or_revoked'
  ) {
    return false
  }
  if (meta.infos.some(isCodexLimitErrorInfo)) return true
  if (combined && isNonLimitTurnError(combined)) return false

  if (meta.statuses.some((status) => status === 429 || status === 402)) return true
  if (matchesQuotaOrRateLimitErrorData(mapped?.data)) return true
  if (
    typeof mapped?.data === 'object' &&
    mapped.data !== null &&
    matchesQuotaOrRateLimitErrorData((mapped.data as { data?: unknown }).data)
  ) {
    return true
  }
  return combined !== '' && CODEX_LIMIT_REJECTION_MESSAGE_RE.test(combined)
}

/** 将企业版 `individualLimit` 合并或追加到限额列表中，避免与同周期月限重复或误报超额上限为套餐耗尽。 */
function applyIndividualLimit(
  snapshot: RateLimitSnapshot,
  pool: string | null,
  limits: PlanLimit[],
  now: number,
  options?: MapRateLimitsOptions,
): void {
  const individual = snapshot.individualLimit
  if (!individual) return
  const usedParsed = parseAmountString(individual.used)
  const limitParsed = parseAmountString(individual.limit)
  const hasRemaining =
    typeof individual.remainingPercent === 'number' && Number.isFinite(individual.remainingPercent)
  const usedPercent = hasRemaining
    ? Math.min(100, Math.max(0, 100 - individual.remainingPercent))
    : usedParsed && limitParsed && limitParsed.value > 0
      ? Math.min(100, Math.max(0, (usedParsed.value / limitParsed.value) * 100))
      : null
  if (usedPercent === null) return

  const planExplicitlyBlocked = isPlanExplicitlyBlocked(snapshot)
  const planExplicitlyAllowed = snapshot.allowed === true && snapshot.limitReached !== true
  const hasIncluded = hasIncludedWindowInPool(limits, pool)
  const hasAvailableIncluded = hasAvailableIncludedWindowInPool(limits, pool)
  const zeroLimit = limitParsed !== null && limitParsed.value <= 0
  const reached = usedPercent >= 100 || isSpendControlReached(snapshot)

  // Workspace extra-credit / overage spend controls must never misreport active included 5h/7d
  // quota as "monthly limit reached":
  // - A $0 / 0-credit spend cap alongside included plan windows (or with `allowed: true`) simply
  //   means extra credits are disabled, not that monthly plan quota is exhausted.
  // - When included 5h/7d windows still have remaining capacity and the backend has not explicitly
  //   blocked requests (`allowed === false` / `limit_reached === true`), a reached spend control or
  //   overage credit cap applies only to extra credits, not the active included quota.
  // - Even when an included 5h/7d window is exhausted, depleted overage credits must not overshadow
  //   the shorter 5h/7d reset with a later monthly reset timestamp.
  if (zeroLimit && (hasIncluded || planExplicitlyAllowed)) return
  if (hasAvailableIncluded && !planExplicitlyBlocked && (reached || isCreditsDepleted(snapshot))) {
    return
  }
  if (hasIncluded && !planExplicitlyBlocked && isCreditsDepleted(snapshot) && reached) {
    return
  }

  const resetsAt = toResetsAtMs(individual.resetsAt)
  const amount =
    usedParsed && limitParsed && limitParsed.value > 0
      ? {
          used: usedParsed.value,
          total: limitParsed.value,
          unit: resolveSpendUnit(
            individual.unit,
            usedParsed.inferredUnit ?? limitParsed.inferredUnit,
            options?.defaultSpendUnit ?? '',
          ),
        }
      : undefined
  const monthlyId = scopedWindowId('monthly', pool)
  const usageId = scopedWindowId('usage', pool)
  const monthlyLabel = scopedWindowLabel(t('planWindow.monthly'), pool)

  // 若快照里已有同一重置周期的 monthly 或无时长 usage 窗口，原地补充金额与触达态以避免重复环。
  const matchIdx = limits.findIndex(
    (item) =>
      (item.window === monthlyId &&
        (sameResetWindow(item.resetsAt, resetsAt) ||
          (!item.amount && (item.resetsAt === null || resetsAt === null)))) ||
      (item.window === usageId && !item.amount && sameResetWindow(item.resetsAt, resetsAt)),
  )
  if (matchIdx >= 0) {
    const existing = limits[matchIdx]!
    limits[matchIdx] = {
      ...existing,
      window: monthlyId,
      label: monthlyLabel,
      resetsAt: existing.resetsAt ?? resetsAt,
      state: reached || existing.state === 'reached' ? 'reached' : existing.state,
      ...(amount ? { amount } : {}),
    }
    return
  }

  const hasDifferentMonthly = limits.some((item) => item.window === monthlyId)
  const windowId = hasDifferentMonthly ? scopedWindowId('budget', pool) : monthlyId
  const label = hasDifferentMonthly ? scopedWindowLabel(t('planWindow.budget'), pool) : monthlyLabel
  if (limits.some((item) => item.window === windowId)) return
  limits.push({
    window: windowId,
    label,
    usedPercent,
    resetsAt,
    state: reached ? 'reached' : 'ok',
    observedAt: now,
    ...(amount ? { amount } : {}),
  })
}

/** 将 `credits` 快照映射为可选的 `ProviderBalance` 与无窗口无限额兜底 `PlanLimit`。 */
function mapCredits(
  snapshot: RateLimitSnapshot,
  pool: string | null,
  hasLimits: boolean,
  now: number,
): { limit: PlanLimit | null; balance: ProviderBalance | null } {
  const credits = snapshot.credits
  if (!credits) return { limit: null, balance: null }
  const parsed = parseAmountString(credits.balance)
  const currency = parsed?.inferredUnit ?? 'credits'
  let balance: ProviderBalance | null = null
  if (parsed !== null) {
    if (parsed.value > 0 && credits.hasCredits) {
      balance = { label: 'Balance', amount: parsed.value, currency }
    } else if (
      parsed.value === 0 &&
      !hasLimits &&
      (credits.hasCredits || isCreditsDepleted(snapshot))
    ) {
      balance = { label: 'Balance', amount: 0, currency }
    }
  }
  const limit: PlanLimit | null =
    credits.unlimited && !hasLimits && balance === null
      ? {
          window: scopedWindowId('unlimited', pool),
          label: scopedWindowLabel(t('planWindow.unlimited'), pool),
          usedPercent: 0,
          resetsAt: null,
          state: 'ok',
          observedAt: now,
        }
      : null
  return { limit, balance }
}

/** 将单条 Codex 限额快照映射为 Kettu 窗口限额与余额列表。 */
export function mapRateLimitsSnapshot(
  snapshot: RateLimitSnapshot,
  now: number,
  options?: MapRateLimitsOptions,
): MappedRateLimits {
  const id = snapshot.limitId ?? DEFAULT_POOL
  const pool = id === DEFAULT_POOL ? null : (snapshot.limitName ?? id)
  const limits: PlanLimit[] = []
  const usageId = scopedWindowId('usage', pool)
  const pushUnique = (item: PlanLimit | null): void => {
    if (item && !limits.some((known) => known.window === item.window)) limits.push(item)
  }

  pushUnique(
    mapWindow(snapshot.primary, pool, { window: 'usage', label: t('planWindow.usage') }, now),
  )
  const secondaryFallback = limits.some((item) => item.window === usageId)
    ? { window: 'usage_secondary', label: t('planWindow.usage') }
    : { window: 'usage', label: t('planWindow.usage') }
  pushUnique(mapWindow(snapshot.secondary, pool, secondaryFallback, now))
  applyIndividualLimit(snapshot, pool, limits, now, options)

  const mappedCredits = mapCredits(snapshot, pool, limits.length > 0, now)
  if (mappedCredits.limit) pushUnique(mappedCredits.limit)
  const creditsAvailable = hasAvailableCredits(snapshot)
  const creditsUnavailable = isCreditsExplicitlyUnavailable(snapshot)
  if (shouldCoverIncludedWithCredits(snapshot, creditsAvailable)) {
    applyCreditCoverage(limits)
  }
  return {
    limits,
    balances: mappedCredits.balance ? [mappedCredits.balance] : [],
    hasCreditsField: snapshot.credits !== undefined && snapshot.credits !== null,
    ...(creditsAvailable ? { creditsAvailable: true } : {}),
    ...(creditsUnavailable ? { creditsUnavailable: true } : {}),
    ...(isPlanExplicitlyBlocked(snapshot) ? { planBlocked: true } : {}),
  }
}

/** The windows of one limit pool; pools other than Codex's own are named in the label. */
export function mapRateLimits(
  snapshot: RateLimitSnapshot,
  now: number,
  options?: MapRateLimitsOptions,
): PlanLimit[] {
  return mapRateLimitsSnapshot(snapshot, now, options).limits
}

function mergeBalanceList(target: ProviderBalance[], incoming: readonly ProviderBalance[]): void {
  for (const item of incoming) {
    const key = `${item.label}/${item.currency}`
    if (!target.some((known) => `${known.label}/${known.currency}` === key)) {
      target.push(item)
    }
  }
}

function mergeLimitList(target: PlanLimit[], incoming: readonly PlanLimit[]): void {
  for (const item of incoming) {
    const idx = target.findIndex((known) => known.window === item.window)
    if (idx < 0) {
      target.push(item)
      continue
    }
    const existing = target[idx]!
    if (item.amount && (!existing.amount || (!existing.amount.unit && item.amount.unit))) {
      target[idx] = {
        ...existing,
        amount: item.amount,
        resetsAt: existing.resetsAt ?? item.resetsAt,
        state:
          existing.state === 'reached' || item.state === 'reached' ? 'reached' : existing.state,
      }
    }
  }
}

/** 映射完整的 `account/rateLimits/read` 响应（兼容多池分桶与顶层 credits / individualLimit）。 */
export function mapRateLimitsResponse(
  response: Pick<
    GetAccountRateLimitsResponse,
    'rateLimits' | 'rateLimitsByLimitId' | 'ordinaryUsageAllowed'
  >,
  now: number,
  options?: MapRateLimitsOptions,
): MappedRateLimits {
  const byId = response.rateLimitsByLimitId
    ? Object.values(response.rateLimitsByLimitId).filter((s) => s !== undefined)
    : []
  const rawSnapshots = byId.length > 0 ? byId : response.rateLimits ? [response.rateLimits] : []
  const top = response.rateLimits
  const topCredits = top?.credits ?? null
  const snapshots = rawSnapshots.map((snapshot) => {
    const id = snapshot.limitId ?? DEFAULT_POOL
    const shouldInheritAllowed =
      response.ordinaryUsageAllowed === true &&
      snapshot.allowed === undefined &&
      (byId.length === 0 || id === DEFAULT_POOL)
    const hasWindows = snapshot.primary != null || snapshot.secondary != null
    const shouldInheritCredits =
      byId.length > 0 && hasWindows && snapshot.credits == null && topCredits !== null
    const shouldInheritSpendControl =
      byId.length > 0 && snapshot.spendControlReached == null && top?.spendControlReached != null
    const shouldInheritReachedType =
      byId.length > 0 && snapshot.rateLimitReachedType == null && top?.rateLimitReachedType != null
    if (
      !shouldInheritAllowed &&
      !shouldInheritCredits &&
      !shouldInheritSpendControl &&
      !shouldInheritReachedType
    ) {
      return snapshot
    }
    return {
      ...snapshot,
      ...(shouldInheritAllowed ? { allowed: true } : {}),
      ...(shouldInheritCredits ? { credits: topCredits } : {}),
      ...(shouldInheritSpendControl ? { spendControlReached: top!.spendControlReached } : {}),
      ...(shouldInheritReachedType ? { rateLimitReachedType: top!.rateLimitReachedType } : {}),
    }
  })
  const limits: PlanLimit[] = []
  const balances: ProviderBalance[] = []
  let hasCreditsField = false
  let creditsAvailable = false
  let creditsUnavailable = false
  let planBlocked = false

  for (const snapshot of snapshots) {
    const mapped = mapRateLimitsSnapshot(snapshot, now, options)
    mergeLimitList(limits, mapped.limits)
    mergeBalanceList(balances, mapped.balances)
    if (mapped.hasCreditsField) hasCreditsField = true
    if (mapped.creditsAvailable) creditsAvailable = true
    if (mapped.creditsUnavailable) creditsUnavailable = true
    if (mapped.planBlocked) planBlocked = true
  }

  // 多桶响应中部分后端仅在顶层 `rateLimits` 携带账号级 `individualLimit` 或 `credits`，需补齐避免遗漏。
  if (byId.length > 0 && top) {
    if (isPlanExplicitlyBlocked(top)) planBlocked = true
    if (isCreditsExplicitlyUnavailable(top)) creditsUnavailable = true
    else if (hasAvailableCredits(top)) creditsAvailable = true
    const hasTopPoolIndividual = byId.some((s) => s.individualLimit != null)
    const hasTopPoolCredits = byId.some((s) => s.credits != null)
    const topId = top.limitId ?? DEFAULT_POOL
    const topPool = topId === DEFAULT_POOL ? null : (top.limitName ?? topId)
    if (!hasTopPoolIndividual && top.individualLimit) {
      applyIndividualLimit(top, topPool, limits, now, options)
    }
    if (!hasTopPoolCredits && top.credits != null) {
      hasCreditsField = true
      const mappedCredits = mapCredits(top, topPool, limits.length > 0, now)
      if (mappedCredits.limit) mergeLimitList(limits, [mappedCredits.limit])
      if (mappedCredits.balance) mergeBalanceList(balances, [mappedCredits.balance])
    }
  }

  if (creditsUnavailable) creditsAvailable = false

  return {
    limits,
    balances,
    hasCreditsField,
    ...(creditsAvailable ? { creditsAvailable: true } : {}),
    ...(creditsUnavailable ? { creditsUnavailable: true } : {}),
    ...(planBlocked ? { planBlocked: true } : {}),
  }
}

export interface PruneCodexSpendLimitsOptions {
  /** When set, only drop stale exhausted spend-control windows strictly older than this timestamp. */
  olderThanObservedAt?: number
  /** When true, keep exhausted spend-control windows because the plan was explicitly blocked. */
  planBlocked?: boolean
}

/**
 * Drops stale exhausted spend-control (`monthly` / `budget`) windows in any pool where included
 * plan windows (`five_hour`, `seven_day`, etc.) still have remaining capacity, preventing cached
 * or extra-credit spend caps from falsely showing the active plan as exhausted.
 */
export function pruneStaleCodexSpendLimits(
  limits: readonly PlanLimit[],
  options?: PruneCodexSpendLimitsOptions,
): PlanLimit[] {
  if (options?.planBlocked || limits.length === 0) return [...limits]
  const poolsIncluded = new Map<string, PlanLimit[]>()
  for (const limit of limits) {
    if (!isIncludedPlanLimit(limit)) continue
    const scope = poolScopeKey(limit)
    const list = poolsIncluded.get(scope) ?? []
    list.push(limit)
    poolsIncluded.set(scope, list)
  }
  const poolsWithCapacity = new Set<string>()
  for (const [scope, included] of poolsIncluded) {
    if (included.length > 0 && included.every((item) => !isExhaustedPlanLimit(item))) {
      poolsWithCapacity.add(scope)
    }
  }
  if (poolsWithCapacity.size === 0) return [...limits]
  return limits.filter((limit) => {
    if (!isSpendControlLimit(limit)) return true
    if (!isExhaustedPlanLimit(limit)) return true
    if (!poolsWithCapacity.has(poolScopeKey(limit))) return true
    if (
      options?.olderThanObservedAt !== undefined &&
      limit.observedAt >= options.olderThanObservedAt
    ) {
      return true
    }
    return false
  })
}

export interface MergeCodexWhamOptions {
  /**
   * Preserve previously confirmed `extraUsage: true` when `wham/usage` reports `planBlocked` for
   * included windows while usable credits are still available (for backends whose `rate_limit`
   * flags only reflect included quota rather than credit overage).
   */
  preserveExtraUsageWhenCreditsAvailable?: boolean
}

function withoutExtraUsage(limit: PlanLimit, observedAt?: number): PlanLimit {
  if (!limit.extraUsage) return limit
  const next = {
    ...limit,
    ...(observedAt !== undefined ? { observedAt: Math.max(limit.observedAt, observedAt) } : {}),
  }
  delete next.extraUsage
  return next
}

/**
 * Merges `/backend-api/wham/usage` limits, balances, and credit-coverage (`extraUsage`) updates
 * onto `account/rateLimits/read` results without dropping existing windows or injecting
 * non-blocking spend caps beside included 5h/7d windows that still have capacity.
 */
export function mergeCodexWhamSupplement(
  currentLimits: readonly PlanLimit[],
  currentBalances: readonly ProviderBalance[],
  supplement: MappedRateLimits,
  options?: MergeCodexWhamOptions,
): { limits: PlanLimit[]; balances: ProviderBalance[] } {
  let limits: PlanLimit[] = currentLimits.map((item) => ({ ...item }))
  const planBlocked = supplement.planBlocked === true
  const creditsUnavailable = supplement.creditsUnavailable === true
  const keepConfirmedExtraUsage =
    options?.preserveExtraUsageWhenCreditsAvailable === true &&
    supplement.creditsAvailable === true &&
    !creditsUnavailable
  const supplementObservedAt = supplement.limits.reduce(
    (max, item) => (item.observedAt > max ? item.observedAt : max),
    0,
  )

  if (
    creditsUnavailable ||
    (supplement.limits.length === 0 && planBlocked && !keepConfirmedExtraUsage)
  ) {
    limits = limits.map((item) =>
      withoutExtraUsage(item, supplementObservedAt > 0 ? supplementObservedAt : undefined),
    )
  }

  if (supplement.authoritativeSpendControl && !planBlocked) {
    const incomingWindows = new Set(supplement.limits.map((item) => item.window))
    limits = limits.filter(
      (item) =>
        !isSpendControlLimit(item) ||
        incomingWindows.has(item.window) ||
        !isExhaustedPlanLimit(item),
    )
  }

  if (supplement.limits.length > 0) {
    if (limits.length === 0) {
      limits.push(...supplement.limits)
    } else {
      for (const incoming of supplement.limits) {
        const isUnlimited =
          incoming.window === 'unlimited' || incoming.window.endsWith('_unlimited')
        if (
          isUnlimited &&
          limits.some((item) => item.window !== 'unlimited' && !item.window.endsWith('_unlimited'))
        ) {
          continue
        }
        if (
          !planBlocked &&
          isSpendControlLimit(incoming) &&
          isExhaustedPlanLimit(incoming) &&
          hasAvailableIncludedWindowInPool(limits, windowParts(incoming).scope)
        ) {
          continue
        }
        const exactIdx = limits.findIndex((item) => item.window === incoming.window)
        if (exactIdx >= 0) {
          const existing = limits[exactIdx]!
          const isSpend = isSpendControlLimit(incoming)
          if (isSpend && incoming.observedAt >= existing.observedAt) {
            const recovered = isExhaustedPlanLimit(existing) && !isExhaustedPlanLimit(incoming)
            const upgradesAmount =
              Boolean(incoming.amount) &&
              (!existing.amount || (!existing.amount.unit && Boolean(incoming.amount?.unit)))
            if (recovered) {
              limits[exactIdx] = {
                ...existing,
                usedPercent: incoming.usedPercent,
                resetsAt: incoming.resetsAt ?? existing.resetsAt,
                state: incoming.state,
                observedAt: incoming.observedAt,
                ...(incoming.amount ? { amount: incoming.amount } : {}),
              }
            } else if (upgradesAmount) {
              limits[exactIdx] = {
                ...existing,
                amount: incoming.amount,
                resetsAt: existing.resetsAt ?? incoming.resetsAt,
                state:
                  existing.state === 'reached' || incoming.state === 'reached'
                    ? 'reached'
                    : existing.state,
              }
            }
          } else if (isIncludedPlanLimit(incoming)) {
            if (
              !isExhaustedPlanLimit(incoming) &&
              isExhaustedPlanLimit(existing) &&
              incoming.observedAt >= existing.observedAt
            ) {
              limits[exactIdx] = withoutExtraUsage(
                {
                  ...existing,
                  usedPercent: incoming.usedPercent,
                  resetsAt: incoming.resetsAt ?? existing.resetsAt,
                  state: incoming.state,
                  observedAt: incoming.observedAt,
                },
                incoming.observedAt,
              )
            } else if (incoming.extraUsage === true && isExhaustedPlanLimit(existing)) {
              limits[exactIdx] = {
                ...existing,
                state: 'reached',
                extraUsage: true,
                observedAt: Math.max(existing.observedAt, incoming.observedAt),
              }
            } else if (
              existing.extraUsage === true &&
              !incoming.extraUsage &&
              planBlocked &&
              !keepConfirmedExtraUsage
            ) {
              limits[exactIdx] = withoutExtraUsage(existing, incoming.observedAt)
            }
          } else if (
            incoming.amount &&
            (!existing.amount || (!existing.amount.unit && incoming.amount.unit))
          ) {
            limits[exactIdx] = {
              ...existing,
              amount: incoming.amount,
              resetsAt: existing.resetsAt ?? incoming.resetsAt,
              state:
                existing.state === 'reached' || incoming.state === 'reached'
                  ? 'reached'
                  : existing.state,
            }
          }
          continue
        }
        if (incoming.window === 'monthly' && incoming.amount) {
          const untimedIdx = limits.findIndex(
            (item) =>
              item.window === 'usage' &&
              !item.amount &&
              sameResetWindow(item.resetsAt, incoming.resetsAt),
          )
          if (untimedIdx >= 0) {
            limits[untimedIdx] = incoming
            continue
          }
        }
        if (limits.length === 1 && limits[0]!.window === 'unlimited' && !isUnlimited) {
          limits[0] = incoming
          continue
        }
        limits.push(incoming)
      }
    }
  }

  limits = pruneStaleCodexSpendLimits(limits, { planBlocked })

  let balances: ProviderBalance[] = [...currentBalances]
  if (supplement.balances.length > 0) {
    if (balances.length === 0) {
      balances = [...supplement.balances]
    } else {
      mergeBalanceList(balances, supplement.balances)
    }
  } else if (supplement.hasCreditsField && (currentBalances.length === 0 || creditsUnavailable)) {
    balances = []
  }

  return { limits, balances }
}

/** 从 `account/rateLimits/read` 响应中提取最具代表性的非未知 `planType`。 */
export function rateLimitsPlanType(
  response: Pick<GetAccountRateLimitsResponse, 'rateLimits' | 'rateLimitsByLimitId'>,
): PlanType | null {
  const candidates: Array<PlanType | null | undefined> = [
    response.rateLimits?.planType,
    response.rateLimitsByLimitId?.[DEFAULT_POOL]?.planType,
  ]
  if (response.rateLimitsByLimitId) {
    for (const snapshot of Object.values(response.rateLimitsByLimitId)) {
      if (snapshot) candidates.push(snapshot.planType)
    }
  }
  for (const candidate of candidates) {
    if (planName(candidate) !== null) return candidate!
  }
  return null
}
