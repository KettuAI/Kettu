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

function findHeaderEntryInsensitive(
  headers: Record<string, string>,
  target: string,
): { name: string; value: string } | null {
  const lower = target.toLowerCase()
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return { name: key, value: val }
  }
  return null
}

function withoutHeaderInsensitive(
  headers: Record<string, string>,
  target: string,
): Record<string, string> {
  const lower = target.toLowerCase()
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) out[key] = val
  }
  return out
}

interface ResolvedDroidAuth {
  authKind: ProviderAuthKind
  apiKey: string | null
  keyField: string | null
  headers: Record<string, string>
  keyDiscriminator: string
}

function resolveDroidEntryAuth(
  entry: DroidDiscoveredModelEntry,
  protocol: ProviderProtocol,
  fieldPrefix: string,
): ResolvedDroidAuth {
  const cleanHeaders = sanitizeCustomHeaders(entry.headers)
  const authHeader = findHeaderEntryInsensitive(cleanHeaders, 'authorization')
  const xApiKeyHeader = findHeaderEntryInsensitive(cleanHeaders, 'x-api-key')

  if (entry.apiKey !== null) {
    const authKind: ProviderAuthKind =
      entry.authMode === 'bearer' || authHeader !== null
        ? 'bearer'
        : entry.authMode === 'x-api-key' || xApiKeyHeader !== null
          ? 'x-api-key'
          : protocol === 'anthropic'
            ? 'x-api-key'
            : 'bearer'
    const keyField = entry.apiKeyEnvVar
      ? `${entry.apiKeyEnvVar} (${fieldPrefix}.apiKey)`
      : `${fieldPrefix}.apiKey`
    return {
      authKind,
      apiKey: entry.apiKey,
      keyField,
      headers: cleanHeaders,
      keyDiscriminator: entry.apiKey,
    }
  }

  // Extract header-only Bearer or x-api-key credentials into the provider's stored key so the
  // imported provider passes launch-time credential checks; keep custom non-Bearer auth headers
  // verbatim with `authKind: 'none'` so Kettu does not demand a missing separate API key.
  if (authHeader) {
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader.value.trim())
    if (bearerMatch) {
      const token = bearerMatch[1]!
      return {
        authKind: 'bearer',
        apiKey: token,
        keyField: `${fieldPrefix}.extraHeaders.${authHeader.name}`,
        headers: withoutHeaderInsensitive(cleanHeaders, 'authorization'),
        keyDiscriminator: token,
      }
    }
    return {
      authKind: 'none',
      apiKey: null,
      keyField: null,
      headers: cleanHeaders,
      keyDiscriminator: `hdr:${authHeader.value}`,
    }
  }

  if (xApiKeyHeader) {
    const token = xApiKeyHeader.value.trim()
    if (token !== '') {
      return {
        authKind: 'x-api-key',
        apiKey: token,
        keyField: `${fieldPrefix}.extraHeaders.${xApiKeyHeader.name}`,
        headers: withoutHeaderInsensitive(cleanHeaders, 'x-api-key'),
        keyDiscriminator: token,
      }
    }
  }

  return {
    authKind: 'none',
    apiKey: null,
    keyField: entry.apiKeyEnvVar ? `${entry.apiKeyEnvVar} (${fieldPrefix}.apiKey)` : null,
    headers: cleanHeaders,
    keyDiscriminator: entry.apiKeyEnvVar ? `$${entry.apiKeyEnvVar}` : '',
  }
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
    const fieldPrefix = `customModels[${i}]`
    const auth = resolveDroidEntryAuth(entry, protocol, fieldPrefix)
    const headerSignature = JSON.stringify(
      Object.entries(auth.headers).sort(([a], [b]) => a.localeCompare(b)),
    )
    const endpointKey = `${parsedUrl.origin.toLowerCase()}${parsedUrl.pathname.replace(/\/+$/, '')}${parsedUrl.search}`
    const groupKey = `${protocol}|${endpointKey}|${auth.authKind}|${auth.keyDiscriminator}|${headerSignature}`

    const existing = groups.get(groupKey)
    if (existing) {
      existing.entries.push(entry)
      continue
    }

    groups.set(groupKey, {
      groupKey,
      configKey: entry.id,
      protocol,
      baseUrl,
      authKind: auth.authKind,
      apiKey: auth.apiKey,
      keyField: auth.keyField,
      endpointField: `${fieldPrefix}.baseUrl`,
      modelField: `${fieldPrefix}.model`,
      headers: auth.headers,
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
