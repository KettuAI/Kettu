// How the user keeps their artifacts: the folders, which artifact is in which, the pinned ones and
// an order of their own. It lies on the computer the artifacts live on, beside their records rather
// than in them, so nothing an agent or an older client reads of an artifact changes with it. A page
// of several computers' artifacts shows the folders of one name as one.

import { ARTIFACT_ID } from './artifacts'
import { normalizeProjectGroupNameKey } from './project-groups'

export const ARTIFACT_FOLDER_NAME_CHARS = 60
export const MAX_ARTIFACT_FOLDERS = 500
/** Changes of one call, above every artifact a page can select. */
export const MAX_SHELF_CHANGES = 20_000

const FOLDER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export interface ArtifactFolder {
  id: string
  name: string
  /** Its place among the folders, the lowest first. */
  rank: number
}

export interface ArtifactShelf {
  /** In their order. */
  folders: ArtifactFolder[]
  /** The folder of each artifact that is in one. */
  members: Record<string, string>
  /** The pinned artifacts and the place of each, the lowest first. */
  pins: Record<string, number>
  /** The places the user gave artifacts; one without has that of when it was made (`rankOf`). */
  ranks: Record<string, number>
}

/**
 * What a change sets, each entry by itself, and null what it takes away. Setting the same twice
 * changes nothing, and two devices that change different artifacts never undo each other.
 */
export interface ArtifactShelfPatch {
  folders?: Record<string, { name: string; rank: number } | null>
  members?: Record<string, string | null>
  pins?: Record<string, number | null>
  ranks?: Record<string, number | null>
}

export const EMPTY_SHELF: ArtifactShelf = { folders: [], members: {}, pins: {}, ranks: {} }

export function isArtifactFolderId(value: unknown): value is string {
  return typeof value === 'string' && FOLDER_ID.test(value)
}

/** A folder's name as it is kept: on one line, without space around it; null for none. */
export function artifactFolderName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.replace(/\s+/g, ' ').trim()
  return name === '' || [...name].length > ARTIFACT_FOLDER_NAME_CHARS ? null : name
}

/** What folders of one name share, however each writes it: several computers' show as one. */
export function folderNameKey(name: string): string {
  return normalizeProjectGroupNameKey(name)
}

const byRank = (a: ArtifactFolder, b: ArtifactFolder): number =>
  a.rank - b.rank || (a.id < b.id ? -1 : 1)

/** The entries of `from` with the changes made; the same object when there are none. */
function patched<T>(
  from: Record<string, T>,
  changes: Record<string, T | null> | undefined,
): Record<string, T> {
  const entries = changes ? Object.entries(changes) : []
  if (entries.length === 0) return from
  const next = { ...from }
  for (const [id, value] of entries) {
    if (value === null) delete next[id]
    else next[id] = value
  }
  return next
}

/** The shelf with a change made. A folder taken away lets go of its artifacts. */
export function applyShelfPatch(shelf: ArtifactShelf, patch: ArtifactShelfPatch): ArtifactShelf {
  let { folders } = shelf
  let members = patched(shelf.members, patch.members)
  if (patch.folders && Object.keys(patch.folders).length > 0) {
    const byId = new Map(folders.map((folder) => [folder.id, folder]))
    for (const [id, value] of Object.entries(patch.folders)) {
      if (value === null) byId.delete(id)
      else byId.set(id, { id, name: value.name, rank: value.rank })
    }
    folders = [...byId.values()].sort(byRank)
  }
  if (patch.folders || patch.members) {
    const known = new Set(folders.map((folder) => folder.id))
    const stray = Object.keys(members).filter((id) => !known.has(members[id]!))
    if (stray.length > 0)
      members = patched(members, Object.fromEntries(stray.map((s) => [s, null])))
  }
  return {
    folders,
    members,
    pins: patched(shelf.pins, patch.pins),
    ranks: patched(shelf.ranks, patch.ranks),
  }
}

/** What takes `patch` back, from the shelf as it was before it. */
export function invertShelfPatch(
  shelf: ArtifactShelf,
  patch: ArtifactShelfPatch,
): ArtifactShelfPatch {
  const was = <T>(from: Record<string, T>, changes: object | undefined): Record<string, T | null> =>
    Object.fromEntries(Object.keys(changes ?? {}).map((id) => [id, from[id] ?? null]))
  const folders = Object.fromEntries(
    shelf.folders.map(({ id, name, rank }) => [id, { name, rank }]),
  )
  const gone = new Set(
    Object.entries(patch.folders ?? {}).flatMap(([id, value]) => (value === null ? [id] : [])),
  )
  return {
    folders: was(folders, patch.folders),
    members: {
      ...Object.fromEntries(Object.entries(shelf.members).filter(([, folder]) => gone.has(folder))),
      ...was(shelf.members, patch.members),
    },
    pins: was(shelf.pins, patch.pins),
    ranks: was(shelf.ranks, patch.ranks),
  }
}

function numbers(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, number] =>
        ARTIFACT_ID.test(entry[0]) && typeof entry[1] === 'number' && Number.isFinite(entry[1]),
    ),
  )
}

/** Reads a kept or received shelf leniently: what does not parse is left out. */
export function parseArtifactShelf(raw: unknown): ArtifactShelf {
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const folders = new Map<string, ArtifactFolder>()
  for (const item of Array.isArray(o.folders) ? (o.folders as unknown[]) : []) {
    const { id, name, rank } = (item ?? {}) as Record<string, unknown>
    const kept = artifactFolderName(name)
    if (!isArtifactFolderId(id) || kept === null) continue
    folders.set(id, {
      id,
      name: kept,
      rank: typeof rank === 'number' && Number.isFinite(rank) ? rank : 0,
    })
  }
  const members: Record<string, string> = {}
  if (typeof o.members === 'object' && o.members !== null) {
    for (const [id, folder] of Object.entries(o.members as Record<string, unknown>)) {
      if (ARTIFACT_ID.test(id) && typeof folder === 'string' && folders.has(folder)) {
        members[id] = folder
      }
    }
  }
  return {
    folders: [...folders.values()].sort(byRank),
    members,
    pins: numbers(o.pins),
    ranks: numbers(o.ranks),
  }
}

/** An artifact's place in the user's own order: the one given, else by when it was made. */
export function rankOf(
  shelf: ArtifactShelf | undefined,
  artifact: { id: string; createdAt: number },
): number {
  return shelf?.ranks[artifact.id] ?? -artifact.createdAt
}

/** The space between two places when a list is numbered anew. */
const RANK_STEP = 1000
/** Places closer than this leave no room for one between them. */
const RANK_ROOM = 0.01

/**
 * The places that put `moved` at index `at` of `list`, which is in its order and without them: one
 * each between its neighbours, or a new one for every item when they leave no room. `from` is the
 * first place of a list numbered anew.
 */
export function placeBetween(
  list: readonly { id: string; rank: number }[],
  moved: readonly string[],
  at: number,
  from: number,
): Record<string, number> {
  const before = list[at - 1]?.rank
  const after = list[at]?.rank
  const low = before ?? (after === undefined ? from : after - RANK_STEP * (moved.length + 1))
  const high = after ?? low + RANK_STEP * (moved.length + 1)
  const step = (high - low) / (moved.length + 1)
  if (step >= RANK_ROOM) {
    return Object.fromEntries(moved.map((id, i) => [id, low + step * (i + 1)]))
  }
  const order = [
    ...list.slice(0, at).map((item) => item.id),
    ...moved,
    ...list.slice(at).map((item) => item.id),
  ]
  return numbered(order, from)
}

/** A place for each of `ids` in their order, the first at `from`. */
export function numbered(ids: readonly string[], from: number): Record<string, number> {
  return Object.fromEntries(ids.map((id, i) => [id, from + i * RANK_STEP]))
}
