// The pictures a tool call carries or names, which its folded row shows as thumbnails.

import { drawingCall, type ToolDrawing } from '@shared/drawing'
import { mediaKindOfName } from '@shared/media'
import type { ThreadEntry, ToolEntry } from '@shared/thread'
import type { CarriedImageRef } from '../media/carried-image'
import { onMediaCacheInvalidate } from '../media/grants'
import { toolMedia } from '../media/named'
import { fileKey, refKey } from '../media/viewer-items'

/** How many thumbnails a folded row shows; the rest are counted. */
export const MAX_THUMBS = 3
/** Caps backwards fallback probing when a folded row names many deleted image files. */
export const MAX_THUMB_CANDIDATES = 12
const MAX_GONE_THUMBS = 2000
const EMPTY_ROW_PICTURES: RowPicture[] = []

const entryPicturesCache = new WeakMap<ToolEntry, Map<string, RowPicture[]>>()
const goneThumbs = new Map<string, { sessionId: string; projectPath: string | null }>()

onMediaCacheInvalidate((event) => {
  if (event.kind === 'all') {
    goneThumbs.clear()
    return
  }
  if (event.kind === 'session') {
    for (const [key, entry] of goneThumbs) {
      if (entry.sessionId === event.sessionId) goneThumbs.delete(key)
    }
    return
  }
  for (const [key, entry] of goneThumbs) {
    if (entry.projectPath === event.projectPath) goneThumbs.delete(key)
  }
})

export function goneThumbKey(
  sessionId: string,
  projectPath: string | null | undefined,
  pictureKey: string,
): string {
  return `${sessionId}\0${projectPath ?? ''}\0${pictureKey}`
}

export function isGoneThumb(
  sessionId: string,
  projectPath: string | null | undefined,
  pictureKey: string,
): boolean {
  return goneThumbs.has(goneThumbKey(sessionId, projectPath, pictureKey))
}

export function rememberGoneThumb(
  sessionId: string,
  projectPath: string | null | undefined,
  pictureKey: string,
): void {
  const normalizedProject = projectPath ?? null
  const key = goneThumbKey(sessionId, normalizedProject, pictureKey)
  goneThumbs.delete(key)
  goneThumbs.set(key, { sessionId, projectPath: normalizedProject })
  while (goneThumbs.size > MAX_GONE_THUMBS) {
    const oldest = goneThumbs.keys().next().value
    if (oldest === undefined) break
    goneThumbs.delete(oldest)
  }
}

/** Selects up to `MAX_THUMBS` visible thumbnails from a bounded trailing candidate window. */
export function selectRowThumbs(
  pictures: readonly RowPicture[],
  sessionId: string,
  projectPath: string | null | undefined,
  localGone?: ReadonlySet<string>,
): { shown: RowPicture[]; more: number } {
  const tail =
    pictures.length > MAX_THUMB_CANDIDATES ? pictures.slice(-MAX_THUMB_CANDIDATES) : pictures
  const usable = tail.filter((picture) => {
    const scoped = goneThumbKey(sessionId, projectPath, picture.key)
    return !localGone?.has(scoped) && !goneThumbs.has(scoped)
  })
  const shown = usable.slice(-MAX_THUMBS)
  const more = shown.length > 0 ? pictures.length - tail.length + (usable.length - shown.length) : 0
  return { shown, more }
}

/** A picture by the key the viewer knows it by, the same as in the call's details. */
export type RowPicture =
  | { kind: 'ref'; key: string; entryId: string; index: number; image: CarriedImageRef }
  | { kind: 'file'; key: string; entryId: string; path: string }

/** A call's pictures in the order its details show them: those it carries, else the files it names. */
export function entryPictures(entry: ToolEntry, workspaceRoot?: string | null): RowPicture[] {
  if (entry.content.length === 0 && entry.locations.length === 0) return EMPTY_ROW_PICTURES
  const rootKey = workspaceRoot || ''
  let byRoot = entryPicturesCache.get(entry)
  const cached = byRoot?.get(rootKey)
  if (cached) return cached
  const carried = entry.content.flatMap((content, index): RowPicture[] =>
    content.type === 'ref' && content.ref.kind === 'image'
      ? [
          {
            kind: 'ref',
            key: refKey(entry.id, index),
            entryId: entry.id,
            index,
            image: content.ref,
          },
        ]
      : [],
  )
  const named = toolMedia(entry, workspaceRoot)
    .filter((path) => mediaKindOfName(path) === 'image')
    .map((path): RowPicture => ({
      kind: 'file',
      key: fileKey(entry.id, path, workspaceRoot),
      entryId: entry.id,
      path,
    }))
  const result = [...carried, ...named]
  if (!byRoot) {
    byRoot = new Map()
    entryPicturesCache.set(entry, byRoot)
  }
  byRoot.set(rootKey, result)
  return result
}

/** The picture a call makes: as the host follows it, or in a thread from before it did, by its name. */
export function drawingOfEntry(entry: DrawingFields): ToolDrawing | null {
  if (entry.drawing) return entry.drawing
  const cached = namedDrawings.get(entry)
  if (cached !== undefined) return cached
  const call = entry.status === 'completed' ? drawingCall(entry) : null
  const drawing: ToolDrawing | null = call?.certain ? { state: 'done', ...call.facts } : null
  namedDrawings.set(entry, drawing)
  return drawing
}

type DrawingFields = Pick<ToolEntry, 'title' | 'toolKind'> &
  Partial<Pick<ToolEntry, 'rawInput' | 'description' | 'status' | 'drawing'>>

const namedDrawings = new WeakMap<DrawingFields, ToolDrawing | null>()

/** Whether a call's pictures show below its row instead of as thumbnails at its end. */
export function showsDrawn(entry: ThreadEntry | undefined): entry is ToolEntry {
  if (entry?.kind !== 'tool' || entry.permission) return false
  const state = drawingOfEntry(entry)?.state
  return state !== undefined && state !== 'left'
}

/** How many pictures a call made. */
export function drawnCount(entry: ToolEntry): number {
  return drawingOfEntry(entry)?.state === 'done' ? entryPictures(entry).length : 0
}

/** A place below a run's steps: the picture that is being made, was made or failed. */
export interface DrawnTile {
  /** Its call and its place in it, which stay when the picture comes. */
  key: string
  entryId: string
  state: 'drawing' | 'done' | 'failed'
  picture: RowPicture | null
  prompt?: string
  reason?: string
  ratio?: number
  server: string | null
}

/** The places of a run's pictures, in the order their calls were made. */
export function drawnTiles(
  entries: readonly (ThreadEntry | undefined)[],
  workspaceRoot?: string | null,
): DrawnTile[] {
  return entries.flatMap((entry): DrawnTile[] => {
    if (!showsDrawn(entry)) return []
    const { state, prompt, reason, ratio, server, count = 1 } = drawingOfEntry(entry)!
    if (state === 'left') return []
    const tile = (at: number, now: DrawnTile['state'], picture: RowPicture | null): DrawnTile => ({
      key: `${entry.id}:${at}`,
      entryId: entry.id,
      state: now,
      picture,
      server: server ?? null,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(ratio !== undefined ? { ratio } : {}),
      ...(now === 'failed' && reason !== undefined ? { reason } : {}),
    })
    if (state === 'failed') return [tile(0, 'failed', null)]
    const made = entryPictures(entry, workspaceRoot).map((one, at) => tile(at, 'done', one))
    if (state === 'done') return made
    const open = Math.max(0, count - made.length)
    return [...made, ...Array.from({ length: open }, (_, n) => tile(made.length + n, state, null))]
  })
}

/** The pictures of a row's steps in thread order; a thought has none. */
export function stepPictures(
  entries: readonly (ThreadEntry | undefined)[],
  workspaceRoot?: string | null,
): RowPicture[] {
  return entries.flatMap((entry) =>
    entry?.kind === 'tool' ? entryPictures(entry, workspaceRoot) : [],
  )
}

/**
 * The thumbnails at the end of a run's line: the trailing pictures of its steps, without those its
 * tools made, which show below it. Stops once `MAX_THUMB_CANDIDATES` are found.
 */
export function trailingPictures(
  entries: readonly (ThreadEntry | undefined)[],
  workspaceRoot?: string | null,
): RowPicture[] {
  const reversed: RowPicture[][] = []
  let count = 0
  for (let i = entries.length - 1; i >= 0 && count < MAX_THUMB_CANDIDATES; i--) {
    const entry = entries[i]
    if (entry?.kind !== 'tool' || showsDrawn(entry)) continue
    const found = entryPictures(entry, workspaceRoot)
    if (found.length === 0) continue
    reversed.push(found)
    count += found.length
  }
  return reversed.reverse().flat()
}
