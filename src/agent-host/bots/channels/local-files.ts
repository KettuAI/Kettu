// The files on this computer an agent may send to a channel. A path counts only by where it really
// leads: inside the session's own folder or one the Bot is granted, whatever links or `..` it goes
// through.

import { constants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { ChannelFileKind } from '@shared/bot-reply-files'
import type { Platform } from '@shared/platform'
import { cutText } from '@shared/whole-text'
import { inferStepAttachmentMimeType } from '@shared/workflow-step-attachments'
import {
  canonicalizePath,
  isAbsolutePath,
  isInside,
  normalizeLocalPath,
  samePath,
} from '../../paths'
import { CHANNEL_INBOUND_FILE_MAX_BYTES } from './types'

/** Where a session's files may come from. */
export interface FilePlace {
  /** The session's own folder, which a relative path starts from. */
  folder: string
  /** The folders on this computer the Bot is granted. */
  granted: readonly string[]
}

/** A file to send, by the path it really has. */
export interface LocalFile {
  path: string
  name: string
  size: number
  mimeType: string
  kind: ChannelFileKind
}

const PATH_CHARS = 4096
const NAME_CHARS = 200
/** What every chat app shows in place; other images go as files. */
const SHOWN_IMAGES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])
const OFFICE = 'application/vnd.openxmlformats-officedocument'
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.docx': `${OFFICE}.wordprocessingml.document`,
  '.xlsx': `${OFFICE}.spreadsheetml.sheet`,
  '.pptx': `${OFFICE}.presentationml.presentation`,
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.weba': 'audio/webm',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
}

/** Where `value` really leads; null when it leads nowhere. */
function realOf(value: string, platform: Platform): Promise<string | null> {
  return canonicalizePath(value, platform, realpath).catch(() => null)
}

async function mayLeave(real: string, place: FilePlace, platform: Platform): Promise<boolean> {
  for (const folder of [place.folder, ...place.granted]) {
    const root = await realOf(folder, platform)
    if (root !== null && isInside(real, root, platform)) return true
  }
  return false
}

/** The file a path the agent gave names; rejects with why it cannot be sent. */
export async function findLocalFile(
  given: string,
  place: FilePlace,
  platform: Platform,
  maxBytes = CHANNEL_INBOUND_FILE_MAX_BYTES,
): Promise<LocalFile> {
  const shown = given.slice(0, 200)
  if (given.trim() === '' || given.length > PATH_CHARS || given.includes('\0')) {
    throw new Error(`"${shown}" is not a path.`)
  }
  const api = platform === 'win32' ? path.win32 : path.posix
  const local = normalizeLocalPath(given.trim(), platform)
  const full = isAbsolutePath(local, platform) ? local : api.resolve(place.folder, local)
  const outside = () =>
    new Error(`"${shown}" is outside this session's working folder and granted read folders.`)
  const real = await realOf(full, platform)
  if (real === null) {
    // Only disclose a missing file if its nearest existing ancestor resolves inside a grant.
    let parent = api.dirname(full)
    for (;;) {
      const resolved = await realOf(parent, platform)
      if (resolved !== null) {
        const relative = api.relative(parent, full)
        if (!(await mayLeave(api.join(resolved, relative), place, platform))) throw outside()
        // A dangling or inaccessible link can point outside even when its parent is allowed.
        const first = api.join(resolved, relative.split(api.sep)[0]!)
        const entry = await lstat(first).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw outside()
          return null
        })
        if (entry?.isSymbolicLink()) throw outside()
        throw new Error(`"${shown}" was not found.`)
      }
      const next = api.dirname(parent)
      if (next === parent) throw outside()
      parent = next
    }
  }
  if (!(await mayLeave(real, place, platform))) throw outside()
  const info = await stat(real)
  if (!info.isFile()) throw new Error(`"${shown}" is not a file.`)
  if (info.size === 0) throw new Error(`"${shown}" is empty.`)
  if (info.size > maxBytes) {
    throw new Error(
      `"${shown}" is larger than ${maxBytes / 1024 / 1024} MB, the most one file may have.`,
    )
  }
  const fullName = api.basename(full).replace(/\p{Cc}/gu, '') || 'file'
  const ext = api.extname(fullName)
  const mimeType =
    MIME_TYPES[ext.toLowerCase()] ?? inferStepAttachmentMimeType({ name: fullName, type: '' })
  const name =
    fullName.length > NAME_CHARS && ext.length < NAME_CHARS
      ? cutText(fullName, NAME_CHARS - ext.length) + ext
      : cutText(fullName, NAME_CHARS)
  return {
    path: real,
    name,
    size: info.size,
    mimeType,
    kind: SHOWN_IMAGES.has(mimeType) ? 'image' : 'file',
  }
}

/**
 * The bytes of a file found before, checked again as it is read: null when it is gone, no longer a
 * file that can be sent, or no longer where the Bot may take files from.
 */
export async function readLocalFile(
  file: Pick<LocalFile, 'path'>,
  place: FilePlace,
  platform: Platform,
  maxBytes = CHANNEL_INBOUND_FILE_MAX_BYTES,
): Promise<Uint8Array | null> {
  try {
    // Never blocks on a pipe put in the file's place, and never follows a link put there.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    const handle = await open(file.path, flags)
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.size === 0) return null
      if (opened.size > maxBytes) return null
      // Looked up once more now that it is open, in case a folder on the way became a link.
      const real = await realOf(file.path, platform)
      if (real === null || !samePath(real, file.path, platform)) return null
      if (!(await mayLeave(real, place, platform))) return null
      const there = await stat(real)
      if (there.ino !== opened.ino || there.dev !== opened.dev) return null
      // The file can grow after fstat. Read at most one byte beyond the limit.
      const chunks: Buffer[] = []
      let size = 0
      while (size <= maxBytes) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - size))
        const { bytesRead } = await handle.read(chunk)
        if (!bytesRead) break
        size += bytesRead
        chunks.push(chunk.subarray(0, bytesRead))
      }
      return size > 0 && size <= maxBytes ? Buffer.concat(chunks, size) : null
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}
