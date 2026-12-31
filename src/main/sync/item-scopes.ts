// Which part of the workspace a synced item belongs to, told from its id.

import {
  decodeSyncItemId,
  encodeSyncItemId,
  SYNC_HASHED_ITEM_ID_PREFIX,
  type ConfigSyncDomain,
  type SyncOptionalDomains,
} from '@shared/config-sync'
import type { SyncUnavailableScope } from '@shared/config-sync-bridge'

/** Collection item that exists locally on disk but could not be read due to a non-ENOENT error. */
export interface FailedSyncItem {
  domain: Exclude<ConfigSyncDomain, 'settings'>
  itemId: string
}

/** Combined scope-level and item-level unavailability filter shielding local files from sync loss. */
export interface SyncUnavailableFilter {
  readonly scopes: ReadonlySet<SyncUnavailableScope>
  readonly items: ReadonlySet<string>
}

/** Deduplicates failed sync item records while dropping invalid empty IDs. */
export function dedupeFailedSyncItems(
  items?: readonly FailedSyncItem[],
): FailedSyncItem[] | undefined {
  if (!items || items.length === 0) return undefined
  const seen = new Set<string>()
  const out: FailedSyncItem[] = []
  for (const item of items) {
    if (!item.itemId) continue
    const key = `${item.domain}\0${item.itemId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ domain: item.domain, itemId: item.itemId })
  }
  return out.length > 0 ? out : undefined
}

/** Builds a fast lookup filter covering unavailable scopes and unreadable collection items. */
export function buildUnavailableFilter(source: {
  unavailableScopes?: readonly SyncUnavailableScope[]
  failedItems?: readonly FailedSyncItem[]
}): SyncUnavailableFilter {
  const scopes = new Set<SyncUnavailableScope>(source.unavailableScopes ?? [])
  const items = new Set<string>()
  for (const failed of source.failedItems ?? []) {
    if (!failed.itemId) continue
    items.add(`${failed.domain}\0${failed.itemId}`)
    const encoded = encodeSyncItemId(failed.itemId)
    if (encoded !== failed.itemId) items.add(`${failed.domain}\0${encoded}`)
  }
  return { scopes, items }
}

/** Combines multiple unavailability filters so rollback preserves items unreadable at any point. */
export function mergeUnavailableFilters(
  ...filters: readonly SyncUnavailableFilter[]
): SyncUnavailableFilter {
  const scopes = new Set<SyncUnavailableScope>()
  const items = new Set<string>()
  for (const filter of filters) {
    for (const scope of filter.scopes) scopes.add(scope)
    for (const item of filter.items) items.add(item)
  }
  return { scopes, items }
}

/** Matches a colon-prefixed logical key or its hashed wire key (`_h1_<stem>-...` / `_h1_<stem>_...`). */
function hasSyncPrefixToken(itemId: string, prefixWithColon: string): boolean {
  const logical = decodeSyncItemId(itemId) ?? itemId
  if (logical.startsWith(prefixWithColon)) return true
  if (itemId.startsWith(SYNC_HASHED_ITEM_ID_PREFIX)) {
    const stem = prefixWithColon.slice(0, -1).replace(/[^a-zA-Z0-9-]+/g, '-')
    const rest = itemId.slice(SYNC_HASHED_ITEM_ID_PREFIX.length)
    return rest.startsWith(`${stem}-`) || rest.startsWith(`${stem}_`)
  }
  return false
}

export function isPluginSecret(domain: ConfigSyncDomain, itemId: string): boolean {
  return domain === 'secrets' && hasSyncPrefixToken(itemId, 'plugin-secret:')
}

/** Resolves which optional domain toggle an `optional` item belongs to, or null when unrecognized. */
export function optionalDomainKeyOf(
  itemId: string,
  value?: unknown,
): keyof SyncOptionalDomains | null {
  if (value && typeof value === 'object' && 'kind' in value) {
    const kind = (value as { kind?: unknown }).kind
    if (kind === 'bot_persona') return 'botPersonas'
    if (kind === 'routine') return 'routines'
    if (kind === 'ssh_bookmark' || kind === 'ssh_credential') return 'sshBookmarks'
    if (kind === 'model_provider') return 'modelProviders'
  }
  if (hasSyncPrefixToken(itemId, 'bot-persona:')) return 'botPersonas'
  if (hasSyncPrefixToken(itemId, 'routine:')) return 'routines'
  if (
    hasSyncPrefixToken(itemId, 'ssh-bookmark:') ||
    hasSyncPrefixToken(itemId, 'ssh-credential:')
  ) {
    return 'sshBookmarks'
  }
  if (hasSyncPrefixToken(itemId, 'model-provider:')) return 'modelProviders'
  return null
}

/** Returns true when a collection item is unreadable or belongs to an unavailable sync scope. */
export function isScopeUnavailable(
  domain: Exclude<ConfigSyncDomain, 'settings'>,
  itemId: string,
  unavailable: ReadonlySet<SyncUnavailableScope> | SyncUnavailableFilter,
  value?: unknown,
): boolean {
  const scopes = 'scopes' in unavailable ? unavailable.scopes : unavailable
  const failedItems = 'items' in unavailable ? unavailable.items : null
  if (failedItems && failedItems.size > 0) {
    if (failedItems.has(`${domain}\0${itemId}`)) return true
    const decoded = decodeSyncItemId(itemId)
    if (decoded !== null && decoded !== itemId && failedItems.has(`${domain}\0${decoded}`)) {
      return true
    }
  }
  if (scopes.size === 0) return false
  if (domain === 'plugins') return scopes.has('plugins')
  if (domain === 'workflows') return scopes.has('workflows')
  if (domain === 'commands-roles') {
    if (hasSyncPrefixToken(itemId, 'command:')) return scopes.has('commandsRoles.commands')
    if (hasSyncPrefixToken(itemId, 'role:')) return scopes.has('commandsRoles.roles')
    return false
  }
  if (domain === 'skills' && hasSyncPrefixToken(itemId, 'custom:')) {
    return scopes.has('skills.custom')
  }
  if (domain === 'memory') {
    if (scopes.has('memory')) return true
    if (hasSyncPrefixToken(itemId, 'global:')) return scopes.has('memory.global')
    if (hasSyncPrefixToken(itemId, 'project:')) return scopes.has('memory.project')
    if (hasSyncPrefixToken(itemId, 'bot:')) return scopes.has('memory.bot')
    return false
  }
  if (domain === 'tasks-board') return scopes.has('tasksBoard')
  if (domain === 'secrets') {
    if (scopes.has('secrets.plugins') && isPluginSecret(domain, itemId)) return true
    if (hasSyncPrefixToken(itemId, 'ssh-secret:')) return scopes.has('secrets.ssh')
    const decodedSecretId = decodeSyncItemId(itemId) ?? itemId
    if (decodedSecretId === 'service:cloudflare-token') {
      return scopes.has('secrets.cloudflare')
    }
    if (
      decodedSecretId === 'service:own-relay-key' ||
      hasSyncPrefixToken(itemId, 'service:own-relay-key:')
    ) {
      return scopes.has('secrets.ownRelay')
    }
    if (
      hasSyncPrefixToken(itemId, 'provider-key:') ||
      hasSyncPrefixToken(itemId, 'mcp-values:') ||
      hasSyncPrefixToken(itemId, 'mcp-oauth:') ||
      hasSyncPrefixToken(itemId, 'agent-env:') ||
      hasSyncPrefixToken(itemId, 'plugin-secret:') ||
      hasSyncPrefixToken(itemId, 'bot-webhook-secret:') ||
      hasSyncPrefixToken(itemId, 'bot-channel-secret:')
    ) {
      return scopes.has('secrets.marketKeys')
    }
  }
  if (domain === 'hosts-network' && hasSyncPrefixToken(itemId, 'host-alias:')) {
    return scopes.has('hostsNetwork.hostAliases')
  }
  if (domain === 'optional') {
    const optKey = optionalDomainKeyOf(itemId, value)
    if (optKey === 'botPersonas') return scopes.has('optional.botPersonas')
    if (optKey === 'routines') return scopes.has('optional.routines')
    if (optKey === 'modelProviders') return scopes.has('optional.modelProviders')
  }
  return false
}
