// How the Artifacts page keeps what it lists: the folders of one name of every host as one, the
// pinned artifacts and the user's own order; and the change of each host's shelf for what they do.

import {
  folderNameKey,
  numbered,
  placeBetween,
  rankOf,
  type ArtifactShelf,
  type ArtifactShelfPatch,
} from '@shared/artifact-shelf'
import {
  artifactModifiedAt,
  compareArtifactsByModifiedAt,
  type ArtifactSummary,
} from '@shared/artifacts'
import {
  artifactKind,
  groupArtifacts,
  isUnseen,
  type ArtifactArrange,
  type ArtifactKind,
  type Group,
  type GroupKind,
  type ListContext,
} from './model'

/** A folder on one host, null for this computer. */
export interface FolderPart {
  hostId: string | null
  id: string
  name: string
  rank: number
}

/** The folders of one name on the hosts the window shows, as the page shows them. */
export interface FolderRow {
  /** The id of its first part, which a host that lacks the folder makes its own with. */
  id: string
  name: string
  rank: number
  parts: FolderPart[]
}

export interface Folder extends FolderRow {
  /** What is in it, the most recently changed first. */
  artifacts: ArtifactSummary[]
  changedAt: number | null
  unseen: number
  /** The kinds of its latest artifacts, which its picture shows. */
  kinds: ArtifactKind[]
}

/** The artifacts of a page as the user keeps them. */
export interface Shelved {
  folders: Folder[]
  /** The folder of each artifact that is in one. */
  folderOf: ReadonlyMap<string, Folder>
  /** In their order, those in folders too. */
  pinned: ArtifactSummary[]
  pins: ReadonlyMap<string, number>
  rank: (artifact: ArtifactSummary) => number
}

/** The artifacts a folder's picture shows a slip of. */
const SLIPS = 3

/** What `list`, of `hosts`, is kept in; `hosts` in the order that names a folder they share. */
export function shelve(
  list: readonly ArtifactSummary[],
  byHost: Readonly<Record<string, ArtifactShelf>>,
  hosts: readonly (string | null)[],
  hostOf: (id: string) => string | null,
): Shelved {
  const byName = new Map<string, Folder>()
  const byPart = new Map<string, Folder>()
  const partKey = (hostId: string | null, id: string): string => `${hostId ?? ''}\n${id}`
  for (const hostId of hosts) {
    for (const { id, name, rank } of byHost[hostId ?? '']?.folders ?? []) {
      const key = folderNameKey(name)
      let folder = byName.get(key)
      if (!folder) {
        folder = {
          id,
          name,
          rank,
          parts: [],
          artifacts: [],
          changedAt: null,
          unseen: 0,
          kinds: [],
        }
        byName.set(key, folder)
      }
      folder.rank = Math.min(folder.rank, rank)
      folder.parts.push({ hostId, id, name, rank })
      byPart.set(partKey(hostId, id), folder)
    }
  }
  const folderOf = new Map<string, Folder>()
  const pins = new Map<string, number>()
  const pinned: ArtifactSummary[] = []
  for (const artifact of list) {
    const hostId = hostOf(artifact.id)
    const shelf = byHost[hostId ?? '']
    if (!shelf) continue
    const pin = shelf.pins[artifact.id]
    if (pin !== undefined) {
      pins.set(artifact.id, pin)
      pinned.push(artifact)
    }
    const member = shelf.members[artifact.id]
    const folder = member === undefined ? undefined : byPart.get(partKey(hostId, member))
    if (!folder) continue
    folderOf.set(artifact.id, folder)
    folder.artifacts.push(artifact)
    if (isUnseen(artifact)) folder.unseen += 1
  }
  for (const folder of byName.values()) {
    folder.artifacts.sort(compareArtifactsByModifiedAt)
    const [latest] = folder.artifacts
    folder.changedAt = latest ? artifactModifiedAt(latest) : null
    folder.kinds = folder.artifacts.slice(0, SLIPS).map(artifactKind)
  }
  return {
    folders: [...byName.values()].sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1)),
    folderOf,
    pinned: pinned.sort(
      (a, b) => pins.get(a.id)! - pins.get(b.id)! || compareArtifactsByModifiedAt(a, b),
    ),
    pins,
    rank: (artifact) => rankOf(byHost[hostOf(artifact.id) ?? ''], artifact),
  }
}

/** The folder a page is open on, by the id of any of its parts. */
export function folderById(folders: readonly Folder[], id: string | null): Folder | null {
  if (id === null) return null
  return folders.find((folder) => folder.parts.some((part) => part.id === id)) ?? null
}

/** The folder that goes by that name already; `except` is one that may keep its own. */
export function folderNamed(
  folders: readonly Folder[],
  name: string,
  except?: FolderRow,
): Folder | null {
  const key = folderNameKey(name)
  return (
    folders.find((folder) => folder.id !== except?.id && folderNameKey(folder.name) === key) ?? null
  )
}

/** A heading of the page's own, over what the user keeps apart. */
export type SectionKind = { kind: 'pinned' } | { kind: 'folders' } | { kind: 'rest' }

/** What the page lists under one heading, or under none. */
export interface PageGroup {
  key: string
  of: GroupKind | SectionKind
  /** Its cards; none under the heading over the groups of a project or session each. */
  artifacts: ArtifactSummary[]
  /** What the heading counts and its box selects. */
  members: readonly ArtifactSummary[]
  /** How many of its cards, from the first, are the pinned ones of the open folder. */
  pinned: number
  /** Whether its cards take the places the user drags them to. */
  sorts: boolean
}

export const PINNED_GROUP = 'section:pinned'
export const FOLDERS_GROUP = 'section:folders'
export const REST_GROUP = 'section:rest'
const FOLDER_PINS_GROUP = 'folder:pinned'

const sortsByHand = (arrange: ArtifactArrange): boolean =>
  arrange !== 'project' && arrange !== 'session'

const asPage = (group: Group, sorts: boolean): PageGroup => ({
  ...group,
  members: group.artifacts,
  pinned: 0,
  sorts,
})

/**
 * The page's groups. While it is searched or filtered, what is found, wherever it is kept; in a
 * folder, its pinned ones first; else the pinned ones, the folders and the rest, each under its
 * heading once there is anything to keep apart.
 */
export function pageGroups(
  shown: readonly ArtifactSummary[],
  shelved: Shelved,
  arrange: ArtifactArrange,
  context: Omit<ListContext, 'rank'>,
  page: { finding: boolean; inFolder: boolean; folded: ReadonlySet<string>; naming: boolean },
): PageGroup[] {
  const ordered = { ...context, rank: shelved.rank }
  const groups = (list: readonly ArtifactSummary[], sorts: boolean): PageGroup[] =>
    groupArtifacts(list, arrange, ordered).map((group) => asPage(group, sorts))
  if (page.finding) return groups(shown, false)
  const on = new Set(shown.map((artifact) => artifact.id))
  const pinned = shelved.pinned.filter((artifact) => on.has(artifact.id))
  const byHand = sortsByHand(arrange)
  if (page.inFolder) {
    const rest = groups(
      shown.filter((artifact) => !shelved.pins.has(artifact.id)),
      byHand,
    )
    if (pinned.length === 0) return rest
    if (!byHand) {
      const own: PageGroup = {
        key: FOLDER_PINS_GROUP,
        of: { kind: 'all' },
        artifacts: pinned,
        members: pinned,
        pinned: pinned.length,
        sorts: true,
      }
      return [own, ...rest]
    }
    const artifacts = [...pinned, ...(rest[0]?.artifacts ?? [])]
    return [
      {
        key: 'all',
        of: { kind: 'all' },
        artifacts,
        members: artifacts,
        pinned: pinned.length,
        sorts: true,
      },
    ]
  }
  if (pinned.length === 0 && shelved.folders.length === 0 && !page.naming)
    return groups(shown, byHand)
  const out: PageGroup[] = []
  const section = (key: string, of: SectionKind, artifacts: ArtifactSummary[]): PageGroup => ({
    key,
    of,
    artifacts,
    members: artifacts,
    pinned: of.kind === 'pinned' ? artifacts.length : 0,
    sorts: of.kind === 'pinned' || (of.kind === 'rest' && byHand),
  })
  if (pinned.length > 0) out.push(section(PINNED_GROUP, { kind: 'pinned' }, pinned))
  if (shelved.folders.length > 0 || page.naming)
    out.push(section(FOLDERS_GROUP, { kind: 'folders' }, []))
  const rest = groups(
    shown.filter(
      (artifact) => !shelved.pins.has(artifact.id) && !shelved.folderOf.has(artifact.id),
    ),
    byHand,
  )
  if (rest.length === 0) return out
  if (byHand || page.folded.has(REST_GROUP)) {
    out.push(
      section(
        REST_GROUP,
        { kind: 'rest' },
        rest.flatMap((group) => group.artifacts),
      ),
    )
    return out
  }
  const all = rest.flatMap((group) => group.artifacts)
  out.push({ ...section(REST_GROUP, { kind: 'rest' }, []), members: all }, ...rest)
  return out
}

/** A change of several hosts' shelves as it is put together. */
export type Changes = Map<string | null, ArtifactShelfPatch>

function change(changes: Changes, hostId: string | null): Required<ArtifactShelfPatch> {
  let own = changes.get(hostId) as Required<ArtifactShelfPatch> | undefined
  if (!own) {
    own = { folders: {}, members: {}, pins: {}, ranks: {} }
    changes.set(hostId, own)
  }
  return own
}

type HostOf = (id: string) => string | null

/** Pins `ids` after those pinned at `places`, in their order, or takes their pins away. */
export function pinChanges(
  ids: readonly string[],
  on: boolean,
  places: readonly number[],
  hostOf: HostOf,
  now: number,
): Changes {
  const changes: Changes = new Map()
  const from = places.reduce((last, place) => Math.max(last, place + 1), now)
  ids.forEach((id, i) => {
    change(changes, hostOf(id)).pins[id] = on ? from + i : null
  })
  return changes
}

/**
 * Puts `ids` into a folder, in front of what is in it in the user's own order, or out of theirs
 * with null. A host that has no folder of that name makes one.
 */
export function moveChanges(
  ids: readonly string[],
  folder: FolderRow | null,
  hostOf: HostOf,
  now: number,
): Changes {
  const changes: Changes = new Map()
  ids.forEach((id, i) => {
    const hostId = hostOf(id)
    const own = change(changes, hostId)
    own.ranks[id] = -now + i
    if (!folder) {
      own.members[id] = null
      return
    }
    const part = folder.parts.find((item) => item.hostId === hostId)
    own.members[id] = part?.id ?? folder.id
    if (!part) own.folders[folder.id] = { name: folder.name, rank: folder.rank }
  })
  return changes
}

/** Names a folder anew, or moves it to another place, on every host that has it. */
export function folderChanges(
  folder: FolderRow,
  to: { name?: string; rank?: number } | null,
): Changes {
  const changes: Changes = new Map()
  for (const part of folder.parts) {
    change(changes, part.hostId).folders[part.id] = to && {
      name: to.name ?? part.name,
      rank: to.rank ?? part.rank,
    }
  }
  return changes
}

/** Gives the folder `id` the place `at` among the others. */
export function folderOrderChanges(
  folders: readonly Folder[],
  id: string,
  at: number,
  now: number,
): Changes {
  const others = folders.filter((folder) => folder.id !== id)
  const places = placeBetween(others, [id], at, now)
  const changes: Changes = new Map()
  for (const folder of folders) {
    const rank = places[folder.id]
    if (rank === undefined) continue
    for (const [hostId, patch] of folderChanges(folder, { rank })) {
      Object.assign(change(changes, hostId).folders, patch.folders)
    }
  }
  return changes
}

function byHostOf(
  places: Readonly<Record<string, number>>,
  entry: 'pins' | 'ranks',
  hostOf: HostOf,
): Changes {
  const changes: Changes = new Map()
  for (const [id, place] of Object.entries(places)) {
    change(changes, hostOf(id))[entry][id] = place
  }
  return changes
}

/** Puts the pinned `ids` at `at` of the others among `pinned`, in the order the page shows. */
export function pinOrderChanges(
  pinned: readonly ArtifactSummary[],
  ids: readonly string[],
  at: number,
  shelved: Shelved,
  hostOf: HostOf,
  now: number,
): Changes {
  const others = pinned
    .filter((artifact) => !ids.includes(artifact.id))
    .map(({ id }) => ({ id, rank: shelved.pins.get(id)! }))
  return byHostOf(placeBetween(others, ids, at, now), 'pins', hostOf)
}

/**
 * Puts `ids` at `at` of the others in `list`, which is in the order the page shows. A page that
 * went by another order until now keeps what it shows: each gets the place it has.
 */
export function orderChanges(
  list: readonly ArtifactSummary[],
  ids: readonly string[],
  at: number,
  custom: boolean,
  shelved: Shelved,
  hostOf: HostOf,
  now: number,
): Changes {
  const moved = new Set(ids)
  const others = list.filter((artifact) => !moved.has(artifact.id))
  const places = custom
    ? placeBetween(
        others.map((artifact) => ({ id: artifact.id, rank: shelved.rank(artifact) })),
        ids,
        at,
        -now,
      )
    : numbered(
        [
          ...others.slice(0, at).map((artifact) => artifact.id),
          ...ids,
          ...others.slice(at).map((artifact) => artifact.id),
        ],
        -now,
      )
  return byHostOf(places, 'ranks', hostOf)
}

/** Whether the hosts of some of `ids` are too old to keep them; the ones that can. */
export function splitOlder(
  ids: readonly string[],
  older: readonly string[],
  hostOf: HostOf,
): { able: string[]; older: string[] } {
  const able: string[] = []
  const not: string[] = []
  for (const id of ids) (older.includes(hostOf(id) ?? '') ? not : able).push(id)
  return { able, older: not }
}
