// Media an agent names by path, served to the renderer on a scheme of its own.

export const MEDIA_SCHEME = 'kettu-media'

/** A grant's token, 128 random bits in base32: the host of its URL, so lowercase. */
export const MEDIA_TOKEN = /^[a-z2-7]{26}$/

/** The images the first version shows; SVG only ever as an image, so none of its scripts run. */
export const MEDIA_IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/svg+xml',
] as const

export type MediaImageType = (typeof MEDIA_IMAGE_TYPES)[number]

export const MEDIA_AUDIO_TYPES = [
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/flac',
  'audio/webm',
] as const

export type MediaAudioType = (typeof MEDIA_AUDIO_TYPES)[number]

export const MEDIA_VIDEO_TYPES = [
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
] as const

export type MediaVideoType = (typeof MEDIA_VIDEO_TYPES)[number]

export const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const XLS_TYPE = 'application/vnd.ms-excel'
export const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

/** Documents the Files pane shows; the conversation never grants them. */
export const MEDIA_DOCUMENT_TYPES = [
  'application/pdf',
  DOCX_TYPE,
  XLSX_TYPE,
  XLS_TYPE,
  PPTX_TYPE,
] as const

export type MediaDocumentType = (typeof MEDIA_DOCUMENT_TYPES)[number]

export type MediaType = MediaImageType | MediaAudioType | MediaVideoType | MediaDocumentType

const MEDIA_TYPES: ReadonlySet<string> = new Set([
  ...MEDIA_IMAGE_TYPES,
  ...MEDIA_AUDIO_TYPES,
  ...MEDIA_VIDEO_TYPES,
  ...MEDIA_DOCUMENT_TYPES,
])

/** Whether a value is a type the scheme serves, as a grant from the host must carry. */
export function isMediaType(value: unknown): value is MediaType {
  return typeof value === 'string' && MEDIA_TYPES.has(value)
}

export type MediaKind = 'image' | 'audio' | 'video' | 'document'

/**
 * A file's name that nominates it as an image; its first bytes decide. An extension alone, such as
 * `.png`, names no file.
 */
export const MEDIA_IMAGE_NAME = /[^\\/]\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i
export const MEDIA_AUDIO_NAME = /[^\\/]\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|weba)$/i
export const MEDIA_VIDEO_NAME = /[^\\/]\.(mp4|m4v|webm|mov|mkv)$/i
/** A name that nominates a document; apart from `mediaKindOfName`, so no thread names one. */
export const MEDIA_DOCUMENT_NAME = /\.(pdf|docx|xlsx|xls|pptx)$/i

/** Office files over this are not parsed, so a large one cannot freeze the window. */
export const OFFICE_PREVIEW_LIMIT = 25_000_000

/** The kind a file's name nominates it as, or null when it names no media. */
export function mediaKindOfName(name: string): MediaKind | null {
  if (MEDIA_IMAGE_NAME.test(name)) return 'image'
  if (MEDIA_VIDEO_NAME.test(name)) return 'video'
  if (MEDIA_AUDIO_NAME.test(name)) return 'audio'
  return null
}

const BINARY_MEDIA_PLACEHOLDER =
  /^Showing binary file of type (?:image|audio|video)\/[a-z0-9.+-]+$/i

/**
 * Whether a read tool's sole text result is only a binary-file placeholder for media that the
 * tool card renders directly from disk (for example agy's `Showing binary file of type image/jpeg`).
 */
export function isBinaryMediaPlaceholder(text: string): boolean {
  return BINARY_MEDIA_PLACEHOLDER.test(text.trim())
}

export interface ByteRange {
  start: number
  end: number // inclusive
}

/**
 * The one range a `Range` header asks of a file of `size` bytes: `bytes=a-b`, `bytes=a-` or the
 * suffix `bytes=-n`. Null for the whole file, as for no header, a malformed one or several
 * ranges, which a server may ignore; `unsatisfiable` when the range starts past the end.
 */
export function parseRange(
  header: string | null,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  const match = header === null ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (match[1] === '' && match[2] === '')) return null
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (suffix === 0 || size === 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(match[1])
  const end = match[2] === '' ? Infinity : Number(match[2])
  if (end < start) return null
  if (start >= size) return 'unsatisfiable'
  return { start, end: Math.min(end, size - 1) }
}

export interface MediaGrant {
  url: string // kettu-media://<token>/<file name>?v=<mtime>
  kind: MediaKind
  mimeType: MediaType // from the first bytes, never the name
  size: number // bytes
  /** Last modified time on disk (ms), when known. */
  mtimeMs?: number
  /** Opaque content/stat fingerprint that changes when the file is overwritten in place. */
  version?: string
  width?: number // pixels, when the header holds them
  height?: number
  /** Too large for this client to show; it offers the file for saving instead. */
  tooLarge?: boolean
}

const OFFICE_TYPES: ReadonlySet<string> = new Set([DOCX_TYPE, XLSX_TYPE, XLS_TYPE, PPTX_TYPE])

/** Whether Kettu's own views leave a file out for its size. */
export function isTooLargeToShow(
  grant: Pick<MediaGrant, 'mimeType' | 'size' | 'tooLarge'>,
): boolean {
  if (grant.tooLarge) return true
  return OFFICE_TYPES.has(grant.mimeType) && grant.size > OFFICE_PREVIEW_LIMIT
}

/** `media.open`: a grant, or why there is none. */
export type MediaOpenResult =
  | { kind: 'granted'; grant: MediaGrant }
  | { kind: 'not_found' } // no such regular file
  | { kind: 'forbidden' } // outside the session's folder, and the thread does not name it
  | { kind: 'not_media' } // not named as media, or its bytes are no media

/**
 * A media file as `media.authorize` finds it for a device's remote host, which streams it from
 * `path` and never tells the device where it is.
 */
export interface MediaFile {
  path: string // the real path when authorized
  name: string
  kind: MediaKind
  mimeType: MediaType // from the first bytes, never the name
  size: number // bytes
  /** Last modified time on disk (ms), when known. */
  mtimeMs?: number
  /** Opaque content/stat fingerprint that changes when the file is overwritten in place. */
  version?: string
  width?: number // pixels, when the header holds them
  height?: number
}

/** `media.authorize`: the file to stream, or why there is none, as for `media.open`. */
export type MediaAuthorization =
  | { kind: 'granted'; file: MediaFile }
  | { kind: 'not_found' }
  | { kind: 'forbidden' }
  | { kind: 'not_media' }

/** What main keeps for a grant and serves on its token. */
export interface MediaGrantRecord {
  token: string
  path: string // the real path when granted; a request finds the same one or nothing
  mimeType: MediaType
  sessionId: string | null
}

/** The token of a media URL, or null when it is none. */
export function mediaUrlToken(url: string): string | null {
  const parsed = URL.parse(url)
  if (parsed?.protocol !== `${MEDIA_SCHEME}:`) return null
  return MEDIA_TOKEN.test(parsed.hostname) ? parsed.hostname : null
}

export function mediaUrl(token: string, name: string, mtimeMs: number): string {
  return `${MEDIA_SCHEME}://${token}/${encodeURIComponent(name)}?v=${Math.trunc(mtimeMs)}`
}

/** A media URL without its scheme/host or web `/media/<token>` prefix. */
export function mediaUrlVersion(url: string): string {
  if (url.startsWith('/media/')) return url.replace(/^\/media\/[^/]+/, '')
  return url.replace(/^[^:]*:\/\/[^/]*/, '')
}

/**
 * A version key for a grant that stays equal across re-grants of an unchanged file and changes
 * when the file is overwritten in place.
 */
export function mediaGrantVersion(grant: MediaGrant): string {
  if (grant.version !== undefined) return `${grant.mimeType}\0${grant.version}`
  if (grant.mtimeMs !== undefined) {
    return `${grant.mimeType}\0${grant.size}\0${grant.mtimeMs}\0${grant.width ?? ''}\0${grant.height ?? ''}`
  }
  return `${grant.mimeType}\0${grant.size}\0${grant.width ?? ''}\0${grant.height ?? ''}\0${mediaUrlVersion(grant.url)}`
}

/** Whether two grants describe the same unchanged version of a file on disk. */
export function sameMediaGrant(a: MediaGrant, b: MediaGrant): boolean {
  return (
    a.kind === b.kind &&
    a.mimeType === b.mimeType &&
    a.size === b.size &&
    a.width === b.width &&
    a.height === b.height &&
    Boolean(a.tooLarge) === Boolean(b.tooLarge) &&
    mediaGrantVersion(a) === mediaGrantVersion(b)
  )
}

/** The most bytes of carried media main takes for one copy or save. */
export const CARRIED_MEDIA_BYTES = 20 * 1024 * 1024

/** Media the thread carries as bytes, for a copy or a save; `name` is what a save suggests. */
export interface CarriedMedia {
  bytes: Uint8Array
  mimeType: string
  name: string
}

/** Optional parameters for copying a picture to the clipboard. */
export interface CopyImageOptions {
  /** Target CSS pixel dimensions when rasterizing a vector image such as SVG. */
  size?: { width: number; height: number } | null
}
