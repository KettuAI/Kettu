// What the viewer does with a media item: copy the picture, save a copy, show the file. A file is
// named by its media URL and resolved through the grants; carried media arrives as its bytes.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  app,
  type BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  nativeImage,
  shell,
} from 'electron'
import {
  CARRIED_MEDIA_BYTES,
  DOCX_TYPE,
  XLS_TYPE,
  PPTX_TYPE,
  XLSX_TYPE,
  type CarriedMedia,
  type MediaType,
} from '@shared/media'
import { safeName } from '@shared/file-name'
import { copyExportFileAtomic, writeExportFileAtomic } from './export-write'
import type { HostMedia } from './host-media'
import { t } from './i18n'
import { grantedFile, type MediaGrants } from './media'
import { rasterizeImageToPng, type RasterSize } from './media-rasterize'

const MIME_TYPE = /^(?:image|audio|video)\/[\w.+-]{1,100}$/
const NATIVE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg'])
const NAME_MAX_CHARS = 255

const EXTENSIONS: Record<MediaType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/webm': 'weba',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'application/pdf': 'pdf',
  [DOCX_TYPE]: 'docx',
  [XLSX_TYPE]: 'xlsx',
  [XLS_TYPE]: 'xls',
  [PPTX_TYPE]: 'pptx',
}

/** Media the thread carries, from the renderer: untrusted input, checked. */
export function carriedMedia(value: unknown): CarriedMedia {
  if (typeof value !== 'object' || value === null) throw new Error('Not a media item')
  const { bytes, mimeType, name } = value as Record<string, unknown>
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error('Carried media needs its bytes')
  }
  if (bytes.byteLength > CARRIED_MEDIA_BYTES) throw new Error(t('media.carriedTooLarge'))
  if (typeof mimeType !== 'string' || !MIME_TYPE.test(mimeType)) {
    throw new Error('Carried media needs an image, audio or video type')
  }
  if (typeof name !== 'string' || name.length > NAME_MAX_CHARS || name.includes('\0')) {
    throw new Error(`A media name is a string of at most ${NAME_MAX_CHARS} characters`)
  }
  return { bytes, mimeType, name }
}

/** The name a save of carried media suggests, with the extension its type takes. */
export function savedName({ name, mimeType }: Pick<CarriedMedia, 'name' | 'mimeType'>): string {
  const extension = EXTENSIONS[mimeType as MediaType]
  const base = safeName(name, mimeType.slice(0, mimeType.indexOf('/')))
  if (!extension || base.toLowerCase().endsWith(`.${extension}`)) return base
  return `${base}.${extension}`
}

/** The most of another host's picture a copy reads from it. */
const COPIED_HOST_BYTES = 128 * 1024 * 1024

export interface CopyImageDeps {
  rasterize?: (
    bytes: Uint8Array,
    mimeType: string,
    size: RasterSize | null,
  ) => Promise<Uint8Array | null>
  decodeNative?: (bytes: Uint8Array) => Uint8Array | null
  writePng?: (png: Uint8Array) => Promise<void>
}

/** Optional copy-image parameters from the renderer: untrusted input, validated. */
export function parseCopyImageOptions(value: unknown): { size: RasterSize | null } {
  if (value === null || value === undefined) return { size: null }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Not copy image options')
  }
  const { size } = value as Record<string, unknown>
  if (size === null || size === undefined) return { size: null }
  if (typeof size !== 'object' || Array.isArray(size)) {
    throw new Error('Copy image size must be an object')
  }
  const { width, height } = size as Record<string, unknown>
  if (
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    throw new Error('Copy image size needs positive width and height')
  }
  return { size: { width, height } }
}

function defaultDecodeNative(bytes: Uint8Array): Uint8Array | null {
  const image = nativeImage.createFromBuffer(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  )
  if (image.isEmpty()) return null
  return new Uint8Array(image.toPNG())
}

async function defaultWritePng(pngBytes: Uint8Array): Promise<void> {
  const png = new Blob([new Uint8Array(pngBytes)], { type: 'image/png' })
  await clipboard.write([new ClipboardItem({ 'image/png': png })])
}

/**
 * `media:copy-image`: the picture on the clipboard, from the granted file, from another host, or
 * from the given bytes. PNG and JPEG decode directly with `nativeImage`; other image formats such
 * as SVG (including those with `<foreignObject>`) rasterize in a sandboxed offscreen window.
 */
export async function copyImage(
  source: unknown,
  grants: MediaGrants,
  hostMedia?: HostMedia,
  options: unknown = null,
  deps: CopyImageDeps = {},
): Promise<void> {
  const { size } = parseCopyImageOptions(options)
  let bytes: Uint8Array
  let mimeType: string
  const onHost = hostMedia?.byUrl(source)
  if (onHost) {
    if (!onHost.mimeType.startsWith('image/')) throw new Error(t('media.onlyPicture'))
    bytes = await hostMedia!.readAll(onHost, COPIED_HOST_BYTES)
    mimeType = onHost.mimeType
  } else if (typeof source === 'string') {
    const grant = await grantedFile(source, grants)
    if (!grant.mimeType.startsWith('image/')) throw new Error(t('media.onlyPicture'))
    bytes = await readFile(grant.path)
    mimeType = grant.mimeType
  } else {
    const carried = carriedMedia(source)
    if (!carried.mimeType.startsWith('image/')) throw new Error(t('media.onlyPicture'))
    bytes = carried.bytes
    mimeType = carried.mimeType
  }

  const pngBytes = NATIVE_IMAGE_TYPES.has(mimeType)
    ? (deps.decodeNative ?? defaultDecodeNative)(bytes)
    : await (deps.rasterize ?? rasterizeImageToPng)(bytes, mimeType, size)
  if (!pngBytes || pngBytes.byteLength === 0) throw new Error(t('media.formatNotCopied'))
  await (deps.writePng ?? defaultWritePng)(pngBytes)
}

/** `media:save-as`: a copy where the save dialog says, in Downloads at first; false if none. */
export async function saveMediaAs(
  window: BrowserWindow | null,
  source: unknown,
  grants: MediaGrants,
  hostMedia?: HostMedia,
): Promise<boolean> {
  let name: string
  let save: (to: string) => Promise<void>
  const onHost = hostMedia?.byUrl(source)
  if (onHost) {
    name = safeName(onHost.name, onHost.mimeType.slice(0, onHost.mimeType.indexOf('/')))
    save = (to) => hostMedia!.saveTo(onHost, to)
  } else if (typeof source === 'string') {
    const grant = await grantedFile(source, grants)
    name = path.basename(grant.path)
    save = (to) => copyExportFileAtomic(grant.path, to)
  } else {
    const carried = carriedMedia(source)
    name = savedName(carried)
    save = (to) => writeExportFileAtomic(to, carried.bytes)
  }
  const options: Electron.SaveDialogOptions = {
    defaultPath: path.join(app.getPath('downloads'), name),
  }
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return false
  await save(result.filePath)
  return true
}

/** `media:reveal`: the granted file, selected in the file manager and never run. */
export async function revealMedia(
  url: unknown,
  grants: MediaGrants,
  hostMedia?: HostMedia,
): Promise<void> {
  if (hostMedia?.byUrl(url)) throw new Error(onHostText())
  shell.showItemInFolder((await grantedFile(url, grants)).path)
}

/** Why a file of another host has no place in this computer's file manager or apps. */
export function onHostText(): string {
  return t('media.onHost')
}
