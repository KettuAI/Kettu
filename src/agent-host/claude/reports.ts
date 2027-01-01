// What Claude Code answers about the account, its plan limits and a session's context, in
// Kettu's terms. Claude Code works each out itself, without a request to the model.

import path, { isAbsolute, relative, sep } from 'node:path'
import type { AgentAccount, ContextBreakdown, ContextList, PlanLimit } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from '../find-command'
import { t } from '../i18n'
import { WINDOW_LABELS } from '../session-updates'
import { isObject, readSettings } from '../settings-file'
import type { AccountInfo, ContextUsageAnswer, UsageAnswer, UsageWindow } from './sdk'

const EXTERNAL_PROVIDERS: Record<string, string> = {
  bedrock: 'AWS Bedrock',
  vertex: 'Google Vertex AI',
  foundry: 'Azure AI Foundry',
  anthropicAws: 'Anthropic on AWS',
  anthropicGoogleCloud: 'Anthropic on Google Cloud',
  mantle: 'Mantle',
}

const CLAUDE_PROVIDER_FLAGS: readonly (readonly [variable: string, provider: string])[] = [
  ['CLAUDE_CODE_USE_BEDROCK', 'bedrock'],
  ['CLAUDE_CODE_USE_VERTEX', 'vertex'],
  ['CLAUDE_CODE_USE_FOUNDRY', 'foundry'],
  ['CLAUDE_CODE_USE_MANTLE', 'mantle'],
]

function settingsEnvValue(
  settings: Record<string, unknown>,
  name: string,
  platform: Platform,
): string | undefined {
  if (!isObject(settings.env)) return undefined
  if (platform !== 'win32') {
    const value = settings.env[name]
    return typeof value === 'string' ? value : undefined
  }
  const wanted = name.toUpperCase()
  for (const [key, value] of Object.entries(settings.env)) {
    if (key.toUpperCase() === wanted && typeof value === 'string') return value
  }
  return undefined
}

/**
 * Effective value of a Claude Code environment variable after overlaying `settings.json`'s `env`
 * onto the process environment. An explicit empty string in `settings.json` clears the inherited
 * variable, matching Claude Code's own precedence.
 */
export function effectiveClaudeEnv(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  name: string,
  platform: Platform,
): string | null {
  const fromSettings = settingsEnvValue(settings, name, platform)
  const raw = fromSettings !== undefined ? fromSettings : getEnv(env, name, platform)
  const trimmed = raw?.trim()
  return trimmed ? trimmed : null
}

function isTruthyFlag(value: string | null): boolean {
  return value !== null && (value === '1' || value.toLowerCase() === 'true')
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 合并用户级 `settings.json` 与 `settings.local.json`，后者覆盖前者；
 * 其中 `env` 对象按键合并，保留显式空字符串清除上级环境变量的语义。
 */
export function mergeClaudeSettings(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base, ...override }
  if (isObject(base.env) || isObject(override.env)) {
    merged.env = {
      ...(isObject(base.env) ? base.env : {}),
      ...(isObject(override.env) ? override.env : {}),
    }
  }
  return merged
}

/** 读取并合并目录内的用户级 `settings.json` 与 `settings.local.json`，与 Claude Code 生效优先级一致。 */
export async function readClaudeSettingsDir(
  folder: string,
  platform: Platform = process.platform,
): Promise<Record<string, unknown>> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const [base, local] = await Promise.all([
    readSettings(p.join(folder, 'settings.json')).catch(() => ({})),
    readSettings(p.join(folder, 'settings.local.json')).catch(() => ({})),
  ])
  return mergeClaudeSettings(base, local)
}

/** Whether Claude Code's effective environment sets a non-empty `ANTHROPIC_AUTH_TOKEN`. */
export function hasClaudeAuthToken(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  platform: Platform,
): boolean {
  return effectiveClaudeEnv(env, settings, 'ANTHROPIC_AUTH_TOKEN', platform) !== null
}

/**
 * Whether Claude Code's effective environment supplies an OAuth token directly
 * (`CLAUDE_CODE_OAUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`).
 */
export function hasClaudeOAuthToken(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  platform: Platform,
): boolean {
  return (
    effectiveClaudeEnv(env, settings, 'CLAUDE_CODE_OAUTH_TOKEN', platform) !== null ||
    effectiveClaudeEnv(env, settings, 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', platform) !== null
  )
}

/**
 * 判断 Claude Code 生效配置中是否设置了指向第三方端点（非 Anthropic 官方默认域名）的
 * `ANTHROPIC_BASE_URL`，用于识别无官方登录时的自定义第三方 API 或本地模型网关。
 */
export function hasCustomClaudeBaseUrl(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  platform: Platform,
): boolean {
  const raw = effectiveClaudeEnv(env, settings, 'ANTHROPIC_BASE_URL', platform)
  if (!raw) return false
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.hostname.toLowerCase() !== 'api.anthropic.com'
  } catch {
    return false
  }
}

/** Claude Code asks a gateway for its models only with this set. */
const GATEWAY_MODELS_VARIABLE = 'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY'

/**
 * Lets Claude Code list the Claude models of the gateway its own configuration names beside its
 * built-in ones. A value of the user's stays: one in `env` is not touched, and one in
 * `settings.json` goes before `env`.
 */
export function listGatewayModels(
  env: Env,
  settings: Record<string, unknown>,
  platform: Platform,
): void {
  if (getEnv(env, GATEWAY_MODELS_VARIABLE, platform) !== undefined) return
  if (!hasCustomClaudeBaseUrl(env, settings, platform)) return
  const onCloud = CLAUDE_PROVIDER_FLAGS.some(([variable]) =>
    isTruthyFlag(effectiveClaudeEnv(env, settings, variable, platform)),
  )
  if (!onCloud) env[GATEWAY_MODELS_VARIABLE] = '1'
}

/**
 * Resolves a non-subscription Claude Code account directly from its effective environment and
 * user `settings.json` / `settings.local.json` (cloud provider flags/helpers, API key / helper,
 * `ANTHROPIC_AUTH_TOKEN` gateway, or custom `ANTHROPIC_BASE_URL` with `ANTHROPIC_CUSTOM_HEADERS`),
 * following the same precedence as Claude Code and `mapAccount`. Returns null when no explicit
 * credential override is configured.
 */
export function configuredClaudeAccount(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  platform: Platform,
): AgentAccount | null {
  const info: AccountInfo = {}
  for (const [variable, provider] of CLAUDE_PROVIDER_FLAGS) {
    if (isTruthyFlag(effectiveClaudeEnv(env, settings, variable, platform))) {
      info.apiProvider = provider
      break
    }
  }
  if (!info.apiProvider) {
    if (effectiveClaudeEnv(env, settings, 'ANTHROPIC_FOUNDRY_API_KEY', platform) !== null) {
      info.apiProvider = 'foundry'
    } else if (
      nonEmptyString(settings.awsAuthRefresh) ||
      nonEmptyString(settings.awsCredentialExport)
    ) {
      info.apiProvider = 'bedrock'
    }
  }
  if (effectiveClaudeEnv(env, settings, 'ANTHROPIC_API_KEY', platform) !== null) {
    info.apiKeySource = 'ANTHROPIC_API_KEY'
  } else if (nonEmptyString(settings.apiKeyHelper)) {
    info.apiKeySource = 'apiKeyHelper'
  }
  if (hasClaudeAuthToken(env, settings, platform)) {
    info.tokenSource = 'ANTHROPIC_AUTH_TOKEN'
  }
  // 第三方网关常通过自定义请求头传鉴权（此时 `claude auth status` 会报未登录）。
  if (
    !info.apiProvider &&
    !info.apiKeySource &&
    !info.tokenSource &&
    hasCustomClaudeBaseUrl(env, settings, platform) &&
    effectiveClaudeEnv(env, settings, 'ANTHROPIC_CUSTOM_HEADERS', platform) !== null
  ) {
    info.apiProvider = 'gateway'
  }
  return mapAccount(info)
}

/** The plan with exactly one "Claude": an older CLI reports `max`, a newer one `Claude Max`. */
function planLabel(plan: string): string {
  const titled = plan.replace(/\S+/g, (word) => word.charAt(0).toUpperCase() + word.slice(1))
  return /^claude(\s|$)/i.test(plan) ? titled : `Claude ${titled}`
}

/**
 * The account a session runs under, or null when Claude Code names none: a provider other than
 * Anthropic, then an API key or a bearer token, which pay before a subscription sign-in, then the
 * subscription.
 */
export function mapAccount(info: AccountInfo | undefined): AgentAccount | null {
  if (!info) return null
  const { apiProvider, apiKeySource, subscriptionType, tokenSource } = info
  const email =
    typeof info.email === 'string' && info.email.trim() !== '' ? info.email.trim() : null
  if (apiProvider === 'gateway')
    return { kind: 'gateway', label: t('claude.account.gateway'), email: null }
  if (apiProvider && apiProvider !== 'firstParty') {
    return { kind: 'external', label: EXTERNAL_PROVIDERS[apiProvider] ?? apiProvider, email: null }
  }
  if (apiKeySource && apiKeySource !== 'none') {
    return { kind: 'api_key', label: t('claude.account.apiKey'), email: null }
  }
  // The answer names no plan for this token, and `auth status` would name the stored sign-in.
  if (tokenSource === 'ANTHROPIC_AUTH_TOKEN') {
    return { kind: 'gateway', label: t('claude.account.gateway'), email: null }
  }
  if (subscriptionType) {
    return { kind: 'account', label: planLabel(subscriptionType), email }
  }
  if (tokenSource === 'CLAUDE_CODE_OAUTH_TOKEN') {
    return { kind: 'account', label: OAUTH_ACCOUNT_LABEL, email }
  }
  return null
}

/**
 * Whether `claude auth status --json` reports direct OAuth token authentication
 * (`authMethod: "oauth_token"` or `tokenSource: "CLAUDE_CODE_OAUTH_TOKEN"`), whose active
 * account is independent of any cached `.claude.json` `oauthAccount` profile.
 */
export function isOAuthTokenAuthStatus(stdout: string): boolean {
  let status: unknown
  try {
    status = JSON.parse(stdout)
  } catch {
    return false
  }
  if (typeof status !== 'object' || status === null || Array.isArray(status)) return false
  const fields = status as Record<string, unknown>
  return (
    fields.loggedIn === true &&
    (fields.authMethod === 'oauth_token' || fields.tokenSource === 'CLAUDE_CODE_OAUTH_TOKEN')
  )
}

/**
 * What `auth status` can say for an OAuth sign-in that names no plan. Claude Code 2.1 reports a
 * finished sign-in that way; the plan and address are in `.claude.json`.
 */
export const OAUTH_ACCOUNT_LABEL = 'Claude'

/**
 * The account `claude auth status --json` names, which also tells when Claude Code is signed out:
 * no login, no key and no other provider. A login that names no plan still counts. Because
 * `claude auth status --json` reports `ANTHROPIC_AUTH_TOKEN` as `authMethod: "oauth_token"`
 * without `tokenSource`, callers pass `authToken: true` when the effective environment configures
 * `ANTHROPIC_AUTH_TOKEN` so gateways are not mistaken for OAuth subscriptions.
 */
export function mapAuthStatus(
  stdout: string,
  options?: { authToken?: boolean; customBaseUrl?: boolean; configured?: AgentAccount | null },
): AgentAccount | null {
  if (options?.configured) return options.configured
  let status: unknown
  try {
    status = JSON.parse(stdout)
  } catch {
    return null
  }
  if (typeof status !== 'object' || status === null || Array.isArray(status)) return null
  return statusAccount(status as Record<string, unknown>, options)
}

function statusAccount(
  fields: Record<string, unknown>,
  options?: { authToken?: boolean; customBaseUrl?: boolean },
): AgentAccount | null {
  if (typeof fields.loggedIn !== 'boolean') return null
  const text = (name: string): string | undefined =>
    typeof fields[name] === 'string' ? fields[name] : undefined
  const info: AccountInfo = {}
  for (const name of [
    'apiProvider',
    'apiKeySource',
    'subscriptionType',
    'email',
    'tokenSource',
  ] as const) {
    const value = text(name)
    if (value !== undefined) info[name] = value
  }
  if (options?.authToken && !info.tokenSource) {
    info.tokenSource = 'ANTHROPIC_AUTH_TOKEN'
  }
  const account = mapAccount(info)
  if (account && (fields.loggedIn || account.kind !== 'account')) return account
  const method = text('authMethod')
  if (fields.loggedIn && method && method !== 'none') {
    const email = info.email?.trim() || null
    return { kind: 'account', label: OAUTH_ACCOUNT_LABEL, email }
  }
  // Logged in, but not in a way this knows: leave the account unknown rather than signed out.
  if (fields.loggedIn) return null
  // 无官方订阅登录但配置了第三方自定义 ANTHROPIC_BASE_URL（如本地免鉴权网关），按自定义网关处理而非未登录。
  if (options?.customBaseUrl) {
    return { kind: 'gateway', label: t('claude.account.gateway'), email: null }
  }
  return { kind: 'none', label: t('claude.account.none'), email: null }
}

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')

function limit(window: string, label: string, value: UsageWindow, now: number): PlanLimit | null {
  const used =
    typeof value.utilization === 'number' && Number.isFinite(value.utilization)
      ? Math.min(100, Math.max(0, value.utilization))
      : null
  const resets = value.resets_at ? Date.parse(value.resets_at) : NaN
  if (used === null && !Number.isFinite(resets)) return null
  return {
    window,
    label,
    usedPercent: used,
    resetsAt: Number.isFinite(resets) ? resets : null,
    state: used !== null && used >= 100 ? 'reached' : 'ok',
    observedAt: now,
  }
}

/**
 * The plan limits from Claude Code's usage answer. Window ids match the rate-limit events', so
 * the two merge; a per-model weekly window gets `seven_day_<model>`, as Claude Code's `/usage`
 * named it. An account without plan limits, such as an API key, gives none.
 */
export function mapUsageLimits(answer: UsageAnswer, now: number): PlanLimit[] {
  const limits = answer.rate_limits
  if (!answer.rate_limits_available || !limits) return []
  const out: PlanLimit[] = []
  const add = (item: PlanLimit | null): void => {
    if (item && !out.some((known) => known.window === item.window)) out.push(item)
  }
  for (const window of ['five_hour', 'seven_day'] as const) {
    const value = limits[window]
    if (value) add(limit(window, WINDOW_LABELS[window]!, value, now))
  }
  for (const scoped of limits.model_scoped ?? []) {
    if (!scoped?.display_name) continue
    const window = `seven_day_${slug(scoped.display_name)}`
    add(limit(window, WINDOW_LABELS[window] ?? `Weekly · ${scoped.display_name}`, scoped, now))
  }
  for (const window of ['seven_day_opus', 'seven_day_sonnet'] as const) {
    const value = limits[window]
    if (value) add(limit(window, WINDOW_LABELS[window]!, value, now))
  }
  return out
}

/** Tokens as Claude Code's `/context` writes them: `671`, `32.1k`, `1.2M`. */
export function compactTokens(tokens: number): string {
  const round = (value: number): string => value.toFixed(1).replace(/\.0$/, '')
  if (tokens >= 1_000_000) return `${round(tokens / 1_000_000)}M`
  if (tokens >= 1000) return `${round(tokens / 1000)}k`
  return String(Math.round(tokens))
}

/** The folders a context's file paths are written from: the session's, then the home folder. */
export interface ContextPlaces {
  cwd: string
  home: string
}

/** A path from the session's folder, or as `~/...` from the home folder; else whole. */
function shortPath(path: string, { cwd, home }: ContextPlaces): string {
  const under = (root: string): string | null => {
    if (!root || !isAbsolute(path)) return null
    const rest = relative(root, path)
    return rest && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest) ? rest : null
  }
  const inProject = under(cwd)
  if (inProject) return inProject
  const inHome = under(home)
  return inHome ? `~${sep}${inHome}` : path
}

const FREE_SPACE = /^free space$/i

/** What fills a session's context, from Claude Code's summary of it. */
export function mapContextUsage(
  answer: ContextUsageAnswer,
  now: number,
  places?: ContextPlaces,
  override?: { size?: number | null; autoCompactWindow?: number | null },
): ContextBreakdown {
  const reportedSize = answer.rawMaxTokens ?? answer.maxTokens
  const size =
    override?.size != null && Number.isFinite(override.size) && override.size > 0
      ? override.size
      : reportedSize
  const autoCompactWindow =
    override?.autoCompactWindow != null &&
    Number.isFinite(override.autoCompactWindow) &&
    override.autoCompactWindow > 0 &&
    override.autoCompactWindow < size
      ? override.autoCompactWindow
      : undefined
  const effectiveCap = autoCompactWindow ?? size
  const sourceCap =
    typeof answer.maxTokens === 'number' &&
    Number.isFinite(answer.maxTokens) &&
    answer.maxTokens > 0
      ? answer.maxTokens
      : reportedSize
  const share = (tokens: number): number | null => (effectiveCap > 0 ? tokens / effectiveCap : null)
  const visible = answer.categories.filter((category) => !category.isDeferred)
  const resized = effectiveCap !== sourceCap
  const occupied = resized
    ? visible.reduce(
        (sum, category) => sum + (FREE_SPACE.test(category.name) ? 0 : category.tokens),
        0,
      )
    : 0
  const categories = visible.map((category) => {
    const tokens =
      resized && FREE_SPACE.test(category.name)
        ? Math.max(0, effectiveCap - occupied)
        : category.tokens
    return {
      name: category.name,
      tokens,
      share: share(tokens),
    }
  })
  const lists: ContextList[] = []
  const list = (name: string, items: ContextList['items']): void => {
    if (items.length > 0) lists.push({ name, items })
  }
  list(
    'MCP Tools',
    (answer.mcpTools ?? [])
      .filter((tool) => tool.isLoaded !== false)
      .map((tool) => ({
        name: tool.name,
        detail: tool.serverName ?? null,
        tokens: compactTokens(tool.tokens),
      })),
  )
  list(
    'Custom Agents',
    (answer.agents ?? []).map((agent) => ({
      name: agent.agentType,
      detail: agent.source ?? null,
      tokens: compactTokens(agent.tokens),
    })),
  )
  list(
    'Memory Files',
    (answer.memoryFiles ?? []).map((file) => ({
      name: places ? shortPath(file.path, places) : file.path,
      detail: null,
      tokens: compactTokens(file.tokens),
    })),
  )
  list(
    'Skills',
    (answer.skills?.skillFrontmatter ?? []).map((skill) => ({
      name: skill.name,
      detail: skill.source ?? null,
      tokens: compactTokens(skill.tokens),
    })),
  )
  return {
    model: answer.model ?? null,
    used: answer.totalTokens,
    size,
    ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
    categories,
    lists,
    observedAt: now,
  }
}
