// Memories and metadata of a project sync under a key made from its folder's name. When the project
// is removed or archived, gets a folder of another name, or another folder takes the name, what was
// synced under the key is no longer found here, though nobody deleted it: other computers keep
// theirs. So an item only counts as deleted while the project it came from is open here.

import { decodeSyncItemId } from '@shared/config-sync'
import type { HostSyncOpenProject } from '@shared/config-sync-bridge'
import { computeSyncChecksum } from './merge'

interface ProjectItem {
  domain: string
  itemId: string
  value: unknown
}

/** Kept with the sync state, and only on this computer. */
export interface ProjectTracking {
  /** The folder each key last stood for, as a checksum. */
  folders: Record<string, string>
  /** The items whose project is not here, until they are found again. */
  away: Record<string, true>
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

/**
 * Notes the items whose project is not here any more. They stay noted when another project takes
 * the name. Without `open`, which projects are here is not known, and nothing changes.
 */
export function trackProjects(
  items: Readonly<Record<string, { record: ProjectItem }>>,
  known: ProjectTracking | undefined,
  open: readonly HostSyncOpenProject[] | undefined,
): ProjectTracking | undefined {
  if (!open) return known
  const folders = { ...known?.folders }
  const away = { ...known?.away }
  const here = new Map(open.map(({ key, path }) => [key, computeSyncChecksum(path)]))
  for (const [id, { record }] of Object.entries(items)) {
    const key = projectKeyOf(record)
    if (key === null) continue
    const folder = here.get(key)
    if (!folder || (folders[key] ?? folder) !== folder) away[id] = true
  }
  return { folders: { ...folders, ...Object.fromEntries(here) }, away }
}

/** Whether an item that is not found here may still exist, as its project is away or not known. */
export function mayBeAway(
  id: string,
  record: ProjectItem,
  known: ProjectTracking | undefined,
  open: readonly HostSyncOpenProject[] | undefined,
): boolean {
  return known?.away[id] === true || (!open && projectKeyOf(record) !== null)
}
