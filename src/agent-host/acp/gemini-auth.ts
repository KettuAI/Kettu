// Pre-checks Gemini CLI's saved `oauth-personal` authentication state before ACP `initialize`.
// When `~/.gemini/settings.json` selects `oauth-personal` without usable OAuth credentials,
// Gemini CLI blocks on ACP `initialize` for >30s instead of returning `auth_required`.

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import type { Platform } from '@shared/platform'
import { AgentRequestError } from '../connection'
import { getEnv, type Env } from '../find-command'

const GEMINI_DIR = '.gemini'
const AUTH_REQUIRED_CODE = -32000

/** Bounded initialize wait when `oauth-personal` has no local token file and may rely on OS keychain. */
export const GEMINI_UNVERIFIED_OAUTH_INITIALIZE_MS = 10_000

export type GeminiSavedAuthCheck =
  | { ok: true; selectedType: string | null; localOAuthUnverified?: boolean }
  | { ok: false; reason: 'missing' | 'expired'; message: string }

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function truthyEnv(value: string | undefined): boolean {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  return normalized === 'true' || normalized === '1'
}

/** Resolves the Gemini CLI home directory from `env` and explicit `home`, or null when neither is given. */
export function resolveGeminiHome(
  env?: Readonly<Env>,
  home?: string | null,
  platform: Platform = process.platform as Platform,
): string | null {
  const fromGeminiEnv = env ? nonEmptyString(getEnv(env, 'GEMINI_CLI_HOME', platform)) : null
  if (fromGeminiEnv) return fromGeminiEnv
  const fromHome = nonEmptyString(home)
  if (fromHome) return fromHome
  if (!env) return null
  const fromEnvHome = nonEmptyString(getEnv(env, 'HOME', platform))
  if (fromEnvHome) return fromEnvHome
  if (platform === 'win32') {
    const fromUserProfile = nonEmptyString(getEnv(env, 'USERPROFILE', platform))
    if (fromUserProfile) return fromUserProfile
  }
  return null
}

/** Whether the environment supplies non-OAuth Gemini credentials (API key, Vertex AI, or provider gateway). */
export function hasGeminiNonOAuthEnv(
  env?: Readonly<Env>,
  platform: Platform = process.platform as Platform,
): boolean {
  if (!env) return false
  if (nonEmptyString(getEnv(env, 'GEMINI_API_KEY', platform))) return true
  if (nonEmptyString(getEnv(env, 'GOOGLE_API_KEY', platform))) return true
  if (nonEmptyString(getEnv(env, 'GOOGLE_GEMINI_BASE_URL', platform))) return true
  if (truthyEnv(getEnv(env, 'GOOGLE_GENAI_USE_VERTEXAI', platform))) return true
  return false
}

function missingError(): Extract<GeminiSavedAuthCheck, { ok: false }> {
  return {
    ok: false,
    reason: 'missing',
    message: 'Gemini CLI requires sign-in: saved oauth-personal login has no usable credentials.',
  }
}

function expiredError(): Extract<GeminiSavedAuthCheck, { ok: false }> {
  return {
    ok: false,
    reason: 'expired',
    message: 'Gemini CLI saved Google OAuth credentials have expired. Sign in to Gemini CLI again.',
  }
}

/** Builds an `AgentRequestError` of kind `auth_required` for unusable Gemini OAuth credentials. */
export function geminiOAuthAuthError(reason: 'missing' | 'expired'): AgentRequestError {
  const result = reason === 'expired' ? expiredError() : missingError()
  return new AgentRequestError('auth_required', result.message, AUTH_REQUIRED_CODE, {
    reason,
    authType: 'oauth-personal',
  })
}

/** Whether stderr output shows Gemini CLI blocking on interactive browser OAuth sign-in. */
export function isGeminiOAuthPromptStderr(text: string): boolean {
  return (
    /accounts\.google\.com\/o\/oauth2/i.test(text) ||
    /Please visit the following URL to authorize/i.test(text) ||
    /Opening authentication page/i.test(text)
  )
}

async function readJsonFile(file: string): Promise<{ exists: boolean; data: JsonRecord | null }> {
  try {
    const raw = await readFile(file, 'utf8')
    const parsed: unknown = parseJsonc(raw, [], { allowTrailingComma: true })
    return { exists: true, data: isRecord(parsed) ? parsed : null }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { exists: false, data: null }
    return { exists: true, data: null }
  }
}

async function hasNonEmptyFile(file: string): Promise<boolean> {
  try {
    const info = await stat(file)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/**
 * Inspects Gemini CLI's saved `settings.json` and OAuth credential files under its home directory.
 * Returns `{ ok: false }` only when `security.auth.selectedType` is `oauth-personal`, no non-OAuth
 * env credentials are active, and local OAuth credentials are missing, corrupt, or expired.
 */
export async function inspectGeminiSavedAuth(options: {
  env?: Readonly<Env>
  home?: string | null
  platform?: Platform
  now?: number
}): Promise<GeminiSavedAuthCheck> {
  const platform = options.platform ?? (process.platform as Platform)
  const geminiHome = resolveGeminiHome(options.env, options.home, platform)
  if (!geminiHome) return { ok: true, selectedType: null }

  const p = platform === 'win32' ? path.win32 : path.posix
  const geminiDir = p.join(geminiHome, GEMINI_DIR)
  const settings = await readJsonFile(p.join(geminiDir, 'settings.json'))
  if (!settings.exists || !settings.data) return { ok: true, selectedType: null }

  const security = isRecord(settings.data.security) ? settings.data.security : null
  const auth = security && isRecord(security.auth) ? security.auth : null
  const selectedType = auth ? nonEmptyString(auth.selectedType) : null

  if (selectedType !== 'oauth-personal') {
    return { ok: true, selectedType }
  }
  if (auth?.useExternal === true) {
    return { ok: true, selectedType }
  }
  if (hasGeminiNonOAuthEnv(options.env, platform)) {
    return { ok: true, selectedType }
  }

  const now = options.now ?? Date.now()
  const creds = await readJsonFile(p.join(geminiDir, 'oauth_creds.json'))
  if (creds.exists) {
    if (!creds.data) return missingError()
    const refreshToken = nonEmptyString(creds.data.refresh_token)
    if (refreshToken) {
      return { ok: true, selectedType }
    }
    const accessToken = nonEmptyString(creds.data.access_token)
    const expiry = creds.data.expiry_date
    const hasExpiry = typeof expiry === 'number' && Number.isFinite(expiry)
    if (accessToken && (!hasExpiry || expiry > now)) {
      return { ok: true, selectedType }
    }
    return hasExpiry && expiry <= now ? expiredError() : missingError()
  }

  // Gemini CLI's encrypted FileTokenStorage fallback file.
  if (await hasNonEmptyFile(p.join(geminiDir, 'gemini-credentials.json'))) {
    return { ok: true, selectedType }
  }

  // When file storage is forced, OS keychain is bypassed so missing files mean no credentials.
  if (
    truthyEnv(options.env ? getEnv(options.env, 'GEMINI_FORCE_FILE_STORAGE', platform) : undefined)
  ) {
    return missingError()
  }

  // Without an active Google account record, keychain has no active session to reuse.
  const accounts = await readJsonFile(p.join(geminiDir, 'google_accounts.json'))
  const activeAccount = accounts.data ? nonEmptyString(accounts.data.active) : null
  if (!activeAccount) {
    return missingError()
  }

  // An active account exists without a plaintext token file: credentials may live in the OS
  // keychain, or may have been cleared. Allow initialize with a bounded auth-aware timeout.
  return { ok: true, selectedType, localOAuthUnverified: true }
}
