// Codex 账号与套餐限额到 Kettu 领域模型的映射，套餐显示名与官方 Codex CLI / ChatGPT 保持同步。

import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import { t } from '../i18n'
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

const DAY_MINUTES = 24 * 60
const DEFAULT_POOL = 'codex'

/** A window's id and label by its length, as Codex's own `/status` names it. */
function windowOf(minutes: number | null): { window: string; label: string } | null {
  if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) return null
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

function mapWindow(
  window: RateLimitWindow | null,
  pool: string | null,
  now: number,
): PlanLimit | null {
  if (!window) return null
  const named = windowOf(window.windowDurationMins)
  if (!named) return null
  const used = Math.min(100, Math.max(0, window.usedPercent))
  return {
    window: pool ? `${slug(pool)}_${named.window}` : named.window,
    label: pool ? `${named.label} · ${pool}` : named.label,
    usedPercent: used,
    resetsAt: window.resetsAt === null ? null : window.resetsAt * 1000,
    state: used >= 100 ? 'reached' : 'ok',
    observedAt: now,
  }
}

/** The windows of one limit pool; pools other than Codex's own are named in the label. */
export function mapRateLimits(snapshot: RateLimitSnapshot, now: number): PlanLimit[] {
  const id = snapshot.limitId ?? DEFAULT_POOL
  const pool = id === DEFAULT_POOL ? null : (snapshot.limitName ?? id)
  return [snapshot.primary, snapshot.secondary]
    .map((window) => mapWindow(window, pool, now))
    .filter((limit) => limit !== null)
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
