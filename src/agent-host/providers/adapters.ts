// Harness-specific adapters for model providers:
// 1) Session launch overrides (gateway URL + per-process session token, never the real key)
// 2) "Also write to terminal config" writers, gateway port updates, and clean removal
// 3) Read-only external config file discovery and secret extraction on import

import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { applyEdits, modify, parse as parseJsonc, type ParseError } from 'jsonc-parser'
import {
  parse as parseToml,
  patch as patchToml,
  stringify as stringifyToml,
} from '@decimalturn/toml-patch'
import type { AgentProviderBinding, DiscoveredConfigProvider } from '@shared/agent-providers'
import { checkHarnessProviderCompatibility } from '@shared/agent-providers'
import type { Platform } from '@shared/platform'
import {
  isLoopbackUrl,
  PROVIDER_MAX_MODELS,
  type DiscoveredConfigModel,
  type ModelPrice,
  type ModelProvider,
  type ProviderEndpoints,
  type ProviderProtocol,
} from '@shared/providers'
import type { AgentId, HarnessId } from '@shared/thread'
import {
  CODEX_CLI_ORIGINATOR,
  CODEX_ORIGINATOR_ENV,
  isOfficialOpenAIEndpoint,
  resolveCodexHome,
} from '../codex/originator'
import type { SealedConfigBackups } from '../config-backup'
import { getEnv, type Env } from '../find-command'
import { openCodeUserConfigFiles } from '../opencode/config-fingerprint'
import { piAgentDir } from '../pi/session-files'
import { isObject, readSettings } from '../settings-file'
import {
  detectLocalSignature,
  hostLabelOf,
  isKettuGatewayUrl,
  managedProviderKey,
  matchPresetByEndpoint,
  matchesEndpointMap,
  redactKeyLast4,
  validateBaseUrl,
  validateModelId,
  validateSecretToken,
} from './backup'
import { gatewayProtocolBaseUrl, type ProviderPresetHint } from './port'

/** Env vars Claude Code uses for custom model providers. */
export const CLAUDE_PROVIDER_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
] as const

/** Pi extension env var carrying per-session gateway provider definitions (deleted on load). */
export const PI_PROVIDERS_ENV = 'KETTU_MODEL_PROVIDERS'

export interface SessionProviderLaunchInput {
  harnessId: HarnessId
  provider: ModelProvider
  binding: AgentProviderBinding
  protocol: ProviderProtocol
  /** Selected model id for this session (overrides binding.mainModel when chosen in menu). */
  model: string
  /** Local Kettu gateway root URL, e.g. `http://127.0.0.1:7425`. */
  gatewayBaseUrl: string
  /** Random per-process token issued by the gateway; never a provider's real API key. */
  sessionToken: string
}

export interface PiRegisteredProviderPayload {
  providerKey: string
  name: string
  baseUrl: string
  apiKey: string
  api: 'anthropic-messages' | 'openai-completions' | 'openai-responses'
  models: {
    id: string
    name: string
    reasoning: boolean
    input: ('text' | 'image')[]
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
    contextWindow: number
    maxTokens: number
  }[]
}

/** Adapter output applied when spawning or opening a Kettu-managed session. */
export interface SessionProviderLaunchSpec {
  /** Environment variables merged into the agent process environment. */
  env: Record<string, string>
  /** Claude Code flag-settings `env` overrides (higher precedence than user settings.json). */
  claudeFlagEnv?: Record<string, string>
  /** Codex `thread/start` / `thread/resume` `config` override object and provider id. */
  codexThreadConfig?: {
    modelProvider: string
    model: string
    config: Record<string, unknown>
  }
  /** OpenCode inline `OPENCODE_CONFIG_CONTENT` provider entry keyed by provider id. */
  opencodeProviderEntry?: {
    providerKey: string
    modelRef: { providerID: string; id: string }
    config: Record<string, unknown>
  }
  /** Pi extension provider registration payload (injected via env and deleted on extension load). */
  piProvider?: PiRegisteredProviderPayload
}

export interface TerminalConfigContext {
  agentId: AgentId
  harnessId: HarnessId
  env: Env
  platform: Platform
  home?: string
  /** Explicit config folder for multi-agent harnesses (Claude Code / Codex). */
  configDir?: string | null
}

export interface TerminalWriteParams extends TerminalConfigContext {
  provider: ModelProvider
  binding: AgentProviderBinding
  protocol: ProviderProtocol
  /** Gateway URL when mode is `gateway`, or provider endpoint URL when mode is `direct`. */
  baseUrl: string
  /** Gateway key (gateway mode) or provider API key (direct mode); null for key-free local gateway. */
  token: string | null
  /** Encrypted per-agent backup store used before modifying the file. */
  backups: SealedConfigBackups
}

export interface TerminalClearParams extends TerminalConfigContext {
  providerId: string
  /** Encrypted per-agent backup store used before modifying the file. */
  backups: SealedConfigBackups
}

export interface DiscoverContext extends TerminalConfigContext {
  gatewayBaseUrl: string | null
  presets: readonly ProviderPresetHint[]
  existingProviders: readonly ModelProvider[]
}

export interface DiscoveredSecret {
  discovered: DiscoveredConfigProvider
  /** Raw secret read fresh from disk for import into the encrypted provider store; never sent to UI. */
  key: string | null
}

function pathMod(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function resolveHome(env: Env, platform: Platform, home?: string): string {
  return (
    home ??
    getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform)?.trim() ??
    os.homedir()
  )
}

/** Resolves the terminal configuration file path that Kettu reads/writes for a harness. */
export function terminalConfigPath(ctx: TerminalConfigContext): string | null {
  const p = pathMod(ctx.platform)
  const home = resolveHome(ctx.env, ctx.platform, ctx.home)
  switch (ctx.harnessId) {
    case 'claude-code': {
      const dir =
        ctx.configDir?.trim() ||
        getEnv(ctx.env, 'CLAUDE_CONFIG_DIR', ctx.platform)?.trim() ||
        p.join(home, '.claude')
      return p.join(p.resolve(home, dir), 'settings.json')
    }
    case 'codex': {
      const dir = ctx.configDir?.trim()
        ? p.resolve(home, ctx.configDir.trim())
        : resolveCodexHome(ctx.env, ctx.platform, home)
      return p.join(dir, 'config.toml')
    }
    case 'opencode': {
      const files = openCodeUserConfigFiles(
        (name) => getEnv(ctx.env, name, ctx.platform),
        home,
        ctx.platform,
      )
      // Prefer opencode.json in the primary config dir; ignore auth.json at the end.
      return files.find((file) => !file.endsWith('auth.json')) ?? null
    }
    case 'pi': {
      const dir = piAgentDir(ctx.env, home, ctx.platform, ctx.configDir ?? null)
      return p.join(dir, 'models.json')
    }
    default:
      return null
  }
}

/** Effective context window for a binding and model (explicit binding override > model metadata). */
export function resolveBindingContextWindow(
  provider: ModelProvider,
  binding: AgentProviderBinding,
  modelId: string,
): number | null {
  if (typeof binding.contextWindow === 'number' && binding.contextWindow > 0) {
    return binding.contextWindow
  }
  const found = provider.models.find((m) => m.id === modelId)
  if (typeof found?.contextWindow === 'number' && found.contextWindow > 0) {
    return found.contextWindow
  }
  return null
}

function piApiForProtocol(
  protocol: ProviderProtocol,
): 'anthropic-messages' | 'openai-completions' | 'openai-responses' {
  if (protocol === 'anthropic') return 'anthropic-messages'
  if (protocol === 'responses') return 'openai-responses'
  return 'openai-completions'
}

function openCodeNpmForProtocol(protocol: ProviderProtocol): string {
  if (protocol === 'anthropic') return '@ai-sdk/anthropic'
  if (protocol === 'responses') return '@ai-sdk/openai'
  return '@ai-sdk/openai-compatible'
}

/**
 * Builds the per-session override for a Kettu-managed session using a provider via Kettu gateway.
 * Real provider API keys are never accepted or emitted here: only the gateway URL and session token.
 */
export function buildSessionProviderLaunch(
  input: SessionProviderLaunchInput,
): SessionProviderLaunchSpec {
  const model = validateModelId(input.model || input.binding.mainModel)
  const fastModel = input.binding.fastModel?.trim()
    ? validateModelId(input.binding.fastModel)
    : model
  const subagentModel = input.binding.subagentModel?.trim()
    ? validateModelId(input.binding.subagentModel)
    : model
  const token = validateSecretToken(input.sessionToken)
  const baseUrl = validateBaseUrl(gatewayProtocolBaseUrl(input.gatewayBaseUrl, input.protocol))
  const contextWindow = resolveBindingContextWindow(input.provider, input.binding, model)
  const providerKey = managedProviderKey(input.provider.id)

  switch (input.harnessId) {
    case 'claude-code': {
      const claudeEnv: Record<string, string> = {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: token,
        // Explicitly clear ANTHROPIC_API_KEY so an inherited key in shell or settings.json
        // cannot shadow the per-session gateway token.
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: fastModel,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: fastModel,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: subagentModel,
        ...(contextWindow ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextWindow) } : {}),
      }
      return {
        env: claudeEnv,
        claudeFlagEnv: claudeEnv,
      }
    }

    case 'codex': {
      const config: Record<string, unknown> = {
        model_provider: providerKey,
        model,
        ...(contextWindow ? { model_context_window: contextWindow } : {}),
        model_providers: {
          [providerKey]: {
            name: input.provider.name,
            base_url: baseUrl,
            wire_api: 'responses',
            experimental_bearer_token: token,
            requires_openai_auth: false,
          },
        },
      }
      return {
        env: { [CODEX_ORIGINATOR_ENV]: CODEX_CLI_ORIGINATOR },
        codexThreadConfig: {
          modelProvider: providerKey,
          model,
          config,
        },
      }
    }

    case 'opencode': {
      const modelsRecord: Record<string, unknown> = {}
      const listed =
        input.provider.models.length > 0
          ? input.provider.models
          : [{ id: model, name: model, contextWindow: contextWindow ?? undefined }]
      for (const m of listed) {
        const limit =
          m.id === model && contextWindow
            ? { context: contextWindow }
            : m.contextWindow
              ? { context: m.contextWindow }
              : undefined
        modelsRecord[m.id] = {
          name: m.name ?? m.id,
          ...(limit ? { limit } : {}),
        }
      }
      if (!modelsRecord[model]) {
        modelsRecord[model] = {
          name: model,
          ...(contextWindow ? { limit: { context: contextWindow } } : {}),
        }
      }
      const providerConfig: Record<string, unknown> = {
        npm: openCodeNpmForProtocol(input.protocol),
        name: input.provider.name,
        options: {
          baseURL: baseUrl,
          apiKey: token,
        },
        models: modelsRecord,
      }
      return {
        env: {},
        opencodeProviderEntry: {
          providerKey,
          modelRef: { providerID: providerKey, id: model },
          config: providerConfig,
        },
      }
    }

    case 'pi': {
      const listed =
        input.provider.models.length > 0
          ? input.provider.models
          : [
              {
                id: model,
                name: model,
                contextWindow: contextWindow ?? undefined,
                reasoning: false,
              },
            ]
      const piModels = listed.map((m) => {
        const ctx = (m.id === model ? contextWindow : null) ?? m.contextWindow ?? 128_000
        return {
          id: m.id,
          name: m.name ?? m.id,
          reasoning: m.reasoning === true,
          input: ['text', 'image'] as ('text' | 'image')[],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: ctx,
          maxTokens: Math.min(32_000, Math.max(4_096, Math.floor(ctx / 4))),
        }
      })
      if (!piModels.some((m) => m.id === model)) {
        const ctx = contextWindow ?? 128_000
        piModels.unshift({
          id: model,
          name: model,
          reasoning: false,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: ctx,
          maxTokens: Math.min(32_000, Math.max(4_096, Math.floor(ctx / 4))),
        })
      }
      const payload: PiRegisteredProviderPayload = {
        providerKey,
        name: input.provider.name,
        baseUrl,
        apiKey: token,
        api: piApiForProtocol(input.protocol),
        models: piModels,
      }
      return {
        env: { [PI_PROVIDERS_ENV]: JSON.stringify([payload]) },
        piProvider: payload,
      }
    }

    default:
      return { env: {} }
  }
}

/**
 * Returns flag-settings env overrides that isolate an official Claude Code session from
 * third-party `ANTHROPIC_*` entries left in the user's `settings.json` for terminal use.
 */
export function buildOfficialClaudeIsolationEnv(
  userSettings: Record<string, unknown>,
  shellEnv: Readonly<Env>,
  platform: Platform,
): Record<string, string> {
  const settingsEnv = isObject(userSettings.env) ? userSettings.env : {}
  const rawBaseUrl =
    (typeof settingsEnv.ANTHROPIC_BASE_URL === 'string'
      ? settingsEnv.ANTHROPIC_BASE_URL
      : getEnv(shellEnv, 'ANTHROPIC_BASE_URL', platform)) ?? ''
  const trimmed = rawBaseUrl.trim()
  if (!trimmed) return {}
  try {
    const parsed = new URL(trimmed)
    if (parsed.hostname.toLowerCase() === 'api.anthropic.com') return {}
  } catch {
    return {}
  }
  // Empty string overrides tell Claude Code to clear inherited values from settings.json/env.
  const clear: Record<string, string> = {}
  for (const key of CLAUDE_PROVIDER_ENV_KEYS) {
    if (typeof settingsEnv[key] === 'string' || getEnv(shellEnv, key, platform) !== undefined) {
      clear[key] = ''
    }
  }
  return clear
}

/** Merges OpenCode provider entries into `OPENCODE_CONFIG_CONTENT` without losing existing keys. */
export function mergeOpenCodeConfigContent(
  existingContent: string | undefined,
  entries: readonly { providerKey: string; config: Record<string, unknown> }[],
): string {
  let base: Record<string, unknown> = {}
  if (existingContent && existingContent.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(existingContent)
      if (isObject(parsed)) base = { ...parsed }
    } catch {
      base = {}
    }
  }
  const provider = isObject(base.provider) ? { ...base.provider } : {}
  for (const entry of entries) {
    provider[entry.providerKey] = entry.config
  }
  return JSON.stringify({ ...base, provider })
}

// --- Terminal configuration writers & cleaners ---

async function readTextOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

function parseJsoncObject(file: string, text: string): Record<string, unknown> {
  if (text.trim() === '') return {}
  const errors: ParseError[] = []
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isObject(parsed)) {
    throw new Error(`Cannot parse JSON configuration file: ${file}`)
  }
  return parsed
}

function applyJsoncChanges(
  text: string,
  changes: readonly { path: (string | number)[]; value: unknown }[],
): string {
  let current = text.trim() === '' ? '{}\n' : text
  for (const change of changes) {
    const edits = modify(current, change.path, change.value, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
    })
    current = applyEdits(current, edits)
  }
  if (!current.endsWith('\n')) current += '\n'
  return current
}

/**
 * Writes the provider binding into the harness's terminal config file so running the CLI
 * directly in a terminal uses this provider. Always saves an encrypted backup before writing.
 */
export async function writeTerminalProviderConfig(
  params: TerminalWriteParams,
): Promise<{ file: string; backupId: string | null }> {
  const file = terminalConfigPath(params)
  if (!file) throw new Error(`Terminal configuration is not supported for ${params.harnessId}`)

  const baseUrl = validateBaseUrl(params.baseUrl)
  const model = validateModelId(params.binding.mainModel)
  const fastModel = params.binding.fastModel?.trim()
    ? validateModelId(params.binding.fastModel)
    : model
  const subagentModel = params.binding.subagentModel?.trim()
    ? validateModelId(params.binding.subagentModel)
    : model
  const token = params.token ? validateSecretToken(params.token) : null
  const contextWindow = resolveBindingContextWindow(params.provider, params.binding, model)
  const providerKey = managedProviderKey(params.provider.id)

  const { backupId } = await params.backups.writeFile({
    agentId: params.agentId,
    file,
    reason: 'write',
    nextText: (before) => {
      const text = before ?? ''
      switch (params.harnessId) {
        case 'claude-code': {
          parseJsoncObject(file, text)
          const changes: { path: string[]; value: unknown }[] = [
            { path: ['env', 'ANTHROPIC_BASE_URL'], value: baseUrl },
            { path: ['env', 'ANTHROPIC_API_KEY'], value: undefined },
            { path: ['env', 'ANTHROPIC_AUTH_TOKEN'], value: token ?? undefined },
            { path: ['env', 'ANTHROPIC_MODEL'], value: model },
            { path: ['env', 'ANTHROPIC_SMALL_FAST_MODEL'], value: fastModel },
            { path: ['env', 'CLAUDE_CODE_SUBAGENT_MODEL'], value: subagentModel },
            {
              path: ['env', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS'],
              value: contextWindow ? String(contextWindow) : undefined,
            },
          ]
          return applyJsoncChanges(text, changes)
        }

        case 'codex': {
          const parsed: unknown = text.trim() === '' ? {} : parseToml(text)
          if (!isObject(parsed)) {
            throw new Error(`Cannot parse TOML configuration file: ${file}`)
          }
          const nextObj: Record<string, unknown> = { ...parsed }
          const providers = isObject(nextObj.model_providers)
            ? { ...(nextObj.model_providers as Record<string, unknown>) }
            : {}
          providers[providerKey] = {
            name: params.provider.name,
            base_url: baseUrl,
            wire_api: 'responses',
            ...(token ? { experimental_bearer_token: token } : {}),
            requires_openai_auth: false,
          }
          nextObj.model_providers = providers
          nextObj.model_provider = providerKey
          nextObj.model = model
          if (contextWindow) nextObj.model_context_window = contextWindow
          const next = text.trim() === '' ? stringifyToml(nextObj) : patchToml(text, nextObj)
          return next.endsWith('\n') ? next : `${next}\n`
        }

        case 'opencode': {
          parseJsoncObject(file, text)
          const modelsRecord: Record<string, unknown> = {}
          const listed =
            params.provider.models.length > 0
              ? params.provider.models
              : [{ id: model, name: model, contextWindow: contextWindow ?? undefined }]
          for (const m of listed) {
            const limit =
              m.id === model && contextWindow
                ? { context: contextWindow }
                : m.contextWindow
                  ? { context: m.contextWindow }
                  : undefined
            modelsRecord[m.id] = {
              name: m.name ?? m.id,
              ...(limit ? { limit } : {}),
            }
          }
          const providerEntry = {
            npm: openCodeNpmForProtocol(params.protocol),
            name: params.provider.name,
            options: {
              baseURL: baseUrl,
              ...(token ? { apiKey: token } : {}),
            },
            models: modelsRecord,
          }
          const changes: { path: string[]; value: unknown }[] = [
            { path: ['provider', providerKey], value: providerEntry },
            { path: ['model'], value: `${providerKey}/${model}` },
            ...(fastModel !== model
              ? [{ path: ['small_model'], value: `${providerKey}/${fastModel}` }]
              : []),
          ]
          return applyJsoncChanges(text, changes)
        }

        case 'pi': {
          parseJsoncObject(file, text)
          const listed =
            params.provider.models.length > 0
              ? params.provider.models
              : [
                  {
                    id: model,
                    name: model,
                    contextWindow: contextWindow ?? undefined,
                    reasoning: false,
                  },
                ]
          const piModels = listed.map((m) => {
            const ctx = (m.id === model ? contextWindow : null) ?? m.contextWindow ?? 128_000
            return {
              id: m.id,
              name: m.name ?? m.id,
              reasoning: m.reasoning === true,
              input: ['text', 'image'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: ctx,
              maxTokens: Math.min(32_000, Math.max(4_096, Math.floor(ctx / 4))),
            }
          })
          const providerEntry = {
            baseUrl,
            ...(token ? { apiKey: token } : {}),
            api: piApiForProtocol(params.protocol),
            models: piModels,
          }
          return applyJsoncChanges(text, [
            { path: ['providers', providerKey], value: providerEntry },
          ])
        }

        default:
          throw new Error(`Terminal configuration is not supported for ${params.harnessId}`)
      }
    },
  })

  return { file, backupId }
}

/**
 * Removes only the lines Kettu wrote for a terminal provider binding, leaving the user's
 * other settings and comments intact. Saves an encrypted backup before writing.
 */
export async function clearTerminalProviderConfig(params: TerminalClearParams): Promise<boolean> {
  const file = terminalConfigPath(params)
  if (!file) return false
  const providerKey = managedProviderKey(params.providerId)

  const { written } = await params.backups.writeFile({
    agentId: params.agentId,
    file,
    reason: 'clear',
    nextText: (before) => {
      if (!before || before.trim() === '') return null
      switch (params.harnessId) {
        case 'claude-code': {
          const parsed = parseJsoncObject(file, before)
          if (!isObject(parsed.env)) return null
          const managedKeys = [
            'ANTHROPIC_BASE_URL',
            'ANTHROPIC_AUTH_TOKEN',
            'ANTHROPIC_MODEL',
            'ANTHROPIC_SMALL_FAST_MODEL',
            'CLAUDE_CODE_SUBAGENT_MODEL',
            'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
          ]
          if (!managedKeys.some((k) => k in (parsed.env as Record<string, unknown>))) return null
          const remaining = Object.keys(parsed.env).filter((k) => !managedKeys.includes(k))
          const changes: { path: string[]; value: unknown }[] =
            remaining.length === 0
              ? [{ path: ['env'], value: undefined }]
              : managedKeys.map((k) => ({ path: ['env', k], value: undefined }))
          return applyJsoncChanges(before, changes)
        }

        case 'codex': {
          const parsed: unknown = parseToml(before)
          if (!isObject(parsed)) return null
          const nextObj: Record<string, unknown> = { ...parsed }
          let changed = false
          if (isObject(nextObj.model_providers) && providerKey in nextObj.model_providers) {
            const providers = { ...(nextObj.model_providers as Record<string, unknown>) }
            delete providers[providerKey]
            if (Object.keys(providers).length === 0) delete nextObj.model_providers
            else nextObj.model_providers = providers
            changed = true
          }
          if (nextObj.model_provider === providerKey) {
            delete nextObj.model_provider
            delete nextObj.model
            delete nextObj.model_context_window
            changed = true
          }
          if (!changed) return null
          const next = patchToml(before, nextObj)
          return next.endsWith('\n') ? next : `${next}\n`
        }

        case 'opencode': {
          const parsed = parseJsoncObject(file, before)
          const providerMap = isObject(parsed.provider) ? parsed.provider : null
          if (!providerMap || !(providerKey in providerMap)) return null
          const changes: { path: string[]; value: unknown }[] = []
          const remaining = Object.keys(providerMap).filter((k) => k !== providerKey)
          if (remaining.length === 0) {
            changes.push({ path: ['provider'], value: undefined })
          } else {
            changes.push({ path: ['provider', providerKey], value: undefined })
          }
          if (typeof parsed.model === 'string' && parsed.model.startsWith(`${providerKey}/`)) {
            changes.push({ path: ['model'], value: undefined })
          }
          if (
            typeof parsed.small_model === 'string' &&
            parsed.small_model.startsWith(`${providerKey}/`)
          ) {
            changes.push({ path: ['small_model'], value: undefined })
          }
          return applyJsoncChanges(before, changes)
        }

        case 'pi': {
          const parsed = parseJsoncObject(file, before)
          const providers = isObject(parsed.providers) ? parsed.providers : null
          if (!providers || !(providerKey in providers)) return null
          const remaining = Object.keys(providers).filter((k) => k !== providerKey)
          const changes: { path: string[]; value: unknown }[] =
            remaining.length === 0
              ? [{ path: ['providers'], value: undefined }]
              : [{ path: ['providers', providerKey], value: undefined }]
          return applyJsoncChanges(before, changes)
        }

        default:
          return null
      }
    },
  })

  return written
}

/**
 * Updates only the gateway URL in a Kettu-managed terminal config when the gateway changes ports.
 * Saves an encrypted backup before writing.
 */
export async function updateTerminalGatewayUrl(
  params: TerminalConfigContext & {
    providerId: string
    protocol: ProviderProtocol
    newGatewayBaseUrl: string
    backups: SealedConfigBackups
  },
): Promise<boolean> {
  const file = terminalConfigPath(params)
  if (!file) return false
  const nextUrl = validateBaseUrl(gatewayProtocolBaseUrl(params.newGatewayBaseUrl, params.protocol))
  const providerKey = managedProviderKey(params.providerId)

  const { written } = await params.backups.writeFile({
    agentId: params.agentId,
    file,
    reason: 'update',
    nextText: (before) => {
      if (!before || before.trim() === '') return null
      switch (params.harnessId) {
        case 'claude-code': {
          const parsed = parseJsoncObject(file, before)
          if (!isObject(parsed.env) || typeof parsed.env.ANTHROPIC_BASE_URL !== 'string') {
            return null
          }
          if (!isLoopbackUrl(parsed.env.ANTHROPIC_BASE_URL)) return null
          if (parsed.env.ANTHROPIC_BASE_URL === nextUrl) return null
          return applyJsoncChanges(before, [
            { path: ['env', 'ANTHROPIC_BASE_URL'], value: nextUrl },
          ])
        }

        case 'codex': {
          const parsed: unknown = parseToml(before)
          if (!isObject(parsed) || !isObject(parsed.model_providers)) return null
          const entry = (parsed.model_providers as Record<string, unknown>)[providerKey]
          if (!isObject(entry) || entry.base_url === nextUrl) return null
          const nextObj: Record<string, unknown> = {
            ...parsed,
            model_providers: {
              ...(parsed.model_providers as Record<string, unknown>),
              [providerKey]: { ...entry, base_url: nextUrl },
            },
          }
          const next = patchToml(before, nextObj)
          return next.endsWith('\n') ? next : `${next}\n`
        }

        case 'opencode': {
          const parsed = parseJsoncObject(file, before)
          const providerMap = isObject(parsed.provider) ? parsed.provider : null
          const entry =
            providerMap && isObject(providerMap[providerKey]) ? providerMap[providerKey] : null
          if (!entry || !isObject(entry.options) || entry.options.baseURL === nextUrl) return null
          return applyJsoncChanges(before, [
            { path: ['provider', providerKey, 'options', 'baseURL'], value: nextUrl },
          ])
        }

        case 'pi': {
          const parsed = parseJsoncObject(file, before)
          const providers = isObject(parsed.providers) ? parsed.providers : null
          const entry =
            providers && isObject(providers[providerKey]) ? providers[providerKey] : null
          if (!entry || entry.baseUrl === nextUrl) return null
          return applyJsoncChanges(before, [
            { path: ['providers', providerKey, 'baseUrl'], value: nextUrl },
          ])
        }

        default:
          return null
      }
    },
  })

  return written
}

// --- External config file discovery & import ---

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const num = Number(value.trim())
    return Number.isSafeInteger(num) && num > 0 ? num : null
  }
  return null
}

function positiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  return null
}

function parsePiApiProtocol(api: string | null): ProviderProtocol | null {
  if (api === 'anthropic-messages') return 'anthropic'
  if (api === 'openai-responses') return 'responses'
  if (api === 'openai-completions') return 'chat'
  return null
}

function endpointForProtocolFromBase(baseUrl: string, protocol: ProviderProtocol): string {
  const clean = baseUrl.replace(/\/+$/, '')
  if (protocol === 'anthropic') {
    return clean.replace(/\/v1$/i, '')
  }
  return clean
}

function parsePiModelCost(raw: unknown): ModelPrice | null {
  if (!isObject(raw)) return null
  const input = positiveNumber(raw.input)
  const output = positiveNumber(raw.output)
  if (input === null || output === null) return null
  if (input === 0 && output === 0) return null
  const cacheRead = positiveNumber(raw.cacheRead)
  const cacheWrite = positiveNumber(raw.cacheWrite)
  return {
    currency: 'USD',
    input,
    output,
    ...(cacheRead !== null && cacheRead > 0 ? { cacheRead } : {}),
    ...(cacheWrite !== null && cacheWrite > 0 ? { cacheWrite } : {}),
  }
}

function isOfficialAnthropicUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    return parsed.hostname.toLowerCase() === 'api.anthropic.com'
  } catch {
    return false
  }
}

function enrichMatch(
  baseUrl: string,
  ctx: DiscoverContext,
): Pick<
  DiscoveredConfigProvider,
  'matchedPresetId' | 'matchedPresetName' | 'matchedProviderId' | 'matchedProviderName'
> {
  const existing = ctx.existingProviders.find((p) => matchesEndpointMap(baseUrl, p.endpoints))
  const preset = matchPresetByEndpoint(baseUrl, ctx.presets)
  return {
    ...(preset ? { matchedPresetId: preset.id, matchedPresetName: preset.name } : {}),
    ...(existing ? { matchedProviderId: existing.id, matchedProviderName: existing.name } : {}),
  }
}

/**
 * Scans the harness's configuration files for third-party providers or local gateways written
 * by hand or by another tool. Returns redacted views alongside host-only raw keys for import.
 */
export async function scanDiscoveredProvidersWithSecrets(
  ctx: DiscoverContext,
): Promise<DiscoveredSecret[]> {
  const p = pathMod(ctx.platform)
  const home = resolveHome(ctx.env, ctx.platform, ctx.home)
  const results: DiscoveredSecret[] = []

  switch (ctx.harnessId) {
    case 'claude-code': {
      const dir =
        ctx.configDir?.trim() ||
        getEnv(ctx.env, 'CLAUDE_CONFIG_DIR', ctx.platform)?.trim() ||
        p.join(home, '.claude')
      const resolvedDir = p.resolve(home, dir)
      for (const name of ['settings.json', 'settings.local.json'] as const) {
        const file = p.join(resolvedDir, name)
        let settings: Record<string, unknown>
        try {
          settings = await readSettings(file)
        } catch {
          continue
        }
        if (!isObject(settings.env)) continue
        const baseUrl = nonEmpty(settings.env.ANTHROPIC_BASE_URL)
        if (!baseUrl) continue
        if (isOfficialAnthropicUrl(baseUrl) || isKettuGatewayUrl(baseUrl, ctx.gatewayBaseUrl)) {
          continue
        }
        const authToken = nonEmpty(settings.env.ANTHROPIC_AUTH_TOKEN)
        const apiKey = nonEmpty(settings.env.ANTHROPIC_API_KEY)
        const rawKey = authToken ?? apiKey
        const keyField = authToken ? 'ANTHROPIC_AUTH_TOKEN' : apiKey ? 'ANTHROPIC_API_KEY' : null
        const local = isLoopbackUrl(baseUrl)
        const signature = detectLocalSignature(baseUrl, rawKey)
        const cleanBaseUrl = baseUrl.replace(/\/+$/, '')
        const envModel = nonEmpty(settings.env.ANTHROPIC_MODEL)
        const sonnetDefault = nonEmpty(settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL)
        const opusDefault = nonEmpty(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL)
        const haikuDefault = nonEmpty(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL)
        const settingsModel = nonEmpty(settings.model)
        let model: string | null = envModel
        let modelField: string | null = envModel ? 'ANTHROPIC_MODEL' : null
        if (!model && settingsModel) {
          const lower = settingsModel.toLowerCase()
          if (lower === 'sonnet' && sonnetDefault) {
            model = sonnetDefault
            modelField = 'ANTHROPIC_DEFAULT_SONNET_MODEL'
          } else if (lower === 'opus' && opusDefault) {
            model = opusDefault
            modelField = 'ANTHROPIC_DEFAULT_OPUS_MODEL'
          } else if (lower === 'haiku' && haikuDefault) {
            model = haikuDefault
            modelField = 'ANTHROPIC_DEFAULT_HAIKU_MODEL'
          } else if (
            lower !== 'sonnet' &&
            lower !== 'opus' &&
            lower !== 'haiku' &&
            lower !== 'default'
          ) {
            model = settingsModel
            modelField = 'model'
          }
        }
        if (!model) {
          if (sonnetDefault) {
            model = sonnetDefault
            modelField = 'ANTHROPIC_DEFAULT_SONNET_MODEL'
          } else if (opusDefault) {
            model = opusDefault
            modelField = 'ANTHROPIC_DEFAULT_OPUS_MODEL'
          } else if (haikuDefault) {
            model = haikuDefault
            modelField = 'ANTHROPIC_DEFAULT_HAIKU_MODEL'
          }
        }
        const fastModel = nonEmpty(settings.env.ANTHROPIC_SMALL_FAST_MODEL) ?? haikuDefault
        const subagentModel = nonEmpty(settings.env.CLAUDE_CODE_SUBAGENT_MODEL)
        const contextWindow = positiveInt(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS)
        const discoveredModels: DiscoveredConfigModel[] = []
        const seenModels = new Set<string>()
        for (const candidate of [
          model,
          opusDefault,
          sonnetDefault,
          haikuDefault,
          fastModel,
          subagentModel,
        ]) {
          if (!candidate || seenModels.has(candidate)) continue
          seenModels.add(candidate)
          discoveredModels.push({
            id: candidate,
            name: candidate,
            ...(candidate === model && contextWindow ? { contextWindow } : {}),
          })
        }
        results.push({
          discovered: {
            id: `claude:${name}`,
            agentId: ctx.agentId,
            harnessId: ctx.harnessId,
            sourceFile: file,
            sourceFileName: name,
            protocol: 'anthropic',
            baseUrl: cleanBaseUrl,
            endpoints: { anthropic: cleanBaseUrl },
            hostLabel: hostLabelOf(baseUrl),
            endpointField: 'ANTHROPIC_BASE_URL',
            keyField,
            keyFound: rawKey !== null,
            keyLast4: signature ? null : redactKeyLast4(rawKey),
            isLocalGateway: local,
            localSignature: signature,
            model,
            modelField,
            fastModel,
            subagentModel,
            contextWindow,
            ...(discoveredModels.length > 0 ? { discoveredModels } : {}),
            ...enrichMatch(baseUrl, ctx),
          },
          key: signature ? null : rawKey,
        })
      }
      break
    }

    case 'codex': {
      const file = terminalConfigPath(ctx)
      if (!file) break
      const text = await readTextOrEmpty(file)
      if (text.trim() === '') break
      let parsed: unknown
      try {
        parsed = parseToml(text)
      } catch {
        break
      }
      if (!isObject(parsed)) break
      const activeProvider = nonEmpty(parsed.model_provider)
      const defaultModel = nonEmpty(parsed.model)
      const contextWindow = positiveInt(parsed.model_context_window)
      const providers = isObject(parsed.model_providers) ? parsed.model_providers : {}
      for (const [key, entry] of Object.entries(providers)) {
        if (key.startsWith('kettu_') || !isObject(entry)) continue
        const baseUrl = nonEmpty(entry.base_url)
        if (!baseUrl) continue
        if (isOfficialOpenAIEndpoint(baseUrl) || isKettuGatewayUrl(baseUrl, ctx.gatewayBaseUrl)) {
          continue
        }
        const wireApi = nonEmpty(entry.wire_api)
        const protocol: ProviderProtocol = wireApi === 'chat' ? 'chat' : 'responses'
        const bearer = nonEmpty(entry.experimental_bearer_token)
        const envKey = nonEmpty(entry.env_key)
        const rawKey = bearer ?? (envKey ? nonEmpty(getEnv(ctx.env, envKey, ctx.platform)) : null)
        const keyField = bearer ? 'experimental_bearer_token' : envKey
        const local = isLoopbackUrl(baseUrl)
        const signature = detectLocalSignature(baseUrl, rawKey)
        const model = activeProvider === key ? defaultModel : null
        const cleanBaseUrl = baseUrl.replace(/\/+$/, '')
        const modelCtx = activeProvider === key ? contextWindow : null
        results.push({
          discovered: {
            id: `codex:${key}`,
            agentId: ctx.agentId,
            harnessId: ctx.harnessId,
            sourceFile: file,
            sourceFileName: 'config.toml',
            protocol,
            baseUrl: cleanBaseUrl,
            endpoints: { [protocol]: cleanBaseUrl },
            hostLabel: hostLabelOf(baseUrl),
            endpointField: `model_providers.${key}.base_url`,
            keyField,
            keyFound: rawKey !== null,
            keyLast4: signature ? null : redactKeyLast4(rawKey),
            isLocalGateway: local,
            localSignature: signature,
            model,
            modelField: model ? 'model' : null,
            contextWindow: modelCtx,
            ...(model
              ? {
                  discoveredModels: [
                    {
                      id: model,
                      name: model,
                      ...(modelCtx ? { contextWindow: modelCtx } : {}),
                    },
                  ],
                }
              : {}),
            configKey: key,
            ...enrichMatch(baseUrl, ctx),
          },
          key: signature ? null : rawKey,
        })
      }
      break
    }

    case 'opencode': {
      const files = openCodeUserConfigFiles(
        (name) => getEnv(ctx.env, name, ctx.platform),
        home,
        ctx.platform,
      ).filter((file) => !file.endsWith('auth.json'))
      for (const file of files) {
        const text = await readTextOrEmpty(file)
        if (text.trim() === '') continue
        let parsed: Record<string, unknown>
        try {
          parsed = parseJsoncObject(file, text)
        } catch {
          continue
        }
        const providers = isObject(parsed.provider) ? parsed.provider : null
        if (!providers) continue
        const fileName = p.basename(file)
        for (const [key, entry] of Object.entries(providers)) {
          if (key.startsWith('kettu_') || !isObject(entry)) continue
          const options = isObject(entry.options) ? entry.options : null
          const baseUrl = nonEmpty(options?.baseURL)
          if (!baseUrl || isKettuGatewayUrl(baseUrl, ctx.gatewayBaseUrl)) continue
          const npm = nonEmpty(entry.npm)
          const protocol: ProviderProtocol = npm?.includes('anthropic')
            ? 'anthropic'
            : npm === '@ai-sdk/openai'
              ? 'responses'
              : 'chat'
          const rawKey = nonEmpty(options?.apiKey)
          const local = isLoopbackUrl(baseUrl)
          const signature = detectLocalSignature(baseUrl, rawKey)
          const cleanBaseUrl = baseUrl.replace(/\/+$/, '')
          const discoveredModels: DiscoveredConfigModel[] = []
          if (isObject(entry.models)) {
            for (const [mid, mval] of Object.entries(entry.models)) {
              if (discoveredModels.length >= PROVIDER_MAX_MODELS) break
              const id = mid.trim()
              if (!id) continue
              const mObj = isObject(mval) ? mval : null
              const limit = mObj && isObject(mObj.limit) ? mObj.limit : null
              const ctxWin = positiveInt(limit?.context)
              const maxOut = positiveInt(limit?.output)
              const label = mObj ? nonEmpty(mObj.name) : null
              discoveredModels.push({
                id,
                ...(label && label !== id ? { name: label } : {}),
                ...(ctxWin ? { contextWindow: ctxWin } : {}),
                ...(maxOut ? { maxOutputTokens: maxOut } : {}),
              })
            }
          }
          const topModel = nonEmpty(parsed.model)
          const activeModel =
            topModel && topModel.startsWith(`${key}/`) ? topModel.slice(key.length + 1) : null
          const mainModel = activeModel || discoveredModels[0]?.id || null
          results.push({
            discovered: {
              id: `opencode:${fileName}:${key}`,
              agentId: ctx.agentId,
              harnessId: ctx.harnessId,
              sourceFile: file,
              sourceFileName: fileName,
              protocol,
              baseUrl: cleanBaseUrl,
              endpoints: { [protocol]: cleanBaseUrl },
              hostLabel: hostLabelOf(baseUrl),
              endpointField: `provider.${key}.options.baseURL`,
              keyField: rawKey ? `provider.${key}.options.apiKey` : null,
              keyFound: rawKey !== null,
              keyLast4: signature ? null : redactKeyLast4(rawKey),
              isLocalGateway: local,
              localSignature: signature,
              model: mainModel,
              modelField: activeModel ? 'model' : mainModel ? `provider.${key}.models` : null,
              ...(discoveredModels.length > 0 ? { discoveredModels } : {}),
              configKey: key,
              ...enrichMatch(baseUrl, ctx),
            },
            key: signature ? null : rawKey,
          })
        }
      }
      break
    }

    case 'pi': {
      const file = terminalConfigPath(ctx)
      if (!file) break
      const text = await readTextOrEmpty(file)
      if (text.trim() === '') break
      let parsed: Record<string, unknown>
      try {
        parsed = parseJsoncObject(file, text)
      } catch {
        break
      }
      const providers = isObject(parsed.providers) ? parsed.providers : null
      if (!providers) break
      // Read Pi's sibling settings.json to detect the active defaultProvider/defaultModel.
      let piDefaultProvider: string | null = null
      let piDefaultModel: string | null = null
      try {
        const settingsFile = p.join(p.dirname(file), 'settings.json')
        const settingsText = await readTextOrEmpty(settingsFile)
        if (settingsText.trim() !== '') {
          const settingsParsed = parseJsoncObject(settingsFile, settingsText)
          piDefaultProvider = nonEmpty(settingsParsed.defaultProvider)
          piDefaultModel = nonEmpty(settingsParsed.defaultModel)
        }
      } catch {
        // Optional sibling file; ignore parse/read errors.
      }
      for (const [key, entry] of Object.entries(providers)) {
        if (key.startsWith('kettu_') || !isObject(entry)) continue
        const baseUrl = nonEmpty(entry.baseUrl)
        if (!baseUrl || isKettuGatewayUrl(baseUrl, ctx.gatewayBaseUrl)) continue
        const api = nonEmpty(entry.api)
        const protocol: ProviderProtocol = parsePiApiProtocol(api) ?? 'chat'
        const cleanBaseUrl = baseUrl.replace(/\/+$/, '')
        const endpoints: ProviderEndpoints = {
          [protocol]: endpointForProtocolFromBase(cleanBaseUrl, protocol),
        }
        const rawKey = nonEmpty(entry.apiKey)
        const local = isLoopbackUrl(baseUrl)
        const signature = detectLocalSignature(baseUrl, rawKey)
        const modelList = Array.isArray(entry.models) ? entry.models : []
        const discoveredModels: DiscoveredConfigModel[] = []
        const seenModelIds = new Set<string>()
        for (const item of modelList) {
          if (discoveredModels.length >= PROVIDER_MAX_MODELS) break
          if (!isObject(item)) continue
          const id = nonEmpty(item.id)
          if (!id || seenModelIds.has(id)) continue
          seenModelIds.add(id)
          const modelApi = parsePiApiProtocol(nonEmpty(item.api))
          const effectiveProto = modelApi ?? protocol
          if (!endpoints[effectiveProto]) {
            endpoints[effectiveProto] = endpointForProtocolFromBase(cleanBaseUrl, effectiveProto)
          }
          const label = nonEmpty(item.name)
          const ctxWin = positiveInt(item.contextWindow)
          const maxOut = positiveInt(item.maxTokens) ?? positiveInt(item.maxOutputTokens)
          const reasoning = typeof item.reasoning === 'boolean' ? item.reasoning : undefined
          const price = parsePiModelCost(item.cost)
          discoveredModels.push({
            id,
            ...(label && label !== id ? { name: label } : {}),
            ...(ctxWin ? { contextWindow: ctxWin } : {}),
            ...(maxOut ? { maxOutputTokens: maxOut } : {}),
            ...(reasoning !== undefined ? { reasoning } : {}),
            ...(modelApi ? { protocols: [modelApi] } : {}),
            ...(price ? { price } : {}),
          })
        }
        const defaultForProvider = piDefaultProvider === key ? piDefaultModel : null
        const mainModel = defaultForProvider ?? discoveredModels[0]?.id ?? null
        const mainEntry = mainModel ? discoveredModels.find((m) => m.id === mainModel) : undefined
        results.push({
          discovered: {
            id: `pi:${key}`,
            agentId: ctx.agentId,
            harnessId: ctx.harnessId,
            sourceFile: file,
            sourceFileName: 'models.json',
            protocol,
            baseUrl: cleanBaseUrl,
            endpoints,
            hostLabel: hostLabelOf(baseUrl),
            endpointField: `providers.${key}.baseUrl`,
            keyField: rawKey ? `providers.${key}.apiKey` : null,
            keyFound: rawKey !== null,
            keyLast4: signature ? null : redactKeyLast4(rawKey),
            isLocalGateway: local,
            localSignature: signature,
            model: mainModel,
            modelField: defaultForProvider
              ? 'settings.json (defaultModel)'
              : mainModel
                ? `providers.${key}.models`
                : null,
            contextWindow: mainEntry?.contextWindow ?? null,
            ...(discoveredModels.length > 0 ? { discoveredModels } : {}),
            configKey: key,
            ...enrichMatch(baseUrl, ctx),
          },
          key: signature ? null : rawKey,
        })
      }
      break
    }

    default:
      break
  }

  return results
}

/** Public redacted discovery listing safe to transmit to clients. */
export async function discoverConfigProviders(
  ctx: DiscoverContext,
): Promise<DiscoveredConfigProvider[]> {
  const entries = await scanDiscoveredProvidersWithSecrets(ctx)
  return entries.map((entry) => entry.discovered)
}

/** Resolves the protocol to use for an agent and provider, throwing if incompatible. */
export function requireCompatibleProtocol(
  harnessId: HarnessId,
  provider: ModelProvider,
): ProviderProtocol {
  const check = checkHarnessProviderCompatibility(harnessId, provider.endpoints)
  if (!check.compatible) {
    throw new Error(`${provider.name} has no endpoint compatible with ${harnessId}`)
  }
  return check.protocol
}
