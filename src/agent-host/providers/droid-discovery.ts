// Read-only discovery of user-configured custom providers and local reverse proxies from Factory
// Droid's `.factory/settings.json` (`customModels`).

import path from 'node:path'
import {
  isLoopbackUrl,
  PROVIDER_MAX_MODELS,
  PROVIDER_MAX_URL_CHARS,
  type DiscoveredConfigProvider,
  type ProviderAuthKind,
  type ProviderProtocol,
} from '@shared/providers'
import {
  isOfficialFactoryEndpoint,
  readDroidSettingsWithSecrets,
  registerDroidUrlSecret,
  type DroidCustomProvider,
  type DroidDiscoveredModelEntry,
} from '../acp/droid-config'
import type { DiscoverContext, DiscoveredSecret } from './adapters'
import {
  canReuseProviderForMerge,
  hostLabelOf,
  isValidModelId,
  matchExistingProvider,
  matchPresetByEndpoint,
  redactKeyLast4,
  sanitizeCustomHeaders,
  validateSecretToken,
} from './backup'
import { withoutSensitiveHeaders } from './library'
import { sanitizeImportedModelName } from './model-additions'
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

interface ResolvedDroidAuth {
  authKind: ProviderAuthKind
  apiKey: string | null
  keyField: string | null
  headers: Record<string, string>
  keyDiscriminator: string
}

function defaultDroidAuthKind(
  entry: DroidDiscoveredModelEntry,
  protocol: ProviderProtocol,
): 'bearer' | 'x-api-key' {
  if (entry.authMode === 'bearer') return 'bearer'
  if (entry.authMode === 'x-api-key') return 'x-api-key'
  return protocol === 'anthropic' ? 'x-api-key' : 'bearer'
}

function validTokenOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    return validateSecretToken(raw)
  } catch {
    return null
  }
}

function resolveDroidEntryAuth(
  entry: DroidDiscoveredModelEntry,
  protocol: ProviderProtocol,
  fieldPrefix: string,
): ResolvedDroidAuth | null {
  const cleanHeaders = sanitizeCustomHeaders(entry.headers)
  const authHeader = findHeaderEntryInsensitive(cleanHeaders, 'authorization')
  const xApiKeyHeader = findHeaderEntryInsensitive(cleanHeaders, 'x-api-key')
  // Never expose raw sensitive auth headers to the renderer or save them unencrypted on import.
  const safeHeaders = withoutSensitiveHeaders(cleanHeaders)
  const droppedCount = Object.keys(cleanHeaders).length - Object.keys(safeHeaders).length
  const unresolvedCount = entry.unresolvedAuthHeaders.length

  if (entry.apiKey !== null) {
    const validApiKey = validTokenOrNull(entry.apiKey)
    if (!validApiKey) return null
    if (unresolvedCount > 0 || (authHeader !== null && xApiKeyHeader !== null)) return null
    if (authHeader !== null) {
      const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader.value.trim())
      if (!bearerMatch || bearerMatch[1] !== validApiKey || entry.authMode === 'x-api-key') {
        return null
      }
    }
    if (xApiKeyHeader !== null) {
      const token = validTokenOrNull(xApiKeyHeader.value)
      if (!token || token !== validApiKey || entry.authMode === 'bearer') {
        return null
      }
    }
    if (droppedCount > (authHeader ? 1 : 0) + (xApiKeyHeader ? 1 : 0)) return null
    const authKind: ProviderAuthKind =
      entry.authMode === 'bearer'
        ? 'bearer'
        : entry.authMode === 'x-api-key'
          ? 'x-api-key'
          : authHeader !== null
            ? 'bearer'
            : xApiKeyHeader !== null
              ? 'x-api-key'
              : defaultDroidAuthKind(entry, protocol)
    const keyField = entry.apiKeyEnvVar
      ? `${entry.apiKeyEnvVar} (${fieldPrefix}.apiKey)`
      : `${fieldPrefix}.apiKey`
    return {
      authKind,
      apiKey: validApiKey,
      keyField,
      headers: safeHeaders,
      keyDiscriminator: validApiKey,
    }
  }

  if (entry.apiKeyEnvVar !== null) {
    if (droppedCount > 0 || unresolvedCount > 0) return null
    return {
      authKind: defaultDroidAuthKind(entry, protocol),
      apiKey: null,
      keyField: `${entry.apiKeyEnvVar} (${fieldPrefix}.apiKey)`,
      headers: safeHeaders,
      keyDiscriminator: `$${entry.apiKeyEnvVar}`,
    }
  }

  if (authHeader) {
    const trimmed = authHeader.value.trim()
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(trimmed)
    const token = validTokenOrNull(bearerMatch?.[1])
    // Skip non-Bearer Authorization headers or entries with secondary sensitive/unresolved headers
    // (e.g. `x-api-key` or `Cookie`) that would be dropped without a host-only storage path.
    if (!token || droppedCount + unresolvedCount > 1) return null
    return {
      authKind: 'bearer',
      apiKey: token,
      keyField: `${fieldPrefix}.extraHeaders.${authHeader.name}`,
      headers: safeHeaders,
      keyDiscriminator: token,
    }
  }

  if (xApiKeyHeader) {
    const token = validTokenOrNull(xApiKeyHeader.value)
    if (!token || droppedCount + unresolvedCount > 1) return null
    return {
      authKind: 'x-api-key',
      apiKey: token,
      keyField: `${fieldPrefix}.extraHeaders.${xApiKeyHeader.name}`,
      headers: safeHeaders,
      keyDiscriminator: token,
    }
  }

  if (unresolvedCount > 0) {
    if (droppedCount > 0 || unresolvedCount > 1) return null
    const { authKind, envVar, headerName } = entry.unresolvedAuthHeaders[0]!
    return {
      authKind,
      apiKey: null,
      keyField: `${envVar} (${fieldPrefix}.extraHeaders.${headerName})`,
      headers: safeHeaders,
      keyDiscriminator: `$${envVar}`,
    }
  }

  // Do not silently downgrade an entry that relied on stripped sensitive headers (e.g. Cookie /
  // X-Auth-Token) to `authKind: 'none'`.
  if (droppedCount > 0) return null

  return {
    authKind: 'none',
    apiKey: null,
    keyField: null,
    headers: safeHeaders,
    keyDiscriminator: '',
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

  for (const entry of read.entries) {
    if (!isValidModelId(entry.model)) continue
    const rawUrl = entry.baseUrl?.trim() ?? ''
    if (!rawUrl || rawUrl.length > PROVIDER_MAX_URL_CHARS || isOfficialFactoryEndpoint(rawUrl)) {
      continue
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl)
    } catch {
      continue
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') continue
    // Reject URLs embedding plaintext username/password or query-string credentials so secrets never leak via baseUrl.
    if (entry.hasUrlCredentials || parsedUrl.username !== '' || parsedUrl.password !== '') {
      if (parsedUrl.password) registerDroidUrlSecret(parsedUrl.password)
      continue
    }

    const baseUrl = rawUrl.replace(/\/+$/, '')
    const protocol = protocolOfDroidProvider(entry.provider)
    const fieldPrefix = `customModels[${entry.rawIndex}]`
    let auth: ResolvedDroidAuth | null
    try {
      auth = resolveDroidEntryAuth(entry, protocol, fieldPrefix)
    } catch {
      continue
    }
    if (!auth) continue

    const headerSignature = JSON.stringify(
      Object.entries(auth.headers)
        .map(([k, v]) => [k.toLowerCase(), v] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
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
  const usedConfigKeys = new Set<string>()
  const results: DiscoveredSecret[] = []

  for (const group of groups.values()) {
    const orderedEntries = [...group.entries].sort((a, b) => {
      const aDefault = defaultModel !== null && (a.id === defaultModel || a.model === defaultModel)
      const bDefault = defaultModel !== null && (b.id === defaultModel || b.model === defaultModel)
      if (aDefault !== bDefault) return aDefault ? -1 : 1
      return a.index - b.index || a.rawIndex - b.rawIndex
    })

    const seenModels = new Set<string>()
    const models: NonNullable<ImportProviderPayload['models']>[number][] = []
    for (const item of orderedEntries) {
      if (models.length >= PROVIDER_MAX_MODELS) break
      if (seenModels.has(item.model)) continue
      seenModels.add(item.model)
      const hasReasoning =
        item.reasoningEffort !== null &&
        item.reasoningEffort !== 'none' &&
        item.reasoningEffort !== 'off'
      models.push({
        id: item.model,
        name: sanitizeImportedModelName(item.displayName, item.model),
        ...(item.maxContextLimit ? { contextWindow: item.maxContextLimit } : {}),
        ...(hasReasoning ? { reasoning: true } : {}),
        protocols: [group.protocol],
      })
    }
    if (models.length === 0) continue

    const primary = orderedEntries[0]!
    let configKey = group.configKey
    let suffix = group.entries[0]!.rawIndex
    while (usedConfigKeys.has(configKey)) {
      configKey = `${group.configKey}#${suffix}`
      suffix++
    }
    usedConfigKeys.add(configKey)
    const primaryFieldPrefix = `customModels[${primary.rawIndex}]`
    const primaryAuth = resolveDroidEntryAuth(primary, group.protocol, primaryFieldPrefix)
    const compatibleExisting = ctx.existingProviders.filter((p) =>
      canReuseProviderForMerge(p, {
        protocol: group.protocol,
        baseUrl: group.baseUrl,
        authKind: group.authKind,
        headers: group.headers,
      }),
    )
    const matchedExisting = await matchExistingProvider(
      group.baseUrl,
      group.apiKey,
      compatibleExisting,
      ctx.readProviderKey ?? (async () => null),
      ctx.boundProviderIds,
    )
    const preset = matchPresetByEndpoint(group.baseUrl, ctx.presets)

    const discovered: DiscoveredConfigProvider = {
      id: `droid:${configKey}`,
      agentId: ctx.agentId,
      harnessId: ctx.harnessId,
      sourceFile,
      sourceFileName,
      protocol: group.protocol,
      baseUrl: group.baseUrl,
      hostLabel: hostLabelOf(group.baseUrl),
      endpointField: `${primaryFieldPrefix}.baseUrl`,
      keyField: primaryAuth ? primaryAuth.keyField : group.keyField,
      authKind: group.authKind,
      keyFound: group.apiKey !== null,
      keyLast4: redactKeyLast4(group.apiKey),
      ...(Object.keys(group.headers).length > 0 ? { headers: group.headers } : {}),
      isLocal: isLoopbackUrl(group.baseUrl),
      model: primary.model,
      modelField: `${primaryFieldPrefix}.model`,
      ...(primary.maxContextLimit ? { contextWindow: primary.maxContextLimit } : {}),
      configKey,
      ...(models.length > 0 ? { modelIds: models.map((m) => m.id) } : {}),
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
