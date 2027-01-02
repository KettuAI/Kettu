// What a sync takes for deleted. An item of a project that is not found may still exist: the
// project is archived, removed, elsewhere or not read, or its files are. So memories only count as
// deleted once they were deleted through Kettu, which the agent host notes, and a project's
// metadata never.

import { decodeSyncItemId, type SyncRemoteItemMeta } from '@shared/config-sync'
import type { HostSyncDeletedMemory, HostSyncMemoryEntry } from '@shared/config-sync-bridge'
import { contentKey, sha256 } from '../../agent-host/memory/builtin-driver'
import { pluginId } from '../../agent-host/plugins/plugin-id'
import { memoryItemId, type ExportedSyncItems, type PortablePluginItem } from './provider'

/**
 * The checksum of the content a deletion in the cloud removed, or null when that is not certain.
 * The cloud does not tell, but a deletion only replaces a version its device has seen: one after
 * the version last synced here was made knowing it. An older one never saw what is here.
 */
export function deletedChecksum(
  known: { revision: number; record: { baseChecksum: string | null } } | undefined,
  deletedRevision: number,
): string | null {
  if (!known || known.revision <= 0 || deletedRevision <= known.revision) return null
  return known.record.baseChecksum
}

interface Tracked {
  record: { domain: string; itemId: string; value: unknown; deleted?: boolean }
}

/**
 * Whether `deleted` is the item, which other computers may have under another project's key: the
 * same memory of the same repository, whose folder has another name there.
 */
function isSameMemory(deleted: HostSyncDeletedMemory, { itemId, value }: Tracked['record']) {
  if (memoryItemId(deleted) === itemId) return true
  const memory = value as HostSyncMemoryEntry | null
  return (
    deleted.layer === 'project' &&
    memory?.layer === 'project' &&
    memory.id === deleted.id &&
    !!deleted.repoId &&
    memory.repoId === deleted.repoId &&
    sha256(contentKey(memory)) === deleted.content
  )
}

/** Whether an item that is not found here may still exist, so its deletion must not be sent. */
export function mayStillExist(
  record: Tracked['record'],
  exported: Pick<ExportedSyncItems, 'deletedMemories' | 'recoveringPluginIds'>,
  items: Readonly<Record<string, Tracked>>,
): boolean {
  if (record.domain === 'tasks-board') return true
  if (record.domain === 'plugins' && exported.recoveringPluginIds?.length) {
    const source = (record.value as PortablePluginItem | null)?.source
    if (source?.kind !== 'kettu' && source?.kind !== 'github') return true
    const key = source.kind === 'kettu' ? source.id : source.url
    if (typeof key !== 'string' || !key.trim()) return true
    return exported.recoveringPluginIds.includes(pluginId(source))
  }
  if (record.domain !== 'memory') return false
  if (exported.deletedMemories?.some((deleted) => isSameMemory(deleted, record))) return false
  // A Bot's memories go with it.
  const [layer, botId] = record.itemId.split(':')
  return layer !== 'bot' || !items[`optional\0bot-persona:${botId}`]?.record.deleted
}

/**
 * The projects among deletions in the cloud. Only versions before this one send those, for a
 * project that is not open there any more, and with them deletions of all its memories.
 */
export function projectsLeft(
  remote: readonly SyncRemoteItemMeta[],
  logicalId: (meta: SyncRemoteItemMeta) => string | undefined,
): Set<string> {
  return new Set(
    remote.flatMap((meta) => {
      if (meta.domain !== 'tasks-board' || !meta.deleted) return []
      const itemId = logicalId(meta) ?? decodeSyncItemId(meta.itemId)
      return itemId ? [itemId] : []
    }),
  )
}

/** Whether a deletion in the cloud only says that another computer does not have the project. */
export function isProjectLeft(domain: string, itemId: string, left: ReadonlySet<string>): boolean {
  if (domain === 'tasks-board') return true
  if (domain !== 'memory' || !itemId.startsWith('project:')) return false
  return left.has(itemId.split(':', 2).join(':'))
}
