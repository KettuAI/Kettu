// The attachments of drafts and queued prompts: their records in state/attachments.json, the
// paths main granted for picked and dropped files or an `@` mention named, and the image, pasted
// text and other file bytes they were read as or a window or device handed over in attachments/,
// named by SHA-256 and extension,
// until a prompt sends them or the user removes them. The copies that links sent to an agent point
// to are `SentCopies`' own.

import { createHash, randomUUID } from 'node:crypto'
import {
  mkdir,
  open,
  opendir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { AttachmentBytes, PromptCapabilities } from '@shared/agent-host'
import {
  ATTACHMENT_BYTES,
  EMBED_BYTES,
  isTextType,
  MEDIA_EMBED_BYTES,
  MODEL_IMAGE_TYPES,
  PROMPT_BYTES,
  sentBytes,
  textThumb,
  type AttachmentGrant,
} from '@shared/attachments'
import { isAnimatedGif } from '@shared/image-info'
import type { Platform } from '@shared/platform'
import type { Attachment } from '@shared/thread'
import type { StepInputAttachment } from '@shared/workflow'
import type { PromptBlock } from './connection'
import { HostError, invalidParams, notFound } from './errors'
import { t } from './i18n'
import { canonicalizePath, folderName, isAbsolutePath, isInside } from './paths'
import { JsonFile, notifyStorageWrite, type LogFn } from './storage'
import { SentCopies } from './sent-copies'
import type { StoredBlob } from './threads/model'
import { addSentHashes } from './threads/sent-refs'

/**
 * A record nothing sent, removed or named in a draft in this long goes when the host starts, and
 * soon after it a sent copy this old that no session refers to.
 */
export const ATTACHMENT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** A grant the renderer never used, as for files past the limit, goes after this long. */
const GRANT_MAX_AGE_MS = 10 * 60 * 1000

export interface AttachmentRecord {
  id: string
  type: 'image' | 'file' | 'folder' | 'text'
  name: string
  mimeType: string | null
  /** Bytes: what was saved, or a granted file's when added; null for a folder. */
  size: number | null
  /**
   * SHA-256 of the saved bytes: an image's, as pasted, read when added or scaled, a text's, or a
   * file's handed over as bytes.
   */
  hash: string | null
  /**
   * What main granted, or a mention named, for a file or folder; the only path a record reads.
   * Null for one whose bytes are saved.
   */
  path: string | null
  thumb: string | null
  addedAt: number
  /** When a draft last named it, as the renderer checks its drafts at launch; the age counts from here. */
  heldAt?: number
  /** A text's saved extension, from its type; a text saved before texts took one is `.txt`. */
  extension?: string
  /** True for multi-frame animated images (such as animated GIFs) kept unflattened. */
  animated?: true
}

export interface AttachmentsFile {
  version: 1
  attachments: AttachmentRecord[]
}

export type AttachmentSource =
  { bytes: ArrayBuffer; mimeType: string; name: string } | { grantId: string }

/** A granted path as it is when it is read: resolved, and still the kind it was granted as. */
export interface ResolvedPath {
  real: string
  size: number
}

export interface FolderResolveDeps {
  realpath?: (target: string) => Promise<string>
  stat?: (target: string) => Promise<{ isDirectory(): boolean; isFile?(): boolean; size: number }>
  opendir?: (target: string) => Promise<{ close(): Promise<void> }>
}

export interface FileResolveDeps {
  realpath?: (target: string) => Promise<string>
  stat?: (target: string) => Promise<{ isDirectory(): boolean; isFile(): boolean; size: number }>
  open?: (target: string, flags: string) => Promise<{ close(): Promise<void> }>
  readFile?: (target: string) => Promise<Buffer>
}

const HASH = /^[0-9a-f]{64}$/

// An agent sent a link decides by the name whether the file is a picture.
const EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
}

// The types a text file gets by its extension; every one is a text type to `isTextType`.
const TEXT_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/javascript',
  '.ts': 'text/x-typescript',
  '.tsx': 'text/x-typescript',
  '.ets': 'text/x-typescript',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.swift': 'text/x-swift',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.sql': 'application/sql',
  '.sh': 'application/x-sh',
  '.svg': 'image/svg+xml',
}

// A text's extension by its type: the first one `TEXT_TYPES` gives it.
const TEXT_EXTENSIONS = new Map<string, string>()
for (const [extension, type] of Object.entries(TEXT_TYPES)) {
  if (!TEXT_EXTENSIONS.has(type)) TEXT_EXTENSIONS.set(type, extension)
}

// Other names devices send text types by, as a phone names Markdown and Python.
const TYPE_ALIASES: Record<string, string> = {
  'text/x-markdown': 'text/markdown',
  'text/x-python-script': 'text/x-python',
}

// The types of other files, for the links an agent gets to them.
const OTHER_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.weba': 'audio/webm',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.wasm': 'application/wasm',
}

export function attachmentMimeType(name: string, fallback: string): string {
  const extension = path.extname(name).toLowerCase()
  return TEXT_TYPES[extension] ?? OTHER_TYPES[extension] ?? fallback
}

const INLINE_AUDIO_TYPES: ReadonlySet<string> = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/mp4',
  'audio/m4a',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/flac',
  'audio/webm',
])

const EMBEDDED_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/pdf',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'video/ogg',
])

function inlineAudioType(mimeType: string | null): string | null {
  const type = mimeType?.split(';', 1)[0].trim().toLowerCase()
  if (type === 'audio/x-m4a') return 'audio/mp4'
  if (type === 'audio/x-wav') return 'audio/wav'
  return type && INLINE_AUDIO_TYPES.has(type) ? type : null
}

function isEmbeddedMediaType(mimeType: string | null): boolean {
  return mimeType !== null && EMBEDDED_MEDIA_TYPES.has(mimeType.toLowerCase())
}

function mediaBlockFromBytes(
  uri: string,
  mimeType: string | null,
  data: Buffer,
  prompt: PromptCapabilities | null,
  remainingPromptBytes: number,
): PromptBlock | null {
  if (
    !prompt ||
    !mimeType ||
    data.byteLength <= 0 ||
    data.byteLength > MEDIA_EMBED_BYTES ||
    sentBytes(data.byteLength) > remainingPromptBytes
  ) {
    return null
  }
  const audio = inlineAudioType(mimeType)
  const normalized = audio ?? mimeType.toLowerCase()
  if (audio) {
    if (prompt.audio) {
      return { type: 'audio', mimeType: normalized, data: data.toString('base64'), uri }
    }
    if (prompt.embeddedMedia && prompt.embeddedContext) {
      return {
        type: 'resource',
        resource: { uri, mimeType: normalized, blob: data.toString('base64') },
      }
    }
    return null
  }
  if (prompt.embeddedMedia && prompt.embeddedContext && isEmbeddedMediaType(normalized)) {
    return {
      type: 'resource',
      resource: { uri, mimeType: normalized, blob: data.toString('base64') },
    }
  }
  return null
}

// The same prefix git looks at to call a file binary.
const TEXT_PROBE_BYTES = 8_000
const utf8 = new TextDecoder('utf-8', { fatal: true })

/** A file's text when an agent can be given it whole: valid UTF-8, with no NUL where git looks. */
export function textOf(data: Uint8Array): string | null {
  if (data.subarray(0, TEXT_PROBE_BYTES).includes(0)) return null
  try {
    return utf8.decode(data)
  } catch {
    return null
  }
}

/** One of the image types every model takes, by its signature, not its name. */
export function modelImageType(data: Uint8Array): string | null {
  const ascii = (start: number, end: number) =>
    Buffer.from(data.subarray(start, end)).toString('latin1')
  if (data[0] === 0x89 && ascii(1, 8) === 'PNG\r\n\x1a\n') return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  return null
}

const PLAIN_EXTENSION = /^\.[a-z0-9]{1,16}$/

type Named = Pick<AttachmentRecord, 'type' | 'name' | 'hash' | 'mimeType' | 'extension'>

function fileName(record: Named): string {
  if (record.type === 'file') {
    // 智能体工具依赖文件名后缀识别类型：优先保留原文件名后缀，无有效后缀时按 MIME 补全。
    const extension = path.extname(record.name).toLowerCase()
    if (PLAIN_EXTENSION.test(extension)) return `${record.hash}${extension}`
    const mimeType = record.mimeType ?? ''
    const fallback =
      EXTENSIONS[mimeType] ?? TEXT_EXTENSIONS.get(mimeType) ?? (isTextType(mimeType) ? '.txt' : '')
    return `${record.hash}${fallback}`
  }
  if (record.type === 'text' && record.extension) return `${record.hash}${record.extension}`
  const mimeType = record.mimeType ?? ''
  return `${record.hash}${EXTENSIONS[mimeType] ?? (isTextType(mimeType) ? '.txt' : '')}`
}

/** The name of the saved bytes of each record that has them. */
function savedNames(records: Iterable<AttachmentRecord>): Set<string> {
  const names = new Set<string>()
  for (const record of records) if (record.hash) names.add(fileName(record))
  return names
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string'

/** A stored record, or null; one stored before files could be attached is an image without a path. */
function attachmentRecord(value: unknown): AttachmentRecord | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    !isStringOrNull(value.mimeType) ||
    (value.size !== null && typeof value.size !== 'number') ||
    !isStringOrNull(value.thumb) ||
    typeof value.addedAt !== 'number' ||
    (value.heldAt !== undefined && typeof value.heldAt !== 'number') ||
    (value.extension !== undefined &&
      (value.type !== 'text' ||
        typeof value.extension !== 'string' ||
        !PLAIN_EXTENSION.test(value.extension))) ||
    (value.animated !== undefined && (value.type !== 'image' || value.animated !== true))
  ) {
    return null
  }
  const hash = value.hash ?? null
  const granted = value.path ?? null
  if (!isStringOrNull(hash) || (hash !== null && !HASH.test(hash)) || !isStringOrNull(granted)) {
    return null
  }
  const saved = hash !== null && value.mimeType !== null && typeof value.size === 'number'
  const valid =
    value.type === 'image'
      ? saved
      : value.type === 'text'
        ? saved && granted === null
        : value.type === 'file'
          ? granted !== null
            ? hash === null && typeof value.size === 'number'
            : saved
          : value.type === 'folder' && granted !== null && hash === null && value.size === null
  if (!valid) return null
  return {
    id: value.id,
    type: value.type as AttachmentRecord['type'],
    name: value.name,
    mimeType: value.mimeType,
    size: value.size as number | null,
    hash,
    path: granted,
    thumb: value.thumb,
    addedAt: value.addedAt,
    ...(value.heldAt !== undefined ? { heldAt: value.heldAt as number } : {}),
    ...(value.extension !== undefined ? { extension: value.extension as string } : {}),
    ...(value.animated === true ? { animated: true as const } : {}),
  }
}

export function parseAttachmentsFile(data: Record<string, unknown>): AttachmentsFile | string {
  if (!Array.isArray(data.attachments)) return 'attachments is not a list'
  // One bad record costs only itself.
  return {
    version: 1,
    attachments: data.attachments.flatMap((value) => attachmentRecord(value) ?? []),
  }
}

export interface AttachmentsOptions {
  userDataPath: string
  log: LogFn
  now?: () => number
}

export class Attachments {
  private readonly file: JsonFile<AttachmentsFile>
  private readonly dir: string
  private readonly now: () => number
  private readonly records = new Map<string, AttachmentRecord>()
  private readonly grants = new Map<string, AttachmentGrant & { at: number }>()
  private readonly fileLocks = new Map<string, Promise<void>>()
  /** The copies that links sent to an agent point to. */
  readonly sent: SentCopies

  constructor(private readonly options: AttachmentsOptions) {
    this.now = options.now ?? Date.now
    this.dir = path.join(options.userDataPath, 'attachments')
    this.sent = new SentCopies({
      dir: this.sentDir,
      maxAgeMs: ATTACHMENT_MAX_AGE_MS,
      log: options.log,
      now: this.now,
      drafts: () => {
        const hashes = new Set<string>()
        for (const { path: added } of this.records.values()) {
          if (added) addSentHashes(added, hashes)
        }
        return hashes
      },
    })
    this.file = new JsonFile<AttachmentsFile>({
      file: path.join(options.userDataPath, 'state', 'attachments.json'),
      version: 1,
      migrations: {},
      parse: parseAttachmentsFile,
      empty: () => ({ version: 1, attachments: [] }),
      log: options.log,
      now: this.now,
    })
  }

  /** Reads the records, dropping old ones and the saved bytes no record holds. */
  async load(): Promise<void> {
    const data = await this.file.load()
    const cutoff = this.now() - ATTACHMENT_MAX_AGE_MS
    for (const record of data.attachments) {
      if ((record.heldAt ?? record.addedAt) >= cutoff) this.records.set(record.id, record)
    }
    if (this.records.size !== data.attachments.length) this.save()
    const kept = savedNames(this.records.values())
    for (const name of await this.files(this.dir)) {
      if (kept.has(name)) continue
      await this.withFileLock(name, async () => {
        if (!this.isNameHeld(name)) await this.removeFile(path.join(this.dir, name))
      })
    }
  }

  /** Takes the paths main granted for picked or dropped files; each serves one attachment. */
  grant(grants: readonly AttachmentGrant[]): void {
    const now = this.now()
    for (const [id, grant] of this.grants) {
      if (grant.at < now - GRANT_MAX_AGE_MS) this.grants.delete(id)
    }
    for (const grant of grants) this.grants.set(grant.grantId, { ...grant, at: now })
  }

  /**
   * 接收客户端上传的原始字节附件：模型支持的图片存为 `image`；不超过内联阈值且为有效 UTF-8 的文本存为 `text`；
   * 超大文本（> EMBED_BYTES）、非 UTF-8 编码文本文件及其他二进制文件均存为 `file`，发送时以 `resource_link` 交给智能体按需读取。
   */
  async add(source: AttachmentSource, thumb: string | null): Promise<Attachment> {
    if ('grantId' in source) return this.addGranted(source.grantId, thumb)
    const claimed = TYPE_ALIASES[source.mimeType] ?? source.mimeType
    const data = new Uint8Array(source.bytes)
    const mimeType = MODEL_IMAGE_TYPES.includes(claimed)
      ? (modelImageType(data) ?? 'application/octet-stream')
      : claimed
    if (isTextType(mimeType) && data.byteLength <= EMBED_BYTES) {
      const text = textOf(data)
      if (text !== null) return this.addTextBytes({ name: source.name, mimeType }, data, text)
    }
    const image = MODEL_IMAGE_TYPES.includes(mimeType)
    const animated = image && mimeType === 'image/gif' && isAnimatedGif(data)
    const named: Omit<Named, 'hash'> = {
      type: image ? 'image' : 'file',
      name: source.name,
      mimeType,
    }
    const record = await this.addSavedRecord(data, named, (hash) => ({
      id: randomUUID(),
      ...named,
      size: data.byteLength,
      hash,
      path: null,
      thumb: image ? thumb : null,
      addedAt: this.now(),
      ...(animated ? { animated: true as const } : {}),
    }))
    return attachmentOf(record)
  }

  /** 将已校验的小体积 UTF-8 文本存为 `text` 附件，并生成前几行预览缩略图。 */
  private async addTextBytes(
    source: { mimeType: string; name: string },
    data: Uint8Array,
    text: string,
  ): Promise<Attachment> {
    const named = {
      type: 'text',
      name: source.name,
      mimeType: source.mimeType,
      extension: TEXT_EXTENSIONS.get(source.mimeType) ?? '.txt',
    } as const
    const record = await this.addSavedRecord(data, named, (hash) => ({
      id: randomUUID(),
      ...named,
      size: data.byteLength,
      hash,
      path: null,
      thumb: textThumb(text),
      addedAt: this.now(),
    }))
    return attachmentOf(record)
  }

  private addGranted(grantId: string, thumb: string | null): Promise<Attachment> {
    const grant = this.takeGrant(grantId)
    return this.addPath(grant.path, grant.kind, thumb)
  }

  /** The path main granted for a pick or a drop, which serves this one use. */
  takeGrant(grantId: string): AttachmentGrant {
    const grant = this.grants.get(grantId)
    this.grants.delete(grantId)
    if (!grant || grant.at < this.now() - GRANT_MAX_AGE_MS)
      throw invalidParams(t('attachment.grantExpired'))
    return grant
  }

  /**
   * A granted file or folder, or a project's one an `@` mention named once it passed the project's
   * containment. An image a model takes is read now, as its thumbnail is made from this read; a
   * text file is read once more when it is sent, so the agent gets it as it is then.
   */
  async addPath(added: string, kind: 'file' | 'folder', thumb: string | null): Promise<Attachment> {
    const name = path.basename(added) || added
    const resolved = await resolvePath(added, kind, name)
    let record: AttachmentRecord
    if (kind === 'folder') {
      record = {
        id: randomUUID(),
        name,
        path: added,
        thumb: null,
        addedAt: this.now(),
        type: 'folder',
        mimeType: null,
        size: null,
        hash: null,
      }
      this.records.set(record.id, record)
      this.save()
    } else {
      const extension = path.extname(name).toLowerCase()
      const named = OTHER_TYPES[extension] ?? null
      const read =
        resolved.size <=
        (named && MODEL_IMAGE_TYPES.includes(named) ? ATTACHMENT_BYTES : EMBED_BYTES)
          ? await readGranted(resolved.real, name)
          : null
      record = await this.addFileRecord(added, name, extension, resolved.size, read, thumb)
    }
    return attachmentOf(record)
  }

  private async addFileRecord(
    filePath: string,
    name: string,
    extension: string,
    size: number,
    read: Buffer | null,
    thumb: string | null,
  ): Promise<AttachmentRecord> {
    const base = { id: randomUUID(), name, path: filePath, thumb: null, addedAt: this.now() }
    const named = OTHER_TYPES[extension] ?? null
    const image = read && named && MODEL_IMAGE_TYPES.includes(named) ? modelImageType(read) : null
    if (read && image) {
      const animated = image === 'image/gif' && isAnimatedGif(read)
      return this.addSavedRecord(read, { type: 'image', name, mimeType: image }, (hash) => ({
        ...base,
        type: 'image',
        mimeType: image,
        size: read.byteLength,
        hash,
        thumb,
        ...(animated ? { animated: true as const } : {}),
      }))
    }
    // Found to be text or not when it was small enough to read; otherwise named by its extension.
    const text = read !== null && read.byteLength <= EMBED_BYTES && textOf(read) !== null
    const mimeType = read
      ? text
        ? (TEXT_TYPES[extension] ?? 'text/plain')
        : (named ?? 'application/octet-stream')
      : (TEXT_TYPES[extension] ?? named)
    const record: AttachmentRecord = { ...base, type: 'file', mimeType, size, hash: null }
    this.records.set(record.id, record)
    this.save()
    return record
  }

  /**
   * Attaches an existing readable regular file on this host directly without routing bytes through
   * the controlling device. Enforces absolute path validation, canonicalization, regular-file
   * checks, and readability, while reusing the existing image thumbnail pipeline for model images.
   */
  async addFile(
    filePath: string,
    platform: Platform,
    thumb: string | null,
    deps: FileResolveDeps = {},
  ): Promise<Attachment> {
    if (filePath.includes('\0') || !isAbsolutePath(filePath, platform)) {
      throw invalidParams('filePath must be an absolute path')
    }
    const realpathFn = deps.realpath ?? realpath
    const statFn = deps.stat ?? stat
    const openFn = deps.open ?? open
    const readFileFn = deps.readFile ?? readFile
    const pathApi = platform === 'win32' ? path.win32 : path.posix
    const fallbackName = pathApi.basename(filePath) || filePath

    let canonical: string
    try {
      canonical = await canonicalizePath(filePath, platform, realpathFn)
    } catch (error) {
      throw fileAccessError(error, fallbackName)
    }

    const name = pathApi.basename(canonical) || canonical
    let info: { isDirectory(): boolean; isFile(): boolean; size: number }
    try {
      info = await statFn(canonical)
    } catch (error) {
      throw fileAccessError(error, name)
    }
    if (info.isDirectory()) {
      throw invalidParams(t('attachment.isFolder', { name }))
    }
    if (!info.isFile()) {
      throw invalidParams(t('attachment.notFile', { name }))
    }

    try {
      const handle = await openFn(canonical, 'r')
      await handle.close()
    } catch (error) {
      throw fileAccessError(error, name)
    }

    const extension = pathApi.extname(name).toLowerCase()
    const named = OTHER_TYPES[extension] ?? null
    const shouldRead =
      info.size <= (named && MODEL_IMAGE_TYPES.includes(named) ? ATTACHMENT_BYTES : EMBED_BYTES)
    let read: Buffer | null = null
    if (shouldRead) {
      try {
        read = await readFileFn(canonical)
      } catch (error) {
        throw fileAccessError(error, name)
      }
    }

    const record = await this.addFileRecord(canonical, name, extension, info.size, read, thumb)
    return attachmentOf(record)
  }

  /**
   * Attaches an existing readable folder on this host for a single draft/turn without registering
   * it in sidebar project settings. Enforces absolute path validation, directory check, and
   * `opendir` readability so non-folders, missing paths, and unreadable folders fail cleanly.
   */
  async addFolder(
    folderPath: string,
    platform: Platform,
    deps: FolderResolveDeps = {},
  ): Promise<Attachment> {
    if (folderPath.includes('\0') || !isAbsolutePath(folderPath, platform)) {
      throw invalidParams('folderPath must be an absolute path')
    }
    const realpathFn = deps.realpath ?? realpath
    const statFn = deps.stat ?? stat
    const opendirFn = deps.opendir ?? opendir
    const fallbackName = folderName(folderPath, platform)

    let canonical: string
    try {
      canonical = await canonicalizePath(folderPath, platform, realpathFn)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EACCES' || code === 'EPERM') {
        throw new HostError('restricted', t('session.attachmentDenied', { name: fallbackName }))
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw notFound(t('attachment.folderMissing', { name: fallbackName }))
      }
      throw new HostError('restricted', t('session.attachmentUnreadable', { name: fallbackName }))
    }

    const name = folderName(canonical, platform)
    let info: { isDirectory(): boolean }
    try {
      info = await statFn(canonical)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EACCES' || code === 'EPERM') {
        throw new HostError('restricted', t('session.attachmentDenied', { name }))
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw notFound(t('attachment.folderMissing', { name }))
      }
      throw new HostError('restricted', t('session.attachmentUnreadable', { name }))
    }
    if (!info.isDirectory()) {
      throw invalidParams(t('attachment.notFolder', { name }))
    }

    try {
      const dir = await opendirFn(canonical)
      await dir.close()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EACCES' || code === 'EPERM') {
        throw new HostError('restricted', t('session.attachmentDenied', { name }))
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw notFound(t('attachment.folderMissing', { name }))
      }
      throw new HostError('restricted', t('session.attachmentUnreadable', { name }))
    }

    const record: AttachmentRecord = {
      id: randomUUID(),
      type: 'folder',
      name,
      mimeType: null,
      size: null,
      hash: null,
      path: canonical,
      thumb: null,
      addedAt: this.now(),
    }
    this.records.set(record.id, record)
    this.save()
    return attachmentOf(record)
  }

  /**
   * Sets an image's thumbnail, made from what was read, and when it was too large, or of a type no
   * model takes, replaces its bytes with the copy the renderer scaled.
   */
  async update(
    id: string,
    thumb: string | null,
    scaled: { bytes: ArrayBuffer; mimeType: string } | null,
  ): Promise<Attachment> {
    const record = this.get(id)
    if (record.type !== 'image') throw invalidParams(`${record.name} is not an image`)
    let next: AttachmentRecord = { ...record, thumb }
    // Never overwrite preserved animated GIF bytes with a flattened scaled copy.
    if (!scaled || record.animated) {
      this.records.set(id, next)
      this.save()
      return attachmentOf(next)
    }
    if (!MODEL_IMAGE_TYPES.includes(scaled.mimeType)) {
      throw invalidParams(`${scaled.mimeType} is not an image type a model takes`)
    }
    const data = new Uint8Array(scaled.bytes)
    const mimeType = modelImageType(data)
    if (!mimeType) throw invalidParams('Unsupported scaled image data')
    const named = { type: 'image', name: record.name, mimeType } as const
    const hash = createHash('sha256').update(data).digest('hex')
    const name = fileName({ ...named, hash })
    await this.withFileLock(name, async () => {
      await this.writeBytesFile(data, name)
      next = { ...next, mimeType, size: data.byteLength, hash }
      if (mimeType === 'image/gif' && isAnimatedGif(data)) next.animated = true
      // Removed while the bytes were written: drop only if no other record holds them.
      if (this.records.get(id) !== record) {
        if (!this.isNameHeld(name)) await this.removeFile(path.join(this.dir, name))
        throw notFound(t('session.attachmentMissing'))
      }
      this.records.set(id, next)
      this.save()
    })
    await this.dropUnheld([record])
    return attachmentOf(next)
  }

  /** The record of a draft's attachment; `not_found` once it was sent, removed or dropped. */
  get(id: string): AttachmentRecord {
    const record = this.records.get(id)
    if (!record) throw notFound(t('session.attachmentMissing'))
    return record
  }

  /**
   * Which of these records the host still holds, for the drafts that name them; each one's age
   * counts from now, so a draft kept across launches keeps its attachments.
   */
  held(ids: readonly string[]): string[] {
    const at = this.now()
    const held: string[] = []
    for (const id of ids) {
      const record = this.records.get(id)
      if (!record) continue
      // In place: `update` tells a removal from a changed record by its identity.
      record.heldAt = at
      held.push(id)
    }
    if (held.length > 0) this.save()
    return held
  }

  /** Check a queued attachment without renewing its lifetime or loading its bytes. */
  async hasStagedBytes(id: string): Promise<boolean> {
    const record = this.records.get(id)
    if (!record?.hash || (record.heldAt ?? record.addedAt) < this.now() - ATTACHMENT_MAX_AGE_MS) {
      return false
    }
    try {
      const file = await stat(this.bytesPath(record))
      return file.isFile() && file.size === record.size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  /** The attachment as the composer and the thread show it, before it is sent. */
  view(id: string): Attachment {
    return attachmentOf(this.get(id))
  }

  /** The saved bytes of an image, a pasted text or a file handed over as bytes. */
  async bytes(record: AttachmentRecord): Promise<Buffer> {
    if (!record.hash) throw invalidParams(`${record.name} has no saved bytes`)
    try {
      return await readFile(this.bytesPath(record))
    } catch {
      throw notFound(t('session.attachmentGone', { name: record.name }))
    }
  }

  async read(id: string): Promise<AttachmentBytes> {
    const record = this.get(id)
    const data = await this.bytes(record)
    return { mimeType: record.mimeType!, bytes: toArrayBuffer(data) }
  }

  /** A granted file or folder as it is now; `not_found` when it is gone or no longer that kind. */
  resolve(record: AttachmentRecord): Promise<ResolvedPath> {
    if (!record.path || record.type === 'image' || record.type === 'text') {
      return Promise.reject(invalidParams(`${record.name} has no granted path`))
    }
    return resolvePath(record.path, record.type, record.name)
  }

  /**
   * A link for an agent that is sent one rather than the bytes: to a copy of its own, which stays
   * as long as a session refers to it, however the draft's record and bytes go. `sessionId` is
   * the session it is sent in, none for a workflow task's.
   */
  async sentLink(
    record: AttachmentRecord,
    data: Uint8Array,
    sessionId: string | null = null,
  ): Promise<string> {
    return pathToFileURL(await this.sent.write(fileName(record), data, sessionId)).href
  }

  async remove(id: string): Promise<void> {
    this.get(id)
    await this.release([id])
  }

  /** Drops the records once their prompt went or they were removed, and their bytes unless another record holds them. */
  async release(ids: readonly string[]): Promise<void> {
    const released: AttachmentRecord[] = []
    for (const id of ids) {
      const record = this.records.get(id)
      if (!record) continue
      this.records.delete(id)
      released.push(record)
    }
    if (released.length === 0) return
    this.save()
    await this.dropUnheld(released)
  }

  flush(): Promise<void> {
    return this.file.flush()
  }

  /** Folder where sent attachment copies live (including per-session copies). */
  get sentFolder(): string {
    return this.sentDir
  }

  private get sentDir(): string {
    return path.join(this.dir, 'sent')
  }

  private bytesPath(record: Named): string {
    return path.join(this.dir, fileName(record))
  }

  private async withFileLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.fileLocks.get(name) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    this.fileLocks.set(name, next)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.fileLocks.get(name) === next) this.fileLocks.delete(name)
    }
  }

  private isNameHeld(name: string): boolean {
    for (const record of this.records.values()) {
      if (record.hash && fileName(record) === name) return true
    }
    return false
  }

  private async writeBytesFile(data: Uint8Array, name: string): Promise<void> {
    const file = path.join(this.dir, name)
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      const existing = await stat(file).catch(() => null)
      if (!existing?.isFile() || existing.size !== data.byteLength) {
        await writeFile(file, data, { mode: 0o600 })
      }
      notifyStorageWrite(file, true)
    } catch (error) {
      notifyStorageWrite(file, false, error)
      throw error
    }
  }

  /**
   * Serializes saving bytes and registering the record per content-addressed filename so a
   * concurrent release of a duplicate record cannot remove newly added bytes.
   */
  private async addSavedRecord(
    data: Uint8Array,
    named: Omit<Named, 'hash'>,
    build: (hash: string) => AttachmentRecord,
  ): Promise<AttachmentRecord> {
    const hash = createHash('sha256').update(data).digest('hex')
    const name = fileName({ ...named, hash })
    return this.withFileLock(name, async () => {
      await this.writeBytesFile(data, name)
      const record = build(hash)
      this.records.set(record.id, record)
      this.save()
      return record
    })
  }

  /** Removes the saved bytes of these records that no record still holds. */
  private async dropUnheld(records: readonly AttachmentRecord[]): Promise<void> {
    const names = new Set<string>()
    for (const record of records) {
      if (record.hash) names.add(fileName(record))
    }
    for (const name of names) {
      await this.withFileLock(name, async () => {
        if (!this.isNameHeld(name)) await this.removeFile(path.join(this.dir, name))
      })
    }
  }

  /** The files in a folder, none when it does not exist yet. */
  private async files(dir: string): Promise<string[]> {
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      return entries.filter((entry) => entry.isFile()).map((entry) => entry.name)
    } catch {
      return []
    }
  }

  private async removeFile(file: string): Promise<void> {
    await rm(file, { force: true }).catch((error: unknown) =>
      this.options.log('warn', `Could not remove ${file}: ${(error as Error).message}`),
    )
  }

  private save(): void {
    this.file.save({ version: 1, attachments: [...this.records.values()] })
  }
}

function fileAccessError(error: unknown, name: string): HostError {
  if (error instanceof HostError) return error
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'EACCES' || code === 'EPERM') {
    return new HostError('restricted', t('session.attachmentDenied', { name }))
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return notFound(t('attachment.fileMissing', { name }))
  }
  if (code === 'EISDIR') {
    return invalidParams(t('attachment.isFolder', { name }))
  }
  return new HostError('restricted', t('session.attachmentUnreadable', { name }))
}

/** A granted path resolved with `realpath`, which must still be the kind it was granted as. */
export async function resolvePath(
  granted: string,
  kind: 'file' | 'folder',
  name: string,
  deps: FolderResolveDeps = {},
): Promise<ResolvedPath> {
  const realpathFn = deps.realpath ?? realpath
  const statFn = deps.stat ?? stat
  const opendirFn = deps.opendir ?? opendir
  try {
    const real = await realpathFn(granted)
    const info = await statFn(real)
    if (kind === 'folder') {
      if (!info.isDirectory()) throw notFound(t('session.attachmentGone', { name }))
      const dir = await opendirFn(real)
      await dir.close()
      return { real, size: info.size }
    }
    if (info.isFile?.()) return { real, size: info.size }
  } catch (error) {
    if (error instanceof HostError) throw error
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'EACCES' || code === 'EPERM') {
      throw new HostError('restricted', t('session.attachmentDenied', { name }))
    }
  }
  throw notFound(t('session.attachmentGone', { name }))
}

/** The bytes of a granted file, read for the one attachment it was granted for. */
export async function readGranted(real: string, name: string): Promise<Buffer> {
  try {
    return await readFile(real)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const denied = code === 'EACCES' || code === 'EPERM'
    throw notFound(
      t(denied ? 'session.attachmentDenied' : 'session.attachmentUnreadable', { name }),
    )
  }
}

/** A granted file's or folder's `file://` URI; a folder's ends in `/`. */
export function grantedUri(record: Pick<AttachmentRecord, 'type' | 'path'>): string | null {
  if (!record.path) return null
  const href = pathToFileURL(record.path).href
  return record.type === 'folder' && !href.endsWith('/') ? `${href}/` : href
}

/** How an attachment goes to an agent, what its ref says once sent, and the bytes kept for it. */
export interface SentAttachment {
  block: PromptBlock
  changes: Pick<Attachment, 'uri' | 'sent' | 'size' | 'blob' | 'animated'>
  blob: StoredBlob | null
}

/**
 * Builds what goes to the agent for one attachment, from what its prompt capabilities allow: an
 * image as an image or a link, a text file with its contents or as a link, a folder as a link, a
 * pasted text embedded or as text after the message's, and a file handed over as bytes as a link.
 */
export async function sendAttachment(
  store: Attachments,
  record: AttachmentRecord,
  prompt: PromptCapabilities | null,
  options?: {
    /** The session it is sent in. */
    sessionId?: string
    /**
     * On macOS without Full Disk Access, copies a protected path-only file into attachment storage
     * before sending so the agent can read the copy without hitting EPERM.
     */
    copyProtectedPath?: (realPath: string, sentDir: string) => Promise<string | null>
    /** Remaining bytes under PROMPT_BYTES available for inline audio or embedded binary media. */
    remainingPromptBytes?: number
  },
): Promise<SentAttachment> {
  const remainingPromptBytes = options?.remainingPromptBytes ?? PROMPT_BYTES
  if (record.type === 'text') {
    const data = await store.bytes(record)
    const blob = { hash: record.hash!, mime: record.mimeType!, data: new Uint8Array(data) }
    // 兜底保护历史遗留的超大 text 草稿：超过内联阈值时落盘并以文件链接发送，避免撑爆上下文或触发消息体积上限。
    if (data.byteLength > EMBED_BYTES) {
      const uri = await store.sentLink(record, data, options?.sessionId)
      return {
        block: linkBlock(uri, record.name, record.mimeType, record.size),
        changes: { uri, sent: 'linked', size: record.size, blob: blob.hash },
        blob,
      }
    }
    if (prompt?.embeddedContext) {
      // Under a copy of its own, which stays after the draft's goes, so the URI still opens.
      const uri = await store.sentLink(record, data, options?.sessionId)
      return {
        block: pastedTextBlock(data.toString('utf8'), uri, record.mimeType!),
        changes: { uri, sent: 'embedded', size: record.size, blob: blob.hash },
        blob,
      }
    }
    return {
      block: pastedTextBlock(data.toString('utf8'), null, record.mimeType!),
      changes: { uri: null, sent: 'inline', size: record.size, blob: blob.hash },
      blob,
    }
  }
  if (record.type === 'image') {
    const data = await store.bytes(record)
    const blob = { hash: record.hash!, mime: record.mimeType!, data: new Uint8Array(data) }
    const original = grantedUri(record)
    const animated =
      record.animated === true || (record.mimeType === 'image/gif' && isAnimatedGif(data))
    if (prompt?.image && !animated) {
      const block: PromptBlock = {
        type: 'image',
        mimeType: record.mimeType!,
        data: data.toString('base64'),
        ...(original ? { uri: original } : {}),
      }
      return {
        block,
        changes: { uri: original, sent: 'image', size: record.size, blob: blob.hash },
        blob,
      }
    }
    // Animated GIFs and non-image agents receive a file link: prefer the original disk file when
    // still present (copying protected macOS paths when needed), else write a durable sent copy.
    let uri: string | null = null
    if (original && record.path) {
      const exists = await stat(record.path).then(
        (info) => info.isFile(),
        () => false,
      )
      if (exists) {
        if (options?.copyProtectedPath) {
          const copiedPath = await options
            .copyProtectedPath(record.path, store.sentFolder)
            .catch(() => null)
          uri = copiedPath ? pathToFileURL(copiedPath).href : original
        } else {
          uri = original
        }
      }
    }
    uri ??= await store.sentLink(record, data, options?.sessionId)
    return {
      block: linkBlock(uri, record.name, record.mimeType, record.size),
      changes: {
        uri,
        sent: 'linked',
        size: record.size,
        blob: blob.hash,
        ...(animated ? { animated: true as const } : {}),
      },
      blob,
    }
  }
  if (record.type === 'file' && record.hash) {
    // Handed over as bytes, it has no file of its own, so always keep a sent copy for links/resend.
    const data = await store.bytes(record)
    const uri = await store.sentLink(record, data, options?.sessionId)
    const media = mediaBlockFromBytes(uri, record.mimeType, data, prompt, remainingPromptBytes)
    if (media) {
      return {
        block: media,
        changes: { uri, sent: 'embedded', size: data.byteLength, blob: null },
        blob: null,
      }
    }
    return {
      block: linkBlock(uri, record.name, record.mimeType, record.size),
      changes: { uri, sent: 'linked', size: record.size, blob: null },
      blob: null,
    }
  }
  const uri = grantedUri(record)!
  const resolved = await store.resolve(record)
  if (record.type === 'folder') {
    return {
      block: linkBlock(uri, record.name, null, null),
      changes: { uri, sent: 'linked', size: null, blob: null },
      blob: null,
    }
  }
  const sent = await embedFile(
    resolved.real,
    uri,
    record.name,
    record.mimeType,
    prompt,
    resolved.size,
    remainingPromptBytes,
  )
  if (sent.sent === 'linked' && options?.copyProtectedPath) {
    const copiedPath = await options
      .copyProtectedPath(resolved.real, store.sentFolder)
      .catch(() => null)
    if (copiedPath) {
      const copiedUri = pathToFileURL(copiedPath).href
      return {
        block: linkBlock(copiedUri, record.name, record.mimeType, sent.size),
        changes: { uri: copiedUri, sent: 'linked', size: sent.size, blob: null },
        blob: null,
      }
    }
  }
  return {
    block: sent.block,
    changes: { uri, sent: sent.sent, size: sent.size, blob: null },
    blob: null,
  }
}

/**
 * A file with its contents when the agent takes embedded context and it is text up to 256 KB,
 * read now so the agent gets it as it is; otherwise a link to it.
 */
export async function embedFile(
  real: string,
  uri: string,
  name: string,
  mimeType: string | null,
  prompt: PromptCapabilities | null,
  size: number,
  remainingPromptBytes = PROMPT_BYTES,
): Promise<{ block: PromptBlock; sent: 'embedded' | 'linked'; size: number }> {
  const canEmbedMedia =
    prompt !== null &&
    size > 0 &&
    size <= MEDIA_EMBED_BYTES &&
    sentBytes(size) <= remainingPromptBytes &&
    ((inlineAudioType(mimeType) &&
      (prompt.audio || (prompt.embeddedMedia && prompt.embeddedContext))) ||
      (isEmbeddedMediaType(mimeType) && prompt.embeddedMedia === true && prompt.embeddedContext))
  if (canEmbedMedia) {
    const data = await readGranted(real, name)
    const media = mediaBlockFromBytes(uri, mimeType, data, prompt, remainingPromptBytes)
    if (media) return { block: media, sent: 'embedded', size: data.byteLength }
  }
  if (prompt?.embeddedContext && size <= EMBED_BYTES) {
    const data = await readGranted(real, name)
    const text = data.byteLength <= EMBED_BYTES ? textOf(data) : null
    if (text !== null) {
      const type = isTextType(mimeType) ? mimeType! : 'text/plain'
      const block: PromptBlock = { type: 'resource', resource: { uri, mimeType: type, text } }
      return { block, sent: 'embedded', size: data.byteLength }
    }
  }
  return { block: linkBlock(uri, name, mimeType, size), sent: 'linked', size }
}

/** A pasted text as a `resource` under `uri`, or, with no URI, as text after the message's. */
export function pastedTextBlock(text: string, uri: string | null, mimeType: string): PromptBlock {
  return uri ? { type: 'resource', resource: { uri, mimeType, text } } : { type: 'text', text }
}

/** A block's share of `PROMPT_BYTES`, as the host counts a prompt: text, base64 and embedded content. */
export function blockBytes(block: PromptBlock): number {
  switch (block.type) {
    case 'text':
      return Buffer.byteLength(block.text, 'utf8')
    case 'image':
    case 'audio':
      return block.data.length
    case 'resource':
      return 'text' in block.resource
        ? Buffer.byteLength(block.resource.text, 'utf8')
        : block.resource.blob.length
    default:
      return 0
  }
}

/** A `resource_link`, with the type and size when they are known. */
export function linkBlock(
  uri: string,
  name: string,
  mimeType: string | null,
  size: number | null,
): PromptBlock {
  return {
    type: 'resource_link',
    uri,
    name,
    ...(mimeType ? { mimeType } : {}),
    ...(size !== null ? { size } : {}),
  }
}

function attachmentOf(record: AttachmentRecord): Attachment {
  return {
    id: record.id,
    type: record.type,
    name: record.name,
    uri: grantedUri(record),
    mimeType: record.mimeType,
    size: record.size,
    sent: null,
    thumb: record.thumb,
    blob: null,
    ...(record.animated ? { animated: true as const } : {}),
  }
}

export function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
}

export interface MaterializedStepAttachment {
  /** Durable readable path on this host (`attachments/sent/...` or resolved granted file). */
  path: string
  /** MIME type known by the host's attachment store. */
  mimeType: string | null
}

/**
 * Validates an uploaded host `attachmentId` and materializes it to a durable readable file path
 * on this host for workflow step input / retrigger context. Rejects unknown/expired records and
 * folders; uploaded byte records are copied into `attachments/sent/` so they survive draft release.
 */
export async function materializeStepAttachment(
  store: Attachments,
  attachmentId: string,
  options?: {
    copyProtectedPath?: (realPath: string, sentDir: string) => Promise<string | null>
  },
): Promise<MaterializedStepAttachment> {
  const record = store.get(attachmentId)
  if (record.type === 'folder') {
    throw invalidParams(t('attachment.isFolder', { name: record.name }))
  }
  if (record.hash !== null) {
    const data = await store.bytes(record)
    const uri = await store.sentLink(record, data)
    return { path: fileURLToPath(uri), mimeType: record.mimeType }
  }
  const resolved = await store.resolve(record)
  if (options?.copyProtectedPath) {
    const copiedPath = await options
      .copyProtectedPath(resolved.real, store.sentFolder)
      .catch(() => null)
    if (copiedPath) {
      return { path: copiedPath, mimeType: record.mimeType }
    }
  }
  return { path: resolved.real, mimeType: record.mimeType }
}

/**
 * Reads bounded UTF-8 text from an uploaded step attachment already materialized inside this
 * host's `attachments/sent/` folder. Enforces realpath containment so arbitrary host paths can
 * never be read and forwarded to remote workflow steps.
 */
export async function readMaterializedAttachmentText(
  store: Attachments,
  attachment: Pick<StepInputAttachment, 'attachmentId' | 'path'>,
  maxBytes: number,
  platform: Platform = process.platform,
): Promise<string | null> {
  if (!attachment.attachmentId || !attachment.path || maxBytes <= 0) return null
  try {
    const sentRoot = await realpath(store.sentFolder)
    const realTarget = await realpath(attachment.path)
    if (!isInside(realTarget, sentRoot, platform)) return null
    const info = await stat(realTarget)
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return null
    const data = await readFile(realTarget)
    if (data.byteLength > maxBytes) return null
    return textOf(data)
  } catch {
    return null
  }
}
