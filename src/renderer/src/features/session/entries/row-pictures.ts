// The pictures a tool call carries or names, which its folded row shows as thumbnails.

import { mediaKindOfName } from '@shared/media'
import type { ThreadEntry, ToolEntry } from '@shared/thread'
import type { CarriedImageRef } from '../media/carried-image'
import { toolMedia } from '../media/named'
import { fileKey, refKey } from '../media/viewer-items'

/** A picture by the key the viewer knows it by, the same as in the call's details. */
export type RowPicture =
  | { kind: 'ref'; key: string; entryId: string; index: number; image: CarriedImageRef }
  | { kind: 'file'; key: string; entryId: string; path: string }

/** A call's pictures in the order its details show them: those it carries, else the files it names. */
export function entryPictures(entry: ToolEntry, workspaceRoot?: string | null): RowPicture[] {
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
  return [...carried, ...named]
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
 * outputs, preserving thread order in each list.
 */
export function splitStepPictures(
  entries: readonly (ThreadEntry | undefined)[],
  workspaceRoot?: string | null,
): { pictures: RowPicture[]; generated: RowPicture[] } {
  const pictures: RowPicture[] = []
  const generated: RowPicture[] = []
  for (const entry of entries) {
    if (entry?.kind !== 'tool') continue
    const found = entryPictures(entry, workspaceRoot)
    if (found.length === 0) continue
    if (isCompletedImageGenerationTool(entry)) generated.push(...found)
    else pictures.push(...found)
  }
  return { pictures, generated }
}
