// A project's files for the Files pane: listed, read and searched through git when the project
// is in a repository, and through a bounded walk of the folder when it is not.

import { execFile, type ExecFileException } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants, type BigIntStats, type Stats } from 'node:fs'
import {
  access,
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  type FileHandle,
} from 'node:fs/promises'
import path from 'node:path'
import {
  FILE_LIST_LIMIT,
  FILE_MATCH_CHARS,
  FILE_READ_LIMIT,
  FILE_SEARCH_LIMIT,
  HTML_PREVIEW_LIMIT,
  copyFileName,
  fileReadLimit,
  formatFileMatchPreview,
  isRelativePathWithin,
  type DeviceFileContent,
  type FileContent,
  type FileList,
  type FileMatch,
  type FileSearch,
  type FileWritten,
  type FolderList,
  type ProjectPathStat,
} from '@shared/files'
import type { MediaFile, MediaGrant } from '@shared/media'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams, notFound } from './errors'
import { commandFailureText, GIT_TIMEOUT_MS, type Exec, type ExecResult } from './git/exec'
import { t } from './i18n'
import { mapLimit } from './map-limit'
import { canonicalizePath, isAbsolutePath, pathKey } from './paths'
import { decodeText, type EncodingChoice } from './text-encoding/decode'

export interface FilesLimits {
  list: number
  read: number
  /** Read and write limit in bytes for HTML files (`.html` / `.htm`). */
  htmlRead: number
  search: number
  matchChars: number
  /** Files the search reads when the project is not in a repository. */
  scanFiles: number
  /** Total file bytes the non-git search reads before skipping remaining files. */
  scanBytes: number
  /** Directory levels below the project the walk reads. */
  depth: number
  /** Empty folders the list names. */
  folders: number
  /** Entries read on disk to find empty folders among the ones git names untracked. */
  folderScan: number
}

const DEFAULT_LIMITS: FilesLimits = {
  list: FILE_LIST_LIMIT,
  read: FILE_READ_LIMIT,
  htmlRead: HTML_PREVIEW_LIMIT,
  search: FILE_SEARCH_LIMIT,
  matchChars: FILE_MATCH_CHARS,
  scanFiles: 5_000,
  scanBytes: 64 * 1024 * 1024,
  depth: 20,
  folders: 5_000,
  folderScan: 20_000,
}

const GIT_MAX_BUFFER = 64 * 1024 * 1024
// The same prefix git looks at to call a file binary.
const BINARY_PROBE_BYTES = 8_000
const SCAN_BATCH = 16
const SCAN_BATCH_BYTES = 16 * 1024 * 1024
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(['.git', 'node_modules'])
// Generated cache folders kept collapsed as `partialFolders` in non-git walks until opened.
const LAZY_DIRS: ReadonlySet<string> = new Set(['.gradle', '.cxx', '.godot', '__pycache__'])
const EMPTY_SEARCH: FileSearch = { matches: [], truncated: false }
// Copies named after a taken name: `name copy.ext`, then `name copy 2.ext` and on.
const COPY_NAMES = 1_000
// Folders one `git check-ignore` is asked about, short of any command line's limit.
const IGNORE_BATCH = 100
const NESTED_REPO_CONCURRENCY = 4
const MAX_NESTED_REPO_DEPTH = 4

export interface FilesServiceDeps {
  /** Runs git; it must give git the agent environment. */
  exec: Exec
  platform: Platform
  /** A grant on the media scheme for a file at its real path, or null when it is no media or document. */
  media(real: string, info: Stats): Promise<MediaGrant | null>
  /** The same file described as media or a document for a paired device, granting nothing. */
  describeMedia(real: string, info: Stats): Promise<Omit<MediaFile, 'path'> | null>
  /** Moves these absolute paths to the system's trash; throws when it could not. */
  trash(paths: string[]): Promise<void>
  /** Notifies caches immediately after a host-side mutation changes entries under `root`. */
  onMutate?(root: string): void
  /** Replaces the default limits, for tests. */
  limits?: Partial<FilesLimits>
  /** Overrides temp-file fchmod during atomic replacement, for tests. */
  chmodHandle?(handle: FileHandle, mode: number): Promise<void>
  /** Wraps the open FileHandle used during in-place writes, for tests. */
  wrapInPlaceHandle?(handle: FileHandle): InPlaceHandle
  /** Overrides macOS extended-attribute detection and migration during atomic replacement, for tests. */
  macosExtendedAttributes?: MacosExtendedAttributesOps
  /** Overrides `fs.rename` during entry moves/renames, for tests. */
  renameEntry?(from: string, to: string): Promise<void>
}

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortedUnique(paths: string[]): string[] {
  paths.sort(byCodeUnit)
  return paths.filter((value, index) => index === 0 || value !== paths[index - 1])
}

function pathDepth(relative: string): number {
  let depth = 0
  for (let i = 0; i < relative.length; i++) {
    if (relative.charCodeAt(i) === 47) depth++
  }
  return depth
}

function byDepthThenCodeUnit(a: string, b: string): number {
  const depthDiff = pathDepth(a) - pathDepth(b)
  return depthDiff !== 0 ? depthDiff : byCodeUnit(a, b)
}

function topSegment(relative: string): string {
  const slash = relative.indexOf('/')
  return slash < 0 ? '' : relative.slice(0, slash)
}

function directoryGroupKey(directory: string): string {
  if (directory === '') return ''
  const slash = directory.indexOf('/')
  return slash < 0 ? directory : directory.slice(0, slash)
}

function groupByTopSegment(paths: readonly string[]): string[][] {
  const buckets = new Map<string, string[]>()
  for (const file of paths) {
    const key = topSegment(file)
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = []
      buckets.set(key, bucket)
    }
    bucket.push(file)
  }
  return [...buckets.entries()].sort(([a], [b]) => byCodeUnit(a, b)).map(([, group]) => group)
}

/**
 * Picks up to `limit` paths across groups with water-filling fairness: smaller groups keep all
 * paths while oversized groups share the remaining budget equally, keeping shallowest paths first
 * inside each group. Returns kept paths sorted by code unit alongside any dropped paths.
 */
function selectFairPaths(
  groups: readonly (readonly string[])[],
  limit: number,
): { paths: string[]; dropped: string[]; truncated: boolean } {
  const nonEmpty: string[][] = []
  let rawTotal = 0
  for (const group of groups) {
    if (group.length === 0) continue
    const unique = sortedUnique([...group])
    nonEmpty.push(unique)
    rawTotal += unique.length
  }
  if (rawTotal === 0) return { paths: [], dropped: [], truncated: false }
  if (rawTotal <= limit) {
    const merged: string[] = []
    for (const group of nonEmpty) {
      for (const file of group) merged.push(file)
    }
    return { paths: sortedUnique(merged), dropped: [], truncated: false }
  }
  if (limit <= 0) {
    const merged: string[] = []
    for (const group of nonEmpty) {
      for (const file of group) merged.push(file)
    }
    return { paths: [], dropped: sortedUnique(merged), truncated: true }
  }

  const seen = new Set<string>()
  const deduped: string[][] = []
  let uniqueTotal = 0
  for (const group of nonEmpty) {
    const clean: string[] = []
    for (const file of group) {
      if (seen.has(file)) continue
      seen.add(file)
      clean.push(file)
    }
    if (clean.length > 0) {
      deduped.push(clean)
      uniqueTotal += clean.length
    }
  }
  if (uniqueTotal <= limit) {
    const merged: string[] = []
    for (const group of deduped) {
      for (const file of group) merged.push(file)
    }
    return { paths: sortedUnique(merged), dropped: [], truncated: false }
  }

  const ordered = deduped
    .map((group) => ({ group, key: group[0]! }))
    .sort((a, b) => a.group.length - b.group.length || byCodeUnit(a.key, b.key))

  const quotas = new Array<number>(ordered.length)
  let remainingBudget = limit
  let remainingGroups = ordered.length
  for (let i = 0; i < ordered.length; i++) {
    const fairShare = Math.floor(remainingBudget / remainingGroups)
    if (ordered[i]!.group.length <= fairShare) {
      quotas[i] = ordered[i]!.group.length
      remainingBudget -= ordered[i]!.group.length
      remainingGroups--
      continue
    }
    const base = Math.floor(remainingBudget / remainingGroups)
    const extra = remainingBudget % remainingGroups
    const rest = ordered
      .slice(i)
      .map((entry, offset) => ({ index: i + offset, key: entry.key }))
      .sort((a, b) => byCodeUnit(a.key, b.key))
    for (let j = 0; j < rest.length; j++) {
      quotas[rest[j]!.index] = base + (j < extra ? 1 : 0)
    }
    break
  }

  const picked: string[] = []
  const dropped: string[] = []
  for (let i = 0; i < ordered.length; i++) {
    const group = ordered[i]!.group
    const quota = quotas[i] ?? 0
    if (quota <= 0) {
      for (const file of group) dropped.push(file)
      continue
    }
    if (quota >= group.length) {
      for (const file of group) picked.push(file)
    } else {
      const shallowFirst = [...group].sort(byDepthThenCodeUnit)
      for (let j = 0; j < quota; j++) picked.push(shallowFirst[j]!)
      for (let j = quota; j < shallowFirst.length; j++) dropped.push(shallowFirst[j]!)
    }
  }
  return { paths: sortedUnique(picked), dropped, truncated: true }
}

function hasAncestorFolder(folder: string, set: ReadonlySet<string>): boolean {
  for (let slash = folder.lastIndexOf('/'); slash > 0; slash = folder.lastIndexOf('/', slash - 1)) {
    if (set.has(folder.slice(0, slash))) return true
  }
  return false
}

function firstMissingFolderPrefix(folder: string, knownFolders: ReadonlySet<string>): string {
  for (let slash = folder.indexOf('/'); slash > 0; slash = folder.indexOf('/', slash + 1)) {
    const prefix = folder.slice(0, slash)
    if (!knownFolders.has(prefix)) return prefix
  }
  return folder
}

function outermostFolders(candidates: Iterable<string>): Set<string> {
  const ordered = [...candidates].sort(byDepthThenCodeUnit)
  const minimal = new Set<string>()
  for (const folder of ordered) {
    if (!hasAncestorFolder(folder, minimal)) minimal.add(folder)
  }
  return minimal
}

/**
 * Resolves the outermost folders whose contents were dropped or left unread during a truncated
 * listing, bounded to `limit` by collapsing deepest folders into their parent when needed so
 * every truncated branch remains reachable via on-demand `files.listFolder` expansion.
 */
function collectPartialFolders(options: {
  keptPaths: readonly string[]
  keptFolders: readonly string[]
  droppedPaths: readonly string[]
  extraPartial?: readonly string[]
  limit: number
}): { partialFolders: string[]; rootTruncated: boolean } {
  const { keptPaths, keptFolders, droppedPaths, extraPartial, limit } = options
  const keptKnownFolders = new Set<string>()
  const addAncestors = (folder: string): void => {
    for (let cur = folder; cur !== '' && !keptKnownFolders.has(cur); cur = folderOf(cur)) {
      keptKnownFolders.add(cur)
    }
  }
  for (const file of keptPaths) addAncestors(folderOf(file))
  for (const folder of keptFolders) addAncestors(folder)

  const candidates = new Set<string>()
  let rootTruncated = false
  for (const file of droppedPaths) {
    const parent = folderOf(file)
    if (parent === '') {
      rootTruncated = true
      continue
    }
    candidates.add(firstMissingFolderPrefix(parent, keptKnownFolders))
  }
  for (const folder of extraPartial ?? []) {
    if (folder === '') {
      rootTruncated = true
      continue
    }
    candidates.add(firstMissingFolderPrefix(folder, keptKnownFolders))
  }
  if (candidates.size === 0) return { partialFolders: [], rootTruncated }
  if (limit <= 0) return { partialFolders: [], rootTruncated: true }

  let minimal = outermostFolders(candidates)
  while (minimal.size > limit) {
    let maxDepth = 0
    for (const folder of minimal) {
      const depth = pathDepth(folder)
      if (depth > maxDepth) maxDepth = depth
    }
    if (maxDepth === 0) {
      rootTruncated = true
      return { partialFolders: [...minimal].sort(byCodeUnit).slice(0, limit), rootTruncated }
    }
    const next = new Set<string>()
    for (const folder of minimal) {
      if (pathDepth(folder) === maxDepth) {
        const parent = folderOf(folder)
        if (parent !== '') next.add(parent)
        else rootTruncated = true
      } else {
        next.add(folder)
      }
    }
    minimal = outermostFolders(next)
  }
  return { partialFolders: [...minimal].sort(byCodeUnit), rootTruncated }
}

interface InternalFileList {
  list: FileList
  /** Whether entries directly at this folder's root were dropped or omitted. */
  rootTruncated: boolean
}

/**
 * The output of a git command that succeeded; null when git cannot answer here, because it
 * is not installed or the folder is not in a repository; any other failure throws.
 */
function gitOutput(label: string, result: ExecResult): string | null {
  if (result.failure === 'not-found') return null
  if (result.failure === 'cwd-missing') throw notFound(t('files.projectMissing'))
  if (result.failure !== null) throw new HostError('git_error', commandFailureText(label, result))
  return result.code === 0 ? result.stdout : null
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** The text of `bytes`, and whether writing it back as UTF-8 gives the same bytes. */
function decode(bytes: Buffer): { text: string; editable: boolean } {
  try {
    return { text: utf8.decode(bytes), editable: true }
  } catch {
    return { text: bytes.toString('utf8'), editable: false }
  }
}

/** The version of a file read whole, to compare it with later. */
export const versionOf = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex')

// Prefix distinguishes stat+sample tokens for >limit files from raw SHA-256 content hashes.
const OVERSIZE_VERSION_PREFIX = 'stat:'
const OVERSIZE_SAMPLE_BYTES = 8 * 1024

/** The encoding the user chose for a file, by its absolute path. */
export type EncodingChoiceOf = (file: string) => Promise<EncodingChoice>

/** `FileContent` with a version token on `binary` and `too-large` results for conflict checks. */
export type VersionedFileContent =
  | Exclude<FileContent, { kind: 'binary' | 'too-large' }>
  | (Extract<FileContent, { kind: 'binary' }> & { version: string })
  | (Extract<FileContent, { kind: 'too-large' }> & { version: string })

// Windows refuses to replace a file another program holds open; a write in place still works.
const RENAME_REFUSED: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY'])

// Filesystems without POSIX mode support (e.g. WSL 9P shares, DrvFS without metadata, SMB/CIFS,
// FAT/exFAT, and some FUSE mounts) reject fchmod on a freshly written temporary file.
const CHMOD_UNSUPPORTED: ReadonlySet<string> = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EINVAL',
  'ENOSYS',
])

/**
 * Restores POSIX mode bits on an open temporary file handle where supported. Windows has no POSIX
 * umask or permission bits and 9P/UNC redirectors reject fchmod, so it is skipped on win32; on
 * POSIX, unsupported-filesystem errors are ignored while real I/O errors propagate.
 */
export async function preserveFileMode(
  handle: { chmod(mode: number): Promise<void> },
  mode: number,
  platform: Platform,
): Promise<void> {
  if (platform === 'win32') return
  const bits = mode & 0o7777
  if (bits === 0) return
  try {
    await handle.chmod(bits)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
    if (!CHMOD_UNSUPPORTED.has(code)) throw error
  }
}

// Attached automatically by the macOS 13+ kernel to newly created files and immutable from
// user space, so its sole presence does not require seeding the replacement temp file from `real`.
const KERNEL_MANAGED_MACOS_XATTRS: ReadonlySet<string> = new Set(['com.apple.provenance'])

const MACOS_XATTR_TIMEOUT_MS = 30_000
const MACOS_XATTR_MAX_BUFFER = 4 * 1024 * 1024

// Error signatures emitted by `/usr/bin/xattr` on volumes without extended-attribute support
// (e.g. NFSv3 or FUSE mounts).
const XATTR_UNSUPPORTED_PATTERN =
  /\b(?:ENOTSUP|EOPNOTSUPP|ENOSYS)\b|\[Errno (?:45|78)\]|Operation not supported|Function not implemented/i

export type RunSystemCommand = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; maxBuffer: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>

export interface MacosExtendedAttributesOps {
  /**
   * Returns whether `sourcePath` has extended attributes (Finder tags, resource forks, Finder
   * info, custom xattrs, etc.) that must be migrated onto the atomic replacement temp file.
   */
  hasExtendedAttributes(sourcePath: string): Promise<boolean>
  /**
   * Copies extended attributes from `sourcePath` onto the already-created `tempPath` without
   * replacing `tempPath`'s inode. Throws if attributes cannot be preserved safely.
   */
  copyExtendedAttributes(sourcePath: string, tempPath: string): Promise<void>
}

function runSystemCommand(
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; maxBuffer: number; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer,
        env: options.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = error as ExecFileException & { stdout?: string; stderr?: string }
          err.stdout = stdout
          err.stderr = stderr
          reject(err)
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })
}

/**
 * Parses `/usr/bin/xattr -s` output into attribute names that require migration onto a newly
 * created replacement file, excluding kernel-managed `com.apple.provenance`.
 */
export function parsePreservableMacosXattrs(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line) => line !== '' && !KERNEL_MANAGED_MACOS_XATTRS.has(line))
}

function isXattrUnsupportedError(error: unknown): boolean {
  const err = error as (NodeJS.ErrnoException & { stderr?: string }) | undefined
  const code = typeof err?.code === 'string' ? err.code : ''
  if (code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') return true
  const detail = `${err?.stderr ?? ''}\n${err?.message ?? ''}`
  return XATTR_UNSUPPORTED_PATTERN.test(detail)
}

/**
 * macOS extended-attribute preservation helpers backed by `/usr/bin/xattr` and `/bin/cp`.
 * Using `/bin/cp -- src tmp` delegates to Apple's kernel-backed `fcopyfile(COPYFILE_XATTR)` so
 * arbitrarily large binary resource forks, Finder tag plists, FinderInfo, compressed files, and
 * kernel-protected attributes (such as `com.apple.macl`) are handled safely without `ARG_MAX`
 * limits or shell interpolation.
 */
export function createMacosExtendedAttributesOps(
  runCommand: RunSystemCommand = runSystemCommand,
): MacosExtendedAttributesOps {
  return {
    async hasExtendedAttributes(sourcePath: string): Promise<boolean> {
      try {
        const { stdout, stderr } = await runCommand('/usr/bin/xattr', ['-s', '--', sourcePath], {
          timeoutMs: MACOS_XATTR_TIMEOUT_MS,
          maxBuffer: MACOS_XATTR_MAX_BUFFER,
          env: { ...process.env, LC_ALL: 'C' },
        })
        if (stderr.trim() !== '') {
          throw new Error(`Failed to inspect macOS extended attributes: ${stderr.trim()}`)
        }
        return parsePreservableMacosXattrs(stdout).length > 0
      } catch (error) {
        if (isXattrUnsupportedError(error)) return false
        const detail =
          (error as { stderr?: string } | undefined)?.stderr?.trim() ||
          (error instanceof Error ? error.message : String(error))
        throw new Error(
          `Unable to inspect macOS extended attributes before replacing file: ${detail}`,
          { cause: error },
        )
      }
    },

    async copyExtendedAttributes(sourcePath: string, tempPath: string): Promise<void> {
      try {
        const { stderr } = await runCommand('/bin/cp', ['--', sourcePath, tempPath], {
          timeoutMs: MACOS_XATTR_TIMEOUT_MS,
          maxBuffer: MACOS_XATTR_MAX_BUFFER,
          env: { ...process.env, LC_ALL: 'C' },
        })
        if (stderr.trim() !== '') {
          throw new Error(`macOS extended attributes copy reported a warning: ${stderr.trim()}`)
        }
      } catch (error) {
        const detail =
          (error as { stderr?: string } | undefined)?.stderr?.trim() ||
          (error instanceof Error ? error.message : String(error))
        throw new Error(
          `Unable to preserve macOS extended attributes before replacing file: ${detail}`,
          { cause: error },
        )
      }
    },
  }
}

const DEFAULT_MACOS_XATTR_OPS = createMacosExtendedAttributesOps()

function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)
}

export interface InPlaceHandle {
  stat(): Promise<Pick<Stats, 'size'>>
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>
  write(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesWritten: number }>
  truncate(len: number): Promise<void>
  sync(): Promise<void>
}

interface InPlaceBackup {
  bytes: Buffer
  complete: boolean
}

const BACKUP_CHUNK_BYTES = 64 * 1024

export async function readBytes(
  handle: Pick<InPlaceHandle, 'read'>,
  length: number,
): Promise<Buffer> {
  return readBytesAt(handle, 0, length)
}

export async function readBytesAt(
  handle: Pick<InPlaceHandle, 'read'>,
  position: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return buffer.subarray(0, filled)
}

/**
 * Computes a conflict-check token for a file larger than the read limit without loading it into
 * memory: combines device, inode, byte size, nanosecond mtime, and bounded head/mid/tail samples.
 */
export async function oversizeVersionFromHandle(
  handle: FileHandle,
  info: BigIntStats,
): Promise<string> {
  const hash = createHash('sha256')
  hash.update(
    `${info.dev.toString()}:${info.ino.toString()}:${info.size.toString()}:${info.mtimeNs.toString()}\0`,
  )
  if (info.size <= BigInt(Number.MAX_SAFE_INTEGER)) {
    const size = Number(info.size)
    const sample = Math.min(OVERSIZE_SAMPLE_BYTES, size)
    const head = sample > 0 ? await readBytesAt(handle, 0, sample) : Buffer.alloc(0)
    const midStart = Math.max(0, Math.floor((size - sample) / 2))
    const mid = midStart > 0 ? await readBytesAt(handle, midStart, sample) : Buffer.alloc(0)
    const tailStart = Math.max(0, size - sample)
    const tail =
      tailStart > midStart ? await readBytesAt(handle, tailStart, sample) : Buffer.alloc(0)
    for (const chunk of [head, mid, tail]) {
      hash.update(`${chunk.byteLength}:`)
      hash.update(chunk)
      hash.update('\0')
    }
  }
  return `${OVERSIZE_VERSION_PREFIX}${hash.digest('hex')}`
}

/** Writes all of `data` starting at `startOffset`, looping across short writes and failing on zero progress. */
export async function writeAll(
  handle: Pick<InPlaceHandle, 'write'>,
  data: Uint8Array,
  startOffset = 0,
): Promise<void> {
  if (!Number.isInteger(startOffset) || startOffset < 0) {
    throw new RangeError(`Invalid write start offset: ${startOffset}`)
  }
  let written = 0
  while (written < data.byteLength) {
    const remaining = data.byteLength - written
    const { bytesWritten } = await handle.write(data, written, remaining, startOffset + written)
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > remaining) {
      throw new Error(
        bytesWritten === 0
          ? `Short write made no progress at offset ${startOffset + written} (${remaining} bytes remaining)`
          : `Invalid bytesWritten (${bytesWritten}) at offset ${startOffset + written} (${remaining} bytes remaining)`,
      )
    }
    written += bytesWritten
  }
}

/**
 * Captures the original bytes before an in-place overwrite, bounded by `maxBackupBytes`.
 * When the existing file exceeds the cap, captures only the prefix that `writeAll` will overwrite
 * so mid-write failures remain recoverable without unbounded memory use.
 */
async function readInPlaceBackup(
  handle: Pick<InPlaceHandle, 'stat' | 'read'>,
  writeLength: number,
  maxBackupBytes: number,
): Promise<InPlaceBackup> {
  const before = await handle.stat()
  if (before.size <= maxBackupBytes) {
    const cap = maxBackupBytes + 1
    const firstLength = Math.min(before.size + 1, cap)
    const first = await readBytes(handle, firstLength)
    if (first.byteLength <= before.size) {
      return { bytes: first, complete: true }
    }
    if (first.byteLength >= cap) {
      return { bytes: first.subarray(0, Math.min(writeLength, first.byteLength)), complete: false }
    }
    const chunks: Buffer[] = [first]
    let total = first.byteLength
    while (total < cap) {
      const want = Math.min(BACKUP_CHUNK_BYTES, cap - total)
      const chunk = Buffer.allocUnsafe(want)
      const { bytesRead } = await handle.read(chunk, 0, want, total)
      if (bytesRead === 0) break
      chunks.push(chunk.subarray(0, bytesRead))
      total += bytesRead
    }
    const combined = Buffer.concat(chunks, total)
    if (total <= maxBackupBytes) {
      return { bytes: combined, complete: true }
    }
    return { bytes: combined.subarray(0, Math.min(writeLength, total)), complete: false }
  }
  const prefixLength = Math.min(writeLength, before.size)
  const bytes = prefixLength === 0 ? Buffer.alloc(0) : await readBytes(handle, prefixLength)
  return { bytes, complete: prefixLength > 0 && bytes.byteLength < prefixLength }
}

async function rollbackInPlace(
  handle: Pick<InPlaceHandle, 'stat' | 'write' | 'truncate' | 'sync'>,
  backup: InPlaceBackup,
): Promise<void> {
  try {
    let needsFinalTruncate = backup.complete
    if (backup.complete) {
      const current = await handle.stat().catch(() => null)
      if (current !== null) {
        needsFinalTruncate = false
        if (current.size > backup.bytes.byteLength) {
          // Trim excess growth first so recovery has room even after ENOSPC.
          await handle.truncate(backup.bytes.byteLength).catch(() => {
            needsFinalTruncate = true
          })
        }
      }
    }
    await writeAll(handle, backup.bytes, 0)
    if (needsFinalTruncate) {
      await handle.truncate(backup.bytes.byteLength)
    }
  } finally {
    await handle.sync().catch(() => {})
  }
}

/**
 * Overwrites an already-open file handle in place without pre-truncating: snapshots original bytes,
 * writes the full payload, trims any old tail only after all bytes land, syncs, verifies the synced
 * size on disk, and rolls back on failure without masking the original error.
 */
export async function writeHandleInPlace(
  handle: InPlaceHandle,
  bytes: Uint8Array,
  maxBackupBytes: number,
): Promise<FileWritten> {
  const backup = await readInPlaceBackup(handle, bytes.byteLength, maxBackupBytes)
  let truncated = false
  try {
    await writeAll(handle, bytes, 0)
    await handle.truncate(bytes.byteLength)
    truncated = true
    await handle.sync()
    const synced = await handle.stat()
    if (synced.size !== bytes.byteLength) {
      throw new Error(
        `In-place write size mismatch: expected ${bytes.byteLength} bytes, got ${synced.size}`,
      )
    }
    return { version: versionOf(bytes), size: synced.size }
  } catch (error) {
    if (backup.complete || !truncated) {
      await rollbackInPlace(handle, backup).catch(() => {})
    }
    throw error
  }
}

/** Writes `bytes` to a new file at `at`, which fails when anything is there, a link included. */
async function writeNew(at: string, bytes: Uint8Array): Promise<{ mtime: number; size: number }> {
  const handle = await open(at, 'wx', 0o666)
  let info: Stats
  try {
    await handle.writeFile(bytes)
    info = await handle.stat()
  } catch (error) {
    await handle.close().catch(() => {})
    await unlink(at).catch(() => {})
    throw error
  }
  await handle.close()
  return { mtime: info.mtimeMs, size: info.size }
}

/** Parses `git grep -z -n` output: `path NUL line NUL text LF`, in that order. */
function parseGrep(output: string, query: string, limit: number, chars: number): FileSearch {
  const matches: FileMatch[] = []
  let at = 0
  while (at < output.length) {
    const pathEnd = output.indexOf('\0', at)
    if (pathEnd < 0) break
    const lineEnd = output.indexOf('\0', pathEnd + 1)
    if (lineEnd < 0) break
    const textEnd = output.indexOf('\n', lineEnd + 1)
    // The output was cut inside this record.
    if (textEnd < 0) break
    if (matches.length >= limit) return { matches, truncated: true }
    matches.push({
      path: output.slice(at, pathEnd),
      line: Number(output.slice(pathEnd + 1, lineEnd)),
      text: formatFileMatchPreview(output.slice(lineEnd + 1, textEnd), query, chars),
    })
    at = textEnd + 1
  }
  return { matches, truncated: false }
}

/**
 * The name of the `n`th copy of `name`: `a copy.ts`, `a copy 2.ts`; a folder keeps no extension.
 * Clamps the stem to stay within the platform's 255-unit filename component limit, or returns
 * `null` when even one stem character plus suffix and extension cannot fit.
 */
export function copyName(
  name: string,
  n: number,
  folder: boolean,
  platform?: Platform,
): string | null {
  return copyFileName(name, n, folder, platform)
}

/**
 * Builds a short, fixed-length sibling temporary path in the same directory as `real` so atomic
 * replacement of long filenames (e.g. 236-255 chars/bytes) never exceeds filesystem filename
 * component limits.
 */
export function atomicWriteTempPathFor(
  real: string,
  platform: Platform = process.platform === 'win32' ? 'win32' : 'linux',
): string {
  const paths = platform === 'win32' ? path.win32 : path.posix
  return paths.join(paths.dirname(real), `.kettu-${randomBytes(8).toString('hex')}.kettu-tmp`)
}

/**
 * Whether renaming directory `source` to `target` places it inside itself based on platform path
 * rules (`win32` folds case; `darwin`/`linux` check exact prefixes here and verify disk realpaths
 * and inodes in `precheckParentFolders` so case-sensitive volumes still permit distinct-case names).
 */
export function isDirectoryRenameIntoItself(
  source: string,
  target: string,
  platform: Platform,
): boolean {
  const parent = folderOf(target)
  if (parent === '') return false
  if (platform === 'win32') return isRelativePathWithin(parent, source, 'win32')
  return parent === source || parent.startsWith(`${source}/`)
}

const nameOf = (relative: string): string => relative.slice(relative.lastIndexOf('/') + 1)

const folderOf = (relative: string): string => {
  const slash = relative.lastIndexOf('/')
  return slash < 0 ? '' : relative.slice(0, slash)
}

const isGone = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

const isTaken = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST'

/** What `upload` puts in the project: bytes a window or device sent, or a path main granted. */
export type UploadSource = { bytes: ArrayBuffer } | { path: string }

/** Makes a new entry at a path where nothing may be, and leaves nothing there when it fails. */
type MakeAt<T = void> = (at: string) => Promise<T>

type PreparedScanFile =
  | { kind: 'skip' }
  | { kind: 'oversized' }
  | {
      kind: 'read'
      relative: string
      real: string
      size: number
      limit: number
      probedNonBinary: boolean
    }

type LockMode = 'shared' | 'exclusive'

interface LockWaiter {
  mode: LockMode
  grant: () => void
}

interface LockSlot {
  shared: number
  exclusive: boolean
  waiters: LockWaiter[]
}

class KeyLock {
  private readonly slots = new Map<string, LockSlot>()

  async run<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    return this.runLock({ exclusive: keys }, fn)
  }

  async runLock<T>(
    locks: { exclusive?: readonly string[]; shared?: readonly string[] },
    fn: () => Promise<T>,
  ): Promise<T> {
    const modes = new Map<string, LockMode>()
    for (const key of locks.shared ?? []) modes.set(key, 'shared')
    for (const key of locks.exclusive ?? []) modes.set(key, 'exclusive')
    const ordered = [...modes.entries()].sort(([a], [b]) => byCodeUnit(a, b))
    return this.acquire(ordered, 0, fn)
  }

  private acquireKey(key: string, mode: LockMode): Promise<void> {
    let slot = this.slots.get(key)
    if (!slot) {
      slot = { shared: 0, exclusive: false, waiters: [] }
      this.slots.set(key, slot)
    }
    if (mode === 'shared') {
      if (!slot.exclusive && slot.waiters.length === 0) {
        slot.shared++
        return Promise.resolve()
      }
    } else if (!slot.exclusive && slot.shared === 0 && slot.waiters.length === 0) {
      slot.exclusive = true
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      slot.waiters.push({ mode, grant: resolve })
    })
  }

  private releaseKey(key: string, mode: LockMode): void {
    const slot = this.slots.get(key)
    if (!slot) return
    if (mode === 'shared') slot.shared--
    else slot.exclusive = false

    if (!slot.exclusive && slot.shared === 0) {
      const next = slot.waiters[0]
      if (next) {
        if (next.mode === 'exclusive') {
          slot.waiters.shift()
          slot.exclusive = true
          next.grant()
        } else {
          while (slot.waiters[0]?.mode === 'shared') {
            const waiter = slot.waiters.shift()!
            slot.shared++
            waiter.grant()
          }
        }
      }
    }
    if (!slot.exclusive && slot.shared === 0 && slot.waiters.length === 0) {
      this.slots.delete(key)
    }
  }

  private async acquire<T>(
    entries: readonly (readonly [string, LockMode])[],
    index: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (index >= entries.length) return fn()
    const [key, mode] = entries[index]!
    await this.acquireKey(key, mode)
    try {
      return await this.acquire(entries, index + 1, fn)
    } finally {
      this.releaseKey(key, mode)
    }
  }
}

/** A list with its digest, or only the digest when it is the one the caller already holds. */
export function answerFileList(list: FileList, known: string | undefined): FileList {
  const digest = createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 32)
  if (known !== digest) return { ...list, digest }
  return { paths: [], folders: [], truncated: list.truncated, digest, unchanged: true }
}

export class FilesService {
  private readonly limits: FilesLimits
  private readonly paths: path.PlatformPath
  private readonly locks = new KeyLock()

  constructor(private readonly deps: FilesServiceDeps) {
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits }
    this.paths = deps.platform === 'win32' ? path.win32 : path.posix
  }

  private lockKey(real: string): string {
    const key = pathKey(real, this.deps.platform)
    return this.deps.platform === 'darwin' ? key.toLowerCase() : key
  }

  /**
   * Runs `fn` while nothing else of the host writes, moves or renames the entries at the real paths
   * `reals`, which are inside `top`. For a caller that has checked them itself.
   */
  exclusive<T>(top: string, reals: readonly string[], fn: () => Promise<T>): Promise<T> {
    return this.locks.runLock(
      {
        exclusive: reals.map((real) => this.lockKey(real)),
        shared: reals.flatMap((real) => this.ancestorLockKeys(top, real)),
      },
      fn,
    )
  }

  /**
   * Replaces the regular file at the real path `real` as `write` does, for a caller that has
   * checked it and holds it with `exclusive`. `check` runs once the new bytes are beside the file
   * and stops them from taking its place by throwing.
   */
  replaceAllowed(
    real: string,
    bytes: Buffer,
    mode: number,
    check: () => Promise<void>,
  ): Promise<FileWritten> {
    return this.replace(real, bytes, mode, this.limits.read, check)
  }

  /** Canonical lock keys for every ancestor directory strictly between `top` and `real`. */
  private ancestorLockKeys(top: string, real: string): string[] {
    const topKey = this.lockKey(top)
    const keys: string[] = []
    let current = this.paths.dirname(real)
    while (current !== real) {
      const key = this.lockKey(current)
      if (key === topKey || !this.within(top, current)) break
      keys.push(key)
      const parent = this.paths.dirname(current)
      if (parent === current) break
      current = parent
    }
    return keys
  }

  /** The files under `root`, relative and sorted. `root` is a canonical project path. */
  async list(root: string, options?: { lazyFolders?: ReadonlySet<string> }): Promise<FileList> {
    return (
      (await this.listGit(root, this.limits.list, 0)) ??
      (await this.walk(root, this.limits.list, 0, this.limits.depth, options?.lazyFolders))
    ).list
  }

  private mutated<T>(root: string, value: T): T {
    this.deps.onMutate?.(root)
    return value
  }

  /**
   * Lists a git repository's files, entering nested repositories (both untracked repositories
   * reported with a trailing slash and tracked gitlink submodules) instead of dropping them.
   * Returns null when `root` is not in a git repository or git is unavailable.
   */
  private async listGit(
    root: string,
    limit: number,
    depth: number,
  ): Promise<InternalFileList | null> {
    const [staged, others, deleted, untracked, excluded] = await Promise.all([
      this.git(root, ['ls-files', '-z', '--stage']),
      this.git(root, ['ls-files', '-z', '--others', '--exclude-standard']),
      this.git(root, ['ls-files', '-z', '--deleted']),
      // Untracked folders, each once as `name/` however much it holds, where empty ones may be.
      this.git(root, ['ls-files', '-z', '--others', '--directory', '--exclude-standard']),
      // An ignored folder once as `name/`, which git does not go into.
      this.git(root, [
        'ls-files',
        '-z',
        '--others',
        '--ignored',
        '--directory',
        '--exclude-standard',
      ]),
    ])
    const cached = gitOutput('git ls-files --stage', staged)
    const extra = gitOutput('git ls-files --others', others)
    const gone = gitOutput('git ls-files --deleted', deleted)
    const folders = gitOutput('git ls-files --directory', untracked)
    const ignored = gitOutput('git ls-files --ignored', excluded)
    if (
      cached === null ||
      extra === null ||
      gone === null ||
      folders === null ||
      ignored === null
    ) {
      return null
    }
    const missing = new Set(gone.split('\0'))
    const rawFiles: string[] = []
    const nestedRaw: string[] = []
    for (const entry of cached.split('\0')) {
      if (entry === '') continue
      const tab = entry.indexOf('\t')
      if (tab <= 0) continue
      const filePath = entry.slice(tab + 1)
      if (filePath === '' || missing.has(filePath)) continue
      if (entry.startsWith('160000 ')) {
        if (filePath !== '.' && !filePath.split('/').includes('..')) {
          nestedRaw.push(filePath)
        }
        continue
      }
      rawFiles.push(filePath)
    }
    for (const entry of extra.split('\0')) {
      if (entry === '') continue
      if (entry.endsWith('/')) {
        const prefix = entry.slice(0, -1)
        if (prefix !== '' && prefix !== '.' && !prefix.split('/').includes('..')) {
          nestedRaw.push(prefix)
        }
        continue
      }
      if (!missing.has(entry)) rawFiles.push(entry)
    }
    const ownPaths = sortedUnique(rawFiles)
    const nested = sortedUnique(nestedRaw)
    // A folder whose tracked files are all gone from disk is no untracked folder to git.
    const emptied = this.foldersWithout(gone.split('\0'), ownPaths)
    const empty = await this.emptyFolders(root, [...folders.split('\0'), ...emptied])
    // Git names the project's own folder when it ignores all of it, so nothing else is listed.
    if (depth === 0 && ignored.split('\0').includes('./')) {
      const truncated = ownPaths.length > limit
      const kept = truncated ? ownPaths.slice(0, limit) : ownPaths
      const dropped = truncated ? ownPaths.slice(limit) : []
      const top = await this.realRoot(root)
      const own = await this.children(top, top, '', limit)
      const { partialFolders, rootTruncated } =
        dropped.length > 0
          ? collectPartialFolders({
              keptPaths: kept,
              keptFolders: empty,
              droppedPaths: dropped,
              limit: this.limits.folders,
            })
          : { partialFolders: [], rootTruncated: false }
      return {
        list: {
          paths: kept,
          folders: empty,
          ignored: own.files,
          ignoredFolders: own.folders,
          ...(partialFolders.length > 0 && { partialFolders }),
          ...(own.externalSymlinks && { externalSymlinks: own.externalSymlinks }),
          truncated: truncated || own.truncated,
        },
        rootTruncated: rootTruncated || own.truncated,
      }
    }

    const nestedGroups: string[][] = []
    const nestedFolders: string[] = []
    const nestedIgnoredFiles: string[] = []
    const nestedIgnoredFolders: string[] = []
    const nestedPartialFolders: string[] = []
    const nestedExternalSymlinks: string[] = []
    let nestedTruncated = false

    const ownGroups =
      ownPaths.length > limit || nested.length > 0 ? groupByTopSegment(ownPaths) : []

    if (nested.length > 0 && depth < MAX_NESTED_REPO_DEPTH) {
      const ownOverflowCount = ownGroups.filter((group) => group.length > limit).length
      const subLimit = Math.min(limit, Math.ceil(limit / (ownOverflowCount + 1)) + 1)
      const results = await mapLimit(nested, NESTED_REPO_CONCURRENCY, async (prefix) => {
        const subRoot = this.paths.join(root, ...prefix.split('/'))
        try {
          const info = await lstat(subRoot)
          if (!info.isDirectory()) return null
          const sub = (await this.hasGitMarker(subRoot))
            ? await this.listGit(subRoot, subLimit, depth + 1)
            : await this.walk(subRoot, subLimit, depth + 1)
          return sub ? { prefix, sub } : null
        } catch {
          return null
        }
      })
      for (const item of results) {
        if (!item) continue
        const { prefix, sub: subResult } = item
        const { list: sub, rootTruncated: subRootTruncated } = subResult
        const withPrefix = (entry: string): string => `${prefix}/${entry}`
        if (sub.paths.length > 0) nestedGroups.push(sub.paths.map(withPrefix))
        for (const f of sub.folders) nestedFolders.push(withPrefix(f))
        for (const p of sub.ignored ?? []) nestedIgnoredFiles.push(withPrefix(p))
        for (const f of sub.ignoredFolders ?? []) nestedIgnoredFolders.push(withPrefix(f))
        if (subRootTruncated) nestedPartialFolders.push(prefix)
        else {
          for (const f of sub.partialFolders ?? []) nestedPartialFolders.push(withPrefix(f))
        }
        for (const link of sub.externalSymlinks ?? []) nestedExternalSymlinks.push(withPrefix(link))
        if (
          sub.paths.length === 0 &&
          sub.folders.length === 0 &&
          (sub.ignored?.length ?? 0) === 0 &&
          (sub.ignoredFolders?.length ?? 0) === 0 &&
          (sub.partialFolders?.length ?? 0) === 0 &&
          (sub.externalSymlinks?.length ?? 0) === 0 &&
          !subRootTruncated
        ) {
          nestedFolders.push(prefix)
        }
        if (sub.truncated) nestedTruncated = true
      }
    } else if (nested.length > 0 && ownPaths.length > limit) {
      nestedTruncated = true
      for (const prefix of nested) nestedPartialFolders.push(prefix)
    }

    const selected =
      ownPaths.length > limit || nestedGroups.length > 0
        ? selectFairPaths([...ownGroups, ...nestedGroups], limit)
        : { paths: ownPaths, dropped: [], truncated: false }
    const truncatedPaths = selected.truncated || nestedTruncated
    const kept = selected.paths
    const allFolders =
      nestedFolders.length > 0
        ? sortedUnique([...empty, ...nestedFolders]).slice(0, this.limits.folders)
        : empty
    const { partialFolders, rootTruncated } =
      selected.dropped.length > 0 || nestedPartialFolders.length > 0
        ? collectPartialFolders({
            keptPaths: kept,
            keptFolders: allFolders,
            droppedPaths: selected.dropped,
            extraPartial: nestedPartialFolders,
            limit: this.limits.folders,
          })
        : { partialFolders: [], rootTruncated: false }
    const allExternalSymlinks =
      nestedExternalSymlinks.length > 0
        ? sortedUnique(nestedExternalSymlinks).slice(0, this.limits.folders)
        : []

    const ignoredBudget = Math.max(0, limit - kept.length)
    const ownIgnored = this.ignoredEntries(ignored, ignoredBudget)
    if (nestedIgnoredFiles.length === 0 && nestedIgnoredFolders.length === 0) {
      return {
        list: {
          paths: kept,
          folders: allFolders,
          ignored: ownIgnored.files,
          ignoredFolders: ownIgnored.folders,
          ...(partialFolders.length > 0 && { partialFolders }),
          ...(allExternalSymlinks.length > 0 && { externalSymlinks: allExternalSymlinks }),
          truncated: truncatedPaths || ownIgnored.truncated,
        },
        rootTruncated,
      }
    }
    const mergedIgnored = this.mergeIgnored(
      ownIgnored.files,
      ownIgnored.folders,
      nestedIgnoredFiles,
      nestedIgnoredFolders,
      ignoredBudget,
    )
    return {
      list: {
        paths: kept,
        folders: allFolders,
        ignored: mergedIgnored.files,
        ignoredFolders: mergedIgnored.folders,
        ...(partialFolders.length > 0 && { partialFolders }),
        ...(allExternalSymlinks.length > 0 && { externalSymlinks: allExternalSymlinks }),
        truncated: truncatedPaths || ownIgnored.truncated || mergedIgnored.truncated,
      },
      rootTruncated,
    }
  }

  /** Merges ignored files and folders from the root and nested repositories under one `limit`. */
  private mergeIgnored(
    ownFiles: readonly string[],
    ownFolders: readonly string[],
    nestedFiles: readonly string[],
    nestedFolders: readonly string[],
    limit: number,
  ): { files: string[]; folders: string[]; truncated: boolean } {
    const tagged = sortedUnique([
      ...ownFiles,
      ...nestedFiles,
      ...ownFolders.map((folder) => `${folder}/`),
      ...nestedFolders.map((folder) => `${folder}/`),
    ])
    const files: string[] = []
    const folders: string[] = []
    for (const entry of tagged) {
      if (files.length + folders.length >= limit) return { files, folders, truncated: true }
      if (entry.endsWith('/')) folders.push(entry.slice(0, -1))
      else files.push(entry)
    }
    return { files, folders, truncated: false }
  }

  /**
   * The ignored files and folders in `git ls-files --ignored --directory` output, at most `limit`
   * of them. Git also names, as `name/`, an untracked folder it went into because only ignored
   * entries are in it; that folder is no ignored one, and what it holds follows it in the output.
   */
  private ignoredEntries(
    output: string,
    limit: number,
  ): { files: string[]; folders: string[]; truncated: boolean } {
    const entries = sortedUnique(output.split('\0').filter((entry) => entry !== ''))
    const files: string[] = []
    const folders: string[] = []
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      const folder = entry.endsWith('/')
      if (folder && entries[i + 1]?.startsWith(entry)) continue
      if (files.length + folders.length >= limit) return { files, folders, truncated: true }
      if (folder) folders.push(entry.slice(0, -1))
      else files.push(entry)
    }
    return { files, folders, truncated: false }
  }

  /**
   * The outermost folders above the `deleted` paths that hold none of the sorted `paths`, as
   * `name/`, where what was deleted may have left empty folders.
   */
  private foldersWithout(deleted: string[], paths: readonly string[]): string[] {
    const folders = new Set<string>()
    for (const path of deleted) {
      for (let slash = path.indexOf('/'); slash > 0; slash = path.indexOf('/', slash + 1)) {
        const folder = path.slice(0, slash + 1)
        if (this.holdsListed(paths, folder)) continue
        folders.add(folder)
        break
      }
    }
    return [...folders]
  }

  /** Whether a path of the sorted `paths` starts with `prefix`. */
  private holdsListed(paths: readonly string[], prefix: string): boolean {
    let low = 0
    let high = paths.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (paths[mid]! < prefix) low = mid + 1
      else high = mid
    }
    return paths[low]?.startsWith(prefix) ?? false
  }

  /**
   * The folders empty on disk under git's untracked `candidates`, leaving out what git ignores
   * and nested repositories, whose files the list leaves out too.
   */
  private async emptyFolders(root: string, candidates: string[]): Promise<string[]> {
    const found: string[] = []
    let budget = this.limits.folderScan
    const full = () => budget <= 0 || found.length >= this.limits.folders
    const scan = async (folder: string, depth: number): Promise<void> => {
      let entries
      try {
        entries = await readdir(this.paths.join(root, folder), { withFileTypes: true })
      } catch {
        return
      }
      budget -= entries.length
      if (entries.length === 0) {
        found.push(folder)
        return
      }
      if (depth >= this.limits.depth || entries.some((entry) => entry.name === '.git')) return
      entries.sort((a, b) => byCodeUnit(a.name, b.name))
      for (const entry of entries) {
        if (full()) return
        if (entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name)) {
          await scan(`${folder}/${entry.name}`, depth + 1)
        }
      }
    }
    const orderedCandidates = sortedUnique(
      candidates.flatMap((candidate) =>
        candidate.endsWith('/') && candidate.length > 1 ? [candidate.slice(0, -1)] : [],
      ),
    )
    for (const folder of orderedCandidates) {
      if (full()) break
      await scan(folder, folder.split('/').length)
    }
    const ignored = new Set<string>()
    for (let from = 0; from < found.length; from += IGNORE_BATCH) {
      const batch = found.slice(from, from + IGNORE_BATCH)
      // `-z` takes only `--stdin`, so paths come one a line; one git cannot check is left out.
      const result = await this.git(root, ['check-ignore', '--', ...batch])
      if (result.failure !== null || (result.code !== 0 && result.code !== 1)) {
        for (const folder of batch) ignored.add(folder)
        continue
      }
      for (const line of result.stdout.split('\n')) ignored.add(line.replace(/\/$/, ''))
    }
    return sortedUnique(found.filter((folder) => !ignored.has(folder)))
  }

  /**
   * The files and folders directly in a folder of the project, sorted, leaving out `.git`. A link
   * to a file is a file; a link to a folder stays in `folders` while inside the project, and is
   * reported under `externalSymlinks` when pointing outside so the UI can explain why it is not
   * expanded without relaxing workspace boundaries.
   */
  async listFolder(root: string, relativePath: string): Promise<FolderList> {
    const relative = this.editable(relativePath)
    return this.children(await this.realRoot(root), await this.folder(root, relative), relative)
  }

  /**
   * What `listFolder` gives for the folder at the real path `real`, '' being the project's own;
   * `top` is the project's real path.
   */
  private async children(
    top: string,
    real: string,
    relative: string,
    limit = this.limits.list,
  ): Promise<FolderList> {
    let entries
    try {
      entries = await readdir(real, { withFileTypes: true })
    } catch (error) {
      throw this.fsError(error, relative)
    }
    entries.sort((a, b) => byCodeUnit(a.name, b.name))
    const files: string[] = []
    const folders: string[] = []
    const externalSymlinks: string[] = []
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const kind = entry.isSymbolicLink()
        ? await this.linkKind(top, this.paths.join(real, entry.name))
        : entry.isDirectory()
          ? 'folder'
          : entry.isFile()
            ? 'file'
            : null
      if (kind === null) continue
      if (files.length + folders.length + externalSymlinks.length >= limit) {
        return {
          files,
          folders,
          ...(externalSymlinks.length > 0 && { externalSymlinks }),
          truncated: true,
        }
      }
      const entryPath = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (kind === 'folder') folders.push(entryPath)
      else if (kind === 'external-folder') externalSymlinks.push(entryPath)
      else files.push(entryPath)
    }
    return {
      files,
      folders,
      ...(externalSymlinks.length > 0 && { externalSymlinks }),
      truncated: false,
    }
  }

  /** What a link leads to: a file, a folder in `top`, a folder outside `top`, or nothing to list. */
  private async linkKind(
    top: string,
    link: string,
  ): Promise<'file' | 'folder' | 'external-folder' | null> {
    try {
      const info = await stat(link)
      if (info.isFile()) return 'file'
      if (!info.isDirectory()) return null
      return this.within(top, await realpath(link)) ? 'folder' : 'external-folder'
    } catch {
      return null
    }
  }

  /**
   * A file's text, or its grant when it is media or a document, or why there is none.
   * `relativePath` uses `/` between segments. A file named as media is one only if its first
   * bytes say so; `asText` reads
   * it as any other file. A paired `device` gets media described instead of granted. With
   * `choiceOf` the text is for showing: in the encoding chosen or recognized. Without it, as for
   * agents, it is always read as UTF-8.
   */
  read(root: string, relativePath: string, asText?: boolean): Promise<VersionedFileContent>
  read(
    root: string,
    relativePath: string,
    asText: boolean | undefined,
    device: boolean,
    choiceOf?: EncodingChoiceOf,
  ): Promise<VersionedFileContent | DeviceFileContent>
  async read(
    root: string,
    relativePath: string,
    asText = false,
    device = false,
    choiceOf?: EncodingChoiceOf,
  ): Promise<VersionedFileContent | DeviceFileContent> {
    const relative = this.normalize(relativePath)
    const real = await this.resolveInside(root, relative)
    const info = await this.fileStat(real, relative)
    if (!asText && device) {
      const media = await this.deps.describeMedia(real, info)
      if (media) return { kind: 'media', path: relative, media }
    } else if (!asText) {
      const grant = await this.deps.media(real, info)
      if (grant) return { kind: 'media', path: relative, grant }
    }
    return this.content(real, relative, await choiceOf?.(this.paths.join(root, relative)))
  }

  /**
   * The regular file at `real`, a real path the caller has allowed, read as `read` reads a file
   * named as no media, under the name `shown`.
   */
  async readAllowed(real: string, shown: string): Promise<VersionedFileContent> {
    await this.fileStat(real, shown)
    return this.content(real, shown)
  }

  private readLimit(shown: string): number {
    return fileReadLimit(shown, this.limits.read, this.limits.htmlRead)
  }

  private async content(
    real: string,
    shown: string,
    choice?: EncodingChoice,
  ): Promise<VersionedFileContent> {
    const limit = this.readLimit(shown)
    let handle: FileHandle
    try {
      handle = await open(real, 'r')
    } catch (error) {
      throw this.fsError(error, shown)
    }
    try {
      const current = await handle.stat({ bigint: true })
      if (!current.isFile()) {
        throw invalidParams(
          t('files.notFile', { path: shown }),
          current.isDirectory() ? { reason: 'is_directory' } : undefined,
        )
      }
      const size = Number(current.size)
      if (size > limit) {
        const version = await oversizeVersionFromHandle(handle, current)
        return { kind: 'too-large', path: shown, size, limit, version }
      }
      let bytes = await readBytes(handle, size)
      // Re-check for growth during the read so we never hash a truncated prefix.
      const probe = Buffer.allocUnsafe(1)
      const { bytesRead } = await handle.read(probe, 0, 1, bytes.byteLength)
      if (bytesRead > 0) {
        const grown = await handle.stat({ bigint: true })
        const grownSize = Number(grown.size)
        if (grownSize > limit) {
          const version = await oversizeVersionFromHandle(handle, grown)
          return { kind: 'too-large', path: shown, size: grownSize, limit, version }
        }
        const rest = await readBytesAt(handle, bytes.byteLength, grownSize - bytes.byteLength)
        bytes = Buffer.concat([bytes, rest])
      }
      if (choice) {
        const read = decodeText(bytes, choice)
        const file = { path: shown, size: bytes.byteLength, version: versionOf(bytes) }
        if (!read) return { kind: 'binary', ...file, encoding: { used: null, chosen: choice.file } }
        return {
          kind: 'text',
          ...file,
          text: read.text,
          // Saving writes UTF-8, which would convert a file shown in any other encoding.
          editable: read.encoding === 'utf-8' && read.exact,
          encoding: {
            used: read.encoding,
            chosen: read.chosen,
            ...(read.passedOver && { passedOver: read.passedOver }),
          },
        }
      }
      if (isBinary(bytes)) {
        return { kind: 'binary', path: shown, size: bytes.byteLength, version: versionOf(bytes) }
      }
      return {
        kind: 'text',
        path: shown,
        size: bytes.byteLength,
        ...decode(bytes),
        version: versionOf(bytes),
      }
    } catch (error) {
      if (error instanceof HostError) throw error
      throw this.fsError(error, shown)
    } finally {
      await handle.close()
    }
  }

  private async matchesVersion(
    real: string,
    relative: string,
    expectedVersion: string,
    limit: number,
  ): Promise<boolean> {
    let handle: FileHandle
    try {
      handle = await open(real, 'r')
    } catch (error) {
      throw this.fsError(error, relative)
    }
    try {
      const info = await handle.stat({ bigint: true })
      if (!info.isFile()) return false
      const size = Number(info.size)
      if (size > limit) {
        if (!expectedVersion.startsWith(OVERSIZE_VERSION_PREFIX)) return false
        return (await oversizeVersionFromHandle(handle, info)) === expectedVersion
      }
      if (expectedVersion.startsWith(OVERSIZE_VERSION_PREFIX)) return false
      const bytes = await readBytes(handle, size)
      const probe = Buffer.allocUnsafe(1)
      const { bytesRead } = await handle.read(probe, 0, 1, bytes.byteLength)
      if (bytesRead > 0) return false
      return versionOf(bytes) === expectedVersion
    } catch (error) {
      if (error instanceof HostError) throw error
      throw this.fsError(error, relative)
    } finally {
      await handle.close()
    }
  }

  /**
   * Checks whether `relativePath` exists strictly inside `root` as a regular file or folder.
   * Returns `null` when missing; rejects invalid paths and symlinks escaping `root`.
   */
  async stat(root: string, relativePath: string): Promise<ProjectPathStat | null> {
    const relative = this.normalize(relativePath)
    let real: string
    try {
      real = await this.resolveInside(root, relative)
    } catch (error) {
      if (error instanceof HostError && error.code === 'not_found') return null
      throw error
    }
    let info: Stats
    try {
      info = await stat(real)
    } catch (error) {
      if (isGone(error)) return null
      throw this.fsError(error, relative)
    }
    if (info.isFile()) return { kind: 'file', path: relative }
    if (info.isDirectory()) return { kind: 'folder', path: relative }
    return null
  }

  /**
   * Where the link at `relativePath`, or the first link above it that leaves the project, leads. It
   * goes no further than that link, so nothing beyond it can be asked about, and reads nothing there.
   */
  async linkTarget(
    root: string,
    relativePath: string,
  ): Promise<
    | { kind: 'outside'; path: string; target: string }
    | { kind: 'inside' | 'file' | 'missing' | 'loop' }
  > {
    const relative = this.editable(relativePath)
    const top = await this.realRoot(root)
    const segments = relative.split('/')
    let real = top
    for (const [i, segment] of segments.entries()) {
      try {
        real = await canonicalizePath(this.paths.join(real, segment), this.deps.platform, (value) =>
          realpath(value),
        )
        if (this.within(top, real)) continue
        if (!(await stat(real)).isDirectory()) return { kind: 'file' }
      } catch (error) {
        if (isGone(error)) return { kind: 'missing' }
        if ((error as NodeJS.ErrnoException).code === 'ELOOP') return { kind: 'loop' }
        throw this.fsError(error, relative)
      }
      return { kind: 'outside', path: segments.slice(0, i + 1).join('/'), target: real }
    }
    return { kind: 'inside' }
  }

  /**
   * A file or folder of the project for an `@` mention, checked as `read` checks a path: its path
   * under `root`, as the project names it, and what it is.
   */
  async locate(
    root: string,
    relativePath: string,
  ): Promise<{ path: string; kind: 'file' | 'folder' }> {
    const relative = this.normalize(relativePath)
    const real = await this.resolveInside(root, relative)
    let info
    try {
      info = await stat(real)
    } catch (error) {
      throw this.fsError(error, relative)
    }
    if (!info.isFile() && !info.isDirectory()) {
      throw invalidParams(t('files.notFileOrFolder', { path: relative }))
    }
    return {
      path: this.paths.join(root, ...relative.split('/')),
      kind: info.isDirectory() ? 'folder' : 'file',
    }
  }

  /**
   * Replaces the text of a file that exists. With a `version`, the file must still have it, or
   * nothing is written and the answer is `conflict`; null writes regardless.
   */
  async write(
    root: string,
    relativePath: string,
    text: string,
    version: string | null,
  ): Promise<FileWritten> {
    const relative = this.normalize(relativePath)
    if (relative.split('/').includes('.git'))
      throw invalidParams(t('files.insideGit', { path: relative }))
    const limit = this.readLimit(relative)
    const bytes = Buffer.from(text, 'utf8')
    if (bytes.length > limit) {
      throw invalidParams(t('files.textTooLarge', { bytes: limit }))
    }
    // Serialize version check and atomic commit per canonical file identity while taking shared
    // locks on ancestor directories so parent folder renames cannot race mid-write.
    const top = await this.realRoot(root)
    for (let attempt = 0; attempt < 4; attempt++) {
      const real = await this.resolveInside(root, relative)
      const key = this.lockKey(real)
      const written = await this.locks.runLock(
        { exclusive: [key], shared: this.ancestorLockKeys(top, real) },
        async () => {
          const currentReal = await this.resolveInside(root, relative)
          if (this.lockKey(currentReal) !== key) return null
          const info = await this.fileStat(currentReal, relative)
          if (version !== null) {
            if (!(await this.matchesVersion(currentReal, relative, version, limit))) {
              throw new HostError('conflict', t('files.changedSinceRead', { path: relative }))
            }
          }
          // A rename would leave the other names of a hard-linked file with the old text.
          if (info.nlink > 1) return this.writeInPlace(currentReal, bytes, limit)
          return this.replace(currentReal, bytes, info.mode, limit)
        },
      )
      if (written !== null) return written
    }
    throw new HostError('conflict', t('files.changedSinceRead', { path: relative }))
  }

  /** A new empty file or folder at `relativePath`, with the folders above it made when missing. */
  async create(root: string, relativePath: string, kind: 'file' | 'folder'): Promise<void> {
    const relative = this.editable(relativePath)
    const { dir: parent, created } = await this.makeFoldersWithTracking(root, folderOf(relative))
    const target = this.paths.join(parent, nameOf(relative))
    try {
      if (kind === 'folder') await mkdir(target)
      else await (await open(target, 'wx', 0o666)).close()
    } catch (error) {
      await this.removeEmptyFolders(created)
      throw this.taken(error, relative)
    }
    this.deps.onMutate?.(root)
  }

  /**
   * Moves the entry at `from` to `to`: a link itself, never what it points to. A name that only
   * changes case is the same entry on a file system that ignores case, and is renamed.
   */
  async rename(root: string, from: string, to: string): Promise<void> {
    const source = this.editable(from)
    const target = this.editable(to)
    if (source === target) return
    const top = await this.realRoot(root)
    const real = await this.entry(root, source)
    const info = await this.entryStat(real, source)
    let realDir: string | null = null
    let realDirStat: Pick<Stats, 'dev' | 'ino'> | null = null
    if (info.isDirectory()) {
      if (isDirectoryRenameIntoItself(source, target, this.deps.platform)) {
        throw invalidParams(t('files.moveIntoItself', { path: source }))
      }
      realDir = await realpath(real).catch((error: unknown) => {
        throw this.fsError(error, source)
      })
      if (!this.within(top, realDir)) {
        throw invalidParams(t('files.outsideProject', { path: source }))
      }
      realDirStat = info
    }
    await this.precheckParentFolders(top, folderOf(target), realDir, realDirStat, source)
    const { dir: parent, created } = await this.makeFoldersWithTracking(root, folderOf(target))
    try {
      if (realDir !== null && this.within(realDir, parent)) {
        throw invalidParams(t('files.moveIntoItself', { path: source }))
      }
      const destination = this.paths.join(parent, nameOf(target))
      await this.locks.runLock(
        {
          exclusive: [this.lockKey(real), this.lockKey(destination)],
          shared: [...this.ancestorLockKeys(top, real), ...this.ancestorLockKeys(top, destination)],
        },
        async () => {
          const currentInfo = await this.entryStat(real, source)
          const there = await lstat(destination).catch((error: unknown) => {
            if (isGone(error)) return null
            throw this.nameTooLongError(error)
          })
          // Only a change of case finds the entry itself there; another name of a hard link does not.
          const itself =
            there !== null &&
            there.ino === currentInfo.ino &&
            there.dev === currentInfo.dev &&
            nameOf(source).toLowerCase() === nameOf(target).toLowerCase()
          if (there && !itself)
            throw new HostError('conflict', t('files.alreadyExists', { path: target }))
          await (this.deps.renameEntry ?? rename)(real, destination)
        },
      )
    } catch (error) {
      await this.removeEmptyFolders(created)
      throw this.nameTooLongError(error)
    }
    this.deps.onMutate?.(root)
  }

  /**
   * Moves each of `relativePaths` into `folder` ('' for the project's own), keeping each entry's
   * name. Links are moved themselves, never what they point to. Entries already directly inside
   * `folder` are left in place and omitted from the result. All sources and destinations are
   * validated before any filesystem mutation so an invalid batch target leaves zero partial moves.
   */
  async move(root: string, relativePaths: string[], folder: string): Promise<string[]> {
    const into = this.normalizeFolder(folder)
    if (into.split('/').includes('.git')) throw invalidParams(t('files.insideGit', { path: into }))
    const top = await this.realRoot(root)

    for (let attempt = 0; attempt < 4; attempt++) {
      const initialParent = await this.folder(root, into)
      const parentLock = this.lockKey(initialParent)
      const lockKeys = [parentLock]
      const sharedLockKeys = this.ancestorLockKeys(top, initialParent)
      for (const relativePath of relativePaths) {
        const source = this.editable(relativePath)
        const real = await this.entry(root, source)
        lockKeys.push(
          this.lockKey(real),
          this.lockKey(this.paths.join(initialParent, nameOf(source))),
        )
        sharedLockKeys.push(...this.ancestorLockKeys(top, real))
      }
      const lockKeySet = new Set(lockKeys)

      const result = await this.locks.runLock(
        { exclusive: lockKeys, shared: sharedLockKeys },
        async () => {
          const parent = await this.folder(root, into)
          if (this.lockKey(parent) !== parentLock) return null
          const parentKey = pathKey(parent, this.deps.platform)

          // Pass 1: validate every source (syntax, confinement, existence, self/descendant containment).
          const validated: Array<{
            source: string
            real: string
            sourceParent: string
            destination: string
            target: string
            isDirectory: boolean
            realDir: string | null
            noOp: boolean
          }> = []

          for (const relativePath of relativePaths) {
            const source = this.editable(relativePath)
            const real = await this.entry(root, source)
            const info = await this.entryStat(real, source)
            const isDirectory = info.isDirectory()
            const name = nameOf(source)
            const target = into === '' ? name : `${into}/${name}`
            const destination = this.paths.join(parent, name)
            if (!lockKeySet.has(this.lockKey(real)) || !lockKeySet.has(this.lockKey(destination))) {
              return null
            }
            let realDir: string | null = null
            if (isDirectory) {
              realDir = await realpath(real).catch((error: unknown) => {
                throw this.fsError(error, source)
              })
              if (!this.within(top, realDir)) {
                throw invalidParams(t('files.outsideProject', { path: source }))
              }
              if (target.startsWith(`${source}/`) || this.within(realDir, parent)) {
                throw invalidParams(t('files.moveIntoItself', { path: source }))
              }
            }
            const sourceParent = this.paths.dirname(real)
            const noOp = pathKey(sourceParent, this.deps.platform) === parentKey
            validated.push({
              source,
              real,
              sourceParent,
              destination,
              target,
              isDirectory,
              realDir,
              noOp,
            })
          }

          // Pass 2: check overlapping sources, destination conflicts, and POSIX permissions.
          const seenSources = new Set<string>()
          const seenDestinations = new Set<string>()
          const movedDirs: string[] = []
          const plan: typeof validated = []
          for (const item of validated) {
            if (item.noOp) continue
            const sourceKey = this.lockKey(item.real)
            if (seenSources.has(sourceKey)) continue
            seenSources.add(sourceKey)

            if (movedDirs.some((dir) => this.within(dir, item.real))) {
              throw invalidParams(t('files.moveIntoItself', { path: item.source }))
            }

            const destinationKey = this.lockKey(item.destination)
            if (seenDestinations.has(destinationKey)) {
              throw new HostError('conflict', t('files.alreadyExists', { path: item.target }))
            }
            seenDestinations.add(destinationKey)

            const there = await lstat(item.destination).catch((error: unknown) => {
              if (isGone(error)) return null
              throw this.fsError(error, item.target)
            })
            if (there !== null) {
              throw new HostError('conflict', t('files.alreadyExists', { path: item.target }))
            }

            if (item.isDirectory && item.realDir !== null) movedDirs.push(item.realDir)
            plan.push(item)
          }

          if (plan.length === 0) return []

          if (this.deps.platform !== 'win32') {
            await access(parent, constants.W_OK | constants.X_OK).catch((error: unknown) => {
              throw this.fsError(error, into || root)
            })
            const checkedParents = new Set<string>()
            for (const item of plan) {
              const srcParentKey = this.lockKey(item.sourceParent)
              if (!checkedParents.has(srcParentKey)) {
                checkedParents.add(srcParentKey)
                await access(item.sourceParent, constants.W_OK | constants.X_OK).catch(
                  (error: unknown) => {
                    throw this.fsError(error, folderOf(item.source) || root)
                  },
                )
              }
              if (item.isDirectory) {
                await access(item.real, constants.W_OK | constants.X_OK).catch((error: unknown) => {
                  throw this.fsError(error, item.source)
                })
              }
            }
          }

          // Pass 3: execute renames and roll back in reverse order on unexpected I/O failure.
          const moved: Array<{ from: string; to: string; target: string }> = []
          try {
            for (const item of plan) {
              await rename(item.real, item.destination)
              moved.push({ from: item.real, to: item.destination, target: item.target })
            }
          } catch (error) {
            for (let i = moved.length - 1; i >= 0; i--) {
              const done = moved[i]!
              await rename(done.to, done.from).catch(() => {})
            }
            throw this.nameTooLongError(error)
          }
          return moved.map((m) => m.target)
        },
      )
      if (result !== null) return this.mutated(root, result)
    }
    throw new HostError('conflict', t('files.changedSinceRead', { path: into || '.' }))
  }

  /**
   * Copies each of `relativePaths` into `folder` ('' for the project's own), naming a copy whose
   * name is taken there `name copy.ext`. Links are copied as links. All sources and destinations
   * are validated before any filesystem mutation so an invalid batch target leaves zero partial
   * copies on disk.
   */
  async copy(root: string, relativePaths: string[], folder: string): Promise<string[]> {
    const into = this.normalizeFolder(folder)
    if (into.split('/').includes('.git')) throw invalidParams(t('files.insideGit', { path: into }))
    const top = await this.realRoot(root)

    for (let attempt = 0; attempt < 4; attempt++) {
      const initialParent = await this.folder(root, into)
      const parentLock = this.lockKey(initialParent)
      const result = await this.locks.run([parentLock], async () => {
        const parent = await this.folder(root, into)
        if (this.lockKey(parent) !== parentLock) return null

        // Pass 1: validate every source before allocating names or mutating the filesystem.
        const sources: Array<{ source: string; real: string; isDirectory: boolean }> = []
        for (const relativePath of relativePaths) {
          const source = this.editable(relativePath)
          const real = await this.entry(root, source)
          const info = await this.entryStat(real, source)
          const isDirectory = info.isDirectory()
          const isLink = info.isSymbolicLink()
          if (!isDirectory && !isLink && !info.isFile()) {
            throw invalidParams(t('files.notFileOrFolder', { path: source }))
          }
          if (isDirectory) {
            const realDir = await realpath(real).catch((error: unknown) => {
              throw this.fsError(error, source)
            })
            if (!this.within(top, realDir)) {
              throw invalidParams(t('files.outsideProject', { path: source }))
            }
            if (this.within(realDir, parent)) {
              throw invalidParams(t('files.copyIntoItself', { path: source }))
            }
          }
          if (isLink) {
            await readlink(real).catch((error: unknown) => {
              throw this.fsError(error, source)
            })
          } else if (this.deps.platform !== 'win32') {
            const mode = isDirectory ? constants.R_OK | constants.X_OK : constants.R_OK
            await access(real, mode).catch((error: unknown) => {
              throw this.fsError(error, source)
            })
          }
          sources.push({ source, real, isDirectory })
        }

        if (sources.length === 0) return []

        if (this.deps.platform !== 'win32') {
          await access(parent, constants.W_OK | constants.X_OK).catch((error: unknown) => {
            throw this.fsError(error, into || root)
          })
        }

        // Pass 2: reserve free destination names for the entire batch before writing anything.
        const reserved = new Set<string>()
        const plan: Array<{ real: string; name: string }> = []
        for (const item of sources) {
          const name = await this.freeName(parent, nameOf(item.source), item.isDirectory, reserved)
          plan.push({ real: item.real, name })
        }

        // Pass 3: execute copies and roll back newly created targets on unexpected I/O failure.
        const copies: string[] = []
        const created: string[] = []
        try {
          for (const item of plan) {
            const dest = this.paths.join(parent, item.name)
            try {
              await cp(item.real, dest, {
                recursive: true,
                errorOnExist: true,
                force: false,
                verbatimSymlinks: true,
              })
            } catch (error) {
              const code = (error as NodeJS.ErrnoException | undefined)?.code
              if (code !== 'EEXIST' && code !== 'ERR_FS_CP_EEXIST') {
                await this.removeCreated(dest)
              }
              throw error
            }
            created.push(dest)
            copies.push(into === '' ? item.name : `${into}/${item.name}`)
          }
        } catch (error) {
          for (let i = created.length - 1; i >= 0; i--) {
            await this.removeCreated(created[i]!)
          }
          throw error
        }
        return copies
      })
      if (result !== null) return this.mutated(root, result)
    }
    throw new HostError('conflict', t('files.changedSinceRead', { path: into || '.' }))
  }

  /**
   * Puts what the user dropped or chose at `relativePath`, in a folder that is there: bytes as a
   * file, a granted file or folder copied, a folder's links as links and without its `.git`.
   * Something there already is `conflict` unless `replace`: then a file replaces a file or a link
   * itself, never what a link points to, and a folder goes into the folder there, its files
   * replacing those of the same names.
   */
  async upload(
    root: string,
    relativePath: string,
    source: UploadSource,
    replace: boolean,
  ): Promise<void> {
    const relative = this.editable(relativePath)
    const parent = await this.folder(root, folderOf(relative))
    const name = nameOf(relative)
    if ('bytes' in source) {
      const bytes = new Uint8Array(source.bytes)
      await this.putFile(parent, name, relative, replace, (at) => writeNew(at, bytes))
      return this.deps.onMutate?.(root)
    }
    const from = source.path
    const info = await stat(from).catch((error: unknown) => {
      throw this.fsError(error, name)
    })
    if (info.isDirectory()) {
      if (this.within(await realpath(from), this.paths.join(parent, name))) {
        throw invalidParams(t('files.copyIntoItself', { path: name }))
      }
      await this.putFolder(from, parent, name, relative, replace)
      return this.deps.onMutate?.(root)
    }
    if (!info.isFile()) throw invalidParams(t('files.notFileOrFolder', { path: name }))
    await this.putFile(parent, name, relative, replace, (at) =>
      copyFile(from, at, constants.COPYFILE_EXCL),
    )
    this.deps.onMutate?.(root)
  }

  /**
   * The bytes of the file at `relativePath`, which must be in the project, as `read` checks a path;
   * refused past `limit` bytes.
   */
  async fileBytes(root: string, relativePath: string, limit: number): Promise<Buffer> {
    const relative = this.normalize(relativePath)
    const real = await this.resolveInside(root, relative)
    const info = await this.fileStat(real, relative)
    if (info.size > limit) throw invalidParams(t('artifacts.fileTooLarge'))
    return this.readFile(real, info.size)
  }

  /**
   * The modified time and size of the file at `relativePath`, which must be in the project; null
   * when nothing is there.
   */
  async fileStamp(
    root: string,
    relativePath: string,
  ): Promise<{ mtime: number; size: number } | null> {
    const relative = this.normalize(relativePath)
    try {
      const info = await this.fileStat(await this.resolveInside(root, relative), relative)
      return { mtime: info.mtimeMs, size: info.size }
    } catch (error) {
      if (error instanceof HostError && error.code === 'not_found') return null
      throw error
    }
  }

  /**
   * Writes `bytes` to the file at `relativePath`, making the folders above it, which must lead to
   * folders in the project; `replace` puts it in place of a file there, else that is `conflict`.
   * When `expectedStamp` is given, replacement proceeds only if the existing file still matches
   * that modified time and size immediately before renaming over it; otherwise it throws
   * `conflict` and leaves the existing file untouched. Returns the stamp of the written file.
   */
  async save(
    root: string,
    relativePath: string,
    bytes: Uint8Array,
    replace: boolean,
    expectedStamp?: { mtime: number; size: number },
  ): Promise<{ mtime: number; size: number }> {
    const relative = this.editable(relativePath)
    const parent = await this.makeFolders(root, folderOf(relative))
    const saved = await this.putFile(
      parent,
      nameOf(relative),
      relative,
      replace,
      (at) => writeNew(at, bytes),
      expectedStamp
        ? async () => {
            const current = await this.fileStamp(root, relative)
            return (
              current !== null &&
              current.size === expectedStamp.size &&
              current.mtime === expectedStamp.mtime
            )
          }
        : undefined,
    )
    return this.mutated(root, saved)
  }

  /**
   * Makes the file `name` in `parent`, a real folder of the project, with `make`. A replacement is
   * made beside it under a name of its own and renamed over what is there, so a link there is
   * replaced itself.
   */
  private async putFile<T>(
    parent: string,
    name: string,
    relative: string,
    replace: boolean,
    make: MakeAt<T>,
    checkExpected?: () => Promise<boolean>,
  ): Promise<T> {
    const target = this.paths.join(parent, name)
    if (!checkExpected) {
      try {
        return await make(target)
      } catch (error) {
        if (!isTaken(error)) throw error
        if (!replace) throw this.taken(error, relative)
      }
    } else if (!replace) {
      throw new HostError('conflict', t('files.alreadyExists', { path: relative }))
    }
    const there = await lstat(target).catch(() => null)
    if (there?.isDirectory()) throw invalidParams(t('files.folderInTheWay', { path: relative }))
    if (checkExpected && !(await checkExpected())) {
      throw new HostError('conflict', `${relative} changed outside Kettu since it was opened`)
    }
    const temp = this.paths.join(parent, `.kettu-${randomBytes(6).toString('hex')}.tmp`)
    const result = await make(temp)
    try {
      if (checkExpected && !(await checkExpected())) {
        throw new HostError('conflict', `${relative} changed outside Kettu since it was opened`)
      }
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
    return result
  }

  /**
   * Copies the folder `from` to `name` in `parent`, a real folder of the project: a new folder, or
   * with `replace` the folder there, never a link to one.
   */
  private async putFolder(
    from: string,
    parent: string,
    name: string,
    relative: string,
    replace: boolean,
  ): Promise<void> {
    const target = this.paths.join(parent, name)
    try {
      await mkdir(target)
    } catch (error) {
      if (!isTaken(error)) throw error
      if (!replace) throw this.taken(error, relative)
      if (!(await lstat(target)).isDirectory()) {
        throw invalidParams(t('files.fileInTheWay', { path: relative }))
      }
    }
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const source = this.paths.join(from, entry.name)
      const path = `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        await this.putFolder(source, target, entry.name, path, true)
      } else if (entry.isSymbolicLink()) {
        const to = await readlink(source)
        await this.putFile(target, entry.name, path, true, (at) => symlink(to, at))
      } else if (entry.isFile()) {
        await this.putFile(target, entry.name, path, true, (at) =>
          copyFile(source, at, constants.COPYFILE_EXCL),
        )
      }
    }
  }

  /** Moves each entry to the system's trash, or removes it for good; one already gone is skipped. */
  async delete(root: string, relativePaths: string[], permanently: boolean): Promise<void> {
    const entries: string[] = []
    for (const relativePath of relativePaths) {
      const relative = this.editable(relativePath)
      let real: string
      try {
        real = await this.entry(root, relative)
        await lstat(real)
      } catch (error) {
        if (error instanceof HostError && error.code === 'not_found') continue
        if (isGone(error)) continue
        throw error
      }
      entries.push(real)
    }
    if (entries.length === 0) return
    if (!permanently) return this.mutated(root, await this.deps.trash(entries))
    try {
      for (const real of entries) await rm(real, { recursive: true, force: true })
    } finally {
      this.deps.onMutate?.(root)
    }
  }

  /** Lines that contain `query`, ignoring case. The query is literal text, not a pattern. */
  async search(root: string, query: string, limit = this.limits.search): Promise<FileSearch> {
    if (query === '') throw invalidParams('query must not be empty')
    // Matching is by line, and git would take a line break as two patterns.
    if (/[\r\n]/.test(query)) return EMPTY_SEARCH
    const result = await this.git(root, [
      'grep',
      '-z',
      '-n',
      '-I',
      '-i',
      '-F',
      '--untracked',
      '--exclude-standard',
      '--no-color',
      '-e',
      query,
      '--',
    ])
    if (result.failure === 'max-buffer') {
      return {
        ...parseGrep(result.stdout, query, limit, this.limits.matchChars),
        truncated: true,
      }
    }
    // Without --full-name the paths are relative to `root`, which may be below the repository's top.
    if (result.failure === null && result.code === 1) return EMPTY_SEARCH
    const output = gitOutput('git grep', result)
    if (output === null) return this.scan(root, query, limit)
    return parseGrep(output, query, limit, this.limits.matchChars)
  }

  private git(root: string, args: string[]): Promise<ExecResult> {
    return this.deps.exec('git', ['-c', 'core.quotepath=off', ...args], {
      cwd: root,
      timeoutMs: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    })
  }

  private hasGitMarker(folder: string): Promise<boolean> {
    return lstat(this.paths.join(folder, '.git')).then(
      () => true,
      () => false,
    )
  }

  /**
   * Breadth-first walk for folders outside git, keeping shallow files when truncated. Nested git
   * repositories discovered at each level are listed via `listGit` at that level before descending
   * further into plain folders, and the list budget is shared fairly across top-level branches and
   * nested repositories so one oversized folder cannot starve sibling projects.
   */
  private async walk(
    root: string,
    limit: number,
    nestedDepth = 0,
    maxDepth = this.limits.depth,
    lazyFolders?: ReadonlySet<string>,
  ): Promise<InternalFileList> {
    const top = await this.realRoot(root)
    const dirGroups = new Map<string, string[]>()
    const overflowDirGroups = new Set<string>()
    const nestedGroups: string[][] = []
    const folders: string[] = []
    const nestedFolders: string[] = []
    const nestedIgnoredFiles: string[] = []
    const nestedIgnoredFolders: string[] = []
    const walkPartial: string[] = []
    const nestedPartialFolders: string[] = []
    const externalSymlinks: string[] = []
    const nestedExternalSymlinks: string[] = []
    let truncated = false
    let nestedTruncated = false
    let walkRootTruncated = false
    let overflowCount = 0
    // Files in non-overflowed branches; once these alone exceed `limit`, deeper levels cannot fit.
    let activeCount = 0

    // With `k` groups already guaranteed to be capped in water-filling, no remaining group can win
    // more than `ceil(limit / (k + 1))` slots, so stopping at +1 stays exact while bounding I/O.
    const currentCap = (): number => Math.ceil(limit / (overflowCount + 1)) + 1

    const markDirOverflow = (groupKey: string): void => {
      if (overflowDirGroups.has(groupKey)) return
      overflowDirGroups.add(groupKey)
      truncated = true
      const existing = dirGroups.get(groupKey)
      if (existing) activeCount -= existing.length
      overflowCount++
    }

    let level = ['']
    for (let depth = 0; level.length > 0 && depth <= maxDepth; depth++) {
      level.sort(byCodeUnit)
      const next: string[] = []
      const levelNestedRepos: string[] = []

      for (const directory of level) {
        const groupKey = directoryGroupKey(directory)
        if (directory !== '') {
          if (overflowDirGroups.has(groupKey)) {
            walkPartial.push(directory)
            continue
          }
          if ((dirGroups.get(groupKey)?.length ?? 0) >= currentCap()) {
            markDirOverflow(groupKey)
            walkPartial.push(directory)
            continue
          }
        }

        let entries
        try {
          entries = await readdir(this.paths.join(root, directory), { withFileTypes: true })
        } catch (error) {
          // Only the project folder itself must be readable.
          if (directory === '') throw this.fsError(error, root)
          continue
        }
        if (entries.length === 0 && directory !== '' && folders.length < this.limits.folders) {
          folders.push(directory)
          continue
        }
        if (
          directory !== '' &&
          nestedDepth < MAX_NESTED_REPO_DEPTH &&
          entries.some((entry) => entry.name === '.git')
        ) {
          levelNestedRepos.push(directory)
          continue
        }

        entries.sort((a, b) => byCodeUnit(a.name, b.name))
        let bucket = dirGroups.get(groupKey)
        const cap = currentCap()

        for (const entry of entries) {
          const relative = directory === '' ? entry.name : `${directory}/${entry.name}`
          if (entry.isDirectory()) {
            if (!SKIPPED_DIRECTORIES.has(entry.name)) {
              if ((directory === '' && lazyFolders?.has(entry.name)) || LAZY_DIRS.has(entry.name)) {
                walkPartial.push(relative)
                continue
              }
              // At depth 0 each child folder is its own branch (and may be a git repo), so keep
              // queueing children even if root-level direct files overflowed.
              if (directory === '' || !overflowDirGroups.has(groupKey)) {
                next.push(relative)
              }
            }
            continue
          }
          if (entry.isSymbolicLink()) {
            if (directory !== '' && overflowDirGroups.has(groupKey)) {
              walkPartial.push(directory)
              break
            }
            // Never recurse into symlinked folders; record external ones so the UI can explain why.
            const kind = await this.linkKind(top, this.paths.join(root, relative))
            if (kind === 'external-folder') {
              if (externalSymlinks.length < this.limits.folders) externalSymlinks.push(relative)
              continue
            }
            if (kind !== 'file' || overflowDirGroups.has(groupKey)) continue
          } else {
            if (overflowDirGroups.has(groupKey)) {
              if (directory === '') continue
              walkPartial.push(directory)
              break
            }
            if (!entry.isFile()) continue
          }
          if (!bucket) {
            bucket = []
            dirGroups.set(groupKey, bucket)
          }
          if (bucket.length >= cap) {
            markDirOverflow(groupKey)
            if (directory === '') {
              walkRootTruncated = true
              continue
            }
            walkPartial.push(directory)
            break
          }
          bucket.push(relative)
          activeCount++
        }
      }

      if (levelNestedRepos.length > 0) {
        const subLimit = Math.min(limit, currentCap())
        const sortedNested = sortedUnique(levelNestedRepos)
        const results = await mapLimit(sortedNested, NESTED_REPO_CONCURRENCY, async (prefix) => {
          const subRoot = this.paths.join(root, ...prefix.split('/'))
          const prefixDepth = prefix.split('/').length
          try {
            const sub =
              (await this.listGit(subRoot, subLimit, nestedDepth + 1)) ??
              (await this.walk(
                subRoot,
                subLimit,
                nestedDepth + 1,
                Math.max(0, maxDepth - prefixDepth),
              ))
            return { prefix, sub }
          } catch {
            return null
          }
        })
        for (const item of results) {
          if (!item) continue
          const { prefix, sub: subResult } = item
          const { list: sub, rootTruncated: subRootTruncated } = subResult
          const withPrefix = (entry: string): string => `${prefix}/${entry}`
          if (sub.paths.length > 0) {
            const prefixed = sub.paths.map(withPrefix)
            nestedGroups.push(prefixed)
            if (sub.truncated || prefixed.length >= currentCap()) {
              overflowCount++
            } else {
              activeCount += prefixed.length
            }
          }
          for (const f of sub.folders) nestedFolders.push(withPrefix(f))
          for (const p of sub.ignored ?? []) nestedIgnoredFiles.push(withPrefix(p))
          for (const f of sub.ignoredFolders ?? []) nestedIgnoredFolders.push(withPrefix(f))
          if (subRootTruncated) nestedPartialFolders.push(prefix)
          else {
            for (const f of sub.partialFolders ?? []) nestedPartialFolders.push(withPrefix(f))
          }
          for (const link of sub.externalSymlinks ?? []) {
            nestedExternalSymlinks.push(withPrefix(link))
          }
          if (
            sub.paths.length === 0 &&
            sub.folders.length === 0 &&
            (sub.ignored?.length ?? 0) === 0 &&
            (sub.ignoredFolders?.length ?? 0) === 0 &&
            (sub.partialFolders?.length ?? 0) === 0 &&
            (sub.externalSymlinks?.length ?? 0) === 0 &&
            !subRootTruncated
          ) {
            nestedFolders.push(prefix)
          }
          if (sub.truncated) nestedTruncated = true
        }
      }

      if (depth >= 1 && activeCount > limit) {
        if (next.length > 0) {
          truncated = true
          for (const dir of next) walkPartial.push(dir)
        }
        break
      }
      level = next
    }

    const ownFolders = sortedUnique(folders)
    const selected = selectFairPaths([...dirGroups.values(), ...nestedGroups], limit)
    const truncatedPaths = truncated || selected.truncated || nestedTruncated
    const kept = selected.paths
    const allFolders =
      nestedFolders.length > 0
        ? sortedUnique([...ownFolders, ...nestedFolders]).slice(0, this.limits.folders)
        : ownFolders
    const { partialFolders, rootTruncated } =
      selected.dropped.length > 0 || walkPartial.length > 0 || nestedPartialFolders.length > 0
        ? collectPartialFolders({
            keptPaths: kept,
            keptFolders: allFolders,
            droppedPaths: selected.dropped,
            extraPartial: [...walkPartial, ...nestedPartialFolders],
            limit: this.limits.folders,
          })
        : { partialFolders: [], rootTruncated: false }
    const allExternalSymlinks =
      externalSymlinks.length > 0 || nestedExternalSymlinks.length > 0
        ? sortedUnique([...externalSymlinks, ...nestedExternalSymlinks]).slice(
            0,
            this.limits.folders,
          )
        : []

    if (nestedIgnoredFiles.length === 0 && nestedIgnoredFolders.length === 0) {
      return {
        list: {
          paths: kept,
          folders: allFolders,
          ...(partialFolders.length > 0 && { partialFolders }),
          ...(allExternalSymlinks.length > 0 && { externalSymlinks: allExternalSymlinks }),
          truncated: truncatedPaths,
        },
        rootTruncated: walkRootTruncated || rootTruncated,
      }
    }
    const ignoredBudget = Math.max(0, limit - kept.length)
    const mergedIgnored = this.mergeIgnored(
      [],
      [],
      nestedIgnoredFiles,
      nestedIgnoredFolders,
      ignoredBudget,
    )
    return {
      list: {
        paths: kept,
        folders: allFolders,
        ignored: mergedIgnored.files,
        ignoredFolders: mergedIgnored.folders,
        ...(partialFolders.length > 0 && { partialFolders }),
        ...(allExternalSymlinks.length > 0 && { externalSymlinks: allExternalSymlinks }),
        truncated: truncatedPaths || mergedIgnored.truncated,
      },
      rootTruncated: walkRootTruncated || rootTruncated,
    }
  }

  /** Search for a project that git cannot answer for: reads the walk's files one by one. */
  private async scan(root: string, query: string, limit: number): Promise<FileSearch> {
    const {
      list: { paths, truncated: walkTruncated },
    } = await this.walk(root, this.limits.scanFiles)
    const needle = query.toLowerCase()
    const matches: FileMatch[] = []
    let truncated = walkTruncated
    let remainingBytes = this.limits.scanBytes

    for (let from = 0; from < paths.length; from += SCAN_BATCH) {
      if (remainingBytes <= 0 && truncated) break
      const candidates = await Promise.all(
        paths.slice(from, from + SCAN_BATCH).map((file) => this.prepareScanFile(root, file)),
      )

      const toScan: Array<Extract<PreparedScanFile, { kind: 'read' }>> = []
      for (const candidate of candidates) {
        if (candidate.kind === 'skip') continue
        if (candidate.kind === 'oversized') {
          truncated = true
          if (remainingBytes <= 0) break
          continue
        }
        if (candidate.size > remainingBytes) {
          if (!truncated) {
            if (candidate.probedNonBinary) {
              truncated = true
            } else {
              const binary = await this.isBinaryFile(candidate.real, candidate.size).catch(
                () => true,
              )
              if (!binary) truncated = true
            }
          }
          if (remainingBytes <= 0 && truncated) break
          continue
        }
        remainingBytes -= candidate.size
        toScan.push(candidate)
      }

      // Bound concurrent in-flight file bytes so multi-megabyte HTML files do not all allocate at once.
      let cursor = 0
      while (cursor < toScan.length) {
        const chunk: Array<Extract<PreparedScanFile, { kind: 'read' }>> = []
        let chunkBytes = 0
        while (cursor < toScan.length) {
          const item = toScan[cursor]!
          if (chunk.length > 0 && chunkBytes + item.size > SCAN_BATCH_BYTES) break
          chunk.push(item)
          chunkBytes += item.size
          cursor++
        }
        const maxMatches = Math.max(1, limit - matches.length + 1)
        const results = await Promise.all(
          chunk.map((item) => this.scanPreparedFile(item, query, needle, maxMatches)),
        )
        for (const result of results) {
          if (result.skipped) truncated = true
          for (const match of result.matches) {
            if (matches.length >= limit) return { matches, truncated: true }
            matches.push(match)
          }
          if (matches.length >= limit && truncated) {
            return { matches, truncated: true }
          }
        }
      }
    }
    return { matches, truncated }
  }

  private async isBinaryFile(real: string, size: number): Promise<boolean> {
    const handle = await open(real, 'r')
    try {
      const probe = await readBytes(handle, Math.min(size, BINARY_PROBE_BYTES))
      return isBinary(probe)
    } finally {
      await handle.close()
    }
  }

  /**
   * Resolves a walk entry for non-git scanning, aligning per-file byte limits with `readLimit`
   * (1 MiB default, 10 MB for HTML) and probing only the binary prefix for oversized or large files.
   */
  private async prepareScanFile(root: string, relative: string): Promise<PreparedScanFile> {
    try {
      const real = await this.resolveInside(root, relative)
      const info = await stat(real)
      if (!info.isFile() || info.size === 0) return { kind: 'skip' }
      const limit = this.readLimit(relative)
      if (info.size > limit) {
        const binary = await this.isBinaryFile(real, info.size)
        return binary ? { kind: 'skip' } : { kind: 'oversized' }
      }
      if (info.size > BINARY_PROBE_BYTES) {
        const binary = await this.isBinaryFile(real, info.size)
        if (binary) return { kind: 'skip' }
        return { kind: 'read', relative, real, size: info.size, limit, probedNonBinary: true }
      }
      return { kind: 'read', relative, real, size: info.size, limit, probedNonBinary: false }
    } catch {
      // Like grep, skip what cannot be read: it vanished, or it points out of the project.
      return { kind: 'skip' }
    }
  }

  /** Up to `maxMatches` matches from one prepared file, or `skipped` if it grew past its limit. */
  private async scanPreparedFile(
    item: Extract<PreparedScanFile, { kind: 'read' }>,
    query: string,
    needle: string,
    maxMatches: number,
  ): Promise<{ matches: FileMatch[]; skipped: boolean }> {
    let bytes: Buffer
    try {
      const handle = await open(item.real, 'r')
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.size === 0) return { matches: [], skipped: false }
        if (info.size > item.limit) {
          const probe = await readBytes(handle, Math.min(info.size, BINARY_PROBE_BYTES))
          return { matches: [], skipped: !isBinary(probe) }
        }
        bytes = await readBytes(handle, info.size)
      } finally {
        await handle.close()
      }
    } catch {
      // Like grep, skip what cannot be read: it vanished, or it points out of the project.
      return { matches: [], skipped: false }
    }
    if (isBinary(bytes)) return { matches: [], skipped: false }
    const found: FileMatch[] = []
    const text = bytes.toString('utf8')
    let start = 0
    let lineNumber = 1
    while (start <= text.length) {
      const end = text.indexOf('\n', start)
      const line = end < 0 ? text.slice(start) : text.slice(start, end)
      if (line.length > 0 && line.toLowerCase().includes(needle)) {
        found.push({
          path: item.relative,
          line: lineNumber,
          text: formatFileMatchPreview(line, query, this.limits.matchChars),
        })
        if (found.length >= maxMatches) break
      }
      if (end < 0) break
      start = end + 1
      lineNumber++
    }
    return { matches: found, skipped: false }
  }

  /** The path as `/`-separated segments, or `invalid_params` when it could leave the project. */
  private normalize(value: string): string {
    const windows = this.deps.platform === 'win32'
    if (value.includes('\0')) throw invalidParams(t('files.pathNul'))
    if (
      isAbsolutePath(value, this.deps.platform) ||
      value.startsWith('/') ||
      (windows && value.startsWith('\\'))
    ) {
      throw invalidParams(t('files.pathNotRelative'))
    }
    const segments = value.split(windows ? /[\\/]/ : '/').filter((s) => s !== '' && s !== '.')
    if (segments.includes('..')) throw invalidParams(t('files.pathDotDot'))
    // A colon on Windows is a drive or an alternate data stream.
    if (windows && segments.some((segment) => segment.includes(':'))) {
      throw invalidParams(t('files.pathNotRelative'))
    }
    if (segments.length === 0) throw invalidParams(t('files.pathNoName'))
    return segments.join('/')
  }

  /** A path an operation may change: not the project itself and nothing in `.git`. */
  private editable(value: string): string {
    const relative = this.normalize(value)
    if (relative.split('/').includes('.git'))
      throw invalidParams(t('files.insideGit', { path: relative }))
    return relative
  }

  /** A folder's path as `normalize` gives it, with '' for the project's own. */
  private normalizeFolder(value: string): string {
    return value === '' || value === '.' ? '' : this.normalize(value)
  }

  /** The real path of a folder of the project, '' for the project itself. */
  private async folder(root: string, relative: string): Promise<string> {
    const real =
      relative === '' ? await this.realRoot(root) : await this.resolveInside(root, relative)
    const info = await stat(real).catch((error: unknown) => {
      throw this.fsError(error, relative)
    })
    if (!info.isDirectory()) throw invalidParams(t('files.notFolder', { path: relative }))
    return real
  }

  private async realRoot(root: string): Promise<string> {
    try {
      return await realpath(root)
    } catch (error) {
      throw this.fsError(error, root)
    }
  }

  /**
   * Where the entry at `relative` is, without following a link at its end: its folder's real
   * path, which must be in the project, and its own name.
   */
  private async entry(root: string, relative: string): Promise<string> {
    return this.paths.join(await this.folder(root, folderOf(relative)), nameOf(relative))
  }

  private async entryStat(real: string, relative: string): Promise<Stats> {
    try {
      return await lstat(real)
    } catch (error) {
      throw this.fsError(error, relative)
    }
  }

  /**
   * Verifies any already-existing prefix of `relative` before `makeFolders` creates missing
   * directories, preventing `rename` from creating nested folders inside `forbiddenDir` via
   * symlinks, case-insensitive aliases, or equivalent directory inodes.
   */
  private async precheckParentFolders(
    top: string,
    relative: string,
    forbiddenDir: string | null,
    forbiddenStat: Pick<Stats, 'dev' | 'ino'> | null,
    forbiddenSource: string,
  ): Promise<void> {
    let current = top
    for (const segment of relative === '' ? [] : relative.split('/')) {
      const next = this.paths.join(current, segment)
      let resolved: string
      try {
        resolved = await realpath(next)
      } catch (error) {
        if (isGone(error)) return
        throw this.nameTooLongError(error)
      }
      if (!this.within(top, resolved)) {
        throw invalidParams(t('files.outsideProject', { path: relative }))
      }
      const resolvedStat = await stat(resolved)
      if (!resolvedStat.isDirectory()) {
        throw invalidParams(t('files.notFolder', { path: relative }))
      }
      const sameInode =
        forbiddenStat !== null &&
        resolvedStat.ino !== 0 &&
        resolvedStat.dev === forbiddenStat.dev &&
        resolvedStat.ino === forbiddenStat.ino
      if (forbiddenDir !== null && (this.within(forbiddenDir, resolved) || sameInode)) {
        throw invalidParams(t('files.moveIntoItself', { path: forbiddenSource }))
      }
      current = resolved
    }
  }

  /** Removes only empty directories newly created during a failed operation, deepest first. */
  private async removeEmptyFolders(dirs: readonly string[]): Promise<void> {
    for (let i = dirs.length - 1; i >= 0; i--) {
      await rmdir(dirs[i]!).catch(() => {})
    }
  }

  /** Removes a path created during an aborted copy, relaxing copied read-only directories on POSIX. */
  private async removeCreated(target: string): Promise<void> {
    try {
      await rm(target, { recursive: true, force: true })
    } catch {
      if (this.deps.platform === 'win32') return
      await this.makeWritableTree(target).catch(() => {})
      await rm(target, { recursive: true, force: true }).catch(() => {})
    }
  }

  private async makeWritableTree(target: string): Promise<void> {
    const info = await lstat(target)
    if (!info.isDirectory()) return
    await chmod(target, (info.mode & 0o7777) | 0o700).catch(() => {})
    for (const entry of await readdir(target, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        await this.makeWritableTree(this.paths.join(target, entry.name)).catch(() => {})
      }
    }
  }

  /** The real path of `relative`, a folder of the project, making the folders that are missing. */
  private async makeFolders(root: string, relative: string): Promise<string> {
    return (await this.makeFoldersWithTracking(root, relative)).dir
  }

  /**
   * Creates missing folders along `relative` under `root`, recording every directory actually
   * created so callers can roll back empty directories on failure; rolls back automatically if
   * validation fails partway through creation.
   */
  private async makeFoldersWithTracking(
    root: string,
    relative: string,
  ): Promise<{ dir: string; created: string[] }> {
    const top = await this.realRoot(root)
    let real = top
    const created: string[] = []
    try {
      for (const segment of relative === '' ? [] : relative.split('/')) {
        const next = this.paths.join(real, segment)
        let made = false
        try {
          await mkdir(next)
          made = true
          created.push(next)
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error
        }
        // What was there may be a link: it must lead to a folder in the project.
        real = await realpath(next)
        if (made) created[created.length - 1] = real
        if (!this.within(top, real))
          throw invalidParams(t('files.outsideProject', { path: relative }))
        if (!(await stat(real)).isDirectory())
          throw invalidParams(t('files.notFolder', { path: relative }))
      }
      return { dir: real, created }
    } catch (error) {
      await this.removeEmptyFolders(created)
      throw this.nameTooLongError(error)
    }
  }

  /** `name`, or the first of its copy names that nothing in `folder` has (and not in `reserved`). */
  private async freeName(
    folder: string,
    name: string,
    isFolder: boolean,
    reserved?: Set<string>,
  ): Promise<string> {
    for (let n = 0; n <= COPY_NAMES; n++) {
      const candidate = n === 0 ? name : copyName(name, n, isFolder, this.deps.platform)
      if (candidate === null) {
        throw invalidParams(t('files.copyNameTooLong', { name }))
      }
      const full = this.paths.join(folder, candidate)
      const key = this.lockKey(full)
      if (reserved?.has(key)) continue
      try {
        await lstat(full)
      } catch (error) {
        if (isGone(error)) {
          reserved?.add(key)
          return candidate
        }
        throw error
      }
    }
    throw new HostError('conflict', t('files.tooManyCopies', { name }))
  }

  /** Whether the real path `inner` is `outer` or inside it. */
  private within(outer: string, inner: string): boolean {
    const outerKey = pathKey(outer, this.deps.platform)
    const innerKey = pathKey(inner, this.deps.platform)
    const prefix = outerKey.endsWith(this.paths.sep) ? outerKey : outerKey + this.paths.sep
    return innerKey === outerKey || innerKey.startsWith(prefix)
  }

  private taken(error: unknown, relative: string): Error {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') {
      return new HostError('conflict', t('files.alreadyExists', { path: relative }))
    }
    return this.nameTooLongError(error)
  }

  private nameTooLongError(error: unknown): Error {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENAMETOOLONG') {
      return invalidParams(t('files.nameTooLong'), { reason: 'name_too_long' })
    }
    return error instanceof Error ? error : new Error(String(error))
  }

  /** The real path of `relative` under `root`; a symbolic link must not lead out of `root`. */
  private async resolveInside(root: string, relative: string): Promise<string> {
    let real: string
    try {
      real = await realpath(this.paths.resolve(root, relative))
    } catch (error) {
      throw this.fsError(error, relative)
    }
    const rootKey = pathKey(root, this.deps.platform)
    const prefix = rootKey.endsWith(this.paths.sep) ? rootKey : rootKey + this.paths.sep
    if (!pathKey(real, this.deps.platform).startsWith(prefix)) {
      throw invalidParams(t('files.outsideProject', { path: relative }), {
        reason: 'outside_project',
      })
    }
    return real
  }

  private async fileStat(real: string, relative: string): Promise<Stats> {
    let info
    try {
      info = await stat(real)
    } catch (error) {
      throw this.fsError(error, relative)
    }
    if (!info.isFile()) {
      throw invalidParams(
        t('files.notFile', { path: relative }),
        // 附带结构化原因，便于前端把误判为文件的目录降级为文件夹预览或定位。
        info.isDirectory() ? { reason: 'is_directory' } : undefined,
      )
    }
    return info
  }

  private async readFile(real: string, size: number): Promise<Buffer> {
    const handle = await open(real, 'r')
    try {
      return await readBytes(handle, size)
    } finally {
      await handle.close()
    }
  }

  private macosXattrs(): MacosExtendedAttributesOps | null {
    if (this.deps.platform !== 'darwin') return null
    if (this.deps.macosExtendedAttributes) return this.deps.macosExtendedAttributes
    return process.platform === 'darwin' ? DEFAULT_MACOS_XATTR_OPS : null
  }

  /** Writes beside the file and renames over it, so a crash leaves one whole file or the other. */
  private async replace(
    real: string,
    bytes: Buffer,
    mode: number,
    maxBackupBytes: number,
    check?: () => Promise<void>,
  ): Promise<FileWritten> {
    const temp = atomicWriteTempPathFor(real, this.deps.platform)
    const fileMode = mode & 0o7777
    const xattrOps = this.macosXattrs()
    const preserveXattrs = xattrOps !== null && (await xattrOps.hasExtendedAttributes(real))
    // When seeding macOS extended attributes onto the temporary file, keep it owner-writable even
    // if the source is read-only (e.g. 0o444); `preserveFileMode` restores `fileMode` before sync.
    const openMode = preserveXattrs ? (fileMode || 0o666) | 0o600 : fileMode || 0o666
    const handle = await open(temp, 'wx', openMode)
    try {
      if (preserveXattrs && xattrOps) {
        if (((await handle.stat()).mode & 0o600) !== 0o600) {
          await preserveFileMode(handle, openMode, this.deps.platform)
        }
        await xattrOps.copyExtendedAttributes(real, temp)
        const [handleInfo, tempInfo] = await Promise.all([handle.stat(), lstat(temp)])
        if (
          !tempInfo.isFile() ||
          tempInfo.ino !== handleInfo.ino ||
          tempInfo.dev !== handleInfo.dev
        ) {
          throw new Error(
            `Temporary file identity changed while preserving extended attributes: ${temp}`,
          )
        }
        await handle.truncate(0)
        await writeAll(handle, bytes, 0)
      } else {
        await handle.writeFile(bytes)
      }
      // The mode given to open is reduced by the umask.
      const chmodTarget = this.deps.chmodHandle
        ? { chmod: (nextMode: number) => this.deps.chmodHandle!(handle, nextMode) }
        : handle
      await preserveFileMode(chmodTarget, fileMode, this.deps.platform)
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => {})
      await unlink(temp).catch(() => {})
      throw error
    }
    await handle.close()
    try {
      await check?.()
      await rename(temp, real)
    } catch (error) {
      await unlink(temp).catch(() => {})
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
      if (this.deps.platform !== 'win32' || !RENAME_REFUSED.has(code)) throw error
      await check?.()
      return this.writeInPlace(real, bytes, maxBackupBytes)
    }
    return { version: versionOf(bytes), size: bytes.length }
  }

  private async writeInPlace(
    real: string,
    bytes: Buffer,
    maxBackupBytes: number,
  ): Promise<FileWritten> {
    const rawHandle = await open(real, 'r+')
    const handle: InPlaceHandle = this.deps.wrapInPlaceHandle
      ? this.deps.wrapInPlaceHandle(rawHandle)
      : rawHandle
    let written: FileWritten
    try {
      written = await writeHandleInPlace(handle, bytes, maxBackupBytes)
    } catch (error) {
      await rawHandle.close().catch(() => {})
      throw error
    }
    await rawHandle.close()
    return written
  }

  private fsError(error: unknown, subject: string): Error {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return notFound(t('files.notExist', { path: subject }))
    if (code === 'EISDIR') {
      return invalidParams(t('files.notFile', { path: subject }), { reason: 'is_directory' })
    }
    return this.nameTooLongError(error)
  }
}
