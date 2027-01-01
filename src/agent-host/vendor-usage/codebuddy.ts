// Codebuddy Code's plan credits and expiry dates (2.189.0+), read with the local sign-in kept in
// `<sharedDataPath>/Data/Public/auth/Tencent-Cloud.coding-copilot.info`. The token is read in
// memory for the read-only billing requests and dropped: never kept, refreshed, or logged.
// Follows CC Switch,
// https://github.com/farion1231/cc-switch/blob/8cb37ad/src-tauri/src/services/codebuddy_account/quota.rs
// Copyright (c) 2025 Jason Young. MIT License.

import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import type { PlanLimit } from '@shared/agent-host'
import { codebuddyCredentialFile, codebuddyLogoutMarkerFile } from '../codebuddy/credentials'
import { currentLocale, t } from '../i18n'
import { amountLimit, balance, number, object, time, type VendorUsage } from './common'
import {
  askWithLiveToken,
  parseSignIn,
  readSignInFile,
  SignInMissingError,
  tokenExpired,
  UsageReadError,
  variable,
  type SignInPlace,
} from './stored-sign-in'

const VENDOR = 'Codebuddy Code'
const MAX_BODY_BYTES = 256 * 1024

const PERSONAL_SUMMARY_PATH = '/billing/meter/get-user-resource-summary'
const ENTERPRISE_USAGE_PATH = '/v2/billing/meter/get-enterprise-user-usage'
const FREE_PACKAGES_PATH = '/billing/meter/get-user-resource-free-packages'
const PAID_PACKAGES_PATH = '/billing/meter/get-user-resource-paid-packages'

const PACKAGES_PAGE_SIZE = 200
const PACKAGE_STATUSES = [0, 3] as const
// Daily slice-capacity entries expire at the end of the same day and are excluded from package expiry.
const SLICE_CAPACITY_TYPE = 4
// Billing backend datetime strings ("YYYY-MM-DD HH:MM:SS") are in UTC+8 (Beijing time).
const BILLING_UTC_OFFSET_MS = 8 * 60 * 60 * 1000
// Far-future placeholder expiry dates (e.g. 2035 or 2049) represent non-expiring credits.
const NEVER_EXPIRES_AFTER_MS = 10 * 365 * 24 * 60 * 60 * 1000

export const CODEBUDDY_ALLOWED_DOMAIN_SUFFIXES = [
  'codebuddy.cn',
  'codebuddy.ai',
  'workbuddy.cn',
  'copilot.tencent.com',
  'copilot-staging.tencent.com',
  'staging-copilot.tencent.com',
  'staging-codebuddy.tencent.com',
  'copilot.qq.com',
  'copilot-staging.qq.com',
] as const

const FREE_PACKAGE_CODES = [
  'TCACA_code_001_PqouKr6QWV',
  'TCACA_code_008_cfWoLwvjU4',
  'TCACA_code_035_ArVxJcGDsm',
  'TCACA_code_006_DbXS0lrypC',
  'TCACA_code_039_KRcQj7wUat',
  'TCACA_code_040_mi9rCYg46x',
  'TCACA_code_007_nzdH5h4Nl0',
  'TCACA_code_028_NtpWi0jzXs',
  'TCACA_code_037_WxOD3MpI2o',
  'TCACA_code_029_6wCGEWquYy',
  'TCACA_code_030_BjSt89qTvr',
] as const

const PAID_PACKAGE_CODES = [
  'TCACA_code_002_AkiJS3ZHF5',
  'TCACA_code_005_maRGyrHhw1',
  'TCACA_code_003_FAnt7lcmRT',
  'TCACA_code_023_4xbGhMrE6q',
  'TCACA_code_026_BaESVICNoi',
  'TCACA_code_027_0FCGVA6vSa',
  'TCACA_code_043_6oIkxT7Z0S',
  'TCACA_code_009_0XmEQc2xOf',
  'TCACA_code_038_OhvqZtiPKr',
  'TCACA_code_036_lupO5WgNdG',
] as const

const FREE_PACKAGE_SET = new Set<string>(FREE_PACKAGE_CODES)
const PAID_PACKAGE_SET = new Set<string>(PAID_PACKAGE_CODES)

export interface CodebuddyCredentials {
  accessToken: string
  refreshToken: string | null
  uid: string
  domain: string | null
  enterpriseId: string | null
  accessExpiresAt: number | null
  refreshExpiresAt: number | null
}

export type CodebuddyCredentialParseResult =
  { kind: 'ok'; credentials: CodebuddyCredentials } | { kind: 'missing' } | { kind: 'unreadable' }

export interface CodebuddyPersonalSummary {
  planName: string | null
  tier: string | undefined
  isPaid: boolean
  total: number
  remaining: number
  used: number
  packageCodes: string[]
}

export interface CodebuddyCreditExpiry {
  credits: number
  expiresAt: number | null
}

export interface CodebuddyPackageDetailRequest {
  path: string
  body: Record<string, unknown>
}

export type CodebuddyEnvelopeResult =
  { kind: 'ok'; data: Record<string, unknown> } | { kind: 'rejected' } | { kind: 'empty' }

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function positiveAmount(value: unknown): number {
  const parsed = number(value)
  return parsed !== null && parsed > 0 ? parsed : 0
}

export function hasCodebuddyPlanPrefix(label: string): boolean {
  return /^codebuddy\b/i.test(label)
}

function formatPlanTier(planName: string | null): string | undefined {
  if (!planName) return undefined
  return hasCodebuddyPlanPrefix(planName) ? planName : `Codebuddy ${planName}`
}

/** Validates `auth.domain` against Codebuddy's allowlisted hosts and returns its `https://` origin. */
export function resolveCodebuddyOrigin(domain: string | null | undefined): string | null {
  const host = domain?.trim().replace(/\.+$/, '').toLowerCase() ?? ''
  if (!host || !/^[a-z0-9.-]+$/.test(host) || host.includes('..')) return null
  if (host.startsWith('.') || host.startsWith('-') || host.endsWith('-')) return null
  const allowed = CODEBUDDY_ALLOWED_DOMAIN_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  )
  if (!allowed) return null
  let parsed: URL
  try {
    parsed = new URL(`https://${host}`)
  } catch {
    return null
  }
  return parsed.hostname === host && parsed.port === '' ? parsed.origin : null
}

/** Parses Codebuddy CLI's local session payload without logging or modifying secrets. */
export function parseCodebuddyCredentials(value: unknown): CodebuddyCredentialParseResult {
  const root = object(value)
  if (!root || '$wbEncrypted' in root) return { kind: 'unreadable' }
  const auth = object(root.auth)
  const account = object(root.account)
  if (!auth || !account) return { kind: 'missing' }
  const encryptedToken = object(auth.accessToken)
  if (encryptedToken && '$wbEncrypted' in encryptedToken) return { kind: 'unreadable' }

  const accessToken = nonEmptyString(auth.accessToken)
  const rawUid = account.uid
  const uid =
    typeof rawUid === 'string'
      ? nonEmptyString(rawUid)
      : typeof rawUid === 'number' && Number.isFinite(rawUid)
        ? String(rawUid)
        : null
  if (!accessToken || !uid) return { kind: 'missing' }

  const lastRefresh = time(auth.lastRefreshTime)
  const expiresIn = number(auth.expiresIn)
  const refreshExpiresIn = number(auth.refreshExpiresIn)
  const accessExpiresAt =
    time(auth.expiresAt) ??
    (lastRefresh !== null && expiresIn !== null && expiresIn > 0
      ? lastRefresh + Math.round(expiresIn * 1000)
      : null)
  const refreshExpiresAt =
    time(auth.refreshExpiresAt) ??
    (lastRefresh !== null && refreshExpiresIn !== null && refreshExpiresIn > 0
      ? lastRefresh + Math.round(refreshExpiresIn * 1000)
      : null)

  return {
    kind: 'ok',
    credentials: {
      accessToken,
      refreshToken: nonEmptyString(auth.refreshToken),
      uid,
      domain: nonEmptyString(auth.domain),
      enterpriseId: nonEmptyString(account.enterpriseId),
      accessExpiresAt,
      refreshExpiresAt,
    },
  }
}

/**
 * `AgentAccount.id` of a sign-in: a hash, so the user id itself goes nowhere. The site and the
 * enterprise are part of it, since each has users and credits of its own.
 */
function accountIdOf(creds: CodebuddyCredentials, origin: string): string {
  return createHash('sha256')
    .update(['codebuddy', origin, creds.enterpriseId ?? '', creds.uid].join('\0'))
    .digest('hex')
}

/** `AgentAccount.id` of the CLI's local sign-in; null when it keeps none that can be read. */
export async function readCodebuddyAccountId(place: SignInPlace): Promise<string | null> {
  if (usesKeyOrMemory(place)) return null
  try {
    const file = codebuddyCredentialFile(place.env, place.home, place.platform)
    if (await logoutMarkerExists(codebuddyLogoutMarkerFile(file))) return null
    const text = await readSignInFile(file)
    const parsed = text === null ? null : parseCodebuddyCredentials(parseSignIn(text))
    if (parsed?.kind !== 'ok') return null
    const origin = resolveCodebuddyOrigin(parsed.credentials.domain)
    return origin ? accountIdOf(parsed.credentials, origin) : null
  } catch {
    return null
  }
}

/** Whether the CLI signs in with a key or keeps its sign-in in memory, so the file is not its. */
function usesKeyOrMemory(place: SignInPlace): boolean {
  return (
    variable(place, 'CODEBUDDY_CREDENTIALS_IN_MEMORY') === '1' ||
    variable(place, 'CODEBUDDY_API_KEY') !== undefined ||
    variable(place, 'CODEBUDDY_AUTH_TOKEN') !== undefined
  )
}

/**
 * Parses a Codebuddy billing timestamp into epoch ms: Unix seconds/ms, Beijing-time
 * `YYYY-MM-DD HH:MM:SS` strings (UTC+8), or ISO 8601 strings with explicit timezone.
 */
export function parseCodebuddyBillingTime(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? (value < 1e12 ? value * 1000 : value) : null
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  if (/^\d+$/.test(text)) {
    const parsed = Number(text)
    return Number.isFinite(parsed) && parsed > 0 ? (parsed < 1e12 ? parsed * 1000 : parsed) : null
  }
  const beijing = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text)
  if (beijing) {
    const year = Number(beijing[1])
    const month = Number(beijing[2])
    const day = Number(beijing[3])
    const hour = Number(beijing[4])
    const minute = Number(beijing[5])
    const second = Number(beijing[6])
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null
    }
    const utcDay = new Date(Date.UTC(year, month - 1, day))
    if (
      utcDay.getUTCFullYear() !== year ||
      utcDay.getUTCMonth() !== month - 1 ||
      utcDay.getUTCDate() !== day
    ) {
      return null
    }
    const ms = Date.UTC(year, month - 1, day, hour, minute, second) - BILLING_UTC_OFFSET_MS
    return Number.isFinite(ms) && ms > 0 ? ms : null
  }
  if (/[tT]|[zZ]|[+-]\d{2}:?\d{2}$/.test(text)) {
    const at = Date.parse(text)
    return Number.isFinite(at) && at > 0 ? at : null
  }
  return null
}

function unwrapEnvelope(value: unknown): CodebuddyEnvelopeResult {
  const root = object(value)
  if (!root) return { kind: 'empty' }
  const code = number(root.code)
  if (code !== null && code !== 0) return { kind: 'rejected' }
  const data = object(root.data)
  if (!data) return { kind: 'empty' }
  return { kind: 'ok', data }
}

/** Parses `/billing/meter/get-user-resource-summary` into cycle totals and package codes. */
export function parseCodebuddyPersonalSummary(
  value: unknown,
): { kind: 'ok'; summary: CodebuddyPersonalSummary } | { kind: 'rejected' } | { kind: 'empty' } {
  const unwrapped = unwrapEnvelope(value)
  if (unwrapped.kind !== 'ok') return unwrapped
  const { data } = unwrapped

  const packages = Array.isArray(data.Packages) ? data.Packages : null
  const planName = nonEmptyString(data.SubscriptionPackageName)
  const hasPaidFlag = typeof data.IsPaidUser === 'boolean'
  if (!packages && planName === null && !hasPaidFlag) return { kind: 'empty' }

  let total = 0
  let remaining = 0
  let used = 0
  const packageCodes: string[] = []
  for (const item of packages ?? []) {
    const pkg = object(item)
    if (!pkg) continue
    const pkgTotal = positiveAmount(pkg.CycleTotalCapacity)
    const pkgRemain = positiveAmount(pkg.CycleRemainCapacity)
    const rawUsed = number(pkg.CycleUsedCapacity)
    const pkgUsed = rawUsed !== null ? Math.max(0, rawUsed) : Math.max(0, pkgTotal - pkgRemain)
    total += pkgTotal
    remaining += pkgRemain
    used += pkgUsed
    const code = nonEmptyString(pkg.PackageCode)
    if (code) packageCodes.push(code)
  }

  return {
    kind: 'ok',
    summary: {
      planName,
      tier: formatPlanTier(planName),
      isPaid: data.IsPaidUser === true,
      total,
      remaining,
      used,
      packageCodes,
    },
  }
}

function billingSlicePeriod(now: number): [string, string] {
  const d = new Date(now + BILLING_UTC_OFFSET_MS)
  const year = String(d.getUTCFullYear()).padStart(4, '0')
  const month = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  const prefix = `${year}-${month}-${day}`
  return [`${prefix} 00:00:00`, `${prefix} 23:59:59`]
}

/** Builds free/paid package detail requests for the package categories seen in the summary. */
export function buildCodebuddyPackageDetailRequests(
  packageCodes: readonly string[],
  now: number,
): CodebuddyPackageDetailRequest[] {
  const requests: CodebuddyPackageDetailRequest[] = []
  if (packageCodes.some((code) => FREE_PACKAGE_SET.has(code))) {
    const [start, end] = billingSlicePeriod(now)
    requests.push({
      path: FREE_PACKAGES_PATH,
      body: {
        PageNumber: 1,
        PageSize: PACKAGES_PAGE_SIZE,
        PackageCodes: [...FREE_PACKAGE_CODES],
        Status: [...PACKAGE_STATUSES],
        SlicePeriodStartTime: start,
        SlicePeriodEndTime: end,
      },
    })
  }
  if (packageCodes.some((code) => PAID_PACKAGE_SET.has(code))) {
    requests.push({
      path: PAID_PACKAGES_PATH,
      body: {
        PageNumber: 1,
        PageSize: PACKAGES_PAGE_SIZE,
        PackageCodes: [...PAID_PACKAGE_CODES],
        Status: [...PACKAGE_STATUSES],
        NeedRenewInfo: true,
      },
    })
  }
  return requests
}

/** Extracts remaining credits and expiry timestamps per active resource package, soonest first. */
export function parseCodebuddyPackageExpiries(
  bodies: readonly unknown[],
  now: number,
): CodebuddyCreditExpiry[] | null {
  const seen = new Set<string>()
  const expiries: CodebuddyCreditExpiry[] = []
  for (const body of bodies) {
    const unwrapped = unwrapEnvelope(body)
    if (unwrapped.kind !== 'ok') return null
    const accounts = Array.isArray(unwrapped.data.Accounts) ? unwrapped.data.Accounts : []
    for (const item of accounts) {
      const pkg = object(item)
      if (!pkg) continue
      if (pkg.ResourceId !== undefined && pkg.ResourceId !== null) {
        const resourceKey = String(pkg.ResourceId)
        if (seen.has(resourceKey)) continue
        seen.add(resourceKey)
      }
      const slice =
        number(pkg.CapacityType) === SLICE_CAPACITY_TYPE &&
        Array.isArray(pkg.SlicePeriodUsageDetails) &&
        pkg.SlicePeriodUsageDetails.length > 0
      if (slice) continue

      const credits =
        positiveAmount(pkg.CapacitySizePrecise) > 0
          ? positiveAmount(pkg.CapacityRemainPrecise)
          : positiveAmount(pkg.CycleCapacityRemainPrecise) ||
            positiveAmount(pkg.CycleCapacityRemain)
      if (credits <= 0) continue

      const resourceEnd =
        parseCodebuddyBillingTime(pkg.DeductionEndTime) ??
        parseCodebuddyBillingTime(pkg.ExpiredTime)
      const cycleEnd = parseCodebuddyBillingTime(pkg.CycleEndTime)
      const candidates = [resourceEnd, cycleEnd].filter((at): at is number => at !== null)
      const earliest = candidates.length > 0 ? Math.min(...candidates) : null
      const expiresAt =
        earliest !== null && earliest - now < NEVER_EXPIRES_AFTER_MS ? earliest : null
      expiries.push({ credits, expiresAt })
    }
  }
  expiries.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))
  return expiries
}

/** Maps a parsed personal summary and optional package expiries into Kettu's `VendorUsage`. */
export function buildCodebuddyPersonalUsage(
  summary: CodebuddyPersonalSummary,
  expiries: readonly CodebuddyCreditExpiry[] | null,
  now: number,
): VendorUsage {
  const earliestExpiry = expiries?.find((item) => item.expiresAt !== null)?.expiresAt ?? null
  const limits: PlanLimit[] = []
  if (summary.total > 0) {
    const limit = amountLimit(
      'monthly',
      'Monthly',
      summary.used,
      summary.total,
      'credits',
      now,
      earliestExpiry,
    )
    if (summary.remaining <= 0 && limit.state !== 'reached') {
      limit.state = 'reached'
      limit.usedPercent = 100
    }
    limits.push(limit)
  }
  const balances = [
    balance('Balance', summary.remaining, 'credits', summary.remaining > 0 ? earliestExpiry : null),
  ]
  return {
    ...(summary.tier ? { tier: summary.tier } : {}),
    limits,
    balances,
  }
}

/** Parses `/v2/billing/meter/get-enterprise-user-usage` into Kettu's `VendorUsage`. */
export function parseCodebuddyEnterpriseUsage(
  value: unknown,
  now: number,
): { kind: 'ok'; usage: VendorUsage } | { kind: 'rejected' } | { kind: 'empty' } {
  const unwrapped = unwrapEnvelope(value)
  if (unwrapped.kind !== 'ok') return unwrapped
  const { data } = unwrapped

  const rawLimit = number(data.limit_num ?? data.limitNum)
  if (rawLimit === null) return { kind: 'empty' }
  const used = positiveAmount(data.used_num ?? data.credit)

  if (rawLimit < 0) {
    return {
      kind: 'ok',
      usage: {
        limits: [
          {
            window: 'unlimited',
            label: 'Unlimited',
            usedPercent: 0,
            resetsAt: null,
            state: 'ok',
            observedAt: now,
          },
        ],
        balances: [],
      },
    }
  }

  if (rawLimit === 0) {
    return {
      kind: 'ok',
      usage: {
        limits: [],
        balances: [balance('Balance', 0, 'credits')],
      },
    }
  }

  const remaining = Math.max(0, rawLimit - used)
  const rawCycleEnd = parseCodebuddyBillingTime(data.cycleEndTime ?? data.cycle_end_time)
  const cycleEnd =
    rawCycleEnd !== null && rawCycleEnd - now < NEVER_EXPIRES_AFTER_MS ? rawCycleEnd : null
  const limit = amountLimit('monthly', 'Monthly', used, rawLimit, 'credits', now, cycleEnd)
  if (remaining <= 0 && limit.state !== 'reached') {
    limit.state = 'reached'
    limit.usedPercent = 100
  }
  return {
    kind: 'ok',
    usage: {
      limits: [limit],
      balances: [balance('Balance', remaining, 'credits', remaining > 0 ? cycleEnd : null)],
    },
  }
}

async function logoutMarkerExists(markerFile: string): Promise<boolean> {
  try {
    await lstat(markerFile)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
}

function requestHeaders(creds: CodebuddyCredentials): Record<string, string> {
  return {
    authorization: `Bearer ${creds.accessToken}`,
    'content-type': 'application/json',
    'accept-language': currentLocale(),
    'x-user-id': creds.uid,
    'x-product': 'SaaS',
    ...(creds.domain ? { 'x-domain': creds.domain } : {}),
    ...(creds.enterpriseId
      ? { 'x-enterprise-id': creds.enterpriseId, 'x-tenant-id': creds.enterpriseId }
      : {}),
  }
}

/**
 * Reads Codebuddy Code plan credits and expiry dates using the CLI's local sign-in file.
 * Never refreshes tokens, logs credentials, or sends tokens outside allowlisted domains.
 */
export async function readCodebuddyUsage(place: SignInPlace): Promise<VendorUsage> {
  if (usesKeyOrMemory(place)) {
    throw new UsageReadError(t('usageRead.noApiKeyUsage', { vendor: VENDOR }))
  }

  const authFile = codebuddyCredentialFile(place.env, place.home, place.platform)
  const markerFile = codebuddyLogoutMarkerFile(authFile)
  if (await logoutMarkerExists(markerFile)) {
    throw new SignInMissingError(VENDOR)
  }

  const rawText = await readSignInFile(authFile)
  if (rawText === null) {
    throw new SignInMissingError(VENDOR)
  }

  const parsedCreds = parseCodebuddyCredentials(parseSignIn(rawText))
  if (parsedCreds.kind === 'unreadable') {
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  if (parsedCreds.kind === 'missing') {
    throw new UsageReadError(t('usageRead.notSignedIn', { vendor: VENDOR }))
  }

  const creds = parsedCreds.credentials
  if (creds.refreshExpiresAt !== null && creds.refreshExpiresAt <= place.now) {
    throw tokenExpired(VENDOR, null)
  }
  if (creds.accessExpiresAt !== null && creds.accessExpiresAt <= place.now) {
    throw tokenExpired(VENDOR, creds.refreshToken)
  }

  const origin = resolveCodebuddyOrigin(creds.domain)
  if (!origin) {
    throw new UsageReadError(t('usageRead.otherServer', { vendor: VENDOR }))
  }

  const accountId = accountIdOf(creds, origin)
  const headers = requestHeaders(creds)
  const post = (route: string, body: Record<string, unknown>) =>
    askWithLiveToken(
      {
        vendor: VENDOR,
        origins: [origin],
        url: `${origin}${route}`,
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        maxBytes: MAX_BODY_BYTES,
      },
      place,
    )

  if (creds.enterpriseId) {
    const reply = await post(ENTERPRISE_USAGE_PATH, {})
    const parsed = parseCodebuddyEnterpriseUsage(reply, place.now)
    if (parsed.kind === 'rejected') {
      throw new UsageReadError(t('usageRead.refusedAccount', { vendor: VENDOR }))
    }
    if (parsed.kind === 'empty') {
      throw new UsageReadError(t('usageRead.noPlanUsage', { vendor: VENDOR }))
    }
    return { ...parsed.usage, accountId }
  }

  const reply = await post(PERSONAL_SUMMARY_PATH, {})
  const parsed = parseCodebuddyPersonalSummary(reply)
  if (parsed.kind === 'rejected') {
    throw new UsageReadError(t('usageRead.refusedAccount', { vendor: VENDOR }))
  }
  if (parsed.kind === 'empty') {
    throw new UsageReadError(t('usageRead.noPlanUsage', { vendor: VENDOR }))
  }

  // Detail lookups only supply per-package expiry dates; a failure degrades to summary totals.
  let expiries: CodebuddyCreditExpiry[] | null = null
  const detailRequests = buildCodebuddyPackageDetailRequests(parsed.summary.packageCodes, place.now)
  if (detailRequests.length > 0) {
    try {
      const detailBodies = await Promise.all(detailRequests.map((req) => post(req.path, req.body)))
      expiries = parseCodebuddyPackageExpiries(detailBodies, place.now)
    } catch {
      expiries = null
    }
  }

  return { ...buildCodebuddyPersonalUsage(parsed.summary, expiries, place.now), accountId }
}
