// The gateway an agent's own configuration sends its requests to: Claude Code's environment and
// settings files, or the active model provider in Codex's config.toml. The key it finds goes to the
// address beside it and nowhere else.

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { ProviderAuthKind, ProviderProtocol } from '@shared/providers'
import {
  configuredClaudeAccount,
  effectiveClaudeEnv,
  hasCustomClaudeBaseUrl,
} from '../claude/reports'
import { configuredCodexAccount } from '../codex/account'
import { isKettuCatalog } from '../codex/model-catalog'
import { isOfficialOpenAIEndpoint, readCodexConfig } from '../codex/originator'
import { getEnv, type Env } from '../find-command'
import { hostLabelOf, parseAnthropicCustomHeaders } from '../providers/backup'
import { isObject } from '../settings-file'

export interface ConfiguredGateway {
  baseUrl: string
  protocol: ProviderProtocol
  authKind: ProviderAuthKind
  key: string | null
  headers: Record<string, string>
  /** The file that names the address, or null when the environment does. */
  file: string | null
  /** The model ids the user wrote into the configuration, which stay in the menu. */
  named: ReadonlySet<string>
  /**
   * Those it spells out as the agent's menu, in its order and with names of their own: Claude
   * Code's `modelPicker`, or the catalog of Codex's `model_catalog_json`.
   */
  menu: readonly string[]
}

const CLAUDE_MODEL_VARIABLES = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_CUSTOM_MODEL_OPTION',
] as const

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function webAddress(value: string | null): string | null {
  if (!value) return null
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:' ? value.replace(/\/+$/, '') : null
  } catch {
    return null
  }
}

/** The models Claude Code's `modelPicker` setting names. */
function pickerModels(settings: Record<string, unknown>): string[] {
  const picker = isObject(settings.modelPicker) ? settings.modelPicker : {}
  if (!Array.isArray(picker.options)) return []
  return picker.options.flatMap((option: unknown) =>
    isObject(option) ? (text(option.model) ?? []) : [],
  )
}

/**
 * The gateway Claude Code uses, or null when it talks to Anthropic, to a cloud provider or with a
 * subscription. `settings` are the merged user settings and `file` is where they were read from.
 */
export function configuredClaudeGateway(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  platform: Platform,
  file: string,
): ConfiguredGateway | null {
  if (!hasCustomClaudeBaseUrl(env, settings, platform)) return null
  const kind = configuredClaudeAccount(env, settings, platform)?.kind
  // Without a key of its own, the address may only relay the requests of a subscription.
  if (kind !== 'gateway' && kind !== 'api_key') return null
  const value = (name: string) => effectiveClaudeEnv(env, settings, name, platform)
  const baseUrl = webAddress(value('ANTHROPIC_BASE_URL'))
  if (!baseUrl) return null
  const token = value('ANTHROPIC_AUTH_TOKEN')
  const apiKey = value('ANTHROPIC_API_KEY')
  const inFile = effectiveClaudeEnv({}, settings, 'ANTHROPIC_BASE_URL', platform) !== null
  const menu = pickerModels(settings)
  return {
    baseUrl,
    protocol: 'anthropic',
    authKind: token ? 'bearer' : apiKey ? 'x-api-key' : 'none',
    key: token ?? apiKey,
    headers: parseAnthropicCustomHeaders(value('ANTHROPIC_CUSTOM_HEADERS')),
    file: inFile ? file : null,
    named: new Set([
      ...CLAUDE_MODEL_VARIABLES.flatMap((name) => value(name) ?? []),
      ...(text(settings.model) ? [text(settings.model)!] : []),
      ...menu,
    ]),
    menu,
  }
}

/** The headers of a Codex model provider, with those it takes from the environment. */
function codexHeaders(
  entry: Record<string, unknown>,
  env: Readonly<Env>,
  platform: Platform,
): Record<string, string> {
  const headers: Record<string, string> = {}
  const add = (source: unknown, read: (value: string) => string | null) => {
    if (!isObject(source)) return
    for (const [name, raw] of Object.entries(source)) {
      const value = text(raw) && read(text(raw)!)
      if (value) headers[name] = value
    }
  }
  add(entry.http_headers, (value) => value)
  add(entry.env_http_headers, (variable) => text(getEnv(env, variable, platform)))
  return headers
}

/**
 * The gateway of Codex's active model provider, or null when that is OpenAI's own or one signed in
 * to with ChatGPT. `signInKey` is the API key Codex itself is signed in with, which it sends to a
 * provider with `requires_openai_auth`. Kettu's own `kettu_*` providers are listed by Kettu already.
 */
export function configuredCodexGateway(
  config: Record<string, unknown>,
  env: Readonly<Env>,
  platform: Platform,
  file: string,
  signInKey: string | null,
): ConfiguredGateway | null {
  const profiles = isObject(config.profiles) ? config.profiles : {}
  const chosen = profiles[text(config.profile) ?? '']
  const profile = isObject(chosen) ? chosen : {}
  const id = text(profile.model_provider) ?? text(config.model_provider)
  const providers = isObject(config.model_providers) ? config.model_providers : {}
  const entry = id === null || id.startsWith('kettu_') ? null : providers[id]
  if (!isObject(entry)) return null
  const baseUrl = webAddress(text(entry.base_url))
  if (!baseUrl || isOfficialOpenAIEndpoint(baseUrl)) return null
  const signsIn = entry.requires_openai_auth === true
  if (signsIn ? signInKey === null : configuredCodexAccount(config)?.kind !== 'gateway') return null
  const variable = text(entry.env_key)
  const key =
    text(entry.experimental_bearer_token) ??
    (variable ? text(getEnv(env, variable, platform)) : null) ??
    (signsIn ? signInKey : null)
  return {
    baseUrl,
    protocol: text(entry.wire_api) === 'chat' ? 'chat' : 'responses',
    authKind: key ? 'bearer' : 'none',
    key,
    headers: codexHeaders(entry, env, platform),
    file,
    named: new Set([text(profile.model) ?? text(config.model)].filter((id) => id !== null)),
    menu: [],
  }
}

/** The API key in Codex's `auth.json`, or null when it is signed in with ChatGPT. */
export function codexSignInKey(authJson: string): string | null {
  try {
    const auth: unknown = JSON.parse(authJson)
    if (!isObject(auth)) return null
    // Versions before `auth_mode` tell a ChatGPT sign-in by its tokens alone.
    const mode =
      text(auth.auth_mode)?.toLowerCase() ?? (isObject(auth.tokens) ? 'chatgpt' : 'apikey')
    return mode === 'apikey' ? text(auth.OPENAI_API_KEY) : null
  } catch {
    return null
  }
}

/** The models a Codex catalog shows, in its order. */
export function catalogModels(catalogJson: string): string[] {
  try {
    const catalog: unknown = JSON.parse(catalogJson)
    if (!isObject(catalog) || !Array.isArray(catalog.models)) return []
    return catalog.models.flatMap((model: unknown) =>
      isObject(model) && model.visibility === 'list' ? (text(model.slug) ?? []) : [],
    )
  } catch {
    return []
  }
}

const catalogs = new Map<string, { version: string; models: string[] }>()

/** Reads the catalog at `file`, which can take megabytes, once for each time it is written. */
async function readCatalog(file: string): Promise<string[]> {
  try {
    const { mtimeMs, size } = await stat(file)
    const version = `${mtimeMs}:${size}`
    const kept = catalogs.get(file)
    if (kept?.version === version) return kept.models
    const models = catalogModels(await readFile(file, 'utf8'))
    catalogs.set(file, { version, models })
    return models
  } catch {
    return []
  }
}

/** The gateway Codex uses with the configuration folder `home`. */
export async function readCodexGateway(
  home: string,
  env: Readonly<Env>,
  platform: Platform,
): Promise<ConfiguredGateway | null> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const file = p.join(home, 'config.toml')
  const auth = await readFile(p.join(home, 'auth.json'), 'utf8').catch(() => '')
  const config = await readCodexConfig(file)
  const gateway = configuredCodexGateway(config, env, platform, file, codexSignInKey(auth))
  const catalog = text(config.model_catalog_json)
  if (!gateway || !catalog || isKettuCatalog(catalog)) return gateway
  const menu = await readCatalog(p.resolve(home, catalog))
  return { ...gateway, menu, named: new Set([...gateway.named, ...menu]) }
}

/** Whether a Claude Code session with `settings` goes to the gateway at `address`. */
export function claudeGoesTo(
  address: string,
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  platform: Platform,
): boolean {
  const baseUrl = effectiveClaudeEnv(env, settings, 'ANTHROPIC_BASE_URL', platform)
  return baseUrl !== null && hostLabelOf(baseUrl) === address
}
