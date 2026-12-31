// Keeps Kettu's honest clientInfo against official OpenAI/ChatGPT endpoints while preserving the
// native Codex CLI User-Agent prefix (via CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codex_cli_rs) when a
// custom model_provider or non-official base_url is active. Any non-empty override already set by
// the user is preserved untouched.

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import type { AgentAccount } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { deleteEnv, getEnv, type Env } from '../find-command'
import { t } from '../i18n'
import { pathKey } from '../paths'
import { isObject } from '../settings-file'
import { chatGptPlanLabel } from './account'
import { modeFromCodexConfig, type ModeId } from './config'

export const CODEX_ORIGINATOR_ENV = 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'
export const CODEX_CLI_ORIGINATOR = 'codex_cli_rs'

const OFFICIAL_PROVIDER = 'openai'

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * Whether `rawUrl` targets an official OpenAI or ChatGPT HTTPS endpoint
 * (`api.openai.com`, `*.api.openai.com`, `chatgpt.com`, `*.chatgpt.com`, `chat.openai.com`).
 */
export function isOfficialOpenAIEndpoint(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.port !== '' && parsed.port !== '443') return false
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  return (
    host === 'api.openai.com' ||
    host.endsWith('.api.openai.com') ||
    host === 'chatgpt.com' ||
    host.endsWith('.chatgpt.com') ||
    host === 'chat.openai.com'
  )
}

/**
 * Whether the parsed `config.toml` and environment route Codex requests to a custom provider or
 * non-official base URL.
 */
export function usesCustomCodexEndpoint(
  config: Record<string, unknown>,
  env: Env,
  platform: Platform,
): boolean {
  const profileName = nonEmptyString(config.profile)
  const profiles = isObject(config.profiles) ? config.profiles : null
  const activeProfile =
    profileName && profiles && isObject(profiles[profileName]) ? profiles[profileName] : null

  const provider =
    nonEmptyString(activeProfile?.model_provider) ??
    nonEmptyString(config.model_provider) ??
    OFFICIAL_PROVIDER
  const providers = isObject(config.model_providers) ? config.model_providers : null
  const providerEntry = providers && isObject(providers[provider]) ? providers[provider] : null
  const providerBaseUrl = nonEmptyString(providerEntry?.base_url)

  if (provider !== OFFICIAL_PROVIDER) {
    return providerBaseUrl === null || !isOfficialOpenAIEndpoint(providerBaseUrl)
  }

  const openaiBaseUrl =
    nonEmptyString(activeProfile?.openai_base_url) ??
    nonEmptyString(config.openai_base_url) ??
    providerBaseUrl ??
    nonEmptyString(getEnv(env, 'OPENAI_BASE_URL', platform))
  if (openaiBaseUrl !== null && !isOfficialOpenAIEndpoint(openaiBaseUrl)) {
    return true
  }

  const chatgptBaseUrl =
    nonEmptyString(activeProfile?.chatgpt_base_url) ?? nonEmptyString(config.chatgpt_base_url)
  if (chatgptBaseUrl !== null && !isOfficialOpenAIEndpoint(chatgptBaseUrl)) {
    return true
  }

  return false
}

function mergeEnv(env: Env, specEnv: Record<string, string> | undefined, platform: Platform): Env {
  if (!specEnv || Object.keys(specEnv).length === 0) return env
  const merged: Env = { ...env }
  for (const [key, value] of Object.entries(specEnv)) {
    deleteEnv(merged, key, platform)
    merged[key] = value
  }
  return merged
}

/** Resolves the effective `CODEX_HOME` directory matching Codex's own lookup rules. */
export function resolveCodexHome(
  env: Env,
  platform: Platform,
  fallbackHome: string = os.homedir(),
  specEnv?: Record<string, string>,
): string {
  const effective = mergeEnv(env, specEnv, platform)
  const p = platform === 'win32' ? path.win32 : path.posix
  const envHome = nonEmptyString(
    getEnv(effective, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform),
  )
  const home = envHome ?? fallbackHome
  const codexHome = nonEmptyString(getEnv(effective, 'CODEX_HOME', platform))
  return codexHome ? p.resolve(home, codexHome) : p.join(home, '.codex')
}

export async function readCodexConfig(file: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return {}
  }
  if (text.trim() === '') return {}
  try {
    const parsed: unknown = parseToml(text)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export interface CodexOriginatorOptions {
  platform: Platform
  /** Fallback home directory when the environment sets neither `CODEX_HOME` nor `HOME`/`USERPROFILE`. */
  home?: string
  /** Agent-specific variables from the launch spec that merge on top of `env` when spawning. */
  specEnv?: Record<string, string>
  /** Explicit Codex home directory (e.g. a configured per-account folder) overriding env lookup. */
  codexHome?: string
}

/** Semantic state of Codex's local `$CODEX_HOME/auth.json` file. */
export type CodexAuthStatus = 'missing' | 'invalid' | 'empty' | 'api_key' | 'chatgpt'

/**
 * Local credential snapshot parsed from `$CODEX_HOME/auth.json` and `config.toml`.
 *
 * `authKey` captures the semantic credential identity (account email / workspace / subject or API
 * key hash) so normal same-account OAuth token rotations keep the same key while external account
 * or auth-mode switches change it immediately.
 */
export interface CodexAuthSnapshot {
  /** Resolved `$CODEX_HOME/auth.json` path. */
  file: string
  status: CodexAuthStatus
  /**
   * Semantic identity key (`missing`, `empty`, `store:<kind>`, `api_key:<hash>`, `chatgpt:<hash>`,
   * or `chatgpt_opaque:<hash>`). Null when `status === 'invalid'` so transient mid-write parse
   * errors never trigger false sign-outs or restarts.
   */
  authKey: string | null
  /**
   * SHA-256 hash of raw token/key material, used only to detect credential renewal on the same
   * account after `credentialExpired` or `signIn === 'required'`.
   */
  credentialHash: string | null
  /**
   * Best-effort local account derived from `auth.json` (`account` for ChatGPT tokens with email
   * or workspace metadata, `api_key` for `OPENAI_API_KEY`). Null when absent, invalid, empty, or
   * backed by a non-file credential store (`keyring` / `ephemeral`).
   */
  account: AgentAccount | null
  /** Whether `config.toml` explicitly selects a non-file credential store (`keyring` / `ephemeral`). */
  nonFileStore: boolean
}

/**
 * Returns `env` with `CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codex_cli_rs` injected when a custom
 * provider or non-official base URL is active and no user-supplied override is already set.
 */
export async function withCodexOriginator(env: Env, options: CodexOriginatorOptions): Promise<Env> {
  const { platform, specEnv } = options
  const effectiveEnv = mergeEnv(env, specEnv, platform)
  const existing = nonEmptyString(getEnv(effectiveEnv, CODEX_ORIGINATOR_ENV, platform))
  if (existing !== null) return env

  const codexHome = resolveCodexHome(effectiveEnv, platform, options.home ?? os.homedir())
  const p = platform === 'win32' ? path.win32 : path.posix
  const config = await readCodexConfig(p.join(codexHome, 'config.toml'))
  if (!usesCustomCodexEndpoint(config, effectiveEnv, platform)) return env

  const next: Env = { ...env }
  deleteEnv(next, CODEX_ORIGINATOR_ENV, platform)
  next[CODEX_ORIGINATOR_ENV] = CODEX_CLI_ORIGINATOR
  return next
}

/** Codex 配置与模型目录文件的元数据快照，用于检测外部目录更新（如 model_catalog_json 重写）。 */
export interface CodexCatalogSnapshot {
  /** 覆盖 CODEX_HOME、config.toml 与 model_catalog_json 元数据的 SHA-256 摘要。 */
  fingerprint: string
  /** 已存在文件中的最新修改时间（毫秒），均不存在时为 0。 */
  latestMtimeMs: number
  /** config.toml 或 model_catalog_json 中至少有一个存在于磁盘。 */
  exists: boolean
  /** 从 config.toml（含当前激活 profile）解析出的 model_catalog_json 路径，未配置时为 null。 */
  catalogPath: string | null
}

function activeProfileTable(config: Record<string, unknown>): Record<string, unknown> | null {
  const profileName = nonEmptyString(config.profile)
  const profiles = isObject(config.profiles) ? config.profiles : null
  return profileName && profiles && isObject(profiles[profileName]) ? profiles[profileName] : null
}

function configuredServiceTier(config: Record<string, unknown>): string | null {
  const activeProfile = activeProfileTable(config)
  return nonEmptyString(activeProfile?.service_tier) ?? nonEmptyString(config.service_tier)
}

function configuredPermissionSummary(config: Record<string, unknown>): string {
  const activeProfile = activeProfileTable(config)
  const sandbox =
    nonEmptyString(activeProfile?.sandbox_mode) ?? nonEmptyString(config.sandbox_mode) ?? 'none'
  const rawApproval =
    activeProfile?.approval_policy !== undefined
      ? activeProfile.approval_policy
      : config.approval_policy
  const approval =
    rawApproval === undefined || rawApproval === null
      ? 'none'
      : typeof rawApproval === 'string'
        ? (nonEmptyString(rawApproval) ?? 'none')
        : JSON.stringify(rawApproval)
  const reviewer =
    nonEmptyString(activeProfile?.approvals_reviewer) ??
    nonEmptyString(config.approvals_reviewer) ??
    'none'
  return `${sandbox}|${approval}|${reviewer}`
}

/**
 * Reads the effective permission mode from Codex's user `config.toml` (honoring any active
 * `profile`) when no live app-server connection is available.
 */
export async function readCodexDefaultMode(
  env: Env,
  options: CodexOriginatorOptions,
): Promise<ModeId> {
  const { platform, specEnv } = options
  const effectiveEnv = mergeEnv(env, specEnv, platform)
  const codexHome = resolveCodexHome(effectiveEnv, platform, options.home ?? os.homedir())
  const p = platform === 'win32' ? path.win32 : path.posix
  const config = await readCodexConfig(p.join(codexHome, 'config.toml'))
  return modeFromCodexConfig(config)
}

function positiveInteger(value: unknown): number | null {
  const n = typeof value === 'bigint' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : null
}

/**
 * Reads `model_reasoning_summary`, `model_reasoning_effort`, and `model_auto_compact_token_limit`
 * from Codex's user `config.toml` (honoring any active `profile`) as a fallback when `config/read`
 * is unavailable.
 */
export async function readCodexReasoningConfig(
  env: Env,
  options: CodexOriginatorOptions,
): Promise<{ summary: string | null; effort: string | null; autoCompactLimit: number | null }> {
  const { platform, specEnv } = options
  const effectiveEnv = mergeEnv(env, specEnv, platform)
  const codexHome = resolveCodexHome(effectiveEnv, platform, options.home ?? os.homedir())
  const p = platform === 'win32' ? path.win32 : path.posix
  const config = await readCodexConfig(p.join(codexHome, 'config.toml'))
  const activeProfile = activeProfileTable(config)
  return {
    summary:
      nonEmptyString(activeProfile?.model_reasoning_summary) ??
      nonEmptyString(config.model_reasoning_summary),
    effort:
      nonEmptyString(activeProfile?.model_reasoning_effort) ??
      nonEmptyString(config.model_reasoning_effort),
    autoCompactLimit:
      positiveInteger(activeProfile?.model_auto_compact_token_limit) ??
      positiveInteger(config.model_auto_compact_token_limit),
  }
}

function configuredCatalogPath(
  config: Record<string, unknown>,
  codexHome: string,
  platform: Platform,
): string | null {
  const profileName = nonEmptyString(config.profile)
  const profiles = isObject(config.profiles) ? config.profiles : null
  const activeProfile =
    profileName && profiles && isObject(profiles[profileName]) ? profiles[profileName] : null
  const raw =
    nonEmptyString(activeProfile?.model_catalog_json) ?? nonEmptyString(config.model_catalog_json)
  if (!raw) return null
  const p = platform === 'win32' ? path.win32 : path.posix
  return p.isAbsolute(raw) ? raw : p.resolve(codexHome, raw)
}

async function statOrNull(file: string) {
  try {
    return await stat(file, { bigint: true })
  } catch {
    return null
  }
}

function sha256Hex(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex')
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length < 2 || !parts[1]) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function configuredCredentialsStore(config: Record<string, unknown>): string | null {
  const activeProfile = activeProfileTable(config)
  const raw =
    nonEmptyString(activeProfile?.cli_auth_credentials_store) ??
    nonEmptyString(config.cli_auth_credentials_store)
  return raw ? raw.toLowerCase() : null
}

function effectiveCodexHomeFor(env: Env, options: CodexOriginatorOptions): string {
  const { platform, specEnv } = options
  if (options.codexHome) return options.codexHome
  const effectiveEnv = mergeEnv(env, specEnv, platform)
  return resolveCodexHome(effectiveEnv, platform, options.home ?? os.homedir())
}

/**
 * Reads Codex's local `$CODEX_HOME/auth.json` without spawning `codex app-server`.
 * Respects `cli_auth_credentials_store` and Codex CLI's `auth_mode` / legacy `OPENAI_API_KEY`
 * precedence, while computing the same `AgentAccount.id` hash as `readCodexAccountId`.
 */
export async function readCodexLocalAuth(
  env: Env,
  options: CodexOriginatorOptions & { config?: Record<string, unknown> },
): Promise<CodexAuthSnapshot> {
  const { platform } = options
  const codexHome = effectiveCodexHomeFor(env, options)
  const p = platform === 'win32' ? path.win32 : path.posix
  const config = options.config ?? (await readCodexConfig(p.join(codexHome, 'config.toml')))
  const authPath = p.join(codexHome, 'auth.json')
  const store = configuredCredentialsStore(config)
  if (store === 'keyring' || store === 'ephemeral') {
    return {
      file: authPath,
      status: 'missing',
      authKey: `store:${store}`,
      credentialHash: null,
      account: null,
      nonFileStore: true,
    }
  }

  let text: string
  try {
    text = await readFile(authPath, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        file: authPath,
        status: 'missing',
        authKey: 'missing',
        credentialHash: null,
        account: null,
        nonFileStore: false,
      }
    }
    return {
      file: authPath,
      status: 'invalid',
      authKey: null,
      credentialHash: null,
      account: null,
      nonFileStore: false,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {
      file: authPath,
      status: 'invalid',
      authKey: null,
      credentialHash: null,
      account: null,
      nonFileStore: false,
    }
  }
  if (!isObject(parsed)) {
    return {
      file: authPath,
      status: 'invalid',
      authKey: null,
      credentialHash: null,
      account: null,
      nonFileStore: false,
    }
  }

  const rawMode = nonEmptyString(parsed.auth_mode)?.toLowerCase() ?? null
  const apiKey = nonEmptyString(parsed.OPENAI_API_KEY)
  const tokens = isObject(parsed.tokens) ? parsed.tokens : null
  const idToken = nonEmptyString(tokens?.id_token)
  const accessToken = nonEmptyString(tokens?.access_token)
  const refreshToken = nonEmptyString(tokens?.refresh_token)
  const hasTokens = idToken !== null || accessToken !== null

  const mode: 'api_key' | 'chatgpt' | 'empty' =
    rawMode === 'apikey' || rawMode === 'api_key'
      ? apiKey !== null
        ? 'api_key'
        : 'empty'
      : rawMode === 'chatgpt' ||
          rawMode === 'chatgptauthtokens' ||
          rawMode === 'chatgpt_auth_tokens'
        ? hasTokens
          ? 'chatgpt'
          : 'empty'
        : apiKey !== null
          ? 'api_key'
          : hasTokens
            ? 'chatgpt'
            : 'empty'

  if (mode === 'empty') {
    return {
      file: authPath,
      status: 'empty',
      authKey: 'empty',
      credentialHash: null,
      account: null,
      nonFileStore: false,
    }
  }

  if (mode === 'api_key' && apiKey !== null) {
    return {
      file: authPath,
      status: 'api_key',
      authKey: `api_key:${sha256Hex(['api_key', apiKey])}`,
      credentialHash: sha256Hex(['api_key', apiKey]),
      account: { kind: 'api_key', label: t('codex.account.apiKey'), email: null },
      nonFileStore: false,
    }
  }

  const idClaims = decodeJwtPayload(idToken)
  const accessClaims = decodeJwtPayload(accessToken)
  const idAuth =
    idClaims && isObject(idClaims['https://api.openai.com/auth'])
      ? idClaims['https://api.openai.com/auth']
      : null
  const accessAuth =
    accessClaims && isObject(accessClaims['https://api.openai.com/auth'])
      ? accessClaims['https://api.openai.com/auth']
      : null
  const idProfile =
    idClaims && isObject(idClaims['https://api.openai.com/profile'])
      ? idClaims['https://api.openai.com/profile']
      : null
  const accessProfile =
    accessClaims && isObject(accessClaims['https://api.openai.com/profile'])
      ? accessClaims['https://api.openai.com/profile']
      : null

  const email =
    nonEmptyString(idClaims?.email) ??
    nonEmptyString(idProfile?.email) ??
    nonEmptyString(accessProfile?.email) ??
    nonEmptyString(accessClaims?.email)
  const workspace =
    nonEmptyString(tokens?.account_id) ??
    nonEmptyString(idAuth?.chatgpt_account_id) ??
    nonEmptyString(accessAuth?.chatgpt_account_id)
  const sub =
    nonEmptyString(idClaims?.sub) ??
    nonEmptyString(accessClaims?.sub) ??
    nonEmptyString(idAuth?.chatgpt_user_id) ??
    nonEmptyString(accessAuth?.chatgpt_user_id)
  const planType =
    nonEmptyString(idAuth?.chatgpt_plan_type) ?? nonEmptyString(accessAuth?.chatgpt_plan_type)

  const authKey =
    email !== null || workspace !== null || sub !== null
      ? `chatgpt:${sha256Hex([email?.toLowerCase() ?? '', workspace ?? '', sub ?? ''])}`
      : `chatgpt_opaque:${sha256Hex([idToken ?? '', accessToken ?? ''])}`
  const credentialHash = sha256Hex([
    'chatgpt',
    accessToken ?? '',
    idToken ?? '',
    refreshToken ?? '',
  ])
  const accountId =
    email !== null && workspace !== null
      ? sha256Hex(['codex', email.toLowerCase(), workspace])
      : undefined
  const account: AgentAccount | null =
    email !== null || workspace !== null
      ? {
          kind: 'account',
          label: chatGptPlanLabel(planType),
          email,
          ...(accountId ? { id: accountId } : {}),
        }
      : null

  return {
    file: authPath,
    status: 'chatgpt',
    authKey,
    credentialHash,
    account,
    nonFileStore: false,
  }
}

/**
 * 计算 Codex `config.toml` 及其中 `model_catalog_json` 指向目录文件的轻量指纹。
 * 仅在 `config.toml` 存在时解析其路径引用，对目录文件本身只读 stat 元数据，避免加载大 JSON。
 */
export async function fingerprintCodexCatalog(
  env: Env,
  options: CodexOriginatorOptions,
): Promise<CodexCatalogSnapshot> {
  const { platform } = options
  const codexHome = effectiveCodexHomeFor(env, options)
  const p = platform === 'win32' ? path.win32 : path.posix
  const configPath = p.join(codexHome, 'config.toml')

  const configStat = await statOrNull(configPath)
  const config = configStat?.isFile() ? await readCodexConfig(configPath) : {}
  const catalogPath = configuredCatalogPath(config, codexHome, platform)
  const serviceTier = configuredServiceTier(config)
  const permissionSummary = configuredPermissionSummary(config)
  const catalogStat = catalogPath ? await statOrNull(catalogPath) : null

  const hash = createHash('sha256')
  hash.update(`home:${pathKey(codexHome, platform)}\n`)
  hash.update(`service_tier:${serviceTier ?? 'none'}\n`)
  hash.update(`permissions:${permissionSummary}\n`)

  let latestMtimeMs = 0
  let exists = false
  const record = (label: string, file: string, info: Awaited<ReturnType<typeof statOrNull>>) => {
    hash.update(`${label}:${pathKey(file, platform)}\0`)
    if (!info) {
      hash.update('missing\n')
      return
    }
    exists = true
    const mtimeMs =
      Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000
    if (mtimeMs > latestMtimeMs) latestMtimeMs = mtimeMs
    if (info.isFile()) {
      hash.update(`file:${info.ino}:${info.size}:${info.mtimeNs}\n`)
    } else {
      hash.update(`other:${info.ino}:${info.mtimeNs}\n`)
    }
  }

  record('config', configPath, configStat)
  if (catalogPath) {
    record('catalog', catalogPath, catalogStat)
  } else {
    hash.update('catalog:none\n')
  }

  return {
    fingerprint: hash.digest('hex'),
    latestMtimeMs,
    exists,
    catalogPath,
  }
}
