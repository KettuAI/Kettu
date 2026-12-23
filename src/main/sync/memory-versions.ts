// Which version of a memory is the newer one. Computers may have the same project under different
// names, so one memory file here can come from the cloud as several items: its own, by the name the
// project has here, and one for each other name. Such an item only replaces the file when it was
// made from what the file holds. A version the file already had is old, however late it arrives,
// and two versions made apart are a conflict. The clocks of the computers never decide it.
// A deletion comes once for each name, too, and is one deletion of the file.

import type { SyncConflictCopy } from '@shared/config-sync'
import type { HostSyncMemoryEntry, HostSyncMemoryProject } from '@shared/config-sync-bridge'
import { matchLocalProject, type MatchableProject } from '../../agent-host/portable-project-key'
import {
  computeSyncChecksum,
  createActiveRecord,
  createTombstoneRecord,
  mergeCollectionItem,
  type CollectionItemRecord,
} from './merge'
import { memoryItemId } from './provider'

/** How many versions of a memory are remembered. */
const KEPT_VERSIONS = 50
const VERSION = /^[0-9a-f]{16}$/

export interface KnownMemoryVersions {
  /** The versions the memories here had or were offered, the latest last, by their own item. */
  known: Record<string, string[]>
  /** What each item says it replaces, unless a version before 0.1.98 sent it. */
  replaced: Record<string, string[]>
  /** The text each item held that was deleted in the cloud and could not be deleted here yet. */
  deleted?: Record<string, string>
}

interface Item {
  revision: number
  gated?: boolean
  pendingApply?: 'deferred' | 'failed'
  pendingApplyReason?: string
  pendingLocalChecksum?: string | null
  pendingDeleteApply?: 'deferred' | 'failed'
  pendingDeleteApplyReason?: string
  pendingUpload?: boolean
  conflictHold?: boolean
  etag: string | null
  record: CollectionItemRecord
}

interface State {
  lamport: number
  items: Record<string, Item>
  conflicts: SyncConflictCopy[]
  memoryVersions?: KnownMemoryVersions
}

interface Batch {
  upserts: Array<{ domain: string; itemId: string; value: unknown }>
}

const keyOf = (itemId: string): string => `memory\0${itemId}`

/** Names a text, whenever it was written. */
const textOf = (memory: HostSyncMemoryEntry): string => computeSyncChecksum(contentOf(memory))

const contentOf = ({ title, description, body }: HostSyncMemoryEntry): string =>
  JSON.stringify([title, description, body])

/** Names a version: another computer sends on the text and the time of its edit as they are. */
export function memoryVersion(memory: HostSyncMemoryEntry): string {
  // An entry file holds whole milliseconds.
  return computeSyncChecksum([contentOf(memory), Math.floor(memory.updatedAt)]).slice(0, 16)
}

/** What an upload of a memory says about the versions before it. */
export function replacedVersions(
  { domain, itemId, value }: CollectionItemRecord,
  versions: KnownMemoryVersions | undefined,
): { replaces?: string[] } {
  if (domain !== 'memory' || !versions || !itemId.startsWith('project:')) return {}
  const own = memoryVersion(value as HostSyncMemoryEntry)
  return { replaces: (versions.known[itemId] ?? []).filter((version) => version !== own) }
}

export class MemoryVersions {
  private readonly projects: MatchableProject[]
  private readonly versions: KnownMemoryVersions
  /** The version each item had in the cloud when this sync began. */
  private readonly before = new Map<string, string>()
  /** The text each item had by then, also of one that was deleted and still waits for it here. */
  private readonly texts = new Map<string, string>()

  /** Notes the versions `state` holds, before the sync changes it. */
  constructor(state: State, projects: readonly HostSyncMemoryProject[] = []) {
    this.projects = projects.map((project) => ({
      ...project,
      project: { path: project.activeKey },
      disambiguatedKeys: new Set(project.disambiguatedKeys),
    }))
    const old = state.memoryVersions ?? { known: {}, replaced: {} }
    this.versions = { known: {}, replaced: {} }
    const synced = new Map<string, Array<{ itemId: string; version: string }>>()
    const items = Object.values(state.items)
      .filter(({ record }) => record.domain === 'memory' && record.itemId.startsWith('project:'))
      .sort((a, b) => a.revision - b.revision)
    for (const { record, pendingApply, pendingDeleteApply, gated } of items) {
      const { itemId } = record
      if (old.known[itemId]) this.versions.known[itemId] = old.known[itemId]
      if (old.replaced[itemId]) this.versions.replaced[itemId] = old.replaced[itemId]
      const text = record.deleted
        ? pendingDeleteApply && old.deleted?.[itemId]
        : textOf(record.value as HostSyncMemoryEntry)
      if (text) this.texts.set(itemId, text)
      if (text && record.deleted) (this.versions.deleted ??= {})[itemId] = text
      if (record.deleted || pendingApply || gated || record.checksum !== record.baseChecksum) {
        continue
      }
      const memory = record.value as HostSyncMemoryEntry
      const version = memoryVersion(memory)
      this.before.set(itemId, version)
      const localId = this.localId(memory)
      if (localId) synced.set(localId, [...(synced.get(localId) ?? []), { itemId, version }])
    }
    for (const [localId, group] of synced) {
      const earlier = group.flatMap(({ itemId }) => [
        ...(old.replaced[itemId] ?? []),
        ...(itemId === localId ? [] : (old.known[itemId] ?? [])),
      ])
      const own = old.known[localId] ?? []
      const known = new Set([...earlier.filter((version) => !own.includes(version)), ...own])
      for (const { version } of group) known.add(version)
      this.versions.known[localId] = [...known].slice(-KEPT_VERSIONS)
    }
    state.memoryVersions = this.versions
  }

  /** The item a memory has by the name of its project here. */
  private localId(memory: HostSyncMemoryEntry): string | null {
    const projectKey = matchLocalProject(memory, this.projects)
    return projectKey ? memoryItemId({ layer: 'project', id: memory.id, projectKey }) : null
  }

  /** Notes what an item from the cloud says it replaces. */
  received(itemId: string, replaces: unknown): void {
    if (Array.isArray(replaces)) {
      this.versions.replaced[itemId] = replaces
        .filter((one): one is string => typeof one === 'string' && VERSION.test(one))
        .slice(-KEPT_VERSIONS)
    } else delete this.versions.replaced[itemId]
  }

  /**
   * Makes one deletion of those that mean the same memory here, `local`: its own item decides, and
   * a deletion under another name only counts for the very text it deleted. `batches` are about to
   * be applied, and a conflict that this settles leaves `conflicts`.
   */
  settleDeletes(
    batches: Array<Batch & { deletes: Array<{ domain: string; itemId: string }> }>,
    state: State,
    local: Readonly<Record<string, HostSyncMemoryEntry>>,
    conflicts: SyncConflictCopy[],
    now: number,
  ): void {
    /** The memories here that the batches delete or replace already. */
    const settled = new Set<string | null>()
    for (const { upserts, deletes } of batches) {
      for (const { domain, itemId } of deletes) if (domain === 'memory') settled.add(itemId)
      for (const { domain, value } of upserts) {
        const memory = value as HostSyncMemoryEntry
        if (domain === 'memory' && memory.layer === 'project') settled.add(this.localId(memory))
      }
    }
    for (const { deletes } of batches) {
      for (const deletion of [...deletes]) {
        const { domain, itemId } = deletion
        if (domain !== 'memory' || !itemId.startsWith('project:')) continue
        const text = this.texts.get(itemId)
        if (text) (this.versions.deleted ??= {})[itemId] = text
        const localId = this.localIdOfDeleted(itemId)
        const here = localId ? local[localId] : undefined
        if (!localId || !here || localId === itemId) continue
        deletes.splice(deletes.indexOf(deletion), 1)
        delete this.versions.deleted?.[itemId]
        const item = state.items[keyOf(itemId)]
        delete item?.pendingDeleteApply
        delete item?.pendingDeleteApplyReason
        delete item?.pendingLocalChecksum
        if (settled.has(localId) || text !== textOf(here)) continue
        if (!this.takeDeletion(localId, here, state, conflicts, now)) continue
        settled.add(localId)
        deletes.push({ domain, itemId: localId })
      }
    }
  }

  /** The item of the memory here that the agent host deletes for `itemId`. */
  private localIdOfDeleted(itemId: string): string | null {
    const [, key = '', ...id] = itemId.split(':')
    const projectKey = matchLocalProject({ projectKey: key }, this.projects)
    return projectKey && memoryItemId({ layer: 'project', id: id.join(':'), projectKey })
  }

  /** Marks the memory here, which is what was deleted, as deleted; false while it is held. */
  private takeDeletion(
    localId: string,
    here: HostSyncMemoryEntry,
    state: State,
    conflicts: SyncConflictCopy[],
    now: number,
  ): boolean {
    const own = state.items[keyOf(localId)]
    if (own?.pendingApply || own?.gated) return false
    const open = state.conflicts.filter(
      (one) => !one.resolved && one.domain === 'memory' && one.itemId === localId,
    )
    if (own?.conflictHold && open.length === 0) return false
    if (open.some(({ remoteChecksum }) => remoteChecksum !== 'deleted')) return false
    for (const conflict of open) {
      conflict.resolved = true
      const index = conflicts.indexOf(conflict)
      if (index >= 0) conflicts.splice(index, 1)
    }
    state.lamport += 1
    state.items[keyOf(localId)] = {
      ...(own ?? { etag: null, revision: 0 }),
      conflictHold: false,
      pendingUpload: false,
      pendingDeleteApply: 'failed',
      pendingLocalChecksum: computeSyncChecksum(here),
      record: createTombstoneRecord({
        domain: 'memory',
        itemId: localId,
        lamport: state.lamport,
        deletedAt: now,
        deviceId: own?.record.deviceId ?? 'remote',
        baseChecksum: null,
      }),
    }
    return true
  }

  /**
   * Leaves in `batch` only the memories that may replace the ones here, `local`, and holds a memory
   * that was changed apart from what arrives as a conflict. Returns the new conflicts.
   */
  settle(
    batch: Batch,
    state: State,
    local: Readonly<Record<string, HostSyncMemoryEntry>>,
    deviceId: string,
    now: number,
  ): SyncConflictCopy[] {
    const { known, replaced } = this.versions
    const groups = new Map<string, Batch['upserts']>()
    for (const upsert of batch.upserts) {
      const memory = upsert.value as HostSyncMemoryEntry
      if (upsert.domain !== 'memory' || memory.layer !== 'project') continue
      const localId = this.localId(memory)
      if (localId) groups.set(localId, [...(groups.get(localId) ?? []), upsert])
    }
    const left = new Set<Batch['upserts'][number]>()
    const conflicts: SyncConflictCopy[] = []
    const revision = ({ itemId }: { itemId: string }) => state.items[keyOf(itemId)]?.revision ?? 0

    for (const [localId, upserts] of groups) {
      const here = local[localId]
      const hereVersion = here && memoryVersion(here)
      const seen = known[localId] ?? []
      /** The one that is written, in place of what is here. */
      let next: Batch['upserts'][number] | null = null
      const take = (upsert: Batch['upserts'][number]): void => {
        if (next) this.leave(next, left, state)
        next = upsert
      }
      for (const upsert of upserts.sort((a, b) => revision(a) - revision(b))) {
        const { itemId } = upsert
        const memory = upsert.value as HostSyncMemoryEntry
        const version = memoryVersion(memory)
        if (itemId === localId) {
          // The merge of the item itself decided this.
          take(upsert)
          continue
        }
        const current: HostSyncMemoryEntry | undefined =
          ((next as Batch['upserts'][number] | null)?.value as HostSyncMemoryEntry | undefined) ??
          here
        if (!current) {
          take(upsert)
          continue
        }
        if (contentOf(memory) === contentOf(current)) {
          // Both computers end up with the same time, too.
          const held = state.items[keyOf(localId)]?.conflictHold
          if (memory.updatedAt > current.updatedAt && !held) take(upsert)
          else this.leave(upsert, left, state)
          continue
        }
        const nextId = (next as Batch['upserts'][number] | null)?.itemId
        if (seen.includes(version) || (nextId && replaced[nextId]?.includes(version))) {
          this.leave(upsert, left, state)
          continue
        }
        if (nextId) {
          // Nothing of this computer is at stake: the one that reached the cloud last.
          take(upsert)
          continue
        }
        // An edit undone here brings back a version from before the latest.
        const undone =
          seen.includes(hereVersion!) &&
          seen.at(-1) !== hereVersion &&
          this.before.get(localId) !== hereVersion
        const madeFromHere = replaced[itemId]
          ? replaced[itemId].includes(hereVersion!)
          : this.before.get(itemId) === hereVersion
        if (!undone && madeFromHere && this.release(localId, itemId, version, state)) {
          take(upsert)
          continue
        }
        const own = state.items[keyOf(localId)]
        if (own?.pendingApply || own?.pendingDeleteApply) {
          // Changed during this sync: the next one settles its own item first.
          left.add(upsert)
          continue
        }
        const conflict = this.hold(localId, here!, upsert, state, deviceId, now)
        if (conflict) conflicts.push(conflict)
        this.leave(upsert, left, state)
      }
    }
    batch.upserts = batch.upserts.filter((upsert) => !left.has(upsert))
    return conflicts
  }

  /** Counts an item as dealt with, without writing it. */
  private leave(upsert: Batch['upserts'][number], left: Set<unknown>, state: State): void {
    left.add(upsert)
    const item = state.items[keyOf(upsert.itemId)]
    delete item?.pendingApply
    delete item?.pendingApplyReason
    delete item?.pendingLocalChecksum
  }

  /**
   * Ends the conflicts a version from the cloud settled: it was made from both of their sides.
   * Returns whether none is left.
   */
  private release(localId: string, itemId: string, version: string, state: State): boolean {
    const open = state.conflicts.filter(
      (one) => !one.resolved && one.domain === 'memory' && one.itemId === localId,
    )
    const item = state.items[keyOf(localId)]
    const settled = [version, ...(this.versions.replaced[itemId] ?? [])]
    const isSettled = ({ remoteValue }: SyncConflictCopy): boolean =>
      remoteValue !== null && settled.includes(memoryVersion(remoteValue as HostSyncMemoryEntry))
    if (!open.every(isSettled)) return false
    for (const conflict of open) conflict.resolved = true
    if (open.length > 0) delete item?.conflictHold
    return !item?.conflictHold
  }

  /** Holds the memory here and the one that arrived as a conflict, which is returned if it is new. */
  private hold(
    localId: string,
    here: HostSyncMemoryEntry,
    { itemId }: { itemId: string },
    state: State,
    deviceId: string,
    now: number,
  ): SyncConflictCopy | null {
    const own = state.items[keyOf(localId)]
    const remote = state.items[keyOf(itemId)]!.record
    const { projectKey, projectName, folderName, repoId } = here
    const value = {
      ...(remote.value as HostSyncMemoryEntry),
      ...{ projectKey, projectName, folderName, repoId },
    }
    state.lamport += 1
    const about = { domain: 'memory' as const, itemId: localId }
    const record = createActiveRecord({
      ...about,
      value: here,
      lamport: state.lamport,
      updatedAt: here.updatedAt,
      deviceId,
      baseChecksum: null,
    })
    const { lamport, updatedAt, deviceId: from } = remote
    const { conflict } = mergeCollectionItem<unknown>(
      record,
      createActiveRecord({
        ...about,
        value,
        lamport,
        updatedAt,
        deviceId: from,
        baseChecksum: null,
      }),
      { now },
    )
    if (!conflict) return null
    state.items[keyOf(localId)] = {
      ...(own ?? { etag: null, revision: 0 }),
      conflictHold: true,
      record: own?.conflictHold
        ? own.record
        : { ...record, baseChecksum: own?.record.baseChecksum ?? null },
    }
    delete state.items[keyOf(localId)]!.pendingUpload
    const earlier = state.conflicts.find(
      (one) => !one.resolved && one.itemId === localId && one.fromItemId === itemId,
    )
    if (earlier) {
      const { remoteValue, remoteChecksum, remoteUpdatedAt, remoteDeviceId } = conflict
      Object.assign(earlier, { remoteValue, remoteChecksum, remoteUpdatedAt, remoteDeviceId })
      return null
    }
    const added = { ...conflict, fromItemId: itemId }
    state.conflicts.push(added)
    return added
  }
}
