// Which part of the workspace a synced item belongs to, told from its id.

import {
  decodeSyncItemId,
  SYNC_HASHED_ITEM_ID_PREFIX,
  type ConfigSyncDomain,
  type SyncOptionalDomains,
} from '@shared/config-sync'
import type { SyncUnavailableScope } from '@shared/config-sync-bridge'

/** 匹配带冒号前缀的逻辑键或其超长哈希截断传输键（`_h1_<stem>-...` / `_h1_<stem>_...`）。 */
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

/** 解析 `optional` 域条目对应的 4 个可选扩展开关之一；无法识别时返回 null。 */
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

/** 判断某集合条目所属托管子域当前是否不可用（如 agent-host 暂未就绪或钥匙串不可读）。 */
export function isScopeUnavailable(
  domain: Exclude<ConfigSyncDomain, 'settings'>,
  itemId: string,
  unavailableScopes: ReadonlySet<SyncUnavailableScope>,
): boolean {
  if (unavailableScopes.size === 0) return false
  if (domain === 'plugins') return unavailableScopes.has('plugins')
  if (domain === 'skills' && hasSyncPrefixToken(itemId, 'custom:')) {
    return unavailableScopes.has('skills.custom')
  }
  if (domain === 'memory') {
    if (unavailableScopes.has('memory')) return true
    if (hasSyncPrefixToken(itemId, 'global:')) return unavailableScopes.has('memory.global')
    if (hasSyncPrefixToken(itemId, 'project:')) return unavailableScopes.has('memory.project')
    if (hasSyncPrefixToken(itemId, 'bot:')) return unavailableScopes.has('memory.bot')
    return false
  }
  if (domain === 'tasks-board') return unavailableScopes.has('tasksBoard')
  if (domain === 'secrets') {
    if (hasSyncPrefixToken(itemId, 'ssh-secret:')) return unavailableScopes.has('secrets.ssh')
    const decodedSecretId = decodeSyncItemId(itemId) ?? itemId
    if (decodedSecretId === 'service:cloudflare-token') {
      return unavailableScopes.has('secrets.cloudflare')
    }
    if (
      decodedSecretId === 'service:own-relay-key' ||
      hasSyncPrefixToken(itemId, 'service:own-relay-key:')
    ) {
      return unavailableScopes.has('secrets.ownRelay')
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
      return unavailableScopes.has('secrets.marketKeys')
    }
  }
  if (domain === 'hosts-network' && hasSyncPrefixToken(itemId, 'host-alias:')) {
    return unavailableScopes.has('hostsNetwork.hostAliases')
  }
  if (domain === 'optional') {
    const optKey = optionalDomainKeyOf(itemId)
    if (optKey === 'botPersonas') return unavailableScopes.has('optional.botPersonas')
    if (optKey === 'routines') return unavailableScopes.has('optional.routines')
    if (optKey === 'modelProviders') return unavailableScopes.has('optional.modelProviders')
  }
  return false
}
