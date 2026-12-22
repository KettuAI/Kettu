// Cursor's plan usage, as the Cursor CLI's own client reads it from its Dashboard service (CLI
// 2026.10.22+): with the access token the CLI keeps in the macOS keychain, Windows DPAPI
// (`auth.dpapi`) or Credential Manager, else in its auth.json. The stored credential is read in
// memory for the requests and dropped.

import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import { isCodexLimitRejectionError } from '../codex/account'
import { stripAnsi } from '../exit-reason'
import { t } from '../i18n'
import { number, object, percentLimit, time, type VendorUsage } from './common'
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
export const CURSOR_ORIGINS = [ORIGIN] as const

/** The keychain item the CLI keeps its access token in: `<app>-access-token` for `<app>-user`. */
const KEYCHAIN = { service: 'cursor-access-token', account: 'cursor-user' }

/** The Windows Credential Manager item the CLI uses when `CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER=1`. */
const WINDOWS_CREDENTIAL = { resource: 'cursor-credentials', user: 'cursor-user' }

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const WINDOWS_STORE_TIMEOUT_MS = 15_000
const WINDOWS_STORE_MAX_BYTES = 64 * 1024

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

// Both scripts use only single quotes so Windows argv quoting cannot alter them, and exchange
// secrets exclusively over stdin/stdout as ASCII base64 to avoid console codepage corruption.
const DPAPI_UNPROTECT_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  'Add-Type -AssemblyName System.Security',
  '$raw=[Console]::In.ReadToEnd().Trim()',
  '$blob=[Convert]::FromBase64String($raw)',
  '$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($blob,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  "[Console]::Out.Write('OK:'+[Convert]::ToBase64String($plain))",
].join(';')

const WINDOWS_CREDENTIAL_READ_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  '$null=[Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]',
  '$req=[Console]::In.ReadToEnd()|ConvertFrom-Json',
  '$vault=New-Object Windows.Security.Credentials.PasswordVault',
  "try{$cred=$vault.Retrieve($req.resource,$req.user);$cred.RetrievePassword();[Console]::Out.Write('OK:'+[Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($cred.Password)))}catch{$ex=$_.Exception;$missing=$false;while($null -ne $ex){if($ex.HResult -eq -2147023728){$missing=$true;break};$ex=$ex.InnerException};if($missing){[Console]::Out.Write('MISSING')}else{throw}}",
].join(';')

function systemPowerShell(place: SignInPlace): string {
  const root = variable(place, 'SystemRoot') ?? variable(place, 'windir') ?? 'C:\\Windows'
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^\u0020-\u007e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

function runWindowsPowerShell(executable: string, script: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (outcome: { ok: true; stdout: string } | { ok: false }) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (outcome.ok) resolve(outcome.stdout)
      else reject(new UsageReadError(t('usageRead.storedUnreadable')))
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch {
      finish({ ok: false })
      return
    }
    const chunks: Buffer[] = []
    let stdoutBytes = 0
    const stop = () => {
      try {
        child.kill()
      } catch {
        // Already exited.
      }
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.unref()
    }
    timer = setTimeout(() => {
      stop()
      finish({ ok: false })
    }, WINDOWS_STORE_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > WINDOWS_STORE_MAX_BYTES) {
        stop()
        finish({ ok: false })
        return
      }
      chunks.push(chunk)
    })
    // Drain stderr without retaining or quoting it so the child never blocks on a full pipe.
    child.stderr?.resume()
    child.stdin?.on('error', () => {})
    child.stdin?.end(input, 'utf8')
    child.once('error', () => finish({ ok: false }))
    child.once('close', (code, signal) => {
      if (code === 0 && signal === null) {
        finish({ ok: true, stdout: Buffer.concat(chunks).toString('utf8') })
      } else {
        finish({ ok: false })
      }
    })
  })
}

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

/** Decodes the ASCII-prefixed base64 payload emitted by the Windows PowerShell secret helpers. */
export function decodePowerShellSecretResponse(
  stdout: string,
  options?: { allowMissing?: boolean },
): WindowsCredentialAnswer {
  const trimmed = stdout.replace(/^\uFEFF/, '').trim()
  if (options?.allowMissing && trimmed === 'MISSING') return { missing: true }
  if (!trimmed.startsWith('OK:')) {
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  const payload = trimmed.slice(3)
  if (payload !== '' && (payload.length % 4 !== 0 || !BASE64_RE.test(payload))) {
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  return { secret: Buffer.from(payload, 'base64').toString('utf8') }
}

async function systemWindowsDpapiUnprotect(
  place: SignInPlace,
  base64Blob: string,
): Promise<string> {
  const stdout = await runWindowsPowerShell(
    systemPowerShell(place),
    DPAPI_UNPROTECT_SCRIPT,
    base64Blob,
  )
  const answer = decodePowerShellSecretResponse(stdout)
  if ('missing' in answer) throw new UsageReadError(t('usageRead.storedUnreadable'))
  return answer.secret
}

async function systemWindowsCredentialRead(
  place: SignInPlace,
  resource: string,
  user: string,
): Promise<WindowsCredentialAnswer> {
  const stdout = await runWindowsPowerShell(
    systemPowerShell(place),
    WINDOWS_CREDENTIAL_READ_SCRIPT,
    asciiJson({ resource, user }),
  )
  return decodePowerShellSecretResponse(stdout, { allowMissing: true })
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
    const unprotect =
      place.dpapiUnprotect ?? ((data: string) => systemWindowsDpapiUnprotect(place, data))
    plaintext = await unprotect(blob)
  } catch (error) {
    if (error instanceof UsageReadError) throw error
    throw new UsageReadError(t('usageRead.storedUnreadable'))
  }
  return { found: true, token: extractSecretAccessToken(plaintext) }
}

async function readWindowsCredentialToken(place: CursorPlace): Promise<string | null> {
  let answer: WindowsCredentialAnswer
  try {
    const reader =
      place.windowsCredential ??
      ((resource: string, user: string) => systemWindowsCredentialRead(place, resource, user))
    answer = await reader(WINDOWS_CREDENTIAL.resource, WINDOWS_CREDENTIAL.user)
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

/** A percent proto3 JSON leaves out when it is zero. */
function percent(value: unknown): number | null {
  return value === undefined ? 0 : number(value)
}

/**
 * What is left of the on-demand budget, in cents, by the fields of the CLI's own
 * `GetCurrentPeriodUsageResponse.SpendLimitUsage` (2026.12.15). A member's own limit and the
 * team's pool each stop the spending. A budget of zero or none says nothing: null.
 */
function onDemandLeft(value: unknown): number | null {
  const spend = object(value)
  if (!spend) return null
  const left: number[] = []
  for (const [limit, remaining] of [
    [spend.individualLimit, spend.individualRemaining],
    [spend.pooledLimit, spend.pooledRemaining],
  ]) {
    if ((number(limit) ?? 0) > 0) left.push(number(remaining) ?? 0)
  }
  const least = left.length > 0 ? Math.min(...left) : 0
  return least > 0 ? least : null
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
  const read = async (access: string) => {
    const [usage, plan] = await Promise.all([
      dashboard('GetCurrentPeriodUsage', access, place),
      dashboard('GetPlanInfo', access, place),
    ])
    return parseCursorUsage(usage, plan, place.now)
  }
  let usage: VendorUsage | null
  try {
    usage = await read(token)
  } catch (error) {
    if (!(error instanceof UsageReadError) || error.status !== 401 || !place.renew) throw error
    await place.renew()
    token = await accessToken(place)
    if (!token) throw new UsageReadError(t('usageRead.notSignedIn', { vendor: VENDOR }))
    usage = await read(token)
  }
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
