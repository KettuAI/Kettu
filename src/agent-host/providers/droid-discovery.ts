// Read-only discovery of user-configured custom providers and local reverse proxies from Factory
// Droid's `.factory/settings.json` (`customModels`).

import path from 'node:path'
import {
  isLoopbackUrl,
  type DiscoveredConfigProvider,
  type ProviderAuthKind,
  type ProviderProtocol,
} from '@shared/providers'
import {
  isOfficialFactoryEndpoint,
  readDroidSettingsWithSecrets,
  type DroidCustomProvider,
  type DroidDiscoveredModelEntry,
} from '../acp/droid-config'
import type { DiscoverContext, DiscoveredSecret } from './adapters'
import {
  hostLabelOf,
  matchExistingProvider,
  matchPresetByEndpoint,
  redactKeyLast4,
  sanitizeCustomHeaders,
} from './backup'
import type { ImportProviderPayload } from './port'

function protocolOfDroidProvider(provider: DroidCustomProvider): ProviderProtocol {
  if (provider === 'anthropic') return 'anthropic'
  if (provider === 'openai') return 'responses'
  return 'chat'
}

function findHeaderInsensitive(headers: Record<string, string>, target: string): string | null {
  const lower = target.toLowerCase()
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return val
  }
  return null
}

function inferDroidAuthKind(
  entry: DroidDiscoveredModelEntry,
  protocol: ProviderProtocol,
): ProviderAuthKind {
  const hasKey = entry.apiKey !== null || entry.apiKeyEnvVar !== null
  if (!hasKey) {
    if (findHeaderInsensitive(entry.headers, 'authorization')) return 'bearer'
    if (findHeaderInsensitive(entry.headers, 'x-api-key')) return 'x-api-key'
    return 'none'
  }
  if (entry.authMode === 'bearer' || findHeaderInsensitive(entry.headers, 'authorization')) {
    return 'bearer'
  }
  if (entry.authMode === 'x-api-key' || findHeaderInsensitive(entry.headers, 'x-api-key')) {
    return 'x-api-key'
  }
  return protocol === 'anthropic' ? 'x-api-key' : 'bearer'
}

interface GroupedDroidProvider {
  groupKey: string
  configKey: string
  protocol: ProviderProtocol
  baseUrl: string
  authKind: ProviderAuthKind
  apiKey: string | null
  keyField: string | null
  endpointField: string
  modelField: string
  headers: Record<string, string>
  entries: DroidDiscoveredModelEntry[]
}

/**
 * Read-only scan of Factory Droid's `.factory/settings.json` `customModels`, grouping entries that
 * share the same upstream endpoint, protocol, auth mode, headers, and credential into a single
 * importable provider carrying all its configured models.
 */
export async function scanDroidDiscoveredProviders(
  ctx: DiscoverContext,
  home: string,
): Promise<DiscoveredSecret[]> {
  const read = await readDroidSettingsWithSecrets({
    env: ctx.env,
    home,
    platform: ctx.platform,
    chosen: ctx.configDir ?? null,
  })
  if (!read.path || read.entries.length === 0) return []

  const sourceFile = read.path
  const pathApi = ctx.platform === 'win32' ? path.win32 : path.posix
  const sourceFileName = pathApi.basename(sourceFile)
  const groups = new Map<string, GroupedDroidProvider>()

  for (let i = 0; i < read.entries.length; i++) {
    const entry = read.entries[i]!
    const rawUrl = entry.baseUrl?.trim() ?? ''
    if (!rawUrl || isOfficialFactoryEndpoint(rawUrl)) continue
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl)
    } catch {
      continue
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') continue

    const baseUrl = rawUrl.replace(/\/+$/, '')
    const protocol = protocolOfDroidProvider(entry.provider)
    const authKind = inferDroidAuthKind(entry, protocol)
    const cleanHeaders = sanitizeCustomHeaders(entry.headers)
    const headerSignature = JSON.stringify(
      Object.entries(cleanHeaders).sort(([a], [b]) => a.localeCompare(b)),
    )
    const keyDiscriminator = entry.apiKey ?? (entry.apiKeyEnvVar ? `$${entry.apiKeyEnvVar}` : '')
    const groupKey = `${protocol}|${baseUrl.toLowerCase()}|${authKind}|${keyDiscriminator}|${headerSignature}`

    const existing = groups.get(groupKey)
    if (existing) {
      existing.entries.push(entry)
      continue
    }

    const fieldPrefix = `customModels[${i}]`
    const keyField = entry.apiKeyEnvVar
      ? `${entry.apiKeyEnvVar} (${fieldPrefix}.apiKey)`
      : entry.apiKey
        ? `${fieldPrefix}.apiKey`
        : null
    groups.set(groupKey, {
      groupKey,
      configKey: entry.id,
      protocol,
      baseUrl,
      authKind,
      apiKey: entry.apiKey,
      keyField,
      endpointField: `${fieldPrefix}.baseUrl`,
      modelField: `${fieldPrefix}.model`,
      headers: cleanHeaders,
      entries: [entry],
    })
  }

  const defaultModel = read.settings.defaultModel
  const results: DiscoveredSecret[] = []

  for (const group of groups.values()) {
    const orderedEntries = [...group.entries].sort((a, b) => {
      const aDefault = defaultModel !== null && (a.id === defaultModel || a.model === defaultModel)
      const bDefault = defaultModel !== null && (b.id === defaultModel || b.model === defaultModel)
      if (aDefault !== bDefault) return aDefault ? -1 : 1
      return a.index - b.index
    })

    const seenModels = new Set<string>()
    const models: NonNullable<ImportProviderPayload['models']>[number][] = []
    for (const item of orderedEntries) {
      if (seenModels.has(item.model)) continue
      seenModels.add(item.model)
      const hasReasoning =
        item.reasoningEffort !== null &&
        item.reasoningEffort !== 'none' &&
        item.reasoningEffort !== 'off'
      models.push({
        id: item.model,
        name: item.displayName || item.model,
        ...(item.maxContextLimit ? { contextWindow: item.maxContextLimit } : {}),
        ...(hasReasoning ? { reasoning: true } : {}),
      })
    }

    const primary = orderedEntries[0]!
    const matchedExisting = await matchExistingProvider(
      group.baseUrl,
      group.apiKey,
      ctx.existingProviders,
      ctx.readProviderKey ?? (async () => null),
      ctx.boundProviderIds,
    )
    const preset = matchPresetByEndpoint(group.baseUrl, ctx.presets)

    const discovered: DiscoveredConfigProvider = {
      id: `droid:${group.configKey}`,
      agentId: ctx.agentId,
      harnessId: ctx.harnessId,
      sourceFile,
      sourceFileName,
      protocol: group.protocol,
      baseUrl: group.baseUrl,
      hostLabel: hostLabelOf(group.baseUrl),
      endpointField: group.endpointField,
      keyField: group.keyField,
      authKind: group.authKind,
      keyFound: group.apiKey !== null,
      keyLast4: redactKeyLast4(group.apiKey),
      ...(Object.keys(group.headers).length > 0 ? { headers: group.headers } : {}),
      isLocal: isLoopbackUrl(group.baseUrl),
      model: primary.model,
      modelField: group.modelField,
      ...(primary.maxContextLimit ? { contextWindow: primary.maxContextLimit } : {}),
      configKey: group.configKey,
      ...(preset ? { matchedPresetId: preset.id, matchedPresetName: preset.name } : {}),
      ...(matchedExisting
        ? { matchedProviderId: matchedExisting.id, matchedProviderName: matchedExisting.name }
        : {}),
    }

    results.push({
      discovered,
      key: group.apiKey,
      ...(models.length > 0 ? { models } : {}),
    })
  }

  return results
}
