// The pictures a tool call carries or names, which its folded row shows as thumbnails.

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

const IMAGE_GENERATION_TITLES = new Set(['generate image', '生成图片'])
const IMAGE_GENERATION_RE =
  /(?:^|[\s:·/_-])(image[_-]?generation|generate[_-]?image)(?:$|[\s:·/_-])/i

/** Whether an entry is a completed image-generation tool call whose outputs should surface inline. */
export function isCompletedImageGenerationTool(entry: ThreadEntry | undefined): entry is ToolEntry {
  if (!entry || entry.kind !== 'tool' || entry.status !== 'completed') return false
  if (entry.toolKind !== 'other') return false
  const title = entry.title.trim()
  if (!title) return false
  return IMAGE_GENERATION_TITLES.has(title.toLowerCase()) || IMAGE_GENERATION_RE.test(title)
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
 * Splits a run's pictures into ordinary trailing thumbnails and completed `imageGeneration`
 * outputs, preserving thread order in each list. Scans backwards and stops extracting ordinary
 * tool media once `MAX_THUMB_CANDIDATES` trailing ordinary pictures are found while still
 * surfacing every completed image-generation tool output.
 */
export function splitStepPictures(
  entries: readonly (ThreadEntry | undefined)[],
  workspaceRoot?: string | null,
): { pictures: RowPicture[]; generated: RowPicture[] } {
  const ordinaryReversed: RowPicture[][] = []
  let ordinaryCount = 0
  const generatedReversed: RowPicture[][] = []
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry?.kind !== 'tool') continue
    if (isCompletedImageGenerationTool(entry)) {
      const found = entryPictures(entry, workspaceRoot)
      if (found.length > 0) generatedReversed.push(found)
      continue
    }
    if (ordinaryCount >= MAX_THUMB_CANDIDATES) continue
    const found = entryPictures(entry, workspaceRoot)
    if (found.length === 0) continue
    ordinaryReversed.push(found)
    ordinaryCount += found.length
  }
  const pictures: RowPicture[] = []
  for (let i = ordinaryReversed.length - 1; i >= 0; i--) {
    pictures.push(...ordinaryReversed[i]!)
  }
  const generated: RowPicture[] = []
  for (let i = generatedReversed.length - 1; i >= 0; i--) {
    generated.push(...generatedReversed[i]!)
  }
  return { pictures, generated }
}
