// A composer's attachments: adding pasted images and long pasted texts, picked, pasted or dropped
// files and folders, and the project's files and folders an `@` mention names, through the host,
// removing them, keeping them with the draft across a restart, and the content refs a message
// carries. In another host's session, what comes from this computer goes up as bytes, as the web
// client sends it, since that host reads nothing on this disk.

import {
  ATTACHMENT_BYTES,
  ATTACHMENT_LIMIT,
  attachmentPromptParts,
  PASTED_TEXT_CHARS,
  PROMPT_BYTES,
  promptShare,
  restoreBrowserRegionNotes,
  textThumb,
  type GrantedAttachment,
} from '@shared/attachments'
import { MAX_BROWSER_NOTE_CHARS } from '@shared/browser'
import {
  putBackAt,
  resolveRemoteFileAttachmentPath,
  resolveRemoteFolderAttachmentPath,
} from '@shared/composer-attachments'
import { resolveProjectRelativeAttachmentPath } from '@shared/composer-restore'
import type { Platform } from '@shared/platform'
import { BROWSER_ATTACHMENT_NOTES_FEATURE } from '@shared/remote/protocol'
import type { Attachment, UserContent } from '@shared/thread'
import { fileUrlPath } from '@renderer/lib/format'
import {
  attachmentHost,
  errorCode,
  errorMessage,
  host,
  hostAt,
  learnAttachmentHost,
} from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import type { Incoming } from '@renderer/features/files/upload'
import { hostPlatform } from '@renderer/lib/platform'
import {
  draftAttachments,
  findAttachmentDraft,
  patchDraftAttachment,
  setDraftAttachments,
  useAttachmentsStore,
  type DraftAttachment,
} from '@renderer/stores/attachments'
import { useBrowserStore } from '@renderer/stores/browser'
import { hostPlatformById, useHostPlatformsStore } from '@renderer/stores/host-platforms'
import { useHostsStore } from '@renderer/stores/hosts'
import { stashedAttachmentIdsByHost, stashedPrompts } from '@renderer/stores/prompt-stash'
import { useWebHostStore } from '@renderer/stores/web-host'
import { base64Bytes } from '../media/carried'
import { pictureFile, type MessagePictureRef } from '../media/picture-source'
import {
  draftIds,
  readDraftAttachments,
  writeDraftAttachments,
  type SavedAttachment,
} from './drafts'
import { prepareImage } from './image-work'
import { contentMentions, restoreDraftMentions, setDraftMentions } from './plugin-mentions'

let nextKey = 1

type AttachmentSourceHint =
  { kind: 'mention'; projectPath: string; path: string } | { kind: 'file'; file: File }

const MAX_SOURCE_HINTS = 32
const attachmentSourceHints = new Map<string, AttachmentSourceHint>()

function rememberAttachmentSourceHint(id: string, hint: AttachmentSourceHint): void {
  attachmentSourceHints.delete(id)
  attachmentSourceHints.set(id, hint)
  if (attachmentSourceHints.size > MAX_SOURCE_HINTS) {
    const oldest = attachmentSourceHints.keys().next().value
    if (oldest !== undefined) attachmentSourceHints.delete(oldest)
  }
}

/** A request on the host named, null being this computer's, which `host` routes to. */
const on: typeof hostAt = (hostId, method, params) =>
  hostId === null ? host(method, params) : hostAt(hostId, method, params)

/** The images a paste carries, unless it is table or multi-line text that also has a picture. */
export function pastedImages(data: DataTransfer, plainText?: string): File[] {
  const images = [...data.files].filter((file) => file.type.startsWith('image/'))
  if (images.length === 0) return []
  // A spreadsheet's copy holds its cells as text and a picture of them; the text is what is meant.
  const text = plainText ?? data.getData('text/plain')
  return /[\t\n]/.test(text) ? [] : images
}

/**
 * Adds pasted images to a composer, as "Image 1", "Image 2", in the order pasted, on the host
 * `hostId` names, null being this computer. Returns how many did not fit under the limit.
 */
export function attachImages(draft: string, files: readonly File[], hostId: string | null): number {
  const items = draftAttachments(draft)
  const room = Math.max(0, ATTACHMENT_LIMIT - items.length)
  const taken = files.slice(0, room)
  let number = nextNumber(items, 'composer:attachments.imageName')
  const added: DraftAttachment[] = taken.map((file) => ({
    key: `a${nextKey++}`,
    name: i18n.t('composer:attachments.imageName', { number: number++ }),
    kind: 'image',
    status: 'adding',
    attachment: null,
    thumb: null,
    size: file.size,
    pixels: null,
    scaled: null,
    error: null,
  }))
  setDraftAttachments(draft, [...items, ...added])
  added.forEach((item, i) => void addImage(draft, item, taken[i]!, hostId))
  return files.length - taken.length
}

/**
 * Adds a still of the session's own browser page, named after its site: the still the pane shows
 * while an overlay covers the page, else a capture. Returns how many did not fit under the limit;
 * throws when there was no page to capture.
 */
export async function attachBrowserPage(
  draft: string,
  sessionId: string,
  url: string | null,
  hostId: string | null,
): Promise<number> {
  const still = useBrowserStore.getState().stills[sessionId]
  const bytes = still
    ? base64Bytes(still.slice(still.indexOf(',') + 1))
    : await window.kettu.browser.capture(sessionId)
  if (!bytes) throw new Error(i18n.t('composer:attachments.screenshotFailed'))
  const name = screenshotName(
    url,
    draftAttachments(draft).map((item) => item.name),
  )
  // A File takes bytes on an ArrayBuffer of their own.
  const file = new File([new Uint8Array(bytes)], name, { type: 'image/png' })
  return attachFiles(draft, [file], hostId)
}

/** A captured region takes the same tile, size limits and image upload as a pasted picture. */
export function attachBrowserRegion(
  draft: string,
  url: string,
  bytes: Uint8Array,
  hostId: string | null,
): DraftAttachment | null {
  const items = draftAttachments(draft)
  if (items.length >= ATTACHMENT_LIMIT) return null
  const name = screenshotName(
    url,
    items.map((item) => item.name),
  )
  const file = new File([new Uint8Array(bytes)], name, { type: 'image/png' })
  const item = {
    ...addingTile(name, file.size, false),
    kind: 'image' as const,
    browserCapture: true as const,
  }
  setDraftAttachments(draft, [...items, item])
  void addImage(draft, item, file, hostId)
  return item
}

export function setDraftRegionNote(draft: string, key: string, note: string): void {
  patchDraftAttachment(draft, key, {
    browserNote: note.replaceAll('\0', '').slice(0, MAX_BROWSER_NOTE_CHARS) || undefined,
  })
}

/**
 * A browser still's name, one word so an `@` mention can name it: `screenshot-<host>.png`,
 * numbered when the draft already holds that name, since a mention names the first of a name.
 */
export function screenshotName(url: string | null, taken: readonly string[] = []): string {
  const site = url ? URL.parse(url)?.host.replaceAll(':', '-') : ''
  const base = site ? `screenshot-${site}` : 'screenshot'
  let name = `${base}.png`
  for (let number = 2; taken.includes(name); number++) name = `${base}-${number}.png`
  return name
}

/** The next number of a numbered name in a draft: one past the highest it holds. */
function nextNumber(
  items: readonly DraftAttachment[],
  key: 'composer:attachments.imageName' | 'composer:attachments.pastedTextName',
): number {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const [before = '', after = ''] = i18n.t(key, { number: '\u0000' }).split('\u0000')
  const pattern = new RegExp(`^${escape(before)}(\\d+)${escape(after)}$`)
  let highest = 0
  for (const item of items) {
    const match = pattern.exec(item.name)
    if (match) highest = Math.max(highest, Number(match[1]))
  }
  return highest + 1
}

async function addImage(
  draft: string,
  item: DraftAttachment,
  file: File,
  hostId: string | null,
): Promise<void> {
  try {
    const image = await prepareImage(file)
    const currentDraft = resolveAttachmentDraft(draft, item.key)
    if (!currentDraft) return
    patchDraftAttachment(currentDraft, item.key, {
      thumb: image.thumb,
      size: image.bytes.byteLength,
      pixels: { width: image.width, height: image.height },
      scaled: image.scaled,
    })
    const attachment = await on(hostId, 'attachments.add', {
      source: { bytes: image.bytes, mimeType: image.mimeType, name: item.name },
      thumb: image.thumb,
    })
    // Removed while it was being added: the host's record goes too.
    const latestDraft = resolveAttachmentDraft(currentDraft, item.key)
    if (!latestDraft) {
      await on(hostId, 'attachments.remove', { id: attachment.id }).catch((error: unknown) =>
        console.warn(`Could not remove attachment ${attachment.id}`, error),
      )
      return
    }
    patchDraftAttachment(latestDraft, item.key, { status: 'ready', attachment })
  } catch (error) {
    console.warn(`Could not attach ${item.name}`, error)
    const latestDraft = resolveAttachmentDraft(draft, item.key)
    if (latestDraft) {
      patchDraftAttachment(latestDraft, item.key, { status: 'failed', error: errorMessage(error) })
    }
  }
}

/**
 * Adds a picture of a message again, from the bytes the thread keeps. Returns how many did not fit
 * under the limit: 1 when the composer is full. Throws when the picture cannot be read, leaving
 * no tile, since there is nothing to send or to try again.
 */
export async function attachPicture(
  draft: string,
  picture: MessagePictureRef,
  hostId: string | null,
): Promise<number> {
  const items = draftAttachments(draft)
  if (items.length >= ATTACHMENT_LIMIT) return 1
  const item: DraftAttachment = {
    key: `a${nextKey++}`,
    name:
      picture.name ??
      i18n.t('composer:attachments.imageName', {
        number: nextNumber(items, 'composer:attachments.imageName'),
      }),
    kind: 'image',
    status: 'adding',
    attachment: null,
    thumb: picture.thumb ?? null,
    size: null,
    pixels: null,
    scaled: null,
    error: null,
  }
  setDraftAttachments(draft, [...items, item])
  let file: File
  try {
    file = await pictureFile(picture)
  } catch (error) {
    const latestDraft = resolveAttachmentDraft(draft, item.key)
    if (latestDraft) removeAttachment(latestDraft, item.key)
    throw error
  }
  // Agents take no SVG as an image, so it goes as the file it is, as a dropped one does.
  if (file.type === 'image/svg+xml') {
    void addBytes(draft, item, file.arrayBuffer(), file.type, hostId)
  } else {
    void addImage(draft, item, file, hostId)
  }
  return 0
}

/** The text of a paste that becomes a pasted text attachment, or null when it stays text. */
export function pastedText(data: DataTransfer, plainText?: string): string | null {
  const text = plainText ?? data.getData('text/plain')
  return text.length > PASTED_TEXT_CHARS ? text : null
}

/**
 * Adds a long paste as "Pasted text 1", "Pasted text 2", in the order pasted. Returns 1 when the
 * composer is full, and nothing is added.
 */
export function attachPastedText(draft: string, text: string, hostId: string | null): number {
  const items = draftAttachments(draft)
  if (items.length >= ATTACHMENT_LIMIT) return 1
  const bytes = new TextEncoder().encode(text)
  const item: DraftAttachment = {
    key: `a${nextKey++}`,
    name: i18n.t('composer:attachments.pastedTextName', {
      number: nextNumber(items, 'composer:attachments.pastedTextName'),
    }),
    kind: 'text',
    status: 'adding',
    attachment: null,
    thumb: textThumb(text),
    size: bytes.byteLength,
    pixels: null,
    scaled: null,
    error: null,
  }
  setDraftAttachments(draft, [...items, item])
  void addText(draft, item, bytes, hostId)
  return 0
}

/** Puts a pasted text back as text through `insert`, and removes its tile and its record. */
export function pasteAsText(
  draft: string,
  key: string,
  text: string,
  insert: (text: string) => void,
): void {
  insert(text)
  removeAttachment(draft, key)
}

function addText(
  draft: string,
  item: DraftAttachment,
  bytes: Uint8Array,
  hostId: string | null,
): Promise<void> {
  return addBytes(draft, item, bytes.buffer as ArrayBuffer, 'text/plain', hostId)
}

/** Adds a file from its bytes, as the web client sends every file, having none on the host's disk. */
async function addBytes(
  draft: string,
  item: DraftAttachment,
  bytes: ArrayBuffer | Promise<ArrayBuffer>,
  mimeType: string,
  hostId: string | null,
): Promise<void> {
  try {
    const attachment = await on(hostId, 'attachments.add', {
      source: { bytes: await bytes, mimeType, name: item.name },
      thumb: null,
    })
    // Removed while it was being added: the host's record goes too.
    const latestDraft = resolveAttachmentDraft(draft, item.key)
    if (!latestDraft) {
      void host('attachments.remove', { id: attachment.id }).catch(() => {})
      return
    }
    // 同步主机端最终判定的类型与缩略图（例如超过内联阈值的粘贴文本或大文本文件会转为 file 链接）。
    patchDraftAttachment(latestDraft, item.key, {
      status: 'ready',
      kind: attachment.type,
      thumb: attachment.thumb,
      size: attachment.size,
      attachment,
    })
  } catch (error) {
    console.warn(`Could not attach ${item.name}`, error)
    const latestDraft = resolveAttachmentDraft(draft, item.key)
    if (latestDraft) {
      patchDraftAttachment(latestDraft, item.key, { status: 'failed', error: errorMessage(error) })
    }
  }
}

// The image types the host reads as images when it is granted one; any other file is a file.
const IMAGE_NAME = /\.(png|jpe?g|gif|webp)$/i

/** A tile for a file or folder being added, in the next frame, before its grant is known. */
function addingTile(name: string, size: number | null, folder: boolean): DraftAttachment {
  return {
    key: `a${nextKey++}`,
    name,
    kind: folder ? 'folder' : IMAGE_NAME.test(name) ? 'image' : 'file',
    status: 'adding',
    attachment: null,
    thumb: null,
    size,
    pixels: null,
    scaled: null,
    error: null,
  }
}

/** How many more attachments a composer takes. */
export function attachmentRoom(draft: string): number {
  return Math.max(0, ATTACHMENT_LIMIT - draftAttachments(draft).length)
}

/**
 * Shows the system's file or folder dialog, opening in the session's folder, and adds what was
 * chosen. Returns how many did not fit under the limit. Another host's session takes files alone,
 * which the page's own picker reads.
 */
export async function pickAttachments(
  draft: string,
  kind: 'files' | 'folder',
  folder: string | null,
  hostId: string | null,
): Promise<number> {
  if (onWeb() || hostId !== null) return attachFiles(draft, await chooseFiles(), hostId)
  return addAllGranted(draft, await window.kettu.attachments.pick(kind, folder))
}

// Read when called rather than from lib/platform, so this module loads without a window.
const onWeb = (): boolean => window.kettu.client === 'web'

/** The browser's own file picker, for the web client; opened while the click that asked lasts. */
export function chooseFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.addEventListener('change', () => resolve([...(input.files ?? [])]), { once: true })
    input.addEventListener('cancel', () => resolve([]), { once: true })
    input.click()
  })
}

/**
 * Adds the files and folders a paste carries when they were copied in the file manager: every one
 * copied, granted by main, not only those the paste event holds, and none of the image or text the
 * file manager puts beside them. Null when the paste has no file on disk, so it is an image or
 * text. Resolves to how many did not fit under the limit. For another host, whose bytes come from
 * the page, only the files the paste event holds go.
 */
export function attachPastedFiles(
  draft: string,
  data: DataTransfer,
  hostId: string | null,
): Promise<number> | null {
  const files = [...data.files]
  if (files.length === 0) return null
  const pending = window.kettu.attachments.fromClipboard(files.slice(0, ATTACHMENT_LIMIT))
  if (!pending) return null
  if (hostId !== null) return pending.then(() => attachFiles(draft, files, hostId))
  return pending.then((granted) =>
    // More than fit in a message were copied, whichever of them main could grant.
    Math.max(
      addAllGranted(draft, granted),
      files.length > ATTACHMENT_LIMIT ? files.length - ATTACHMENT_LIMIT : 0,
    ),
  )
}

/** Adds granted files and folders, as many as fit. Returns how many did not. */
function addAllGranted(draft: string, granted: readonly GrantedAttachment[]): number {
  const taken = granted.slice(0, attachmentRoom(draft))
  const added = taken.map((grant) => addingTile(grant.name, grant.size, grant.kind === 'folder'))
  setDraftAttachments(draft, [...draftAttachments(draft), ...added])
  added.forEach((item, i) => void addGranted(draft, item, taken[i]!, null))
  return granted.length - taken.length
}

/**
 * Adds dropped items from a drag-and-drop event. Desktop keeps the main-process grant path so
 * local folders attach as folders; web rejects dropped folders without creating empty attachments
 * while still attaching regular files from the same drop.
 */
export async function attachDroppedFiles(
  draft: string,
  items: readonly Incoming[],
  hostId: string | null,
): Promise<{ left: number; rejectedFolders: number }> {
  if (onWeb()) {
    const files: File[] = []
    let rejectedFolders = 0
    for (const item of items) {
      if (item.folder) rejectedFolders++
      else files.push(item.file)
    }
    const left = files.length > 0 ? await attachFiles(draft, files, hostId) : 0
    return { left, rejectedFolders }
  }
  const left = await attachFiles(
    draft,
    items.map((item) => item.file),
    hostId,
  )
  return { left, rejectedFolders: 0 }
}

/**
 * Adds dropped files and folders: their tiles at once, then each through main's grant, or for
 * another host from its bytes. Returns how many did not fit under the limit.
 */
export async function attachFiles(
  draft: string,
  files: readonly File[],
  hostId: string | null,
): Promise<number> {
  const taken = files.slice(0, attachmentRoom(draft))
  if (taken.length === 0) return files.length
  // A folder is a File too, which only its grant tells apart.
  const added = taken.map((file) => addingTile(file.name, file.size, false))
  setDraftAttachments(draft, [...draftAttachments(draft), ...added])
  let granted: (GrantedAttachment | null)[]
  try {
    granted = await window.kettu.attachments.fromFiles([...taken])
  } catch (error) {
    for (const item of added) {
      const latestDraft = resolveAttachmentDraft(draft, item.key)
      if (latestDraft) {
        patchDraftAttachment(latestDraft, item.key, {
          status: 'failed',
          error: errorMessage(error),
        })
      }
    }
    return files.length - taken.length
  }
  added.forEach((item, i) => {
    const latestDraft = resolveAttachmentDraft(draft, item.key)
    if (!latestDraft) return
    const grant = granted[i]
    const file = taken[i]!
    if (hostId !== null && grant?.kind === 'folder') {
      const error = i18n.t('composer:attachments.folderOtherHost')
      patchDraftAttachment(latestDraft, item.key, { kind: 'folder', status: 'failed', error })
    } else if (grant && hostId === null) {
      void addGranted(latestDraft, item, grant, file)
    } else if (file.type.startsWith('image/')) {
      // An image dragged out of a page has no file on disk; it is added as a pasted one is.
      patchDraftAttachment(latestDraft, item.key, { kind: 'image' })
      void addImage(latestDraft, item, file, hostId)
    } else if (hostId !== null && file.size > ATTACHMENT_BYTES) {
      const error = i18n.t('composer:attachments.tooLargeOtherHost', {
        limit: `${ATTACHMENT_BYTES / 1024 / 1024} MB`,
      })
      patchDraftAttachment(latestDraft, item.key, { status: 'failed', error })
    } else if (onWeb() || hostId !== null) {
      const type = file.type || 'application/octet-stream'
      void addBytes(latestDraft, item, file.arrayBuffer(), type, hostId)
    } else {
      const error = i18n.t('composer:attachments.notOnDisk')
      patchDraftAttachment(latestDraft, item.key, { status: 'failed', error })
    }
  })
  return files.length - taken.length
}

/**
 * Adds a file or folder of the project that an `@` mention chose, by its path relative to the
 * project. Returns how many did not fit under the limit: 1 when the composer is full.
 */
export function attachMention(
  draft: string,
  projectPath: string,
  path: string,
  folder: boolean,
  displayName?: string,
): number {
  if (attachmentRoom(draft) === 0) return 1
  const normalizedPath = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const normalizedDisplay = displayName?.replace(/\\/g, '/').replace(/\/+$/, '')
  const isCurrentRootPath = !normalizedDisplay || normalizedDisplay === normalizedPath
  const tile = addingTile(displayName ?? path.slice(path.lastIndexOf('/') + 1), null, folder)
  const item: DraftAttachment = isCurrentRootPath ? { ...tile, path: normalizedPath } : tile
  setDraftAttachments(draft, [...draftAttachments(draft), item])
  void addFromHost(draft, item, { projectPath, path }, null)
  return 0
}

const LEGACY_PATH_SOURCE_ERROR = /bytes must be an ArrayBuffer/i

/** One file selected from a remote or web-connected host's file browser. */
export interface HostFileSelection {
  /** Host-qualified path on desktop (`kettu-host:<id>:<path>`), or raw host path on web. */
  path: string
  name?: string
  size?: number | null
}

function hostBasename(rawPath: string): string {
  const trimmed = rawPath.replace(/[\\/]+$/, '')
  return trimmed.split(/[\\/]/).at(-1) || rawPath
}

/**
 * Attaches one or more existing readable files on the session's remote (or web-connected) host
 * directly on that host, without routing file bytes through the controlling device. Reuses the
 * existing image thumbnail/scaling pipeline for model images and enforces cross-host path bounds.
 * Returns how many selected files did not fit under the composer's attachment limit.
 */
export function attachHostFiles(
  draft: string,
  selections: readonly HostFileSelection[],
  hostId: string | null,
  hostName?: string,
): number {
  const room = attachmentRoom(draft)
  const taken = selections.slice(0, room)
  if (taken.length === 0) return selections.length
  const queued: Array<{ item: DraftAttachment; resolvedPath: string | null }> = []
  for (const selection of taken) {
    const resolved = resolveRemoteFileAttachmentPath(selection.path, hostId)
    const fallbackName =
      selection.name?.trim() || hostBasename(resolved.ok ? resolved.path : selection.path)
    const item = addingTile(fallbackName, selection.size ?? null, false)
    if (!resolved.ok) {
      queued.push({
        item: {
          ...item,
          status: 'failed',
          error: i18n.t('composer:attachments.fileOtherHost'),
        },
        resolvedPath: null,
      })
    } else {
      queued.push({ item, resolvedPath: resolved.path })
    }
  }
  setDraftAttachments(draft, [...draftAttachments(draft), ...queued.map((entry) => entry.item)])
  for (const entry of queued) {
    if (entry.resolvedPath !== null) {
      void addFromHost(draft, entry.item, { filePath: entry.resolvedPath }, null, {
        hostId,
        hostName,
      })
    }
  }
  return selections.length - taken.length
}

/**
 * Attaches an existing readable folder on the session's remote (or web-connected) host for this
 * draft only, without modifying sidebar project settings. Enforces cross-host boundary checks so
 * controlling-device local paths can never be attached to a remote session.
 */
export async function attachHostFolder(
  draft: string,
  folderPath: string,
  hostId: string | null,
  hostName?: string,
): Promise<void> {
  if (attachmentRoom(draft) === 0) {
    throw new Error(i18n.t('composer:attachments.limit'))
  }
  const resolved = resolveRemoteFolderAttachmentPath(folderPath, hostId)
  if (!resolved.ok) {
    throw new Error(i18n.t('composer:attachments.folderOtherHost'))
  }
  let attachment: Attachment
  try {
    attachment = await on(hostId, 'attachments.add', {
      source: { folderPath: resolved.path },
      thumb: null,
    })
  } catch (error) {
    if (
      errorCode(error) === 'invalid_params' &&
      LEGACY_PATH_SOURCE_ERROR.test(errorMessage(error))
    ) {
      const label = hostName?.trim()
      throw new Error(
        label
          ? i18n.t('composer:attachments.remoteFolderUnsupported', { host: label })
          : i18n.t('composer:attachments.remoteFolderUnsupportedUnnamed'),
        { cause: error },
      )
    }
    throw error
  }
  if (attachmentRoom(draft) === 0) {
    void on(hostId, 'attachments.remove', { id: attachment.id }).catch(() => {})
    throw new Error(i18n.t('composer:attachments.limit'))
  }
  const tile: DraftAttachment = {
    key: `a${nextKey++}`,
    name: attachment.name,
    kind: 'folder',
    status: 'ready',
    attachment,
    thumb: null,
    size: null,
    pixels: null,
    scaled: null,
    error: null,
  }
  setDraftAttachments(draft, [...draftAttachments(draft), tile])
}

function addGranted(
  draft: string,
  item: DraftAttachment,
  grant: GrantedAttachment,
  file: File | null,
): Promise<void> {
  patchDraftAttachment(draft, item.key, {
    kind: grant.kind === 'folder' ? 'folder' : item.kind,
    size: grant.size,
  })
  return addFromHost(draft, item, { grantId: grant.grantId }, file)
}

/**
 * Adds one granted, mentioned, or host-browsed file or folder. An image's thumbnail and scaled
 * copy are made from the dropped File, or from the bytes the host read for a picked, mentioned,
 * or host-browsed one, and handed back with `attachments.update`.
 */
async function addFromHost(
  draft: string,
  item: DraftAttachment,
  source: { grantId: string } | { projectPath: string; path: string } | { filePath: string },
  file: File | null,
  options?: { hostId?: string | null; hostName?: string },
): Promise<void> {
  const explicitHostId = options?.hostId
  const requestHost: typeof host = (method, params) =>
    explicitHostId !== undefined ? on(explicitHostId, method, params) : host(method, params)
  let attachment: Attachment | null = null
  try {
    attachment = await requestHost('attachments.add', { source, thumb: null })
    if (attachment.type === 'image') {
      const currentDraft = resolveAttachmentDraft(draft, item.key)
      if (currentDraft) patchDraftAttachment(currentDraft, item.key, { kind: 'image' })
      const id = attachment.id
      const image = await prepareImage(
        file ??
          new Blob([(await requestHost('attachments.read', { id })).bytes], {
            type: attachment.mimeType ?? '',
          }),
      )
      // The worker hands back the original unless it had to scale or re-encode it.
      // Animated GIFs keep their original bytes and file path without flattening.
      const changed =
        !image.animated &&
        (image.bytes.byteLength !== attachment.size || image.mimeType !== attachment.mimeType)
      attachment = await requestHost('attachments.update', {
        id,
        thumb: image.thumb,
        scaled: changed ? { bytes: image.bytes, mimeType: image.mimeType } : null,
      })
      const scaledDraft = resolveAttachmentDraft(draft, item.key)
      if (scaledDraft) {
        patchDraftAttachment(scaledDraft, item.key, {
          thumb: image.thumb,
          pixels: { width: image.width, height: image.height },
          scaled: image.scaled,
        })
      }
    } else if (attachment.type !== item.kind) {
      const currentDraft = resolveAttachmentDraft(draft, item.key)
      if (currentDraft) patchDraftAttachment(currentDraft, item.key, { kind: attachment.type })
    }
    // Removed while it was being added: the host's record goes too.
    const latestDraft = resolveAttachmentDraft(draft, item.key)
    if (!latestDraft) {
      void requestHost('attachments.remove', { id: attachment.id }).catch(() => {})
      return
    }
    if ('projectPath' in source) {
      rememberAttachmentSourceHint(attachment.id, {
        kind: 'mention',
        projectPath: source.projectPath,
        path: source.path,
      })
    } else if (file !== null && attachment.type === 'file') {
      rememberAttachmentSourceHint(attachment.id, { kind: 'file', file })
    }
    patchDraftAttachment(latestDraft, item.key, {
      status: 'ready',
      attachment,
      size: attachment.size,
    })
  } catch (error) {
    console.warn(`Could not attach ${item.name}`, error)
    const latestDraft = resolveAttachmentDraft(draft, item.key)
    if (attachment && !latestDraft) {
      void requestHost('attachments.remove', { id: attachment.id }).catch(() => {})
    }
    // Its record, when the host made one, goes when the tile is removed.
    if (latestDraft) {
      let message = errorMessage(error)
      if (
        'filePath' in source &&
        errorCode(error) === 'invalid_params' &&
        LEGACY_PATH_SOURCE_ERROR.test(message)
      ) {
        const label = options?.hostName?.trim()
        message = label
          ? i18n.t('composer:attachments.remoteFilesUnsupported', { host: label })
          : i18n.t('composer:attachments.remoteFilesUnsupportedUnnamed')
      }
      patchDraftAttachment(latestDraft, item.key, {
        status: 'failed',
        attachment,
        error: message,
      })
    }
  }
}

function isHeld(draft: string, key: string): boolean {
  return draftAttachments(draft).some((item) => item.key === key)
}

/** 解析附件当前归属的草稿 key；若已被新建会话目标切换迁走，自动追踪到最新目标草稿。 */
function resolveAttachmentDraft(draft: string, key: string): string | null {
  return isHeld(draft, key) ? draft : findAttachmentDraft(key)
}

export function removeAttachment(draft: string, key: string): void {
  const items = draftAttachments(draft)
  const item = items.find((i) => i.key === key)
  if (!item) return
  setDraftAttachments(
    draft,
    items.filter((i) => i.key !== key),
  )
  removeRecord(item)
}

/**
 * Where a draft's attachments wait after a removal that can be undone. They keep their host
 * records there, and one still being added goes on, so it comes back as it would have been.
 */
const REMOVED_PREFIX = 'removed\u0000'
const removedDraft = (draft: string) => `${REMOVED_PREFIX}${draft}`

/** Removes an attachment but keeps its record; returns where it was, for `undoRemoval`. */
export function removeAttachmentForUndo(draft: string, key: string): number | null {
  const items = draftAttachments(draft)
  const index = items.findIndex((item) => item.key === key)
  if (index === -1) return null
  const waiting = removedDraft(draft)
  setDraftAttachments(waiting, [...draftAttachments(waiting), items[index]!])
  setDraftAttachments(
    draft,
    items.filter((item) => item.key !== key),
  )
  return index
}

/** Puts a removed attachment back at `index`; `full` leaves it waiting for a free place. */
export function undoRemoval(
  draft: string,
  key: string,
  index: number,
): 'restored' | 'full' | 'gone' {
  const waiting = removedDraft(draft)
  const removed = draftAttachments(waiting)
  const item = removed.find((i) => i.key === key)
  if (!item) return 'gone'
  if (attachmentRoom(draft) === 0) return 'full'
  setDraftAttachments(draft, putBackAt(draftAttachments(draft), item, index))
  setDraftAttachments(
    waiting,
    removed.filter((i) => i.key !== key),
  )
  return 'restored'
}

/** Ends the undo of a draft's removals: their records go, as with any other removal. */
export function commitRemovals(draft: string): void {
  dropAttachments(removedDraft(draft))
}

function removeRecord(item: DraftAttachment, fallbackHostId: string | null = null): void {
  const id = item.attachment?.id
  if (!id) return
  attachmentSourceHints.delete(id)
  const targetHostId = attachmentHost(id) ?? (fallbackHostId || null)
  void on(targetHostId, 'attachments.remove', { id }).catch((error: unknown) =>
    console.warn(`Could not remove attachment ${id}`, error),
  )
}

export interface AttachmentsBlock {
  message: string
  /**
   * Some are still being added, so the message goes once they are; any other reason is said in
   * the line under the box too, not only in the send button's tooltip.
   */
  adding: boolean
}

/** Computes the UTF-8 byte length of `text` without allocating a `TextEncoder` or buffer. */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        // Lone surrogates encode as U+FFFD (3 bytes) in TextEncoder.
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/** Says how many attachments must go before a message that holds too many can be sent. */
export function attachmentsOverMessage(count: number): string {
  return i18n.t('composer:attachments.over', { count, max: ATTACHMENT_LIMIT })
}

/** Why the attachments keep a message from being sent, or null when they do not. */
export function attachmentsBlock(
  items: readonly DraftAttachment[],
  text: string,
): AttachmentsBlock | null {
  if (items.length === 0) return null
  // What could not be added, or is gone since, stays until removed rather than leaving it out.
  if (items.some((item) => item.status === 'failed')) {
    return { message: i18n.t('composer:attachments.removeFailed'), adding: false }
  }
  if (items.some((item) => item.status === 'adding')) {
    return { message: i18n.t('composer:attachments.adding'), adding: true }
  }
  // A message that came back to a draft with its own can bring it over the limit.
  if (items.length > ATTACHMENT_LIMIT) {
    return { message: attachmentsOverMessage(items.length - ATTACHMENT_LIMIT), adding: false }
  }
  // Counted as the host counts it, so a message it would refuse never leaves.
  const bytes = items.reduce((sum, item) => {
    const attachment = attachmentForDraft(item)
    if (!attachment) return sum
    return (
      sum +
      promptShare(
        attachment,
        attachment.browserNote !== undefined && !supportsBrowserNotes(attachment.id),
      )
    )
  }, utf8ByteLength(text))
  if (bytes > PROMPT_BYTES) {
    return { message: i18n.t('composer:attachments.tooLarge'), adding: false }
  }
  return null
}

/** The refs a message carries for its attachments, in the order they were added. */
export function attachmentContent(items: readonly DraftAttachment[]): UserContent[] {
  return items.flatMap((item) => {
    const attachment = attachmentForDraft(item)
    return attachment ? attachmentPromptParts(attachment, supportsBrowserNotes(attachment.id)) : []
  })
}

function supportsBrowserNotes(id: string): boolean {
  const hostId = attachmentHost(id)
  if (hostId === null && !onWeb()) return true
  const connection =
    hostId === null
      ? useWebHostStore.getState().host?.connection
      : useHostsStore.getState().status?.hosts?.find((host) => host.id === hostId)?.connection
  return (
    connection?.state === 'online' &&
    connection.features?.includes(BROWSER_ATTACHMENT_NOTES_FEATURE) === true
  )
}

function attachmentForDraft(item: DraftAttachment): Attachment | null {
  const attachment = item.attachment
  if (!attachment) return null
  const capture =
    item.browserCapture === true ||
    attachment.browserCapture === true ||
    attachment.browserNote !== undefined
  if (
    item.browserNote === attachment.browserNote &&
    capture === (attachment.browserCapture === true)
  )
    return attachment
  const next: Attachment = { ...attachment }
  if (item.browserNote === undefined) delete next.browserNote
  else next.browserNote = item.browserNote
  if (capture) next.browserCapture = true
  else delete next.browserCapture
  return next
}

/** An attachment the host holds, as a ready tile. */
function readyTile({
  attachment,
  pixels,
  scaled,
  hostId,
  browserCapture,
}: SavedAttachment): DraftAttachment {
  if (hostId) learnAttachmentHost(attachment.id, hostId)
  return {
    key: `a${nextKey++}`,
    name: attachment.name,
    kind: attachment.type,
    status: 'ready',
    attachment,
    browserNote: attachment.browserNote,
    ...(browserCapture === true ||
    attachment.browserCapture === true ||
    attachment.browserNote !== undefined
      ? { browserCapture: true as const }
      : {}),
    thumb: attachment.thumb,
    size: attachment.size,
    pixels,
    scaled,
    error: null,
  }
}

/** The attachment refs of a message, as they were before it was sent. */
export function contentAttachments(content: readonly UserContent[]): Attachment[] {
  return restoreBrowserRegionNotes(content).flatMap((c) =>
    c.type === 'ref' && c.ref.kind === 'attachment' ? [c.ref.attachment] : [],
  )
}

/** Hydrates persisted draft attachments into memory once when not already loaded for `draft`. */
export function hydrateDraftAttachments(draft: string): void {
  if (draft in useAttachmentsStore.getState().byDraft) return
  const saved = readDraftAttachments(draft)
  if (saved.length > 0) {
    setDraftAttachments(draft, saved.map(readyTile))
  }
}

const idsOf = (saved: readonly SavedAttachment[]) =>
  saved
    .map(({ attachment, hostId, browserCapture }) =>
      JSON.stringify([hostId, attachment.id, attachment.browserNote, browserCapture === true]),
    )
    .join('\n')

/** Reads a draft's attachments again as another window left them. */
export function rereadDraftAttachments(draft: string): void {
  const saved = readDraftAttachments(draft)
  if (idsOf(savedAttachmentsOf(draftAttachments(draft))) !== idsOf(saved)) {
    setDraftAttachments(draft, saved.map(readyTile))
  }
}

/** Counts draft attachments across in-memory composer tiles and persisted draft storage. */
export function draftAttachmentCount(draft: string): number {
  const { byDraft } = useAttachmentsStore.getState()
  if (draft in byDraft) return byDraft[draft]!.length
  return readDraftAttachments(draft).length
}

/**
 * Attachments a queued, sent or unsent message held, back in a composer as added ones. None is
 * dropped: returns how many the draft is over the limit, and it is not sent until they are removed.
 */
export function restoreAttachments(
  draft: string,
  content: readonly UserContent[],
  hostId: string | null = null,
): number {
  restoreDraftMentions(draft, contentMentions(content))
  const targetHostId = hostId || null
  const restored = contentAttachments(content).map((attachment) =>
    readyTile({
      attachment,
      pixels: null,
      scaled: null,
      ...(targetHostId !== null ? { hostId: targetHostId } : {}),
    }),
  )
  if (restored.length === 0) return 0
  const items = [...draftAttachments(draft), ...restored]
  setDraftAttachments(draft, items)
  return Math.max(0, items.length - ATTACHMENT_LIMIT)
}

/**
 * Empties a draft whose message goes again from the thread: the records of what the thread already
 * sent go, the others stay for the turn to read.
 */
export function releaseResent(draft: string, content: readonly UserContent[]): void {
  const sent = new Set(contentAttachments(content).flatMap((a) => (a.sent ? [a.id] : [])))
  const items = draftAttachments(draft)
  setDraftAttachments(draft, [])
  for (const item of items) if (item.attachment && sent.has(item.attachment.id)) removeRecord(item)
}

/**
 * Empties a draft whose returned message was retried from another client: removes records of
 * attachments already sent while keeping unsent records for the retried turn to read.
 */
export function releaseResentDraft(draft: string): void {
  const items = draftAttachments(draft)
  setDraftAttachments(draft, [])
  for (const item of items) if (item.attachment?.sent) removeRecord(item)
}

/**
 * Makes a composer's attachments `content`'s again, as Put back does: the others go with their
 * records, and one of `content` the composer no longer shows comes back.
 */
export function resetAttachments(
  draft: string,
  content: readonly UserContent[],
  hostId: string | null = null,
): void {
  setDraftMentions(draft, contentMentions(content))
  const targetHostId = hostId || null
  const wanted = contentAttachments(content)
  const wantedById = new Map(wanted.map((attachment) => [attachment.id, attachment]))
  const items = draftAttachments(draft)
  const kept = items.flatMap((item) => {
    const attachment = item.attachment && wantedById.get(item.attachment.id)
    if (!attachment) return []
    const capture =
      attachment.browserCapture === true ||
      attachment.browserNote !== undefined ||
      item.browserCapture === true
    const nextAttachment: Attachment = { ...attachment }
    if (capture) nextAttachment.browserCapture = true
    else delete nextAttachment.browserCapture
    const next: DraftAttachment = { ...item, attachment: nextAttachment }
    if (attachment.browserNote === undefined) delete next.browserNote
    else next.browserNote = attachment.browserNote
    if (capture) next.browserCapture = true
    else delete next.browserCapture
    return [next]
  })
  if (targetHostId !== null) {
    for (const item of kept) {
      if (item.attachment) learnAttachmentHost(item.attachment.id, targetHostId)
    }
  }
  const keptKeys = new Set(kept.map((item) => item.key))
  for (const item of items) if (!keptKeys.has(item.key)) removeRecord(item, targetHostId)
  const shown = new Set(kept.map((item) => item.attachment!.id))
  const back = wanted
    .filter((attachment) => !shown.has(attachment.id))
    .map((attachment) =>
      readyTile({
        attachment,
        pixels: null,
        scaled: null,
        ...(targetHostId !== null ? { hostId: targetHostId } : {}),
      }),
    )
  setDraftAttachments(draft, [...kept, ...back])
}

/** Drops a composer's attachments with their records, as when its session is deleted. */
export function dropAttachments(draft: string): void {
  const items = draftAttachments(draft)
  if (items.length === 0) return
  setDraftAttachments(draft, [])
  for (const item of items) removeRecord(item)
}

/** 提取草稿中已就绪附件的持久化快照，保留跨主机归属信息。 */
export function savedAttachmentsOf(items: readonly DraftAttachment[]): SavedAttachment[] {
  return items.flatMap((item) => {
    const attachment = attachmentForDraft(item)
    if (item.status !== 'ready' || !attachment) return []
    const hostId = attachmentHost(attachment.id)
    const saved = {
      attachment,
      pixels: item.pixels,
      scaled: item.scaled,
      ...(item.browserCapture === true || attachment.browserNote !== undefined
        ? { browserCapture: true as const }
        : {}),
    }
    return [hostId === null ? saved : { ...saved, hostId }]
  })
}

/** 将已保存的附件列表恢复到目标草稿输入框，并异步校验主机端是否仍持有对应记录。 */
export function restoreSavedAttachments(
  draft: string,
  saved: readonly SavedAttachment[],
  hostId: string | null,
): number {
  const taken = saved.slice(0, ATTACHMENT_LIMIT)
  const tiles = taken.map(readyTile)
  setDraftAttachments(draft, tiles)
  const ids = tiles.flatMap((item) => (item.attachment ? [item.attachment.id] : []))
  if (ids.length > 0) void checkHeld(hostId, ids)
  return saved.length - taken.length
}

export function platformForHost(hostId: string | null): Platform {
  if (hostId !== null) {
    const state = useHostsStore.getState()
    const remote =
      state.status?.hosts?.find((item) => item.id === hostId) ??
      state.kept.find((item) => item.id === hostId)
    if (remote) return remote.platform
    const cached = hostPlatformById(useHostPlatformsStore.getState(), hostId)
    if (cached) return cached
  }
  return hostPlatform()
}

function imageThumbOf(attachment: Attachment): string | null {
  return attachment.type === 'image' && attachment.thumb?.startsWith('data:image/')
    ? attachment.thumb
    : null
}

/**
 * Clones one sent attachment into a fresh host attachment record so cancelling a turn (which
 * releases the original turn's attachment records on finish) never invalidates the restored tile.
 * Returns null if the attachment cannot be re-attached from client-visible sources.
 */
async function cloneSentAttachment(
  sessionId: string,
  item: SavedAttachment,
  hostId: string | null,
  projectPath: string | null,
): Promise<SavedAttachment | null> {
  const { attachment } = item
  const targetHostId = item.hostId ?? hostId
  const hint = attachmentSourceHints.get(attachment.id)

  const wrapFresh = (fresh: Attachment, nextHint?: AttachmentSourceHint): SavedAttachment => {
    if (nextHint) rememberAttachmentSourceHint(fresh.id, nextHint)
    const capture =
      fresh.type === 'image' &&
      (item.browserCapture === true ||
        attachment.browserCapture === true ||
        attachment.browserNote !== undefined)
    return {
      attachment: {
        ...fresh,
        ...(capture && attachment.browserNote ? { browserNote: attachment.browserNote } : {}),
        ...(capture ? { browserCapture: true as const } : {}),
      },
      pixels: item.pixels,
      scaled: item.scaled,
      ...(capture ? { browserCapture: true as const } : {}),
      ...(targetHostId !== null ? { hostId: targetHostId } : {}),
    }
  }

  try {
    if (attachment.type === 'image' || attachment.type === 'text') {
      let data: { mimeType: string; bytes: ArrayBuffer } | null = null
      if (attachment.blob) {
        data = await host('sessions.blob', { sessionId, hash: attachment.blob }).catch(() => null)
      }
      if (!data) {
        data = await on(targetHostId, 'attachments.read', { id: attachment.id }).catch(() => null)
      }
      if (!data) return null
      const mimeType =
        data.mimeType ||
        attachment.mimeType ||
        (attachment.type === 'text' ? 'text/plain' : 'image/png')
      const fresh = await on(targetHostId, 'attachments.add', {
        source: { bytes: data.bytes, mimeType, name: attachment.name },
        thumb: imageThumbOf(attachment),
      })
      return wrapFresh(fresh)
    }

    if (hint?.kind === 'mention') {
      const fresh = await on(targetHostId, 'attachments.add', {
        source: { projectPath: hint.projectPath, path: hint.path },
        thumb: null,
      })
      return wrapFresh(fresh, hint)
    }

    const platform = platformForHost(targetHostId)

    if (attachment.type === 'folder') {
      if (!attachment.uri) return null
      const folderPath = fileUrlPath(attachment.uri, platform)
      if (!folderPath) return null
      const fresh = await on(targetHostId, 'attachments.add', {
        source: { folderPath },
        thumb: null,
      })
      return wrapFresh(fresh)
    }

    // `attachment.type === 'file'`: prefer project-relative re-attach, then byte-backed read,
    // then dropped/pasted File re-grant.
    if (attachment.uri && projectPath) {
      const filePath = fileUrlPath(attachment.uri, platform)
      const rootPath = hostPath(projectPath)
      const rel = filePath
        ? resolveProjectRelativeAttachmentPath(filePath, rootPath, platform)
        : null
      if (rel) {
        const fresh = await on(targetHostId, 'attachments.add', {
          source: { projectPath: rootPath, path: rel },
          thumb: null,
        })
        return wrapFresh(fresh, { kind: 'mention', projectPath: rootPath, path: rel })
      }
    }

    // Byte-uploaded files (web / remote host) still have saved bytes until the host finishes turn.
    const storedBytes = await on(targetHostId, 'attachments.read', { id: attachment.id }).catch(
      () => null,
    )
    if (storedBytes) {
      const fresh = await on(targetHostId, 'attachments.add', {
        source: {
          bytes: storedBytes.bytes,
          mimeType: storedBytes.mimeType || attachment.mimeType || 'application/octet-stream',
          name: attachment.name,
        },
        thumb: null,
      })
      return wrapFresh(fresh)
    }

    if (hint?.kind === 'file') {
      if (targetHostId === null && !onWeb()) {
        const [grant] = await window.kettu.attachments.fromFiles([hint.file])
        if (!grant) return null
        const fresh = await host('attachments.add', {
          source: { grantId: grant.grantId },
          thumb: null,
        })
        return wrapFresh(fresh, hint)
      }
      const fresh = await on(targetHostId, 'attachments.add', {
        source: {
          bytes: await hint.file.arrayBuffer(),
          mimeType: hint.file.type || attachment.mimeType || 'application/octet-stream',
          name: attachment.name,
        },
        thumb: null,
      })
      return wrapFresh(fresh, hint)
    }

    if (attachment.uri) {
      const filePath = fileUrlPath(attachment.uri, platform)
      if (filePath) {
        const fresh = await on(targetHostId, 'attachments.add', {
          source: { filePath },
          thumb: null,
        })
        return wrapFresh(fresh)
      }
    }

    return null
  } catch (error) {
    console.warn(`Could not restore attachment ${attachment.name}`, error)
    return null
  }
}

export interface ClonedAttachmentsResult {
  restored: SavedAttachment[]
  /** Positional clone results aligned 1:1 with the first `ATTACHMENT_LIMIT` source items. */
  byIndex: (SavedAttachment | null)[]
  skipped: number
}

/**
 * Starts cloning sent attachments into fresh host attachment records in parallel. Call before
 * dispatching `sessions.cancel` so byte-backed reads reach the host before turn cleanup runs.
 */
export function cloneSentAttachmentsForRestore(
  sessionId: string,
  items: readonly SavedAttachment[],
  hostId: string | null,
  projectPath: string | null,
): {
  settled: () => ClonedAttachmentsResult | null
  promise: Promise<ClonedAttachmentsResult>
} {
  const taken = items.slice(0, ATTACHMENT_LIMIT)
  let result: ClonedAttachmentsResult | null = null
  const promise = Promise.all(
    taken.map((item) => cloneSentAttachment(sessionId, item, hostId, projectPath)),
  ).then((byIndex) => {
    const restored: SavedAttachment[] = []
    let skipped = items.length - taken.length
    for (const item of byIndex) {
      if (item) restored.push(item)
      else skipped++
    }
    result = { restored, byIndex, skipped }
    return result
  })
  return { settled: () => result, promise }
}

/**
 * Restores attachments into `draft` from an already-started clone handle: inserts immediately if
 * ready, or displays placeholder `adding` tiles while cloning completes so Send waits cleanly.
 */
export function attachClonedRestoreToDraft(
  draft: string,
  sourceItems: readonly SavedAttachment[],
  clone: {
    settled: () => ClonedAttachmentsResult | null
    promise: Promise<ClonedAttachmentsResult>
  },
  onSkipped?: (skipped: number) => void,
): void {
  const ready = clone.settled()
  if (ready) {
    if (ready.restored.length > 0) {
      const room = attachmentRoom(draft)
      const taken = ready.restored.slice(0, room)
      const overflow = ready.restored.slice(room)
      if (taken.length > 0) {
        setDraftAttachments(draft, [...draftAttachments(draft), ...taken.map(readyTile)])
      }
      if (overflow.length > 0) releaseUnusedSavedAttachments(overflow)
      const totalSkipped = ready.skipped + overflow.length
      if (totalSkipped > 0) onSkipped?.(totalSkipped)
    } else if (ready.skipped > 0) {
      onSkipped?.(ready.skipped)
    }
    return
  }

  const room = attachmentRoom(draft)
  const expected = sourceItems.slice(0, room)
  const placeholders: DraftAttachment[] = expected.map((item) => ({
    key: `a${nextKey++}`,
    name: item.attachment.name,
    kind: item.attachment.type,
    status: 'adding',
    attachment: null,
    thumb: item.attachment.thumb,
    size: item.attachment.size,
    pixels: item.pixels,
    scaled: item.scaled,
    error: null,
    browserNote: item.attachment.browserNote,
    ...(item.browserCapture === true ||
    item.attachment.browserCapture === true ||
    item.attachment.browserNote !== undefined
      ? { browserCapture: true as const }
      : {}),
  }))
  if (placeholders.length > 0) {
    setDraftAttachments(draft, [...draftAttachments(draft), ...placeholders])
  }
  const placeholderKeys = new Set(placeholders.map((item) => item.key))

  void clone.promise.then(({ restored, byIndex, skipped }) => {
    const current = draftAttachments(draft)
    const remainingKeys = new Set<string>()
    for (const item of current) {
      if (placeholderKeys.has(item.key)) remainingKeys.add(item.key)
    }

    // If the user already cleared or removed all placeholder tiles (for example, sent or cleared
    // the draft), release all freshly cloned records instead of re-inserting them.
    if (placeholders.length > 0 && remainingKeys.size === 0) {
      releaseUnusedSavedAttachments(restored)
      return
    }

    if (placeholders.length === 0) {
      if (restored.length > 0) releaseUnusedSavedAttachments(restored)
      const totalSkipped = skipped + restored.length
      if (totalSkipped > 0) onSkipped?.(totalSkipped)
      return
    }

    const nonPlaceholderCount = current.length - remainingKeys.size
    let available = Math.max(0, ATTACHMENT_LIMIT - nonPlaceholderCount)
    const replacementByKey = new Map<string, DraftAttachment>()
    const unused: SavedAttachment[] = []
    let skippedCount = Math.max(0, sourceItems.length - placeholders.length)

    for (let i = 0; i < placeholders.length; i++) {
      const placeholder = placeholders[i]!
      const cloned = byIndex[i] ?? null
      if (!remainingKeys.has(placeholder.key)) {
        if (cloned) unused.push(cloned)
        continue
      }
      if (!cloned) {
        skippedCount++
        continue
      }
      if (available > 0) {
        available--
        replacementByKey.set(placeholder.key, { ...readyTile(cloned), key: placeholder.key })
      } else {
        unused.push(cloned)
        skippedCount++
      }
    }

    for (let i = placeholders.length; i < byIndex.length; i++) {
      const cloned = byIndex[i]
      if (cloned) unused.push(cloned)
    }

    const next: DraftAttachment[] = []
    for (const item of current) {
      if (!placeholderKeys.has(item.key)) {
        next.push(item)
        continue
      }
      const replacement = replacementByKey.get(item.key)
      if (!replacement) continue
      const merged: DraftAttachment = { ...replacement }
      if (item.browserNote === undefined) delete merged.browserNote
      else merged.browserNote = item.browserNote
      if (item.browserCapture === true) merged.browserCapture = true
      next.push(merged)
    }

    setDraftAttachments(draft, next)
    if (unused.length > 0) releaseUnusedSavedAttachments(unused)
    if (skippedCount > 0) onSkipped?.(skippedCount)
  })
}

/** 清理已不再被任何草稿或暂存条目引用的主机端附件记录，避免孤儿文件残留。 */
export function releaseUnusedSavedAttachments(saved: readonly SavedAttachment[]): void {
  if (saved.length === 0) return
  const activeIds = new Set<string>()
  const { byDraft } = useAttachmentsStore.getState()
  for (const items of Object.values(byDraft)) {
    for (const item of items) {
      if (item.attachment?.id) activeIds.add(item.attachment.id)
    }
  }
  for (const draft of draftIds()) {
    for (const item of readDraftAttachments(draft)) activeIds.add(item.attachment.id)
  }
  for (const entry of stashedPrompts()) {
    for (const item of entry.attachments) activeIds.add(item.attachment.id)
  }
  const seen = new Set<string>()
  for (const { attachment, hostId } of saved) {
    if (seen.has(attachment.id) || activeIds.has(attachment.id)) continue
    seen.add(attachment.id)
    attachmentSourceHints.delete(attachment.id)
    void on(hostId ?? null, 'attachments.remove', { id: attachment.id }).catch((error: unknown) =>
      console.warn(`Could not remove attachment ${attachment.id}`, error),
    )
  }
}

let keeping = false

/**
 * Puts the attachments each draft kept back in its composer, and from then on keeps a composer's
 * added attachments with its draft. The host then says which records it still holds; one it no
 * longer does fails as "No longer available".
 */
export async function restoreDraftAttachments(): Promise<void> {
  if (keeping) return
  keeping = true
  const written = new Map<string, string>()
  // The ids of each host's records, null being this computer's.
  const byHost = new Map<string | null, string[]>()
  for (const draft of draftIds()) {
    const saved = readDraftAttachments(draft)
    if (saved.length === 0 || draftAttachments(draft).length > 0) continue
    setDraftAttachments(draft, saved.map(readyTile))
    written.set(draft, idsOf(saved))
    for (const { attachment, hostId } of saved) {
      const ids = byHost.get(hostId ?? null) ?? []
      if (!ids.includes(attachment.id)) ids.push(attachment.id)
      byHost.set(hostId ?? null, ids)
    }
  }
  // 将暂存草稿箱中的附件一并上报给主机续期 heldAt，防止跨重启后因超期被误清理。
  for (const [hostId, stashedIds] of stashedAttachmentIdsByHost()) {
    const ids = byHost.get(hostId) ?? []
    for (const id of stashedIds) {
      if (!ids.includes(id)) ids.push(id)
    }
    byHost.set(hostId, ids)
  }
  useAttachmentsStore.subscribe((state, previous) => {
    if (state.byDraft === previous.byDraft) return
    for (const draft of new Set([
      ...Object.keys(state.byDraft),
      ...Object.keys(previous.byDraft),
    ])) {
      const items = state.byDraft[draft]
      if (items === previous.byDraft[draft]) continue
      // What waits for an undo is not a draft to bring back after a restart.
      if (draft.startsWith(REMOVED_PREFIX)) continue
      // Most changes are a tile being added; the draft is written only when its added ones change.
      const saved = savedAttachmentsOf(items ?? [])
      const key = idsOf(saved)
      if ((written.get(draft) ?? '') === key) continue
      written.set(draft, key)
      writeDraftAttachments(draft, saved)
    }
  })
  await Promise.all([...byHost].map(([hostId, ids]) => checkHeld(hostId, ids)))
}

/** Fails the restored tiles whose records the host no longer holds. */
async function checkHeld(hostId: string | null, ids: string[]): Promise<void> {
  let held: Set<string>
  try {
    held = new Set(await on(hostId, 'attachments.held', { ids }))
  } catch (error) {
    // Sending then names the missing one, as the host refuses it.
    console.warn(`Could not check the drafts' attachments: ${errorMessage(error)}`)
    return
  }
  const asked = new Set(ids)
  const { byDraft } = useAttachmentsStore.getState()
  for (const [draft, items] of Object.entries(byDraft)) {
    for (const item of items) {
      const id = item.attachment?.id
      if (!id || !asked.has(id) || held.has(id)) continue
      // With no record left, removing the tile has nothing to remove.
      patchDraftAttachment(draft, item.key, {
        status: 'failed',
        attachment: null,
        gone: true,
        error: i18n.t('composer:attachments.unavailableLong'),
      })
    }
  }
}
