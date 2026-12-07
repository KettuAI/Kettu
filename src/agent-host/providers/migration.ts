// One-time migration from legacy per-agent API key forms (Claude Code settings.json env keys
// and Codex auth.json OPENAI_API_KEY) into the unified model provider library and agent bindings.

import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgentProviderBinding, AgentProvidersConfig } from '@shared/agent-providers'
import type { Platform } from '@shared/platform'
import type { ProviderEndpoints } from '@shared/providers'
import type { AgentId, HarnessId } from '@shared/thread'
import { resolveCodexHome } from '../codex/originator'
import { getEnv, type Env } from '../find-command'
import { isObject, readSettings } from '../settings-file'
import { CLAUDE_PROVIDER_ENV_KEYS, removeDiscoveredConfigEntry } from './adapters'
import { hostLabelOf, isKettuGatewayUrl, matchPresetByEndpoint, matchesEndpointMap } from './backup'
import type { ProviderLibraryPort, ProviderPresetHint } from './port'

const OFFICIAL_ANTHROPIC_URL = 'https://api.anthropic.com'
const OFFICIAL_OPENAI_URL = 'https://api.openai.com/v1'
const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-4-5'
const DEFAULT_CODEX_MODEL = 'gpt-5'

export interface LegacyApiKeyAgent {
  agentId: AgentId
  harnessId: HarnessId
  /** True when the legacy per-agent API key form wrote credentials for this agent. */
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

/**
 * Migrates agents that previously used the legacy per-agent API key forms into the provider
 * library and returns the resulting bindings to persist. Never mutates user configs that were
 * not written by Kettu's legacy form (those stay discoverable for explicit one-click import).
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
  const gatewayUrl = port.gatewayStatus().url
  const knownProviders = [...existingProviders]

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
        const baseUrl = (rawBaseUrl ?? OFFICIAL_ANTHROPIC_URL).replace(/\/+$/, '')
        if (isKettuGatewayUrl(baseUrl, gatewayUrl)) {
          skipped.push(agent.agentId)
          continue
        }
        const model = nonEmpty(env.ANTHROPIC_MODEL) ?? DEFAULT_CLAUDE_MODEL
        const fastModel =
          nonEmpty(env.ANTHROPIC_SMALL_FAST_MODEL) ?? nonEmpty(env.ANTHROPIC_DEFAULT_HAIKU_MODEL)
        const subagentModel = nonEmpty(env.CLAUDE_CODE_SUBAGENT_MODEL)

        const endpoints: ProviderEndpoints = { anthropic: baseUrl }
        const existing = knownProviders.find((item) => matchesEndpointMap(baseUrl, item.endpoints))
        const guessed = guessProviderName(baseUrl, 'Anthropic API', presets)
        const provider =
          existing ??
          (await port.importProvider({
            name: guessed.name,
            ...(guessed.presetId ? { presetId: guessed.presetId } : {}),
            endpoints,
            key: rawKey,
            models: [
              { id: model, name: model },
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
          }
          migrated.push({
            agentId: agent.agentId,
            providerId: provider.id,
            binding,
            defaultModel: model,
          })
        }

        // Remove the legacy keys Kettu wrote (with a one-time backup) so they do not reappear
        // as an unimported external config on the agent page.
        if (CLAUDE_PROVIDER_ENV_KEYS.some((k) => k in env)) {
          await removeDiscoveredConfigEntry({
            id: 'claude:settings.json',
            agentId: agent.agentId,
            harnessId: 'claude-code',
            sourceFile: settingsPath,
            sourceFileName: 'settings.json',
            protocol: 'anthropic',
            baseUrl,
            hostLabel: hostLabelOf(baseUrl),
            endpointField: 'ANTHROPIC_BASE_URL',
            keyFound: true,
            isLocalGateway: false,
          })
        }
        continue
      }

      if (agent.harnessId === 'codex') {
        const codexHome = agent.configDir?.trim()
          ? p.resolve(resolvedHome, agent.configDir.trim())
          : resolveCodexHome(agent.env, platform, resolvedHome)
        const authFile = p.join(codexHome, 'auth.json')
        let authText = ''
        try {
          authText = await readFile(authFile, 'utf8')
        } catch {
          skipped.push(agent.agentId)
          continue
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(authText)
        } catch {
          skipped.push(agent.agentId)
          continue
        }
        const rawKey = isObject(parsed) ? nonEmpty(parsed.OPENAI_API_KEY) : null
        if (!rawKey) {
          skipped.push(agent.agentId)
          continue
        }
        const endpoints: ProviderEndpoints = { responses: OFFICIAL_OPENAI_URL }
        const existing = knownProviders.find((item) =>
          matchesEndpointMap(OFFICIAL_OPENAI_URL, item.endpoints),
        )
        const guessed = guessProviderName(OFFICIAL_OPENAI_URL, 'OpenAI', presets)
        const provider =
          existing ??
          (await port.importProvider({
            name: guessed.name,
            ...(guessed.presetId ? { presetId: guessed.presetId } : {}),
            endpoints,
            key: rawKey,
            models: [{ id: DEFAULT_CODEX_MODEL, name: DEFAULT_CODEX_MODEL }],
          }))
        if (!existing) knownProviders.push(provider)

        const currentBindings = existingConfigs[agent.agentId]?.bindings ?? []
        if (!currentBindings.some((b) => b.providerId === provider.id)) {
          const binding: AgentProviderBinding = {
            providerId: provider.id,
            mainModel: DEFAULT_CODEX_MODEL,
          }
          migrated.push({
            agentId: agent.agentId,
            providerId: provider.id,
            binding,
            defaultModel: DEFAULT_CODEX_MODEL,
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
