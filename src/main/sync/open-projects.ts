// Memories and metadata of a project sync under a key made from its folder's name. Once the project
// is removed, archived or has a folder of another name, nothing here has that key any more, though
// nobody deleted what is under it: other computers keep theirs.

import { decodeSyncItemId } from '@shared/config-sync'

interface ProjectItem {
  domain: string
  itemId: string
  value: unknown
}

/** The key of the project an item belongs to; null for an item of no project. */
function projectKeyOf({ domain, itemId, value }: ProjectItem): string | null {
  if (domain !== 'memory' && domain !== 'tasks-board') return null
  const [scope, key] = (decodeSyncItemId(itemId) ?? itemId).split(':')
  if (scope === 'project') return key ?? null
  // An id too long to be read back; the item says it itself.
  const { projectKey, key: own } = (value ?? {}) as { projectKey?: unknown; key?: unknown }
  const named = domain === 'memory' ? projectKey : own
  return typeof named === 'string' ? named : null
}

/** Whether an item's project is not here. False when it is not known which projects are. */
export function projectIsAway(item: ProjectItem, openKeys: readonly string[] | undefined): boolean {
  if (!openKeys) return false
  const key = projectKeyOf(item)
  return key !== null && !openKeys.includes(key)
}
