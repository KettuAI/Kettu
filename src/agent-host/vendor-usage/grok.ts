import type { AgentAccount, PlanLimit, ProviderBalance } from '@shared/agent-host'
import { balance, number, object, percentLimit, time, type VendorUsage } from './common'

/** The Grok version whose `x.ai/auth/info` and `x.ai/billing` replies were checked. */
export const GROK_READS_VERSION = '1.0.88'

/** The method Grok declares once a sign-in is cached; it loads that sign-in, it starts none. */
export const GROK_CACHED_SIGN_IN = 'cached_token'

export interface GrokSignIn {
  state: 'authenticated' | 'unauthenticated'
  /** The signed-in account; a subscription's plan comes from the billing reply, so its label is empty. */
  account: AgentAccount | null
}

/** 通过 `grok usage` CLI 探测到的结果分类。 */
export type GrokCliUsageResult =
  | { kind: 'usage'; usage: VendorUsage }
  | { kind: 'team_managed' }
  | { kind: 'unauthenticated' }
  | { kind: 'unavailable' }

/** 通过 `grok whoami` / `grok about` 解析到的账号身份信息。 */
export interface GrokCliIdentity {
  email: string | null
  tier: string | null
}

/** 用于识别订阅登录提供方的精简认证方法形状。 */
export interface GrokAuthMethodLike {
  id: string
  name?: string | null
  description?: string | null
  type?: string
}

/** The reply of `x.ai/auth/info`, which answers without signing in: no method means signed out. */
export function parseGrokAuthInfo(value: unknown): GrokSignIn | null {
  const body = object(value)
  if (!body || !('methodId' in body)) return null
  if (body.methodId === null) return { state: 'unauthenticated', account: null }
  if (typeof body.methodId !== 'string' || !body.methodId) return null
  const email = typeof body.email === 'string' && body.email ? body.email : null
  const key = body.methodId.includes('api_key')
  return {
    state: 'authenticated',
    account: { kind: key ? 'api_key' : 'account', label: key ? 'xAI API key' : '', email },
  }
}

/**
 * 从 Grok `initialize` 返回的认证方法列表中提取订阅登录提供方名称（例如 Cursor 合并构建中的
 * `grok.com` 方法名称为 `Cursor`，原版为 `Grok`）。
 */
export function grokSignInProvider(
  authMethods: readonly GrokAuthMethodLike[] | null | undefined,
): string | null {
  if (!authMethods || authMethods.length === 0) return null
  const candidate =
    authMethods.find((method) => method.id === 'grok.com') ??
    authMethods.find(
      (method) =>
        method.id !== GROK_CACHED_SIGN_IN &&
        !method.id.includes('api_key') &&
        (method.type === undefined || method.type === 'agent'),
    )
  if (!candidate) return null
  const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
  if (name && name !== GROK_CACHED_SIGN_IN) return name
  const description = typeof candidate.description === 'string' ? candidate.description.trim() : ''
  const match = /^sign in with\s+(.+)$/i.exec(description)
  return match?.[1]?.trim() || null
}

/**
 * 补全 Grok 订阅账号的展示标签：
 * - 有套餐名时优先展示套餐名；当通过第三方提供方（如 Cursor）登录且无邮箱时，拼接为
 *   `<provider> <tier>`（例如 `Cursor Pro`），既清晰标示登录来源又兼容 `planTier` 提取徽章；
 * - 暂未读到套餐名时保留已有非空标签，若邮箱也为空则回退展示登录提供方名称（如 `Cursor` / `Grok`），
 *   避免账号栏出现空白或无身份可展示。
 */
export function formatGrokAccount(
  account: AgentAccount,
  options: {
    provider?: string | null
    tier?: string | null
    previousLabel?: string | null
  } = {},
): AgentAccount {
  if (account.kind !== 'account') return account
  const provider = options.provider?.trim() || null
  const tier = options.tier?.trim() || null
  const previousLabel = options.previousLabel?.trim() || null
  const nonDefaultProvider = provider && provider.toLowerCase() !== 'grok' ? provider : null

  if (tier) {
    const label =
      !account.email &&
      nonDefaultProvider &&
      !tier.toLowerCase().includes(nonDefaultProvider.toLowerCase())
        ? `${nonDefaultProvider} ${tier}`
        : tier
    return { ...account, label }
  }
  if (account.label.trim()) return account
  if (previousLabel) return { ...account, label: previousLabel }
  if (!account.email) return { ...account, label: provider ?? 'Grok' }
  return account
}

/** A proto money value, `{ val }` in cents, as dollars. */
function dollars(value: unknown): number | null {
  const cents = number(object(value)?.val)
  return cents === null ? null : cents / 100
}

/** 解析纯美元数值、`$12.34` 字符串或 proto 美分对象 `{ val }`。 */
function moneyDollars(value: unknown): number | null {
  const fromProto = dollars(value)
  if (fromProto !== null) return fromProto
  const plain = number(value)
  if (plain !== null) return plain
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/^\$/, '').replace(/,/g, '')
    if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
      const parsed = Number(cleaned)
      return Number.isFinite(parsed) ? parsed : null
    }
  }
  return null
}

/** 将周期关键字映射为标准 `PlanLimit` 窗口 ID 与英文展示名称。 */
function periodWindow(raw: string): [string, string] {
  const kind = raw.toLowerCase()
  if (kind.includes('month')) return ['monthly', 'Monthly']
  if (kind.includes('day') && !kind.includes('7') && !kind.includes('seven')) {
    return ['daily', 'Daily']
  }
  if (kind.includes('5') && kind.includes('hour')) return ['five_hour', '5-hour']
  if (kind.includes('hour')) return ['hourly', 'Hourly']
  return ['seven_day', 'Weekly']
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 解析 Grok 重置时间：除 ISO-8601 与 epoch 时间戳外，还支持 `grok usage` 输出的无年份本地日期
 * （例如 `December 29, 23:39`、`Dec 29, 2026 11:39 PM`、`in 3d 4h`）。
 */
export function parseGrokResetDate(value: unknown, now: number): number | null {
  if (typeof value === 'number') return time(value)
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null

  // 相对时间，例如 "in 3d 4h 20m" / "in 2 hours"
  const relative = /^in\s+(.+)$/i.exec(text)
  if (relative) {
    let delta = 0
    let matched = false
    for (const part of relative[1]!.matchAll(
      /(\d+)\s*(d|days?|h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)\b/gi,
    )) {
      const amount = Number(part[1])
      const unit = part[2]!.toLowerCase()
      if (!Number.isFinite(amount)) continue
      matched = true
      if (unit.startsWith('d')) delta += amount * DAY_MS
      else if (unit.startsWith('h')) delta += amount * 3600_000
      else if (unit.startsWith('m')) delta += amount * 60_000
      else if (unit.startsWith('s')) delta += amount * 1000
    }
    if (matched) return now + delta
  }

  // 优先于 `Date.parse` 解析英文月日时间，避免 V8 把无年份的 "December 29, 23:39" 错判为 2001 年。
  const named =
    /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:(?:,|\s+at)?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?(?:\s+(utc|gmt))?$/i.exec(
      text,
    )
  if (named) {
    const month = MONTHS[named[1]!.toLowerCase()]
    if (month !== undefined) {
      const day = Number(named[2])
      let hour = named[4] !== undefined ? Number(named[4]) : 0
      const minute = named[5] !== undefined ? Number(named[5]) : 0
      const second = named[6] !== undefined ? Number(named[6]) : 0
      const meridiem = named[7]?.toLowerCase()
      if (meridiem === 'pm' && hour < 12) hour += 12
      else if (meridiem === 'am' && hour === 12) hour = 0
      if (
        Number.isInteger(day) &&
        day >= 1 &&
        day <= 31 &&
        hour <= 23 &&
        minute <= 59 &&
        second <= 59
      ) {
        const utc = Boolean(named[8])
        const build = (year: number): number =>
          utc
            ? Date.UTC(year, month, day, hour, minute, second)
            : new Date(year, month, day, hour, minute, second).getTime()

        if (named[3] !== undefined) {
          const ms = build(Number(named[3]))
          return Number.isFinite(ms) ? ms : null
        }
        const baseYear = utc ? new Date(now).getUTCFullYear() : new Date(now).getFullYear()
        let candidate = build(baseYear)
        if (!Number.isFinite(candidate)) return null
        // 无年份时若落在过去超过 1 天，说明目标重置时间跨入下一年（如 12 月查看次年 1 月重置）。
        if (candidate < now - DAY_MS) candidate = build(baseYear + 1)
        else if (candidate > now + 330 * DAY_MS) candidate = build(baseYear - 1)
        return Number.isFinite(candidate) ? candidate : null
      }
    }
  }

  return time(text)
}

/** The reply of `x.ai/billing`: the plan's period under `config`, the tier beside it. */
export function parseGrokBilling(value: unknown, now: number): VendorUsage | null {
  const body = object(value)
  const config = object(body?.config)
  if (!body || !config) return null
  const limits: PlanLimit[] = []
  const period = object(config.currentPeriod)
  if (period) {
    const kind = typeof period.type === 'string' ? period.type : ''
    const [window, label] = periodWindow(kind)
    // proto3 JSON leaves a zero out, so a period without a percent has used none of it.
    const used = config.creditUsagePercent === undefined ? 0 : number(config.creditUsagePercent)
    if (used === null) return null
    limits.push(
      percentLimit(window, label, used, now, time(period.end) ?? time(config.billingPeriodEnd)),
    )
  }
  const cap = dollars(config.onDemandCap)
  if (cap !== null && cap > 0) {
    const spent = dollars(config.onDemandUsed) ?? 0
    limits.push({
      ...percentLimit('on_demand', 'On-demand', (spent / cap) * 100, now),
      amount: { used: spent, total: cap, unit: 'USD' },
    })
  }
  const prepaid = dollars(config.prepaidBalance)
  const balances: ProviderBalance[] =
    prepaid !== null && prepaid > 0 ? [balance('Prepaid balance', prepaid, 'USD')] : []
  const tier =
    typeof body.subscription_tier === 'string' && body.subscription_tier
      ? body.subscription_tier
      : undefined
  if (limits.length === 0 && balances.length === 0 && !tier) return null
  return { ...(tier ? { tier } : {}), limits, balances }
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

function extractPercentEntry(
  value: unknown,
  now: number,
): {
  used: number
  resetsAt: number | null
} | null {
  const plain = number(value)
  if (plain !== null) return { used: clampPercent(plain), resetsAt: null }
  const rec = object(value)
  if (!rec) return null
  const used =
    number(rec.usedPercent) ??
    number(rec.used_percent) ??
    number(rec.percentUsed) ??
    number(rec.percent_used) ??
    number(rec.creditUsagePercent) ??
    number(rec.credit_usage_percent) ??
    number(rec.totalPercentUsed) ??
    number(rec.total_percent_used) ??
    number(rec.used) ??
    number(rec.percent)
  const left =
    number(rec.remainingPercent) ??
    number(rec.remaining_percent) ??
    number(rec.percentLeft) ??
    number(rec.percent_left) ??
    number(rec.leftPercent) ??
    number(rec.left_percent)
  const finalUsed = used !== null ? used : left !== null ? 100 - left : null
  if (finalUsed === null) return null
  const resetRaw =
    rec.nextReset ??
    rec.next_reset ??
    rec.resetsAt ??
    rec.resets_at ??
    rec.resetAt ??
    rec.reset_at ??
    rec.end
  return {
    used: clampPercent(finalUsed),
    resetsAt: resetRaw === undefined ? null : parseGrokResetDate(resetRaw, now),
  }
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function pickReset(record: Record<string, unknown>, now: number): number | null {
  for (const key of [
    'nextReset',
    'next_reset',
    'resetsAt',
    'resets_at',
    'resetAt',
    'reset_at',
    'billingPeriodEnd',
    'billing_period_end',
    'billingCycleEnd',
    'billing_cycle_end',
    'periodEnd',
    'period_end',
  ]) {
    if (record[key] === undefined || record[key] === null) continue
    const parsed = parseGrokResetDate(record[key], now)
    if (parsed !== null) return parsed
  }
  return null
}

/** 解析 `grok usage --json` 返回的结构化用量（兼容 BillingConfigResponse 与 daemon 扁平/嵌套格式）。 */
export function parseGrokUsageJson(value: unknown, now: number): GrokCliUsageResult | null {
  const root = object(value)
  if (!root) return null

  if (
    root.managedByTeam === true ||
    root.managed_by_team === true ||
    root.teamManaged === true ||
    root.team_managed === true
  ) {
    return { kind: 'team_managed' }
  }
  const message = pickString(root, ['message', 'status', 'notice'])
  if (message && /usage limits are managed by your team/i.test(message)) {
    return { kind: 'team_managed' }
  }

  const fromBilling = parseGrokBilling(root, now)
  if (fromBilling) return { kind: 'usage', usage: fromBilling }

  const nested =
    object(root.planUsage) ??
    object(root.plan_usage) ??
    object(root.usage) ??
    object(root.data) ??
    root

  const planObj =
    object(root.plan) ?? object(nested.plan) ?? object(root.planInfo) ?? object(root.plan_info)
  const tier =
    pickString(root, [
      'plan',
      'planName',
      'plan_name',
      'subscriptionTier',
      'subscription_tier',
      'tier',
    ]) ??
    pickString(nested, [
      'plan',
      'planName',
      'plan_name',
      'subscriptionTier',
      'subscription_tier',
      'tier',
    ]) ??
    (planObj ? pickString(planObj, ['name', 'planName', 'plan_name', 'tier', 'label']) : undefined)

  const sharedReset = pickReset(nested, now) ?? pickReset(root, now)
  const limits: PlanLimit[] = []
  const seenWindows = new Set<string>()
  const pushLimit = (limit: PlanLimit): void => {
    if (seenWindows.has(limit.window)) return
    seenWindows.add(limit.window)
    limits.push(limit)
  }

  // 数组形式：`limits` 或 `windows`
  const list = Array.isArray(nested.limits)
    ? nested.limits
    : Array.isArray(nested.windows)
      ? nested.windows
      : Array.isArray(root.limits)
        ? root.limits
        : Array.isArray(root.windows)
          ? root.windows
          : null
  if (list) {
    for (const item of list) {
      const rec = object(item)
      if (!rec) continue
      const kindText =
        pickString(rec, ['window', 'period', 'type', 'id', 'name', 'label']) ?? 'monthly'
      const [window, label] = periodWindow(kindText)
      const entry = extractPercentEntry(rec, now)
      if (!entry) continue
      const itemReset = pickReset(rec, now) ?? entry.resetsAt ?? sharedReset
      pushLimit(percentLimit(window, label, entry.used, now, itemReset))
    }
  }

  // 具名窗口字段（支持数字百分比或包含重置时间的对象）
  const namedFields: readonly [readonly string[], string, string][] = [
    [
      [
        'monthlyLimit',
        'monthly_limit',
        'monthlyUsage',
        'monthly_usage',
        'monthlyPercentUsed',
        'monthly_percent_used',
      ],
      'monthly',
      'Monthly',
    ],
    [
      [
        'weeklyLimit',
        'weekly_limit',
        'weeklyUsage',
        'weekly_usage',
        'weeklyPercentUsed',
        'weekly_percent_used',
      ],
      'seven_day',
      'Weekly',
    ],
    [
      [
        'dailyLimit',
        'daily_limit',
        'dailyUsage',
        'daily_usage',
        'dailyPercentUsed',
        'daily_percent_used',
      ],
      'daily',
      'Daily',
    ],
  ]
  for (const [keys, window, label] of namedFields) {
    for (const key of keys) {
      const candidate = nested[key] ?? root[key]
      if (candidate === undefined || candidate === null) continue
      const entry = extractPercentEntry(candidate, now)
      if (!entry) continue
      const rec = object(candidate)
      const reset = (rec ? pickReset(rec, now) : null) ?? entry.resetsAt ?? sharedReset
      pushLimit(percentLimit(window, label, entry.used, now, reset))
      break
    }
  }

  // 通用单窗口百分比（例如 `{ period: 'monthly', usedPercent: 0, nextReset: '...' }`）
  if (limits.length === 0) {
    const generic =
      extractPercentEntry(nested, now) ?? (nested !== root ? extractPercentEntry(root, now) : null)
    if (generic) {
      const periodType =
        pickString(nested, ['period', 'periodType', 'period_type', 'window', 'cycle']) ??
        pickString(root, ['period', 'periodType', 'period_type', 'window', 'cycle']) ??
        'monthly'
      const [window, label] = periodWindow(periodType)
      pushLimit(percentLimit(window, label, generic.used, now, generic.resetsAt ?? sharedReset))
    }
  }

  // 按量计费（On-demand / Pay-as-you-go）
  const onDemandObj =
    object(nested.onDemand) ??
    object(nested.on_demand) ??
    object(nested.payAsYouGo) ??
    object(nested.pay_as_you_go) ??
    object(root.onDemand) ??
    object(root.on_demand)
  const cap = moneyDollars(
    onDemandObj?.cap ??
      onDemandObj?.limit ??
      nested.onDemandCap ??
      nested.on_demand_cap ??
      root.onDemandCap ??
      root.on_demand_cap,
  )
  if (cap !== null && cap > 0) {
    const spent =
      moneyDollars(
        onDemandObj?.used ??
          onDemandObj?.spent ??
          nested.onDemandUsed ??
          nested.on_demand_used ??
          root.onDemandUsed ??
          root.on_demand_used,
      ) ?? 0
    pushLimit({
      ...percentLimit('on_demand', 'On-demand', (spent / cap) * 100, now),
      amount: { used: spent, total: cap, unit: 'USD' },
    })
  }

  // 预付余额 / Credits
  const balances: ProviderBalance[] = []
  const prepaid = moneyDollars(
    nested.prepaidBalance ??
      nested.prepaid_balance ??
      nested.creditsLeft ??
      nested.credits_left ??
      nested.credits ??
      root.prepaidBalance ??
      root.prepaid_balance ??
      root.creditsLeft ??
      root.credits_left ??
      root.credits,
  )
  if (prepaid !== null && prepaid > 0) {
    balances.push(balance('Prepaid balance', prepaid, 'USD'))
  }

  if (limits.length === 0 && balances.length === 0 && !tier) return null
  return { kind: 'usage', usage: { ...(tier ? { tier } : {}), limits, balances } }
}

const ANSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')

/**
 * 解析 `grok usage` 纯文本输出，例如：
 * ```
 * Plan: Pro
 * Monthly limit: 0%
 * Next reset: December 29, 23:39
 * ```
 */
export function parseGrokUsageText(raw: string, now: number): GrokCliUsageResult | null {
  const clean = raw.replace(ANSI_PATTERN, '').replace(/\r\n?/g, '\n')
  if (/usage limits are managed by your team/i.test(clean)) {
    return { kind: 'team_managed' }
  }

  let tier: string | undefined
  let sharedReset: number | null = null
  const limits: PlanLimit[] = []
  const seenWindows = new Set<string>()
  const balances: ProviderBalance[] = []

  const pushLimit = (limit: PlanLimit): void => {
    if (seenWindows.has(limit.window)) return
    seenWindows.add(limit.window)
    limits.push(limit)
  }

  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim().replace(/^[-*•]\s+/, '')
    if (!line) continue

    const planMatch = /^plan\s*:\s*(.+)$/i.exec(line)
    if (planMatch) {
      const value = planMatch[1]!.trim()
      if (value) tier = value
      continue
    }

    const resetMatch = /^(?:next\s+reset|resets?(?:\s+at)?)\s*:\s*(.+)$/i.exec(line)
    if (resetMatch) {
      const parsed = parseGrokResetDate(resetMatch[1]!, now)
      if (parsed !== null) sharedReset = parsed
      continue
    }

    const periodMatch =
      /^(monthly|weekly|daily|5-hour|hourly)\s+(?:limit|usage)(?:\s+(left|remaining|used))?\s*:\s*(\d+(?:\.\d+)?)\s*%(?:\s*(left|remaining|used))?/i.exec(
        line,
      )
    if (periodMatch) {
      const [window, label] = periodWindow(periodMatch[1]!)
      const rawPct = Number(periodMatch[3])
      if (Number.isFinite(rawPct)) {
        const qualifier = (periodMatch[2] ?? periodMatch[4] ?? '').toLowerCase()
        const used = qualifier === 'left' || qualifier === 'remaining' ? 100 - rawPct : rawPct
        pushLimit(percentLimit(window, label, clampPercent(used), now))
      }
      continue
    }

    const paygAmountMatch =
      /^(?:pay-as-you-go|on-demand)(?:\s+limit)?\s*:\s*\$([\d,.]+)\s*(?:used\s+of|\/)\s*\$([\d,.]+)/i.exec(
        line,
      )
    if (paygAmountMatch) {
      const used = Number(paygAmountMatch[1]!.replace(/,/g, ''))
      const total = Number(paygAmountMatch[2]!.replace(/,/g, ''))
      if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
        pushLimit({
          ...percentLimit('on_demand', 'On-demand', clampPercent((used / total) * 100), now),
          amount: { used, total, unit: 'USD' },
        })
      }
      continue
    }

    const paygPctMatch =
      /^(?:pay-as-you-go|on-demand)(?:\s+limit)?(?:\s+(left|remaining|used))?\s*:\s*(\d+(?:\.\d+)?)\s*%(?:\s*(left|remaining|used))?/i.exec(
        line,
      )
    if (paygPctMatch) {
      const rawPct = Number(paygPctMatch[2])
      if (Number.isFinite(rawPct)) {
        const qualifier = (paygPctMatch[1] ?? paygPctMatch[3] ?? '').toLowerCase()
        const used = qualifier === 'left' || qualifier === 'remaining' ? 100 - rawPct : rawPct
        pushLimit(percentLimit('on_demand', 'On-demand', clampPercent(used), now))
      }
      continue
    }

    const creditsMatch = /^(?:prepaid\s+balance|credits(?:\s+left)?)\s*:\s*\$([\d,.]+)/i.exec(line)
    if (creditsMatch) {
      const amount = Number(creditsMatch[1]!.replace(/,/g, ''))
      if (Number.isFinite(amount) && amount > 0) {
        balances.push(balance('Prepaid balance', amount, 'USD'))
      }
    }
  }

  if (sharedReset !== null) {
    for (let i = 0; i < limits.length; i++) {
      const item = limits[i]!
      if (item.resetsAt === null && item.window !== 'on_demand') {
        limits[i] = { ...item, resetsAt: sharedReset }
      }
    }
  }

  if (limits.length === 0 && balances.length === 0 && !tier) return null
  return { kind: 'usage', usage: { ...(tier ? { tier } : {}), limits, balances } }
}

/** 综合解析 `grok usage [--json]` 进程退出码与标准输出/错误。 */
export function parseGrokCliUsage(
  run: { code: number | null; stdout: string; stderr: string },
  now: number,
): GrokCliUsageResult {
  const combined = `${run.stdout}\n${run.stderr}`
  if (
    run.code !== 0 &&
    /\bnot signed in\b|authentication required|unauthenticated/i.test(combined)
  ) {
    return { kind: 'unauthenticated' }
  }
  const stdout = run.stdout.trim()
  if (stdout) {
    if (stdout.startsWith('{')) {
      try {
        const parsed = parseGrokUsageJson(JSON.parse(stdout), now)
        if (parsed) return parsed
      } catch {
        // 回退尝试纯文本解析。
      }
    }
    const textParsed = parseGrokUsageText(stdout, now)
    if (textParsed) return textParsed
  }
  return { kind: 'unavailable' }
}

const GROK_EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/
const GROK_EMPTY_TIER_VALUES = new Set([
  'none',
  'null',
  'unknown',
  'n/a',
  '-',
  '—',
  'not signed in',
  'not logged in',
  'unauthenticated',
])

function cleanIdentityTier(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim()
  if (!trimmed || GROK_EMPTY_TIER_VALUES.has(trimmed.toLowerCase())) return null
  return trimmed
}

function extractEmail(raw: string | null | undefined): string | null {
  if (!raw) return null
  const match = GROK_EMAIL_PATTERN.exec(raw)
  return match ? match[0] : null
}

/**
 * 解析 `grok whoami` / `grok about` 输出中的真实邮箱与套餐等级（同时兼容纯文本键值、
 * `Signed in as <email>` 与 JSON 结构）。
 */
export function parseGrokIdentityText(raw: string): GrokCliIdentity | null {
  const clean = raw.replace(ANSI_PATTERN, '').replace(/\r\n?/g, '\n').trim()
  if (!clean) return null

  if (clean.startsWith('{')) {
    try {
      const root = object(JSON.parse(clean))
      if (root) {
        const user = object(root.user) ?? object(root.account) ?? object(root.data) ?? root
        const email =
          extractEmail(pickString(root, ['email', 'userEmail', 'user_email'])) ??
          extractEmail(pickString(user, ['email', 'userEmail', 'user_email']))
        const tier = cleanIdentityTier(
          pickString(root, [
            'subscriptionTier',
            'subscription_tier',
            'plan',
            'planName',
            'plan_name',
            'tier',
          ]) ??
            pickString(user, [
              'subscriptionTier',
              'subscription_tier',
              'plan',
              'planName',
              'plan_name',
              'tier',
            ]),
        )
        if (email || tier) return { email, tier }
      }
    } catch {
      // 非完整 JSON 时回退到纯文本解析。
    }
  }

  let email: string | null = null
  let tier: string | null = null

  for (const rawLine of clean.split('\n')) {
    const line = rawLine
      .trim()
      .replace(/^[│|*•-]\s+/, '')
      .trim()
    if (!line) continue

    const labeledEmail =
      /^(?:email|e-mail|account|user|signed\s+in\s+as|logged\s+in\s+as|authenticated\s+as)\b\s*(?:[:=]|\s{2,}|\s+)\s*(.+)$/i.exec(
        line,
      )
    if (labeledEmail) {
      const value = labeledEmail[1]!.trim()
      const found = extractEmail(value)
      if (found && !email) {
        email = found
        // 兼容 `Signed in as alice@example.com (Pro)` 这类末尾括注套餐的格式。
        if (!tier) {
          const paren = /\(([^()@/:]+)\)\s*$/.exec(value)
          const maybeTier = cleanIdentityTier(paren?.[1])
          if (maybeTier) tier = maybeTier
        }
      }
      continue
    }

    const tierMatch =
      /^(?:subscription\s+tier|subscription|plan(?:\s+tier|\s+name)?|tier)\s*(?:[:=]|\s{2,})\s*(.+)$/i.exec(
        line,
      )
    if (tierMatch) {
      const parsedTier = cleanIdentityTier(tierMatch[1])
      if (parsedTier && !tier) tier = parsedTier
      continue
    }

    // 兼容 `grok whoami` 仅打印单行邮箱（或 `<email> (<Tier>)`）。
    if (!email) {
      const bareEmail =
        /^([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?:\s+\(([^()@/:]+)\))?$/.exec(line)
      if (bareEmail) {
        email = bareEmail[1]!
        if (!tier) {
          const maybeTier = cleanIdentityTier(bareEmail[2])
          if (maybeTier) tier = maybeTier
        }
      }
    }
  }

  if (!email && !tier) return null
  return { email, tier }
}

/** 解析 `grok whoami` 或 `grok about` 子进程结果；非零退出码视为不可用并返回 `null`。 */
export function parseGrokCliIdentity(run: {
  code: number | null
  stdout: string
  stderr: string
}): GrokCliIdentity | null {
  if (run.code !== 0) return null
  return parseGrokIdentityText(run.stdout)
}
