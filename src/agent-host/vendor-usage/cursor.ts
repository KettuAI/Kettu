// Cursor's plan usage, as the Cursor CLI's own client reads it from its Dashboard service (CLI
// 2026.10.22+): with the access token the CLI keeps in the macOS keychain, Windows DPAPI
// (`auth.dpapi`) or Credential Manager, else in its auth.json. The stored credential is read in
// memory for the requests and dropped. Only the Enterprise fallback uses the website session.

import { execFile } from 'node:child_process'
import path from 'node:path'
import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import { isCodexLimitRejectionError } from '../codex/account'
import { stripAnsi } from '../exit-reason'
import { t } from '../i18n'
import { amountLimit, number, object, percentLimit, time, type VendorUsage } from './common'
import {
  askVendor,
  parseSignIn,
  readSignInFile,
  UsageReadError,
  variable,
  type SignInPlace,
} from './stored-sign-in'

const VENDOR = 'Cursor'
const ORIGIN = 'https://api2.cursor.sh'
const WEBSITE = 'https://cursor.com'
/** Keep the API bearer token and the website session cookie on separate origins. */
export const CURSOR_ORIGINS = [ORIGIN] as const
export const CURSOR_WEBSITE_ORIGINS = [WEBSITE] as const

/** The keychain item the CLI keeps its access token in: `<app>-access-token` for `<app>-user`. */
const KEYCHAIN = { service: 'cursor-access-token', account: 'cursor-user' }

/** The Windows Credential Manager item the CLI uses when `CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER=1`. */
const WINDOWS_CREDENTIAL = { resource: 'cursor-credentials', user: 'cursor-user' }

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

/** How long a refused keychain prompt is not shown again. */
export const KEYCHAIN_BACKOFF_MS = 10 * 60_000

/** A keychain read's outcome: the secret, no such item, or the user's refusal. */
export type KeychainAnswer = { secret: string } | { missing: true } | { refused: true }

export type KeychainRead = (service: string, account: string) => Promise<KeychainAnswer>

/** Unprotects a Windows DPAPI CurrentUser base64 blob into UTF-8 text. */
export type WindowsDpapiUnprotect = (base64Blob: string) => Promise<string>

/** A Windows Credential Manager read's outcome: the secret or no matching item. */
export type WindowsCredentialAnswer = { secret: string } | { missing: true }

export type WindowsCredentialRead = (
  resource: string,
  user: string,
) => Promise<WindowsCredentialAnswer>

/** Where and how a Cursor read finds the sign-in, beyond what every stored sign-in read gets. */
export interface CursorPlace extends SignInPlace {
  keychain?: KeychainRead
  dpapiUnprotect?: WindowsDpapiUnprotect
  windowsCredential?: WindowsCredentialRead
}

/** The keychain refused this read, or did within the backoff. */
export class KeychainRefused extends UsageReadError {
  override name = 'KeychainRefused'
}

let refusedAt: number | null = null

/** Forgets a refusal, so the next read asks the keychain again. */
export function forgetKeychainRefusal(): void {
  refusedAt = null
}

// `security` exits with 44 when no item matches; any other failure is a refusal or a dismissed
// prompt, which it reports the same way.
const MISSING_ITEM = 44

const systemKeychain: KeychainRead = (service, account) =>
  new Promise((resolve) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { timeout: 60_000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (!error) {
          const secret = stdout.trim()
          resolve(secret ? { secret } : { missing: true })
          return
        }
        const code = (error as { code?: unknown }).code
        resolve(code === MISSING_ITEM ? { missing: true } : { refused: true })
      },
    )
  })

/** Extracts the base64 DPAPI blob from Cursor's `auth.dpapi` JSON envelope. */
export function parseDpapiEnvelope(text: string): string {
  const record = object(parseSignIn(text.replace(/^\uFEFF/, '')))
  if (!record || record.version !== 1 || typeof record.dpapi !== 'string') {
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  const blob = record.dpapi.trim()
  if (!blob || blob.length % 4 !== 0 || !BASE64_RE.test(blob)) {
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  return blob
}

/** The folder where the CLI stores `auth.json` (and `auth.dpapi` on Windows). */
function authFolder(place: SignInPlace): string {
  if (place.platform === 'win32') {
    const roaming = variable(place, 'APPDATA') ?? path.join(place.home, 'AppData', 'Roaming')
    return path.join(roaming, 'Cursor')
  }
  if (place.platform === 'darwin') return path.join(place.home, '.cursor')
  const config = variable(place, 'XDG_CONFIG_HOME') ?? path.join(place.home, '.config')
  return path.join(config, 'cursor')
}

/** The CLI's auth.json, where it keeps the token or an OS secret-store marker. */
function authFile(place: SignInPlace): string {
  return path.join(authFolder(place), 'auth.json')
}

/** The CLI's Windows DPAPI-protected credential file beside `auth.json`. */
function dpapiFile(place: SignInPlace): string {
  return path.join(authFolder(place), 'auth.dpapi')
}

/** Directories and filenames watched for external Cursor CLI credential changes. */
export function cursorAuthWatchTargets(place: Pick<SignInPlace, 'env' | 'home' | 'platform'>): {
  dir: string
  names: string[]
}[] {
  const dir = authFolder({ ...place, now: 0 })
  return [{ dir, names: ['auth.json', 'auth.dpapi'] }]
}

function tokenFromRecord(record: Record<string, unknown> | null): string | null {
  if (!record || record.signedOut === true) return null
  const token = record.accessToken
  return typeof token === 'string' && token.trim() ? token.trim() : null
}

function extractSecretAccessToken(plaintext: string): string | null {
  const trimmed = plaintext.replace(/^\uFEFF/, '').trim()
  if (!trimmed) return null
  const record = object(parseSignIn(trimmed))
  if (!record) throw new UsageReadError(t('usageRead.storedUnreadable'))
  return tokenFromRecord(record)
}

async function readWindowsDpapiToken(
  place: CursorPlace,
): Promise<{ found: false } | { found: true; token: string | null }> {
  const raw = await readSignInFile(dpapiFile(place))
  if (raw === null) return { found: false }
  const blob = parseDpapiEnvelope(raw)
  let plaintext: string
  try {
    plaintext = place.dpapiUnprotect
      ? await place.dpapiUnprotect(blob)
      : await (await import('./cursor-windows')).systemWindowsDpapiUnprotect(place, blob)
  } catch (error) {
    if (error instanceof UsageReadError) throw error
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  return { found: true, token: extractSecretAccessToken(plaintext) }
}

async function readWindowsCredentialToken(place: CursorPlace): Promise<string | null> {
  let answer: WindowsCredentialAnswer
  try {
    const { resource, user } = WINDOWS_CREDENTIAL
    answer = place.windowsCredential
      ? await place.windowsCredential(resource, user)
      : await (await import('./cursor-windows')).systemWindowsCredentialRead(place, resource, user)
  } catch (error) {
    if (error instanceof UsageReadError) throw error
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  if ('missing' in answer) return null
  return extractSecretAccessToken(answer.secret)
}

/** The access token the CLI keeps; null when it keeps none. */
async function accessToken(place: CursorPlace): Promise<string | null> {
  const store = variable(place, 'AGENT_CLI_CREDENTIAL_STORE')
  const useOsStore = store !== 'file' && store !== 'memory'
  if (place.platform === 'darwin' && useOsStore) {
    if (refusedAt !== null && place.now - refusedAt < KEYCHAIN_BACKOFF_MS) {
      throw new KeychainRefused(`${VENDOR}'s sign-in in the keychain was not allowed`)
    }
    const answer = await (place.keychain ?? systemKeychain)(KEYCHAIN.service, KEYCHAIN.account)
    if ('refused' in answer) {
      refusedAt = place.now
      throw new KeychainRefused(`${VENDOR}'s sign-in in the keychain was not allowed`)
    }
    refusedAt = null
    if ('secret' in answer) return answer.secret
  }
  const text = await readSignInFile(authFile(place))
  const auth = text === null ? null : object(parseSignIn(text.replace(/^\uFEFF/, '')))
  if (auth?.signedOut === true) return null
  const fileToken = tokenFromRecord(auth)
  if (fileToken) return fileToken
  if (place.platform === 'win32' && useOsStore) {
    if (variable(place, 'CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER') === '1') {
      return await readWindowsCredentialToken(place)
    }
    const dpapi = await readWindowsDpapiToken(place)
    if (dpapi.found) return dpapi.token
    if (auth?.storedIn === 'os-secret-store') {
      try {
        return await readWindowsCredentialToken(place)
      } catch {
        return null
      }
    }
  }
  return null
}

function dashboard(method: string, token: string, place: SignInPlace): Promise<unknown> {
  return askVendor(
    {
      vendor: VENDOR,
      origins: CURSOR_ORIGINS,
      url: `${ORIGIN}/aiserver.v1.DashboardService/${method}`,
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'connect-protocol-version': '1',
      },
      body: '{}',
    },
    place,
  )
}

/** The website session uses the user id from the CLI token's subject. */
function sessionCookie(token: string): string | null {
  const payload = /^[\w-]+\.([\w-]+)\.[\w-]+$/.exec(token)?.[1]
  if (!payload) return null
  try {
    const subject = object(parseSignIn(Buffer.from(payload, 'base64url').toString()))?.sub
    if (typeof subject !== 'string') return null
    const user = subject.slice(subject.lastIndexOf('|') + 1)
    if (!/^[\w.-]+$/.test(user)) return null
    return 'WorkosCursorSessionToken=' + encodeURIComponent(`${user}::${token}`)
  } catch {
    return null
  }
}

function cents(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** Only the Dashboard API encodes int64 amounts as decimal strings. */
function protoAmount(value: unknown): unknown {
  return typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value
}

/** Proto3 can omit zero balances. Only missing readings may be inferred from the other fields. */
function budgetLeft(limit: number | null, used: unknown, remaining: unknown): number | null {
  if (typeof remaining === 'number' && Number.isFinite(remaining) && remaining <= 0) return 0
  if (limit === null) return null
  const spent = cents(used)
  const left = cents(remaining)
  if (used != null && spent === null) return null
  if (remaining != null && left === null) return null
  if (limit === Infinity) return left ?? Infinity
  if (spent === null && left === null) return null
  return Math.max(0, Math.min(left ?? limit, limit - (spent ?? 0)))
}

/** A website budget must be enabled to grant spending, even when it has no cap. */
function summaryLeft(value: unknown): number | null {
  const spend = object(value)
  if (!spend) return null
  if (spend.enabled === false || spend.limit === 0) return 0
  const limit = spend.limit === null ? Infinity : cents(spend.limit)
  return budgetLeft(spend.enabled === true ? limit : null, spend.used, spend.remaining)
}

/** Omitted budgets impose no constraint. A reported but unreadable budget still counts. */
function enterpriseLeft(data: Record<string, unknown>, spend: unknown): number | null {
  const reported = [object(data.teamUsage)?.onDemand, object(data.individualUsage)?.onDemand]
  const budgets = reported.filter((value) => value !== undefined).map(summaryLeft)
  return onDemandLeft(spend, ...budgets)
}

/** Enterprise can return only the billing cycle. The web dashboard has the member's allowance. */
async function enterpriseUsage(
  token: string,
  place: SignInPlace,
  period: Record<string, unknown>,
  plan: unknown,
): Promise<VendorUsage | null> {
  const name = object(object(plan)?.planInfo)?.planName
  if (typeof name === 'string' && name.trim() && !/\benterprise\b/i.test(name)) return null
  const cookie = sessionCookie(token)
  if (!cookie) return null

  const summary = await askVendor(
    {
      vendor: VENDOR,
      origins: CURSOR_WEBSITE_ORIGINS,
      url: `${WEBSITE}/api/usage-summary`,
      headers: { origin: WEBSITE, cookie },
    },
    place,
  ).catch(() => null)
  const data = object(summary)
  const tier = data?.membershipType
  if (!data || typeof tier !== 'string' || tier.toLowerCase() !== 'enterprise') return null
  const overall = object(object(data.individualUsage)?.overall)
  if (overall?.enabled !== true) return null
  const used = cents(overall.used)
  const cap = cents(overall.limit)
  if (used === null || !cap) return null
  const end = time(data.billingCycleEnd) ?? time(period.billingCycleEnd)
  const limit = amountLimit('monthly', 'Monthly', used / 100, cap / 100, 'USD', place.now, end)
  const left = enterpriseLeft(data, period.spendLimitUsage)
  return {
    tier: 'Enterprise',
    limits: [limit],
    balances: [],
    ...(left !== null ? { extraUsageLeft: left } : {}),
  }
}

/** A percent proto3 JSON leaves out when it is zero. */
function percent(value: unknown): number | null {
  return value === undefined ? 0 : number(value)
}

/**
 * What is left of the on-demand budget, in cents, by the fields of the CLI's own
 * `GetCurrentPeriodUsageResponse.SpendLimitUsage` (2026.12.15). A member's own limit and the
 * team's pool each stop the spending. A positive cap with no money left stops coverage.
 */
function onDemandLeft(value: unknown, ...budgets: (number | null)[]): number | null {
  const spend = object(value)
  if (value != null && !spend) budgets.push(null)
  for (const fields of [
    [spend?.individualLimit, spend?.individualUsed, spend?.individualRemaining],
    [spend?.pooledLimit, spend?.pooledUsed, spend?.pooledRemaining],
  ]) {
    const [limit, used, remaining] = fields.map(protoAmount)
    if (limit == null || limit === 0) continue
    budgets.push(budgetLeft(cents(limit), used, remaining))
  }
  // One exhausted budget is decisive. Otherwise every applicable cap must report room.
  if (budgets.some((left) => left !== null && left <= 0)) return 0
  if (budgets.length === 0 || !budgets.every((left) => left !== null)) return null
  return Math.min(...budgets)
}

/** The pool a model's use counts in; null when the last reading cannot tell. */
export function cursorPoolOf(
  model: unknown,
  autoModels: readonly string[] | null,
): 'auto' | 'other_models' | null {
  if (typeof model !== 'string') return null
  const id = model
    .trim()
    .toLowerCase()
    .replace(/\[.*\]$/, '')
  if (!id) return null
  if (id === 'auto' || id === 'default') return 'auto'
  if (!autoModels) return null
  const listed = autoModels.map((name) => name.trim().toLowerCase())
  if (listed.includes(id)) return 'auto'
  // Perhaps a listed model with its effort or speed in the id, perhaps another model.
  return listed.some((name) => name && id.startsWith(`${name}-`)) ? null : 'other_models'
}

const LIMITED_REPLY = /(?:^|\n\n)(?:Upgrade your plan|Add a payment method) to continue$/
const UNANSWERED_REPLY =
  /(?:^|\n\n)(?:Please sign in|Check your settings) to continue$|^(?:Copied request ID: |Request ID: |No request ID found|No prompt content provided)/
const ERROR_REPLY = /(?:^|\n\n)Error: /g

/**
 * How a turn that ended normally went. Cursor's ACP mode never fails a prompt: it writes the
 * request's error as the end of the reply and answers `end_turn` (read in CLI 2026.12.15).
 */
export function cursorTurnOutcome(reply: string | null): 'answered' | 'limited' | 'unclear' {
  const text = reply?.trim()
  if (!text) return 'unclear'
  if (LIMITED_REPLY.test(text)) return 'limited'
  if (UNANSWERED_REPLY.test(text)) return 'unclear'
  const error = [...text.matchAll(ERROR_REPLY)].at(-1)
  if (!error) return 'answered'
  const said = text.slice(error.index + error[0].length)
  return isCodexLimitRejectionError(new Error(said)) ? 'limited' : 'unclear'
}

/**
 * The current period's usage and the plan: a merged plan has one included pool, the others an
 * Auto pool and a pool for the other models beside the total.
 */
export function parseCursorUsage(usage: unknown, plan: unknown, now: number): VendorUsage | null {
  const body = object(usage)
  const pools = object(body?.planUsage)
  if (!body || !pools) return null
  const planBody = object(plan)
  const info = object(planBody?.planInfo)
  const period = typeof info?.includedUsagePeriod === 'string' ? info.includedUsagePeriod : ''
  const [window, label] = period.toLowerCase().includes('week')
    ? ['seven_day', 'Weekly']
    : ['monthly', 'Monthly']
  const resetsAt = time(info?.includedUsageResetsAt) ?? time(body.billingCycleEnd)
  const total = percent(pools.totalPercentUsed)
  if (total === null) return null
  const limits: PlanLimit[] = [percentLimit(window, label, total, now, resetsAt)]
  if (planBody?.isMerged !== true) {
    const auto = percent(pools.autoPercentUsed)
    const other = percent(pools.apiPercentUsed)
    if (auto !== null) limits.push(percentLimit('auto', 'Auto', auto, now, resetsAt))
    if (other !== null) {
      limits.push(percentLimit('other_models', 'Other models', other, now, resetsAt))
    }
  }
  const tier = typeof info?.planName === 'string' && info.planName ? info.planName : undefined
  const left = onDemandLeft(body.spendLimitUsage)
  const autoModels = Array.isArray(body.autoBucketModels)
    ? body.autoBucketModels.filter((id): id is string => typeof id === 'string')
    : null
  return {
    ...(tier ? { tier } : {}),
    ...(left !== null ? { extraUsageLeft: left } : {}),
    ...(autoModels ? { autoModels } : {}),
    limits,
    balances: [],
  }
}

/**
 * Reads the plan usage with the CLI's own access token. A token Cursor refuses is renewed once by
 * the CLI itself, then read again.
 */
export async function readCursorUsage(place: CursorPlace): Promise<VendorUsage> {
  let token = await accessToken(place)
  if (!token && variable(place, 'CURSOR_API_KEY')) {
    // Exchanging a key for a token is not read here until it is checked against a real key.
    throw new UsageReadError(t('usageRead.noApiKeyUsage', { vendor: VENDOR }))
  }
  if (!token) throw new UsageReadError(t('usageRead.notSignedIn', { vendor: VENDOR }))
  const read = (access: string) =>
    Promise.all([
      dashboard('GetCurrentPeriodUsage', access, place),
      dashboard('GetPlanInfo', access, place),
    ])
  let response: [unknown, unknown]
  try {
    response = await read(token)
  } catch (error) {
    if (!(error instanceof UsageReadError) || error.status !== 401 || !place.renew) throw error
    await place.renew()
    token = await accessToken(place)
    if (!token) throw new UsageReadError(t('usageRead.notSignedIn', { vendor: VENDOR }))
    response = await read(token)
  }
  // A website refusal says nothing about the CLI sign-in the API just accepted.
  const [current, plan] = response
  const period = object(current)
  const usage =
    period && period.planUsage == null
      ? await enterpriseUsage(token, place, period, plan)
      : parseCursorUsage(current, plan, place.now)
  if (!usage) throw new UsageReadError(t('usageRead.noPlanUsage', { vendor: VENDOR }))
  return usage
}

export interface CursorSignIn {
  state: 'authenticated' | 'unauthenticated'
  account: AgentAccount | null
}

function parseAboutJson(stdout: string): Record<string, unknown> | null {
  const clean = stripAnsi(stdout.replace(/^\uFEFF/, '')).trim()
  if (!clean) return null
  try {
    return object(JSON.parse(clean))
  } catch {
    // Windows CLI shims can emit warning lines before the JSON payload.
    const end = clean.lastIndexOf('}')
    if (end === -1) return null
    let pos = clean.indexOf('{')
    while (pos !== -1 && pos < end) {
      try {
        const parsed = object(JSON.parse(clean.slice(pos, end + 1)))
        if (parsed && 'userEmail' in parsed) return parsed
      } catch {
        // Try the next opening brace if an earlier warning line contained one.
      }
      pos = clean.indexOf('{', pos + 1)
    }
    return null
  }
}

/**
 * The sign-in from `about --format json`, which names the account and its plan. Signed out, it
 * errors when the CLI keeps its sign-in in the keychain and names no account when it keeps it in
 * a file or Windows OS secret store. Null when neither can be read.
 */
export function parseCursorAbout(run: {
  code: number | null
  stdout: string
  stderr: string
}): CursorSignIn | null {
  if (run.code === 0) {
    const body = parseAboutJson(run.stdout)
    if (body && 'userEmail' in body) {
      const email =
        typeof body.userEmail === 'string' && body.userEmail.trim() ? body.userEmail.trim() : null
      const tier =
        typeof body.subscriptionTier === 'string' && body.subscriptionTier.trim()
          ? body.subscriptionTier.trim()
          : ''
      if (email) return { state: 'authenticated', account: { kind: 'account', label: tier, email } }
      if (tier) {
        return { state: 'authenticated', account: { kind: 'account', label: tier, email: null } }
      }
      if (body.userEmail === null) return { state: 'unauthenticated', account: null }
      return null
    }
  }
  if (/Authentication required|Not logged in/i.test(`${run.stdout}\n${run.stderr}`)) {
    return { state: 'unauthenticated', account: null }
  }
  return null
}
