// A project's files as the Files pane lists, reads and searches them through the agent host.

import type { MediaFile, MediaGrant } from './media'

/** Paths are relative to the project's root, with `/` between segments on every platform. */
export interface FileList {
  paths: string[]
  /** Folders with nothing in them on disk, which no path in `paths` names. */
  folders: string[]
  /**
   * Files git ignores, outside the folders of `ignoredFolders`. Absent outside a repository, and
   * from a host that lists none.
   */
  ignored?: string[]
  /** Folders git ignores as a whole, whose insides are read with `files.listFolder` when opened. */
  ignoredFolders?: string[]
  /** The project holds more files than FILE_LIST_LIMIT; the list stops there. */
  truncated: boolean
}

/** A folder's own files and folders, by their paths from the project's root. */
export interface FolderList {
  files: string[]
  folders: string[]
  /** The folder holds more than FILE_LIST_LIMIT entries; the list stops there. */
  truncated: boolean
}

export type FileContent =
  // `version` is the SHA-256 of the bytes; `editable` is false when they are not valid UTF-8, or
  // the file is one an agent keeps for itself.
  | { kind: 'text'; path: string; size: number; text: string; version: string; editable: boolean }
  // Named as media or a document and its first bytes say which kind: not read, but granted on the
  // media scheme.
  | { kind: 'media'; path: string; grant: MediaGrant }
  | { kind: 'binary'; path: string; size: number }
  // Larger than `limit`, which is FILE_READ_LIMIT (or HTML_PREVIEW_LIMIT for HTML files); not read.
  | { kind: 'too-large'; path: string; size: number; limit: number }

/**
 * `files.read` as a paired device gets it: a media file is described, not granted, since only
 * main serves the media scheme; the device reads its bytes with `media.read`.
 */
export type DeviceFileContent =
  | Exclude<FileContent, { kind: 'media' }>
  | { kind: 'media'; path: string; media: Omit<MediaFile, 'path'> }

/** A saved file's new version and size in bytes. */
export interface FileWritten {
  version: string
  size: number
}

export interface FileMatch {
  path: string
  line: number // 1-based
  text: string // the line, cut to FILE_MATCH_CHARS
}

export interface FileSearch {
  matches: FileMatch[]
  /** More lines match than FILE_SEARCH_LIMIT. */
  truncated: boolean
}

export const FILE_LIST_LIMIT = 50_000
export const FILE_READ_LIMIT = 1024 * 1024
/** Maximum size in bytes for reading and previewing HTML files (10 MB). */
export const HTML_PREVIEW_LIMIT = 10_000_000
/** Threshold in bytes above which an HTML preview displays a dismissible large-file banner (2 MB). */
export const HTML_PREVIEW_WARN_BYTES = 2_000_000
export const FILE_SEARCH_LIMIT = 500
export const FILE_MATCH_CHARS = 300

const HTML_EXTENSION = /\.html?$/i

/** Whether `path` names an HTML file by extension (`.html` or `.htm`). */
export function isHtmlPath(path: string): boolean {
  return HTML_EXTENSION.test(path)
}

/** Read and write byte limit for `path`: 10 MB for HTML files, 1 MB for other text files. */
export function fileReadLimit(
  path: string,
  defaultLimit = FILE_READ_LIMIT,
  htmlLimit = HTML_PREVIEW_LIMIT,
): number {
  return isHtmlPath(path) ? htmlLimit : defaultLimit
}

/** Whether `content` is a large HTML file (> 2 MB and <= 10 MB) that shows a top warning banner. */
export function isLargeHtmlPreview(path: string, content: FileContent | null): boolean {
  return (
    content !== null &&
    content.kind === 'text' &&
    isHtmlPath(path) &&
    content.size > HTML_PREVIEW_WARN_BYTES &&
    content.size <= HTML_PREVIEW_LIMIT
  )
}

/** 判断文件读取错误是否因为目标路径实际为文件夹。 */
export function isDirectoryReadError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('data' in error)) return false
  const data = (error as { data?: unknown }).data
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { reason?: unknown }).reason === 'is_directory'
  )
}

/** 主机全盘浏览快速入口目录（主目录、桌面、下载、文档、磁盘根）。 */
export interface HostFsRoot {
  label: string
  path: string
  kind: 'home' | 'desktop' | 'downloads' | 'documents' | 'drive' | 'root'
}

export interface HostFsRootsResult {
  home: string
  sep: '/' | '\\'
  roots: HostFsRoot[]
}

/** 主机全盘目录中的单条文件/文件夹元数据。 */
export interface HostFsEntry {
  name: string
  path: string
  kind: 'file' | 'dir' | 'symlink'
  targetKind?: 'file' | 'dir' | 'broken'
  size: number
  mtimeMs: number
  hidden: boolean
  readable: boolean
  writable: boolean
}

export interface HostFsListDirResult {
  path: string
  parent: string | null
  entries: HostFsEntry[]
  truncated: boolean
}

export interface HostFsStatResult extends HostFsEntry {
  mimeType?: string
  isText?: boolean
}
