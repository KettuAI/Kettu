// A picture of a message as something to use again: read from where the thread keeps it, copied,
// or dragged into a composer.

import type { CarriedMedia } from '@shared/media'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { readMedia } from '@renderer/lib/media-bytes'
import { base64Bytes } from './carried'
import { openMedia } from './grants'
import type { ViewerSource } from './viewer-items'

export interface MessagePictureRef {
  source: ViewerSource
  /** The session whose thread holds it, by which its host lets it be read. */
  sessionId: string | null
  projectPath: string | null
  /** Null for a picture the thread carries without a name. */
  name: string | null
  /** A small copy to show while the picture is read. */
  thumb?: string | null
}

/** A picture as it was read: a file by its media URL, anything else by its bytes. */
export interface ReadPicture {
  media: string | CarriedMedia
  mimeType: string
}

const gone = () => new Error(i18n.t('session:media.pictureGone'))
const bareType = (mimeType: string) => (mimeType.split(';')[0] ?? '').trim().toLowerCase()

/** Reads a picture on the host that has it; the error says why it cannot be had. */
export async function readPicture(picture: MessagePictureRef): Promise<ReadPicture> {
  const { source, sessionId, projectPath } = picture
  const name = picture.name ?? i18n.t('session:viewer.image')
  const carried = (bytes: Uint8Array, mimeType: string): ReadPicture => ({
    media: { bytes, mimeType, name },
    mimeType: bareType(mimeType),
  })
  if (source.kind === 'bytes') return carried(base64Bytes(source.data), source.mimeType)
  if (source.kind === 'file' || source.kind === 'grant') {
    let grant = source.kind === 'grant' ? source.grant : null
    if (source.kind === 'file') {
      if (!projectPath || !sessionId) throw gone()
      // Asked again, since the file may have gone after it was shown.
      const result = await openMedia(projectPath, source.path, sessionId, {
        revalidate: true,
        priority: 'high',
      })
      grant = result.kind === 'granted' ? result.grant : null
    }
    if (!grant || grant.kind !== 'image') throw gone()
    if (grant.tooLarge) throw new Error(i18n.t('composer:attachments.imageTooLarge'))
    return { media: grant.url, mimeType: bareType(grant.mimeType) }
  }
  const hash = source.kind === 'stored' ? source.hash : source.attachment.blob
  try {
    if (hash && sessionId) {
      const { bytes, mimeType } = await host('sessions.blob', { sessionId, hash })
      return carried(new Uint8Array(bytes), mimeType)
    }
    if (source.kind !== 'attachment') throw gone()
    const { bytes, mimeType } = await host('attachments.read', { id: source.attachment.id })
    return carried(new Uint8Array(bytes), mimeType)
  } catch (error) {
    if (errorCode(error) === 'not_found') throw gone()
    throw error
  }
}

/** The picture's own bytes, unchanged, as a file a composer takes. */
export async function pictureFile(picture: MessagePictureRef): Promise<File> {
  const { media, mimeType } = await readPicture(picture)
  const name = picture.name ?? ''
  if (typeof media !== 'string') {
    return new File([new Uint8Array(media.bytes)], name, { type: mimeType })
  }
  const bytes = await readMedia(media).catch(() => {
    throw new Error(i18n.t('session:media.pictureUnread'))
  })
  return new File([new Uint8Array(bytes)], name, { type: mimeType })
}

/** Why a picture could not be added to a message. */
export const pictureError = (error: unknown): string =>
  i18n.t('session:media.addFailed', { message: errorMessage(error) })

/** Marks a drag of a message's picture; the picture itself stays in this window. */
export const PICTURE_DRAG_TYPE = 'application/x-kettu-picture'

let dragged: MessagePictureRef | null = null

export function startPictureDrag(data: DataTransfer, picture: MessagePictureRef): void {
  dragged = picture
  data.setData(PICTURE_DRAG_TYPE, '1')
  data.effectAllowed = 'copy'
}

export function endPictureDrag(): void {
  dragged = null
}

/** The message picture a drag carries, or null for any other drag. */
export function draggedPicture(data: DataTransfer | null): MessagePictureRef | null {
  return data?.types.includes(PICTURE_DRAG_TYPE) ? dragged : null
}

type AddPicture = (picture: MessagePictureRef) => void

/** The composers that take pictures now, by draft; the last one opened is the one shown. */
const composers = new Map<string, AddPicture[]>()

export function takePictures(draft: string, add: AddPicture): () => void {
  composers.set(draft, [...(composers.get(draft) ?? []), add])
  return () => {
    const left = (composers.get(draft) ?? []).filter((other) => other !== add)
    if (left.length > 0) composers.set(draft, left)
    else composers.delete(draft)
  }
}

/** Adds a picture to the composer of `draft`; false when none takes one now. */
export function addPictureTo(draft: string, picture: MessagePictureRef): boolean {
  const add = composers.get(draft)?.at(-1)
  add?.(picture)
  return add !== undefined
}
