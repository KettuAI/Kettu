// 一次性迁移旧版按智能体独立填写的 API Key 配置（Claude Code settings.json env 与
// Codex config.toml / auth.json）至统一静态模型服务商库与智能体绑定。
// 仅迁移曾由 Kettu 旧版表单标记写入的智能体，绝不改写任何用户既有配置文件。

import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import type { AgentProviderBinding, AgentProvidersConfig } from '@shared/agent-providers'
import type { Platform } from '@shared/platform'
import {
  freeProviderName,
  type ProviderAuthKind,
  type ProviderEndpoints,
  type ProviderProtocol,
} from '@shared/providers'
import type { AgentId, HarnessId } from '@shared/thread'
import { resolveCodexHome } from '../codex/originator'
import { getEnv, type Env } from '../find-command'
import { isObject, readSettings } from '../settings-file'
import {
  hostLabelOf,
  matchPresetByEndpoint,
  matchExistingProvider,
  parseAnthropicCustomHeaders,
} from './backup'
import type { ProviderLibraryPort, ProviderPresetHint } from './port'

const OFFICIAL_ANTHROPIC_URL = 'https://api.anthropic.com'
const OFFICIAL_OPENAI_URL = 'https://api.openai.com/v1'
const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-4-5'
const DEFAULT_CODEX_MODEL = 'gpt-5'

export interface LegacyApiKeyAgent {
  agentId: AgentId
  harnessId: HarnessId
  /** 为 true 时表示该智能体曾通过旧版 API Key 表单写入凭据。 */
  hasLegacyApiKey: boolean
  configDir?: string | null
  env: Env
}

export interface MigratedAgentBinding {
  agentId: AgentId
  providerId: string
  binding: AgentProviderBinding
  defaultModel: string
}

export interface LegacyMigrationResult {
  migrated: MigratedAgentBinding[]
  skipped: AgentId[]
  errors: { agentId: AgentId; message: string }[]
}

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

function guessProviderName(
  baseUrl: string,
  fallback: string,
  presets: readonly ProviderPresetHint[],
): { name: string; presetId?: string } {
  const preset = matchPresetByEndpoint(baseUrl, presets)
  if (preset) return { name: preset.name, presetId: preset.id }
  if (baseUrl === OFFICIAL_ANTHROPIC_URL) return { name: 'Anthropic', presetId: 'anthropic' }
  if (baseUrl === OFFICIAL_OPENAI_URL) return { name: 'OpenAI', presetId: 'openai' }
  return { name: hostLabelOf(baseUrl) || fallback }
}

interface ParsedCodexConfig {
  baseUrl: string | null
  protocol: ProviderProtocol
  model: string | null
  contextWindow: number | null
  token: string | null
  authKind: ProviderAuthKind | null
  headers: Record<string, string>
}

async function readCodexConfigToml(
  codexHome: string,
  p: path.PlatformPath,
  env: Env,
  platform: Platform,
): Promise<ParsedCodexConfig> {
  const empty: ParsedCodexConfig = {
    baseUrl: null,
    protocol: 'responses',
    model: null,
    contextWindow: null,
    token: null,
    authKind: null,
    headers: {},
  }
  let text: string
  try {
    text = await readFile(p.join(codexHome, 'config.toml'), 'utf8')
  } catch {
    return empty
  }
  if (text.trim() === '') return empty
  let parsed: unknown
  try {
    parsed = parseToml(text)
  } catch {
    return empty
  }
  if (!isObject(parsed)) return empty
  const activeKey = nonEmpty(parsed.model_provider)
  const model = nonEmpty(parsed.model)
  const contextWindow = positiveInt(parsed.model_context_window)
  if (!activeKey || !isObject(parsed.model_providers)) {
    return { ...empty, model, contextWindow }
  }
  const entry = (parsed.model_providers as Record<string, unknown>)[activeKey]
  if (!isObject(entry)) {
    return { ...empty, model, contextWindow }
  }
  const baseUrl = nonEmpty(entry.base_url)?.replace(/\/+$/, '') ?? null
  const wireApi = nonEmpty(entry.wire_api)
  const protocol: ProviderProtocol = wireApi === 'chat' ? 'chat' : 'responses'
  const bearer = nonEmpty(entry.experimental_bearer_token)
  const envKey = nonEmpty(entry.env_key)
  const envToken = envKey ? nonEmpty(getEnv(env, envKey, platform)) : null
  const rawHeaders: Record<string, string> = {}
  if (isObject(entry.http_headers)) {
    for (const [hk, hv] of Object.entries(entry.http_headers)) {
      const k = hk.trim()
      const v = nonEmpty(hv)
      if (k && v) rawHeaders[k] = v
    }
  }
  let xApiKey: string | null = null
  const headers: Record<string, string> = {}
  for (const [hk, hv] of Object.entries(rawHeaders)) {
    if (hk.toLowerCase() === 'x-api-key' && !bearer && !envToken) {
      xApiKey = hv
    } else {
      headers[hk] = hv
    }
  }
  const token = bearer ?? envToken ?? xApiKey
  const authKind: ProviderAuthKind | null =
    bearer || envToken ? 'bearer' : xApiKey ? 'x-api-key' : null
  return { baseUrl, protocol, model, contextWindow, token, authKind, headers }
}

/**
 * 将曾使用旧版 API Key 表单的 Claude Code / Codex 智能体平滑迁移至统一模型服务商库：
 * - Claude Code：准确保留 `ANTHROPIC_AUTH_TOKEN` (bearer) vs `ANTHROPIC_API_KEY` (x-api-key) 与自定义请求头；
 * - Codex：优先读取 `config.toml` 的激活 `model_provider`（含自定义 `base_url`、`model`、`http_headers`），
 *   仅在未配置自定义 provider 时才回退 `https://api.openai.com/v1`；
 * - 全程只读原配置文件，绝不删除或改写用户原有文件。
 */
export async function migrateLegacyAgentApiKeys(params: {
  agents: readonly LegacyApiKeyAgent[]
  existingConfigs: Readonly<Partial<Record<AgentId, AgentProvidersConfig>>>
  port: ProviderLibraryPort
  platform: Platform
  home?: string
}): Promise<LegacyMigrationResult> {
  const { agents, existingConfigs, port, platform, home } = params
  const p = pathMod(platform)
  const migrated: MigratedAgentBinding[] = []
  const skipped: AgentId[] = []
  const errors: { agentId: AgentId; message: string }[] = []

  const candidates = agents.filter(
    (a) => a.hasLegacyApiKey && (a.harnessId === 'claude-code' || a.harnessId === 'codex'),
  )
  if (candidates.length === 0) return { migrated, skipped, errors }

  const [presets, existingProviders] = await Promise.all([
    port.listPresets().catch(() => [] as ProviderPresetHint[]),
    port.listProviders().catch(() => []),
  ])
  const knownProviders = [...existingProviders]
  const readKey = (providerId: string) => port.readProviderKey(providerId)

  for (const agent of candidates) {
    try {
      const resolvedHome = resolveHome(agent.env, platform, home)

      if (agent.harnessId === 'claude-code') {
        const dir =
          agent.configDir?.trim() ||
          getEnv(agent.env, 'CLAUDE_CONFIG_DIR', platform)?.trim() ||
          p.join(resolvedHome, '.claude')
        const settingsPath = p.join(p.resolve(resolvedHome, dir), 'settings.json')
        const settings = await readSettings(settingsPath)
        const env = isObject(settings.env) ? settings.env : null
        if (!env) {
          skipped.push(agent.agentId)
          continue
        }
        const rawBaseUrl = nonEmpty(env.ANTHROPIC_BASE_URL)
        const rawAuthToken = nonEmpty(env.ANTHROPIC_AUTH_TOKEN)
        const rawApiKey = nonEmpty(env.ANTHROPIC_API_KEY)
        const rawKey = rawAuthToken ?? rawApiKey
        if (!rawKey) {
          skipped.push(agent.agentId)
          continue
        }
        const authKind: ProviderAuthKind = rawAuthToken ? 'bearer' : 'x-api-key'
        const headers = parseAnthropicCustomHeaders(env.ANTHROPIC_CUSTOM_HEADERS)
        const baseUrl = (rawBaseUrl ?? OFFICIAL_ANTHROPIC_URL).replace(/\/+$/, '')
        const model = nonEmpty(env.ANTHROPIC_MODEL) ?? DEFAULT_CLAUDE_MODEL
        const fastModel =
          nonEmpty(env.ANTHROPIC_SMALL_FAST_MODEL) ?? nonEmpty(env.ANTHROPIC_DEFAULT_HAIKU_MODEL)
        const subagentModel = nonEmpty(env.CLAUDE_CODE_SUBAGENT_MODEL)
        const contextWindow =
          positiveInt(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) ??
          positiveInt(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW)

        const endpoints: ProviderEndpoints = { anthropic: baseUrl }
        const existing = await matchExistingProvider(baseUrl, rawKey, knownProviders, readKey)
        const guessed = guessProviderName(baseUrl, 'Anthropic API', presets)
        const provider =
          existing ??
          (await port.importProvider({
            name: freeProviderName(guessed.name, knownProviders),
            ...(guessed.presetId ? { presetId: guessed.presetId } : {}),
            endpoints,
            key: rawKey,
            authKind,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            models: [
              {
                id: model,
                name: model,
                ...(contextWindow ? { contextWindow } : {}),
              },
              ...(fastModel && fastModel !== model ? [{ id: fastModel, name: fastModel }] : []),
            ],
          }))
        if (!existing) knownProviders.push(provider)

        const currentBindings = existingConfigs[agent.agentId]?.bindings ?? []
        if (!currentBindings.some((b) => b.providerId === provider.id)) {
          const binding: AgentProviderBinding = {
            providerId: provider.id,
            mainModel: model,
            ...(fastModel && fastModel !== model ? { fastModel } : {}),
            ...(subagentModel && subagentModel !== model ? { subagentModel } : {}),
            ...(contextWindow ? { contextWindow } : {}),
          }
          migrated.push({
            agentId: agent.agentId,
            providerId: provider.id,
            binding,
            defaultModel: model,
          })
        }

        continue
      }

      if (agent.harnessId === 'codex') {
        const codexHome = agent.configDir?.trim()
          ? p.resolve(resolvedHome, agent.configDir.trim())
          : resolveCodexHome(agent.env, platform, resolvedHome)
        const tomlInfo = await readCodexConfigToml(codexHome, p, agent.env, platform)

        let authJsonKey: string | null = null
        try {
          const authText = await readFile(p.join(codexHome, 'auth.json'), 'utf8')
          const parsed: unknown = JSON.parse(authText)
          authJsonKey = isObject(parsed) ? nonEmpty(parsed.OPENAI_API_KEY) : null
        } catch {
          // `auth.json` 缺失时仍允许由 `config.toml` 提供自定义服务商凭据。
        }

        const rawKey = tomlInfo.token ?? authJsonKey
        if (!rawKey) {
          skipped.push(agent.agentId)
          continue
        }
        const baseUrl = tomlInfo.baseUrl ?? OFFICIAL_OPENAI_URL
        const protocol: ProviderProtocol = tomlInfo.baseUrl ? tomlInfo.protocol : 'responses'
        const model = tomlInfo.model ?? DEFAULT_CODEX_MODEL
        const authKind: ProviderAuthKind = tomlInfo.authKind ?? 'bearer'
        const endpoints: ProviderEndpoints = { [protocol]: baseUrl }
        const existing = await matchExistingProvider(baseUrl, rawKey, knownProviders, readKey)
        const guessed = guessProviderName(baseUrl, 'OpenAI', presets)
        const provider =
          existing ??
          (await port.importProvider({
            name: freeProviderName(guessed.name, knownProviders),
            ...(guessed.presetId ? { presetId: guessed.presetId } : {}),
            endpoints,
            key: rawKey,
            authKind,
            ...(Object.keys(tomlInfo.headers).length > 0 ? { headers: tomlInfo.headers } : {}),
            models: [
              {
                id: model,
                name: model,
                ...(tomlInfo.contextWindow ? { contextWindow: tomlInfo.contextWindow } : {}),
              },
            ],
          }))
        if (!existing) knownProviders.push(provider)

        const currentBindings = existingConfigs[agent.agentId]?.bindings ?? []
        if (!currentBindings.some((b) => b.providerId === provider.id)) {
          const binding: AgentProviderBinding = {
            providerId: provider.id,
            mainModel: model,
            ...(tomlInfo.contextWindow ? { contextWindow: tomlInfo.contextWindow } : {}),
          }
          migrated.push({
            agentId: agent.agentId,
            providerId: provider.id,
            binding,
            defaultModel: model,
          })
        }
      }
    } catch (error) {
      errors.push({
        agentId: agent.agentId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return { migrated, skipped, errors }
}
