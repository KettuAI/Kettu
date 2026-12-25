// Kiro's credits, as Kiro CLI's own client asks `GetUsageLimits`: the plan, the credits used of it,
// bonus credits and paid overage, with the access token the CLI keeps in its SQLite database. The
// database is opened read-only, and an expired token is never renewed.

import path from 'node:path'
import type { PlanLimit, ProviderBalance } from '@shared/agent-host'
import { withAgySqliteReadOnly } from '../acp/agy-sqlite'
import { t } from '../i18n'
import { amountLimit, balance, number, object, time, type VendorUsage } from './common'
import {
  askVendor,
  parseSignIn,
  RenewalDueError,
  UsageReadError,
  variable,
  type SignInPlace,
} from './stored-sign-in'

const VENDOR = 'Kiro'

/** The sign-ins the CLI keeps: a social account's, then an organization's. */
const TOKEN_KEYS = ['kirocli:social:token', 'kirocli:odic:token'] as const
const PROFILE_KEY = 'api.codewhisperer.profile'
const DEFAULT_REGION = 'us-east-1'

// The region ends up in the host the token goes to, so nothing but an AWS region's name passes.
const REGION = /^[a-z]{2}(?:-[a-z]+){1,2}-\d{1,2}$/
const PROFILE_ARN = /^arn:aws[a-z-]*:codewhisperer:([a-z0-9-]+):\d*:profile\/[A-Za-z0-9]+$/

interface StoredRows {
  tokens: (string | null)[]
  profile: string | null
}

/** Where the CLI may keep its database, the first that exists being its own. */
function databases(place: SignInPlace): string[] {
  const moved = variable(place, 'KIRO_TEST_DB_PATH')
  if (moved) return [moved]
  if (place.platform === 'win32') {
    const local = variable(place, 'LOCALAPPDATA') ?? path.join(place.home, 'AppData', 'Local')
    return [path.join(local, 'Kiro-Cli', 'data.sqlite3')]
  }
  const shared = path.join(place.home, '.local', 'share', 'kiro-cli', 'data.sqlite3')
  if (place.platform === 'darwin') {
    return [
      path.join(place.home, 'Library', 'Application Support', 'kiro-cli', 'data.sqlite3'),
      shared,
    ]
  }
  const data = variable(place, 'XDG_DATA_HOME')
  return data ? [path.join(data, 'kiro-cli', 'data.sqlite3'), shared] : [shared]
}

const text = (value: unknown): string | null => {
  const read = value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : value
  return typeof read === 'string' && read.trim() ? read.trim() : null
}

/** The stored sign-in's rows; null when the CLI keeps none here. */
async function storedRows(place: SignInPlace): Promise<StoredRows | null> {
  for (const file of databases(place)) {
    let rows: StoredRows | null
    try {
      rows = await withAgySqliteReadOnly(
        file,
        (db) => {
          const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          const read = (table: 'auth_kv' | 'state', key: string): string | null =>
            has.get(table)
              ? text(db.prepare(`SELECT value FROM ${table} WHERE key = ?`).get(key)?.value)
              : null
          return {
            tokens: TOKEN_KEYS.map((key) => read('auth_kv', key)),
            profile: read('state', PROFILE_KEY),
          }
        },
        { busyTimeoutMs: 250, retries: 1 },
      )
    } catch {
      throw new UsageReadError(t('usageRead.storedUnreadable'))
    }
    if (rows?.tokens.some((token) => token !== null)) return rows
  }
  return null
}

/** The profile's ARN and the region it is in; null for anything else. */
function profileOf(value: unknown): { arn: string; region: string } | null {
  if (typeof value !== 'string') return null
  const region = PROFILE_ARN.exec(value)?.[1]
  return region && REGION.test(region) ? { arn: value, region } : null
}

/** The bonus credits still to spend, each with the day it ends. */
function bonuses(value: unknown, now: number): ProviderBalance[] {
  const found: ProviderBalance[] = []
  for (const item of Array.isArray(value) ? value : []) {
    const bonus = object(item)
    const total = number(bonus?.usageLimitWithPrecision ?? bonus?.usageLimit)
    if (!bonus || total === null) continue
    if (typeof bonus.status === 'string' && bonus.status !== 'ACTIVE') continue
    const until = time(bonus.expiresAt)
    const left = total - (number(bonus.currentUsageWithPrecision ?? bonus.currentUsage) ?? 0)
    if (left <= 0 || (until !== null && until <= now)) continue
    const name =
      typeof bonus.displayName === 'string' && bonus.displayName.trim()
        ? bonus.displayName.trim().slice(0, 80)
        : 'Bonus credits'
    // A balance is told apart by its name, which two grants may share.
    const again = found.filter((b) => b.label === name || b.label.startsWith(`${name} (`)).length
    found.push(balance(again ? `${name} (${again + 1})` : name, left, 'credits', until))
  }
  return found
}

/** The plan and credits of a `GetUsageLimits` reply; null when it tells no credits. */
export function parseKiroUsage(value: unknown, now: number): VendorUsage | null {
  const root = object(value)
  const list = Array.isArray(root?.usageBreakdownList) ? root.usageBreakdownList : []
  const credits = list.map(object).find((entry) => entry?.resourceType === 'CREDIT')
  if (!root || !credits) return null
  const used = number(credits.currentUsageWithPrecision ?? credits.currentUsage)
  const total = number(credits.usageLimitWithPrecision ?? credits.usageLimit)
  if (used === null || total === null) return null

  const extra = bonuses(credits.bonuses, now)
  const overage = object(root.overageConfiguration)?.overageStatus === 'ENABLED'
  const limits: PlanLimit[] = []
  if (total > 0) {
    const resetsAt = time(credits.nextDateReset ?? root.nextDateReset)
    const limit = amountLimit('monthly', 'Monthly', used, total, 'credits', now, resetsAt)
    if (limit.state === 'reached' && (overage || extra.length > 0)) limit.extraUsage = true
    limits.push(limit)
  }
  const balances = [balance('Balance', Math.max(0, total - used), 'credits'), ...extra]
  if (overage) {
    const currency = typeof credits.currency === 'string' ? credits.currency : 'USD'
    balances.push(balance('Paid overage on', number(credits.overageCharges) ?? 0, currency))
  }
  const plan = object(root.subscriptionInfo)?.subscriptionTitle
  return {
    ...(typeof plan === 'string' && plan.trim() ? { tier: plan.trim() } : {}),
    limits,
    balances,
  }
}

export type KiroTokenState = 'live' | 'renewal_due' | 'expired' | 'missing' | 'unreadable'

type InspectedKiroTokens =
  | { kind: 'live'; token: Record<string, unknown>; access: string }
  | { kind: 'renewal_due' | 'expired' | 'missing' }

/** Classifies stored Kiro tokens without mutating the database or refreshing credentials. */
function inspectTokens(rows: StoredRows | null, now: number): InspectedKiroTokens {
  let expired = false
  let renewable = false
  for (const row of rows?.tokens ?? []) {
    const stored = row === null ? null : object(parseSignIn(row))
    const secret = text(stored?.access_token)
    const refresh = text(stored?.refresh_token)
    const refreshUntil = time(
      stored?.refresh_expires_at ?? stored?.refresh_token_expires_at ?? stored?.refreshExpiresAt,
    )
    const canRenew = Boolean(refresh) && (refreshUntil === null || refreshUntil > now)
    if (!secret) {
      if (canRenew) renewable = true
      else if (refresh) expired = true
      continue
    }
    const until = time(stored?.expires_at)
    if (until !== null && until <= now) {
      if (canRenew) renewable = true
      else expired = true
      continue
    }
    return { kind: 'live', token: stored!, access: secret }
  }
  if (renewable) return { kind: 'renewal_due' }
  if (expired) return { kind: 'expired' }
  return { kind: 'missing' }
}

/** Read-only check of whether Kiro's stored token is live, due for renewal, expired, or missing. */
export async function inspectKiroTokenState(
  place: Pick<SignInPlace, 'env' | 'home' | 'platform' | 'now'>,
): Promise<KiroTokenState> {
  try {
    const rows = await storedRows(place)
    return inspectTokens(rows, place.now).kind
  } catch {
    return 'unreadable'
  }
}

/** Reads the credits with the CLI's own sign-in, only from AWS in the region it belongs to. */
export async function readKiroUsage(place: SignInPlace): Promise<VendorUsage> {
  const rows = await storedRows(place)
  const inspected = inspectTokens(rows, place.now)
  // Told as a failed read and not as signed out, so a wrong guess never stands before a session.
  if (inspected.kind !== 'live') {
    if (inspected.kind === 'renewal_due') throw new RenewalDueError(VENDOR)
    throw new UsageReadError(
      t(inspected.kind === 'expired' ? 'usageRead.kiro.expired' : 'usageRead.kiro.notSignedIn'),
    )
  }
  const { token, access } = inspected

  const profile =
    profileOf(token.profile_arn) ??
    (rows?.profile ? profileOf(object(parseSignIn(rows.profile))?.arn) : null)
  const region = profile?.region ?? text(token.region) ?? DEFAULT_REGION
  if (!REGION.test(region)) {
    throw new UsageReadError(t('usageRead.endpointNotListed', { vendor: VENDOR }))
  }
  const origin = `https://q.${region}.amazonaws.com`
  let reply: unknown
  try {
    reply = await askVendor(
      {
        vendor: VENDOR,
        origins: [origin],
        url: `${origin}/`,
        method: 'POST',
        headers: {
          authorization: `Bearer ${access}`,
          'content-type': 'application/x-amz-json-1.0',
          'x-amz-target': 'AmazonCodeWhispererService.GetUsageLimits',
        },
        body: JSON.stringify({
          origin: 'AI_EDITOR',
          ...(profile ? { profileArn: profile.arn } : {}),
          resourceType: 'AGENTIC_REQUEST',
          isEmailRequired: false,
        }),
      },
      place,
    )
  } catch (error) {
    if (error instanceof UsageReadError && (error.status === 401 || error.status === 403)) {
      throw new UsageReadError(t('usageRead.kiro.refused'), error.status)
    }
    throw error
  }
  const usage = parseKiroUsage(reply, place.now)
  if (!usage) throw new UsageReadError(t('usageRead.noPlanUsage', { vendor: VENDOR }))
  return usage
}
