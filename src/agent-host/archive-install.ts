// Installs an agent from the release archive the ACP Registry lists: downloads it into a partial
// directory, checks its SHA-256, extracts the program the registry names, and records the install
// last, so a version directory is either whole or absent. The registry ships .zip, .tar.gz and
// .tar.bz2 archives, and bare executables for a few entries, so the extraction is not the system
// `tar`, which reads neither .zip nor, without bzip2, .tar.bz2 on Linux.

import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { crc32, createGunzip, createInflateRaw } from 'node:zlib'
import type { DecompressFile } from 'decompress'
import type JSZip from 'jszip'
import {
  archiveCollisionKey,
  archiveSegmentIssue,
  MAX_SEGMENT_LENGTH,
  type ArchiveSegmentIssue,
} from '@shared/file-name'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import {
  INSTALLED_FILE,
  PARTIAL_PREFIX,
  removeStalePartials,
  removeTree,
  renameWithRetry,
} from './adapter-install'
import type { Env } from './find-command'
import { staleInstalls } from './harness-versions'
import { DownloadError, downloadError, downloadFailure } from './download-failure'
import { t } from './i18n'
import { fetchThrough, type Fetch } from './network'

const MIB = 1024 * 1024
/** How many bytes a download grows between two progress lines. */
const REPORT_BYTES = 4 * MIB
/** Default safety bounds against zip/tar bombs during archive extraction. */
const DEFAULT_MAX_ARCHIVE_ENTRIES = 25_000
const DEFAULT_MAX_ARCHIVE_BYTES = 1024 * MIB
const DEFAULT_MAX_ENTRY_BYTES = 512 * MIB
const MAX_ARCHIVE_PATH_CHARS = 4_096
const MAX_META_BLOCK_BYTES = 64 * 1024
const MAX_SYMLINK_HOPS = 40
const TAR_BLOCK_BYTES = 512
const ZIP_TYPE_MASK = 0o170000
const ZIP_REGULAR = 0o100000
const ZIP_DIRECTORY = 0o040000
const ZIP_SYMLINK = 0o120000
const ZIP_EOCD_SIG = 0x06054b50
const ZIP_CD_SIG = 0x02014b50
const ZIP_LOCAL_SIG = 0x04034b50

export interface ArchiveExtractLimits {
  maxEntries?: number
  maxTotalBytes?: number
  maxEntryBytes?: number
  /** Target platform for filename and collision checks; defaults to `process.platform`. */
  platform?: Platform
}

export interface ArchiveInstallOptions {
  /** `<userData>/agents`. */
  root: string
  agentId: AgentId
  /** The registry version; the install's folder is named after it. */
  version: string
  url: string
  /** The hash the registry gives; without one, the measured hash is recorded and warned about. */
  sha256?: string
  /** The program inside the archive, as the registry writes it. */
  cmd: string
  /** Arguments the program needs to speak ACP. */
  args?: string[]
  /** The download is the program itself, so nothing is extracted. */
  bare?: true
  platform: Platform
  /** The agents' environment, whose proxy variables the download takes, as npm and git do. */
  env: Env
  /** The host's fetch; by default through the proxy `env` names. */
  fetch?: Fetch
  timeoutMs: number
  signal?: AbortSignal
  onOutput?(text: string): void
}

/** An archive install on disk, named by its complete `installed.json`. */
export interface InstalledArchive {
  version: string
  dir: string
  url: string
  sha256: string
  cmd: string
  args: string[]
  bare?: true
  installedAt: number
}

interface ArchiveRecord {
  version: string
  url: string
  sha256: string
  cmd: string
  args?: string[]
  bare?: true
  installedAt: number
}

type DecompressInMemory = (input: Buffer) => Promise<DecompressFile[]>

function platformPath(platform: Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

/** The absolute path of the program `cmd` names inside `dir`; an absolute or escaping one throws. */
export function programPath(dir: string, cmd: string, platform: Platform): string {
  const p = platformPath(platform)
  const program = p.resolve(dir, cmd)
  const inside = p.relative(dir, program)
  if (p.isAbsolute(cmd) || inside === '' || inside.startsWith('..') || p.isAbsolute(inside)) {
    throw new Error(t('agent.binaryInstall.programOutside', { command: cmd }))
  }
  return program
}

/** The last path segment of an archive URL, for a progress line and the page. */
function downloadName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? url) || url
  } catch {
    return url
  }
}

function formatSeconds(ms: number): string {
  return String(Math.round(ms / 100) / 10)
}

function formatSize(bytes: number): string {
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/**
 * Loads `decompress` for in-memory decoding of legacy `.tar.bz2` archives only.
 * Never passes an `output` path so `decompress` never writes directly to disk.
 */
async function loadDecompressInMemory(): Promise<DecompressInMemory> {
  const module = (await import('decompress')) as unknown as { default?: DecompressInMemory }
  return module.default ?? (module as unknown as DecompressInMemory)
}

/**
 * Reclassifies zip directory entries that lack Unix or DOS directory attributes: `decompress-unzip`
 * only checks `IFDIR` and `externalFileAttributes === 16`, so entries marked solely by a trailing
 * slash arrive as files and fail with `EISDIR` when written beside their children.
 */
export function normalizeArchiveEntry<T extends DecompressFile>(entry: T): T {
  if (entry.type !== 'file' || !/[\\/]$/.test(entry.path)) return entry
  const trimmed = entry.path.replace(/[\\/]+$/, '')
  return {
    ...entry,
    path: trimmed || entry.path,
    type: 'directory',
    mode: entry.mode === 0o644 ? 0o755 : entry.mode,
  }
}

type ArchiveEntryKind = 'file' | 'directory' | 'symlink'

interface ValidatedArchivePath {
  kind: 'root' | 'entry'
  relPath: string
  parts: string[]
}

interface ResolvedLimits {
  maxEntries: number
  maxTotalBytes: number
  maxEntryBytes: number
  platform: Platform
}

function resolveLimits(limits?: ArchiveExtractLimits): ResolvedLimits {
  const maxEntries = limits?.maxEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES
  const maxTotalBytes = limits?.maxTotalBytes ?? DEFAULT_MAX_ARCHIVE_BYTES
  const maxEntryBytes = Math.min(limits?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES, maxTotalBytes)
  const platform = limits?.platform ?? process.platform
  return { maxEntries, maxTotalBytes, maxEntryBytes, platform }
}

function normalizeForContainment(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** True when `candidate` is strictly inside `root` (never equal to `root` or a sibling prefix). */
function isStrictlyInside(root: string, candidate: string): boolean {
  const normRoot = normalizeForContainment(root)
  const normCand = normalizeForContainment(candidate)
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`
  if (!normCand.startsWith(prefix)) return false
  const rel = path.relative(normRoot, normCand)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function archiveSegmentErrorMessage(issue: ArchiveSegmentIssue, rawPath: string): string {
  const label = rawPath.slice(0, 120)
  switch (issue) {
    case 'colon':
      return `Archive entry path must not contain ":": "${label}"`
    case 'tooLong':
      return `Archive entry path segment exceeds ${MAX_SEGMENT_LENGTH} UTF-8 bytes: "${label}"`
    case 'windowsTrailing':
      return `Archive entry path segment cannot end with a period or space on Windows: "${label}"`
    case 'windowsChars':
      return `Archive entry path contains characters not allowed on Windows: "${label}"`
    case 'windowsReserved':
      return `Archive entry path uses a reserved device name on Windows: "${label}"`
  }
}

/**
 * Validates one archive entry path against Zip/Tar Slip and cross-platform filename rules:
 * rejects absolute paths, `..` segments, backslashes, Windows drive prefixes, colons, NUL/control
 * characters, empty segments, segments over 255 UTF-8 bytes, and Windows-disallowed names.
 */
function validateArchiveEntryPath(
  rawPath: string,
  isDirectory: boolean,
  platform: Platform,
): ValidatedArchivePath {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.length > MAX_ARCHIVE_PATH_CHARS
  ) {
    throw new Error('Archive contains an entry with an invalid path.')
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error(`Archive entry path contains control characters: "${rawPath.slice(0, 120)}"`)
  }
  if (rawPath.includes('\\')) {
    throw new Error(`Archive entry path must not contain backslashes: "${rawPath.slice(0, 120)}"`)
  }
  if (rawPath.startsWith('/')) {
    throw new Error(`Archive entry path must be relative: "${rawPath.slice(0, 120)}"`)
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    throw new Error(
      `Archive entry path must not contain a drive prefix: "${rawPath.slice(0, 120)}"`,
    )
  }

  let cleaned = isDirectory ? rawPath.replace(/\/+$/, '') : rawPath
  if (cleaned.endsWith('/')) {
    throw new Error(`Archive non-directory entry ends with "/": "${rawPath.slice(0, 120)}"`)
  }
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2)
  }
  if (cleaned === '' || cleaned === '.') {
    if (isDirectory) return { kind: 'root', relPath: '', parts: [] }
    throw new Error(`Archive contains an invalid root file entry: "${rawPath.slice(0, 120)}"`)
  }

  const parts = cleaned.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..' || /^[A-Za-z]:/.test(part)) {
      throw new Error(`Archive entry path escapes extraction root: "${rawPath.slice(0, 120)}"`)
    }
    const issue = archiveSegmentIssue(part, platform)
    if (issue !== null) {
      throw new Error(archiveSegmentErrorMessage(issue, rawPath))
    }
  }
  return { kind: 'entry', relPath: parts.join('/'), parts }
}

/**
 * Validates that a relative symlink target stays strictly inside the archive root lexically
 * without climbing above root at any intermediate step, and obeys segment filename rules.
 */
function validateRelativeSymlinkTarget(
  linkParts: readonly string[],
  rawTarget: string,
  platform: Platform,
): string {
  if (
    typeof rawTarget !== 'string' ||
    rawTarget.length === 0 ||
    rawTarget.length > MAX_ARCHIVE_PATH_CHARS
  ) {
    throw new Error(`Archive symlink "${linkParts.join('/')}" has an empty or oversized target.`)
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(rawTarget)) {
    throw new Error(`Archive symlink "${linkParts.join('/')}" target contains control characters.`)
  }
  if (rawTarget.includes('\\')) {
    throw new Error(`Archive symlink "${linkParts.join('/')}" target contains backslashes.`)
  }
  if (rawTarget.startsWith('/') || /^[A-Za-z]:/.test(rawTarget)) {
    throw new Error(`Archive symlink "${linkParts.join('/')}" points to an absolute path.`)
  }

  const stack = linkParts.slice(0, -1)
  for (const seg of rawTarget.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (stack.length === 0) {
        throw new Error(`Archive symlink "${linkParts.join('/')}" escapes extraction directory.`)
      }
      stack.pop()
      continue
    }
    if (/^[A-Za-z]:/.test(seg)) {
      throw new Error(`Archive symlink "${linkParts.join('/')}" target contains a drive prefix.`)
    }
    const issue = archiveSegmentIssue(seg, platform)
    if (issue !== null) {
      throw new Error(archiveSegmentErrorMessage(issue, rawTarget))
    }
    stack.push(seg)
  }
  if (stack.length === 0) {
    throw new Error(`Archive symlink "${linkParts.join('/')}" points to the extraction root.`)
  }
  return rawTarget
}

/**
 * Tracks extracted entry paths and ancestor directories to block normalization, trailing dot/space,
 * platform case-folding collisions, duplicate files/symlinks, and file/symlink conflicts with
 * ancestor directory paths.
 */
class EntryRegistry {
  private readonly entries = new Map<string, { relPath: string; type: ArchiveEntryKind }>()
  private readonly ancestors = new Set<string>()

  constructor(private readonly platform: Platform) {}

  register(
    relPath: string,
    parts: readonly string[],
    type: ArchiveEntryKind,
  ): 'ok' | 'duplicate_dir' {
    const key = archiveCollisionKey(relPath, this.platform)
    const existing = this.entries.get(key)
    if (existing) {
      if (existing.type === 'directory' && type === 'directory' && existing.relPath === relPath) {
        return 'duplicate_dir'
      }
      throw new Error(`Archive contains conflicting or duplicate entry "${relPath}".`)
    }
    if (type !== 'directory' && this.ancestors.has(key)) {
      throw new Error(`Archive entry "${relPath}" conflicts with a directory path.`)
    }

    // Check every ancestor prefix is not already occupied by a file or symlink.
    for (let i = 1; i < parts.length; i++) {
      const prefix = archiveCollisionKey(parts.slice(0, i).join('/'), this.platform)
      const ancestorEntry = this.entries.get(prefix)
      if (ancestorEntry && ancestorEntry.type !== 'directory') {
        throw new Error(
          `Archive entry "${relPath}" traverses non-directory "${ancestorEntry.relPath}".`,
        )
      }
      this.ancestors.add(prefix)
    }

    this.entries.set(key, { relPath, type })
    return 'ok'
  }
}

interface PendingSymlink {
  relPath: string
  parts: string[]
  target: string
}

/**
 * Verifies a set of relative symlinks cannot escape the archive root even via chained symlinks
 * (pure logical check used both before extraction and in single-entry tar scans).
 */
function verifyLogicalSymlinkChains(symlinks: readonly PendingSymlink[], platform: Platform): void {
  if (symlinks.length === 0) return
  const byKey = new Map<string, string>()
  for (const link of symlinks) {
    byKey.set(archiveCollisionKey(link.relPath, platform), link.target)
  }

  for (const link of symlinks) {
    let queue = link.target.split('/').filter((s) => s !== '' && s !== '.')
    const current = link.parts.slice(0, -1)
    let hops = 0

    while (queue.length > 0) {
      const seg = queue.shift()!
      if (seg === '' || seg === '.') continue
      if (seg === '..') {
        if (current.length === 0) {
          throw new Error(`Archive symlink "${link.relPath}" escapes extraction directory.`)
        }
        current.pop()
        continue
      }
      current.push(seg)
      const curKey = archiveCollisionKey(current.join('/'), platform)
      const nestedTarget = byKey.get(curKey)
      if (nestedTarget !== undefined) {
        hops++
        if (hops > MAX_SYMLINK_HOPS) {
          throw new Error(`Archive symlink "${link.relPath}" exceeds maximum symlink depth.`)
        }
        current.pop()
        const expanded = nestedTarget.split('/').filter((s) => s !== '' && s !== '.')
        queue = [...expanded, ...queue]
      }
    }
    if (current.length === 0) {
      throw new Error(`Archive symlink "${link.relPath}" resolves to the extraction root.`)
    }
  }
}

/**
 * Ensures all ancestor directories of `parts` exist inside `realOutput` without traversing
 * any symlink or non-directory component, and verifies `realpath` containment.
 */
async function ensureSafeParentDir(realOutput: string, parts: readonly string[]): Promise<string> {
  let cur = realOutput
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.resolve(cur, parts[i]!)
    if (!isStrictlyInside(realOutput, cur)) {
      throw new Error(`Archive parent path escapes extraction directory: "${parts.join('/')}"`)
    }
    const info = await lstat(cur).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (info === null) {
      await mkdir(cur, { mode: 0o755 })
    } else if (info.isSymbolicLink()) {
      throw new Error(
        `Refusing to traverse symlink directory while extracting "${parts.join('/')}"`,
      )
    } else if (!info.isDirectory()) {
      throw new Error(`Archive parent component is not a directory: "${parts.join('/')}"`)
    }
  }
  const realParent = await realpath(cur)
  if (
    normalizeForContainment(realParent) !== normalizeForContainment(realOutput) &&
    !isStrictlyInside(realOutput, realParent)
  ) {
    throw new Error(`Archive parent directory resolved outside extraction root.`)
  }
  return cur
}

async function ensureSafeDirectory(realOutput: string, parts: readonly string[]): Promise<void> {
  await ensureSafeParentDir(realOutput, parts)
  const dest = path.resolve(realOutput, ...parts)
  if (!isStrictlyInside(realOutput, dest)) {
    throw new Error(`Archive directory escapes extraction root: "${parts.join('/')}"`)
  }
  const info = await lstat(dest).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null
    throw err
  })
  if (info === null) {
    await mkdir(dest, { mode: 0o755 })
  } else if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Archive directory conflicts with existing non-directory: "${parts.join('/')}"`)
  }
}

function safeFileMode(rawMode: number | undefined): number {
  const mode = typeof rawMode === 'number' ? rawMode : 0o644
  return (mode & 0o111) !== 0 ? 0o755 : 0o644
}

async function writeFullBuffer(fh: Awaited<ReturnType<typeof open>>, chunk: Buffer): Promise<void> {
  let offset = 0
  while (offset < chunk.length) {
    const { bytesWritten } = await fh.write(chunk, offset, chunk.length - offset)
    if (bytesWritten <= 0) throw new Error('Short write while extracting archive entry.')
    offset += bytesWritten
  }
}

/**
 * Verifies every created symlink on disk resolves strictly inside `realOutput` by walking
 * symlink hops with `lstat` / `readlink`, catching chained or escaping symlinks.
 */
async function verifyExtractedSymlinksOnDisk(
  realOutput: string,
  symlinks: readonly PendingSymlink[],
): Promise<void> {
  for (const link of symlinks) {
    let queue = link.target.split('/').filter((s) => s !== '' && s !== '.')
    const current = link.parts.slice(0, -1)
    let hops = 0

    while (queue.length > 0) {
      const seg = queue.shift()!
      if (seg === '' || seg === '.') continue
      if (seg === '..') {
        if (current.length === 0) {
          throw new Error(`Extracted symlink "${link.relPath}" escapes extraction directory.`)
        }
        current.pop()
        continue
      }
      current.push(seg)
      const candidate = path.resolve(realOutput, ...current)
      if (!isStrictlyInside(realOutput, candidate)) {
        throw new Error(`Extracted symlink "${link.relPath}" escapes extraction directory.`)
      }
      const st = await lstat(candidate).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null
        throw err
      })
      if (st?.isSymbolicLink()) {
        hops++
        if (hops > MAX_SYMLINK_HOPS) {
          throw new Error(`Extracted symlink "${link.relPath}" exceeds maximum symlink depth.`)
        }
        const nestedTarget = await readlink(candidate)
        if (
          nestedTarget.startsWith('/') ||
          nestedTarget.includes('\\') ||
          /^[A-Za-z]:/.test(nestedTarget)
        ) {
          throw new Error(`Extracted symlink "${link.relPath}" chains to an unsafe target.`)
        }
        current.pop()
        const expanded = nestedTarget.split('/').filter((s) => s !== '' && s !== '.')
        queue = [...expanded, ...queue]
      }
    }

    if (current.length === 0) {
      throw new Error(`Extracted symlink "${link.relPath}" resolves to the extraction root.`)
    }
    const finalPath = path.resolve(realOutput, ...current)
    if (!isStrictlyInside(realOutput, finalPath)) {
      throw new Error(`Extracted symlink "${link.relPath}" resolves outside extraction directory.`)
    }
    const existingReal = await realpath(path.resolve(realOutput, ...link.parts)).catch(() => null)
    if (existingReal !== null && !isStrictlyInside(realOutput, existingReal)) {
      throw new Error(`Extracted symlink "${link.relPath}" resolves outside extraction directory.`)
    }
  }
}

/** Phase 2: creates validated relative symlinks after all directories and files exist on disk. */
async function materializePendingSymlinks(
  realOutput: string,
  symlinks: readonly PendingSymlink[],
  platform: Platform,
): Promise<void> {
  if (symlinks.length === 0) return
  verifyLogicalSymlinkChains(symlinks, platform)
  for (const link of symlinks) {
    await ensureSafeParentDir(realOutput, link.parts)
    const dest = path.resolve(realOutput, ...link.parts)
    if (!isStrictlyInside(realOutput, dest)) {
      throw new Error(`Archive symlink escapes extraction root: "${link.relPath}"`)
    }
    const exists = await lstat(dest).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (exists !== null) {
      throw new Error(`Archive symlink conflicts with existing path: "${link.relPath}"`)
    }
    const osTarget = process.platform === 'win32' ? link.target.replace(/\//g, '\\') : link.target
    await symlink(osTarget, dest)
  }
  await verifyExtractedSymlinksOnDisk(realOutput, symlinks)
}

/** Buffered streaming reader over a Node Readable with strict total decompressed byte capping. */
class BoundedStreamReader {
  private readonly iterator: AsyncIterator<Buffer>
  private buf: Buffer = Buffer.alloc(0)
  private offset = 0
  private eof = false
  private totalRead = 0

  constructor(
    private readonly stream: Readable,
    private readonly maxStreamBytes: number,
  ) {
    this.iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>
  }

  private async pullMore(): Promise<boolean> {
    if (this.eof) return false
    const next = await this.iterator.next()
    if (next.done || !next.value) {
      this.eof = true
      return false
    }
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
    if (chunk.length === 0) return this.pullMore()
    this.totalRead += chunk.length
    if (this.totalRead > this.maxStreamBytes) {
      this.stream.destroy()
      throw new Error('Archive exceeds maximum decompressed size limit.')
    }
    this.buf = chunk
    this.offset = 0
    return true
  }

  async readExact(count: number): Promise<Buffer | null> {
    if (count === 0) return Buffer.alloc(0)
    const parts: Buffer[] = []
    let remaining = count
    while (remaining > 0) {
      if (this.offset >= this.buf.length) {
        const hasMore = await this.pullMore()
        if (!hasMore) {
          if (remaining === count) return null
          throw new Error('Unexpected end of archive stream.')
        }
      }
      const take = Math.min(remaining, this.buf.length - this.offset)
      parts.push(this.buf.subarray(this.offset, this.offset + take))
      this.offset += take
      remaining -= take
    }
    return parts.length === 1 ? Buffer.from(parts[0]!) : Buffer.concat(parts, count)
  }

  async pipeExact(count: number, onChunk: (chunk: Buffer) => Promise<void>): Promise<void> {
    let remaining = count
    while (remaining > 0) {
      if (this.offset >= this.buf.length) {
        const hasMore = await this.pullMore()
        if (!hasMore) throw new Error('Unexpected end of archive entry.')
      }
      const take = Math.min(remaining, this.buf.length - this.offset)
      const slice = this.buf.subarray(this.offset, this.offset + take)
      this.offset += take
      remaining -= take
      await onChunk(slice)
    }
  }

  async skipExact(count: number): Promise<void> {
    let remaining = count
    while (remaining > 0) {
      if (this.offset >= this.buf.length) {
        const hasMore = await this.pullMore()
        if (!hasMore) throw new Error('Unexpected end of archive stream.')
      }
      const take = Math.min(remaining, this.buf.length - this.offset)
      this.offset += take
      remaining -= take
    }
  }
}

function isAllZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false
  }
  return true
}

function readTarString(buf: Buffer, start: number, end: number): string {
  let nul = start
  while (nul < end && buf[nul] !== 0) nul++
  return buf.subarray(start, nul).toString('utf8')
}

function parseTarNumber(buf: Buffer, start: number, end: number): number {
  const first = buf[start]!
  // GNU base-256 binary encoding for numbers exceeding 11 octal digits.
  if ((first & 0x80) !== 0) {
    let value = first & 0x7f
    for (let i = start + 1; i < end; i++) {
      value = value * 256 + buf[i]!
      if (!Number.isSafeInteger(value)) {
        throw new Error('Archive entry size overflows safe integer range.')
      }
    }
    return value
  }
  const raw = readTarString(buf, start, end).trim()
  if (raw === '') return 0
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid octal value in tar header: "${raw}"`)
  }
  return parseInt(raw, 8)
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseTarNumber(header, 148, 156)
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < TAR_BLOCK_BYTES; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]!
    unsignedSum += byte
    signedSum += byte > 127 ? byte - 256 : byte
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw new Error('Invalid tar header checksum.')
  }
}

interface PaxOverrides {
  path?: string
  linkpath?: string
  size?: number
}

function parsePaxRecords(payload: Buffer): PaxOverrides {
  const overrides: PaxOverrides = {}
  let offset = 0
  while (offset < payload.length) {
    const space = payload.indexOf(0x20, offset)
    if (space <= offset) break
    const lenStr = payload.subarray(offset, space).toString('ascii')
    const recordLen = Number(lenStr)
    if (!Number.isSafeInteger(recordLen) || recordLen <= 0 || offset + recordLen > payload.length) {
      throw new Error('Malformed PAX extended header in tar archive.')
    }
    const end = offset + recordLen
    const bodyEnd = payload[end - 1] === 0x0a ? end - 1 : end
    const body = payload.subarray(space + 1, bodyEnd)
    const eq = body.indexOf(0x3d)
    if (eq > 0) {
      const key = body.subarray(0, eq).toString('utf8')
      const value = body.subarray(eq + 1).toString('utf8')
      if (key === 'path') overrides.path = value
      else if (key === 'linkpath') overrides.linkpath = value
      else if (key === 'size') {
        const parsed = Number(value)
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new Error('Invalid PAX entry size in tar archive.')
        }
        overrides.size = parsed
      }
    }
    offset = end
  }
  return overrides
}

interface ParsedTarEntry {
  rawPath: string
  type: ArchiveEntryKind
  mode: number
  size: number
  linkname?: string
}

/**
 * Streams a TAR stream entry-by-entry with full USTAR, GNU LongName/LongLink, and PAX support.
 * Rejects hardlinks, device/FIFO entries, malformed headers, and size/entry bombs.
 */
async function streamTarEntries(
  source: Readable,
  limits: ResolvedLimits,
  onEntry: (
    entry: ParsedTarEntry,
    validated: ValidatedArchivePath,
    reader: BoundedStreamReader,
  ) => Promise<void>,
): Promise<void> {
  // Allow tar 512-byte headers and padding overhead on top of maxTotalBytes.
  const maxStreamBytes = limits.maxTotalBytes + limits.maxEntries * 1024 + MIB
  const reader = new BoundedStreamReader(source, maxStreamBytes)
  let entryCount = 0
  let totalFileBytes = 0
  let gnuLongName: string | null = null
  let gnuLongLink: string | null = null
  let paxNext: PaxOverrides | null = null

  for (;;) {
    const header = await reader.readExact(TAR_BLOCK_BYTES)
    if (header === null || isAllZeroBlock(header)) break
    verifyTarChecksum(header)

    const typeByte = header[156]!
    const typeChar = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
    const headerSize = parseTarNumber(header, 124, 136)
    const padding = (TAR_BLOCK_BYTES - (headerSize % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES

    if (typeChar === 'L' || typeChar === 'K' || typeChar === 'x' || typeChar === 'g') {
      if (headerSize > MAX_META_BLOCK_BYTES) {
        throw new Error('Archive metadata header exceeds safety limit.')
      }
      const metaBuf = await reader.readExact(headerSize)
      if (metaBuf === null) throw new Error('Unexpected end of archive metadata entry.')
      if (padding > 0) await reader.skipExact(padding)
      if (typeChar === 'L') {
        gnuLongName = metaBuf.toString('utf8').replace(/\0+$/, '')
      } else if (typeChar === 'K') {
        gnuLongLink = metaBuf.toString('utf8').replace(/\0+$/, '')
      } else if (typeChar === 'x') {
        paxNext = { ...(paxNext ?? {}), ...parsePaxRecords(metaBuf) }
      }
      // Global PAX headers ('g', e.g. git archive commit comment) are intentionally ignored.
      continue
    }

    const baseName = readTarString(header, 0, 100)
    const magic = header.subarray(257, 262).toString('ascii')
    const prefix = magic === 'ustar' ? readTarString(header, 345, 500) : ''
    const defaultPath = prefix ? `${prefix}/${baseName}` : baseName
    const rawPath = paxNext?.path ?? gnuLongName ?? defaultPath
    const rawLink = paxNext?.linkpath ?? gnuLongLink ?? readTarString(header, 157, 257)
    const size = paxNext?.size ?? headerSize
    const dataPadding = (TAR_BLOCK_BYTES - (size % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES
    const mode = parseTarNumber(header, 100, 108)

    gnuLongName = null
    gnuLongLink = null
    paxNext = null

    entryCount++
    if (entryCount > limits.maxEntries) {
      throw new Error(`Archive exceeds maximum entry count (${limits.maxEntries}).`)
    }

    if (typeChar === '1') {
      throw new Error(`Refusing to extract hardlink entry "${rawPath}".`)
    }
    let type: ArchiveEntryKind
    if (typeChar === '5' || (typeChar === '0' && rawPath.endsWith('/') && size === 0)) {
      type = 'directory'
    } else if (typeChar === '0') {
      type = 'file'
    } else if (typeChar === '2') {
      type = 'symlink'
    } else {
      throw new Error(
        `Refusing to extract unsupported tar entry type "${typeChar}" ("${rawPath}").`,
      )
    }

    const validated = validateArchiveEntryPath(rawPath, type === 'directory', limits.platform)
    if (size > limits.maxEntryBytes) {
      throw new Error(`Archive entry "${rawPath}" exceeds maximum file size limit.`)
    }
    if (type === 'file') {
      totalFileBytes += size
      if (totalFileBytes > limits.maxTotalBytes) {
        throw new Error('Archive exceeds maximum total decompressed size limit.')
      }
    }

    await onEntry(
      {
        rawPath,
        type,
        mode,
        size,
        ...(type === 'symlink' ? { linkname: rawLink } : {}),
      },
      validated,
      reader,
    )

    if (dataPadding > 0) await reader.skipExact(dataPadding)
  }
}

async function extractTarFileSafely(
  file: string,
  output: string,
  gzipped: boolean,
  limits: ResolvedLimits,
): Promise<void> {
  await mkdir(output, { recursive: true })
  const realOutput = await realpath(output)
  const registry = new EntryRegistry(limits.platform)
  const pendingSymlinks: PendingSymlink[] = []

  const fileStream = createReadStream(file)
  const tarSource: Readable = gzipped ? createGunzip() : fileStream
  if (gzipped) {
    fileStream.on('error', (err) => tarSource.destroy(err))
    fileStream.pipe(tarSource as ReturnType<typeof createGunzip>)
  }

  try {
    await streamTarEntries(tarSource, limits, async (entry, validated, reader) => {
      if (validated.kind === 'root') {
        if (entry.size > 0) await reader.skipExact(entry.size)
        return
      }
      const status = registry.register(validated.relPath, validated.parts, entry.type)
      if (status === 'duplicate_dir') {
        if (entry.size > 0) await reader.skipExact(entry.size)
        return
      }

      if (entry.type === 'directory') {
        if (entry.size > 0) await reader.skipExact(entry.size)
        await ensureSafeDirectory(realOutput, validated.parts)
        return
      }

      if (entry.type === 'symlink') {
        if (entry.size > 0) await reader.skipExact(entry.size)
        const safeTarget = validateRelativeSymlinkTarget(
          validated.parts,
          entry.linkname ?? '',
          limits.platform,
        )
        pendingSymlinks.push({
          relPath: validated.relPath,
          parts: validated.parts,
          target: safeTarget,
        })
        return
      }

      await ensureSafeParentDir(realOutput, validated.parts)
      const dest = path.resolve(realOutput, ...validated.parts)
      if (!isStrictlyInside(realOutput, dest)) {
        throw new Error(`Archive file escapes extraction root: "${validated.relPath}"`)
      }
      const mode = safeFileMode(entry.mode)
      const fh = await open(dest, 'wx', mode)
      try {
        await reader.pipeExact(entry.size, (chunk) => writeFullBuffer(fh, chunk))
        if (process.platform !== 'win32' && mode === 0o755) {
          await fh.chmod(0o755)
        }
      } finally {
        await fh.close()
      }
    })

    await materializePendingSymlinks(realOutput, pendingSymlinks, limits.platform)
  } finally {
    tarSource.destroy()
    fileStream.destroy()
  }
}

interface ZipCdEntry {
  rawName: string
  validated: ValidatedArchivePath
  type: ArchiveEntryKind
  rawMode: number
  compressionMethod: number
  expectedCrc: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

/**
 * Parses and validates the raw ZIP central directory before any extraction occurs.
 * Returns `null` only for ZIP64 archives (which fall back to JSZip).
 */
function parseZipCentralDirectory(buf: Buffer, limits: ResolvedLimits): ZipCdEntry[] | null {
  const minOffset = Math.max(0, buf.length - 22 - 0xffff)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: missing end of central directory record.')
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  // Delegate ZIP64 archives to the JSZip fallback.
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return null
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Malformed ZIP central directory bounds.')
  }
  if (totalEntries > limits.maxEntries) {
    throw new Error(`Archive exceeds maximum entry count (${limits.maxEntries}).`)
  }

  const registry = new EntryRegistry(limits.platform)
  const entries: ZipCdEntry[] = []
  let declaredTotal = 0
  let count = 0
  let pos = cdOffset

  while (pos < cdOffset + cdSize) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== ZIP_CD_SIG) {
      throw new Error('Malformed ZIP central directory header.')
    }
    count++
    if (count > limits.maxEntries) {
      throw new Error(`Archive exceeds maximum entry count (${limits.maxEntries}).`)
    }
    const compressionMethod = buf.readUInt16LE(pos + 10)
    const expectedCrc = buf.readUInt32LE(pos + 16)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const uncompressedSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const externalAttrs = buf.readUInt32LE(pos + 38)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)
    const entryEnd = pos + 46 + nameLen + extraLen + commentLen
    if (entryEnd > cdOffset + cdSize) {
      throw new Error('Malformed ZIP central directory entry length.')
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      return null
    }

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    const rawMode = (externalAttrs >>> 16) & 0xffff
    const typeBits = rawMode & ZIP_TYPE_MASK
    const dosDir = (externalAttrs & 0x10) !== 0

    let type: ArchiveEntryKind
    if (typeBits === ZIP_SYMLINK) {
      type = 'symlink'
    } else if (
      rawName.endsWith('/') ||
      (uncompressedSize === 0 && (typeBits === ZIP_DIRECTORY || dosDir))
    ) {
      type = 'directory'
    } else if (typeBits === 0 || typeBits === ZIP_REGULAR) {
      type = 'file'
    } else {
      throw new Error(`Refusing to extract unsupported ZIP entry type for "${rawName}".`)
    }

    const validated = validateArchiveEntryPath(rawName, type === 'directory', limits.platform)
    if (validated.kind === 'entry') {
      const reg = registry.register(validated.relPath, validated.parts, type)
      if (reg === 'ok') {
        if (type === 'file') {
          if (uncompressedSize > limits.maxEntryBytes) {
            throw new Error(`Archive entry "${rawName}" exceeds maximum file size limit.`)
          }
          declaredTotal += uncompressedSize
          if (declaredTotal > limits.maxTotalBytes) {
            throw new Error('Archive exceeds maximum total decompressed size limit.')
          }
        }
        entries.push({
          rawName,
          validated,
          type,
          rawMode,
          compressionMethod,
          expectedCrc,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        })
      }
    }

    pos = entryEnd
  }

  return entries
}

function zipEntryCompressedSlice(buf: Buffer, entry: ZipCdEntry): Buffer {
  const lh = entry.localHeaderOffset
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== ZIP_LOCAL_SIG) {
    throw new Error(`Malformed ZIP local file header for "${entry.rawName}".`)
  }
  const localNameLen = buf.readUInt16LE(lh + 26)
  const localExtraLen = buf.readUInt16LE(lh + 28)
  const dataStart = lh + 30 + localNameLen + localExtraLen
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > buf.length) {
    throw new Error(`Truncated ZIP entry payload for "${entry.rawName}".`)
  }
  return buf.subarray(dataStart, dataEnd)
}

async function streamZipCdEntryToSink(
  buf: Buffer,
  entry: ZipCdEntry,
  maxBytes: number,
  onChunk: (chunk: Buffer) => Promise<void>,
): Promise<number> {
  const compressed = zipEntryCompressedSlice(buf, entry)
  if (entry.compressionMethod === 0) {
    if (compressed.byteLength > maxBytes) {
      throw new Error('Archive exceeds maximum total decompressed size limit.')
    }
    if (crc32(compressed) >>> 0 !== entry.expectedCrc >>> 0) {
      throw new Error(`Archive entry "${entry.rawName}" failed CRC-32 check.`)
    }
    if (compressed.byteLength > 0) await onChunk(compressed)
    return compressed.byteLength
  }
  if (entry.compressionMethod !== 8) {
    throw new Error(
      `Unsupported ZIP compression method ${entry.compressionMethod} for "${entry.rawName}".`,
    )
  }

  const inflate = createInflateRaw()
  const source = Readable.from([compressed])
  source.on('error', (err) => inflate.destroy(err))
  source.pipe(inflate)

  let written = 0
  let crc = 0
  try {
    for await (const raw of inflate) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      written += chunk.byteLength
      if (written > maxBytes) {
        inflate.destroy()
        throw new Error('Archive exceeds maximum total decompressed size limit.')
      }
      crc = crc32(chunk, crc)
      await onChunk(chunk)
    }
  } finally {
    inflate.destroy()
    source.destroy()
  }

  if (crc >>> 0 !== entry.expectedCrc >>> 0) {
    throw new Error(`Archive entry "${entry.rawName}" failed CRC-32 check.`)
  }
  return written
}

interface JsZipDeclared {
  _data?: { uncompressedSize?: number; crc32?: number }
}

/** Reads a legacy EventEmitter JSZip nodeStream with backpressure, CRC-32, and strict byte cap. */
function drainJsZipNodeStream(
  entry: JSZip.JSZipObject,
  maxBytes: number,
  checkCrc: boolean,
  onChunk: (chunk: Buffer) => Promise<void>,
): Promise<number> {
  const expectedCrc = (entry as unknown as JsZipDeclared)._data?.crc32
  const source = entry.nodeStream('nodebuffer')
  return new Promise<number>((resolve, reject) => {
    let settled = false
    let written = 0
    let crc = 0
    let chain: Promise<void> = Promise.resolve()

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      source.pause()
      ;(source as unknown as { destroy?: () => void }).destroy?.()
      reject(err)
    }

    source.on('data', (raw: Buffer | Uint8Array) => {
      if (settled) return
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      written += chunk.byteLength
      if (written > maxBytes) {
        fail(new Error('Archive exceeds maximum total decompressed size limit.'))
        return
      }
      if (checkCrc) crc = crc32(chunk, crc)
      source.pause()
      chain = chain
        .then(() => onChunk(chunk))
        .then(
          () => {
            if (!settled) source.resume()
          },
          (err) => fail(err instanceof Error ? err : new Error(String(err))),
        )
    })
    source.on('error', (err: Error) => fail(err))
    source.on('end', () => {
      chain.then(
        () => {
          if (settled) return
          if (checkCrc && typeof expectedCrc === 'number' && expectedCrc >>> 0 !== crc >>> 0) {
            fail(new Error(`Archive entry "${entry.name}" failed CRC-32 check.`))
            return
          }
          settled = true
          resolve(written)
        },
        (err) => fail(err instanceof Error ? err : new Error(String(err))),
      )
    })
  })
}

async function extractZip64WithJsZip(
  zipBuf: Buffer,
  output: string,
  limits: ResolvedLimits,
): Promise<void> {
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(zipBuf, { checkCRC32: false, createFolders: false })
  const entries = Object.values(zip.files)
  if (entries.length > limits.maxEntries) {
    throw new Error(`Archive exceeds maximum entry count (${limits.maxEntries}).`)
  }

  const registry = new EntryRegistry(limits.platform)
  let declaredTotal = 0
  const planned: {
    entry: JSZip.JSZipObject
    type: ArchiveEntryKind
    mode: number
    validated: ValidatedArchivePath
  }[] = []

  for (const entry of entries) {
    const rawName = entry.unsafeOriginalName ?? entry.name
    const rawMode = typeof entry.unixPermissions === 'number' ? entry.unixPermissions : 0
    const typeBits = rawMode & ZIP_TYPE_MASK
    const initialDir = entry.dir || rawName.endsWith('/')
    const validated = validateArchiveEntryPath(rawName, initialDir, limits.platform)
    if (validated.kind === 'root') continue

    let type: ArchiveEntryKind
    if (typeBits === ZIP_SYMLINK) {
      type = 'symlink'
    } else if (typeBits === ZIP_DIRECTORY || initialDir) {
      type = 'directory'
    } else if (typeBits === 0 || typeBits === ZIP_REGULAR) {
      type = 'file'
    } else {
      throw new Error(`Refusing to extract unsupported ZIP entry type for "${rawName}".`)
    }

    if (
      entry.unsafeOriginalName !== undefined &&
      validated.relPath !== entry.name.replace(/\/+$/, '')
    ) {
      throw new Error(`Archive entry path escapes extraction root: "${rawName.slice(0, 120)}"`)
    }

    const reg = registry.register(validated.relPath, validated.parts, type)
    if (reg === 'duplicate_dir') continue

    if (type === 'file') {
      const declaredSize = (entry as unknown as JsZipDeclared)._data?.uncompressedSize
      if (typeof declaredSize === 'number') {
        if (declaredSize < 0 || declaredSize > limits.maxEntryBytes) {
          throw new Error(`Archive entry "${rawName}" exceeds maximum file size limit.`)
        }
        declaredTotal += declaredSize
        if (declaredTotal > limits.maxTotalBytes) {
          throw new Error('Archive exceeds maximum total decompressed size limit.')
        }
      }
    }

    planned.push({ entry, type, mode: rawMode, validated })
  }

  const pendingSymlinks: PendingSymlink[] = []
  for (const item of planned) {
    if (item.type !== 'symlink') continue
    const chunks: Buffer[] = []
    await drainJsZipNodeStream(item.entry, MAX_ARCHIVE_PATH_CHARS, false, async (chunk) => {
      chunks.push(chunk)
    })
    const safeTarget = validateRelativeSymlinkTarget(
      item.validated.parts,
      Buffer.concat(chunks).toString('utf8'),
      limits.platform,
    )
    pendingSymlinks.push({
      relPath: item.validated.relPath,
      parts: item.validated.parts,
      target: safeTarget,
    })
  }
  verifyLogicalSymlinkChains(pendingSymlinks, limits.platform)

  await mkdir(output, { recursive: true })
  const realOutput = await realpath(output)
  let actualTotalBytes = 0

  for (const item of planned) {
    if (item.type === 'symlink') continue
    if (item.type === 'directory') {
      await ensureSafeDirectory(realOutput, item.validated.parts)
      continue
    }
    await ensureSafeParentDir(realOutput, item.validated.parts)
    const dest = path.resolve(realOutput, ...item.validated.parts)
    if (!isStrictlyInside(realOutput, dest)) {
      throw new Error(`Archive file escapes extraction root: "${item.validated.relPath}"`)
    }
    const mode = safeFileMode(item.mode)
    const fh = await open(dest, 'wx', mode)
    try {
      const budget = Math.min(limits.maxEntryBytes, limits.maxTotalBytes - actualTotalBytes)
      const written = await drainJsZipNodeStream(item.entry, budget, true, (chunk) =>
        writeFullBuffer(fh, chunk),
      )
      actualTotalBytes += written
      if (process.platform !== 'win32' && mode === 0o755) {
        await fh.chmod(0o755)
      }
    } finally {
      await fh.close()
    }
  }

  await materializePendingSymlinks(realOutput, pendingSymlinks, limits.platform)
}

async function extractZipFileSafely(
  file: string,
  output: string,
  limits: ResolvedLimits,
): Promise<void> {
  const zipBuf = await readFile(file)
  const cdEntries = parseZipCentralDirectory(zipBuf, limits)
  if (cdEntries === null) {
    await extractZip64WithJsZip(zipBuf, output, limits)
    return
  }

  // Validate every symlink target and chained symlink resolution before creating any file on disk.
  const pendingSymlinks: PendingSymlink[] = []
  for (const entry of cdEntries) {
    if (entry.type !== 'symlink') continue
    const chunks: Buffer[] = []
    await streamZipCdEntryToSink(zipBuf, entry, MAX_ARCHIVE_PATH_CHARS, async (chunk) => {
      chunks.push(chunk)
    })
    const safeTarget = validateRelativeSymlinkTarget(
      entry.validated.parts,
      Buffer.concat(chunks).toString('utf8'),
      limits.platform,
    )
    pendingSymlinks.push({
      relPath: entry.validated.relPath,
      parts: entry.validated.parts,
      target: safeTarget,
    })
  }
  verifyLogicalSymlinkChains(pendingSymlinks, limits.platform)

  await mkdir(output, { recursive: true })
  const realOutput = await realpath(output)
  let actualTotalBytes = 0

  for (const entry of cdEntries) {
    if (entry.type === 'symlink') continue
    if (entry.type === 'directory') {
      await ensureSafeDirectory(realOutput, entry.validated.parts)
      continue
    }

    await ensureSafeParentDir(realOutput, entry.validated.parts)
    const dest = path.resolve(realOutput, ...entry.validated.parts)
    if (!isStrictlyInside(realOutput, dest)) {
      throw new Error(`Archive file escapes extraction root: "${entry.validated.relPath}"`)
    }
    const mode = safeFileMode(entry.rawMode)
    const fh = await open(dest, 'wx', mode)
    try {
      const budget = Math.min(limits.maxEntryBytes, limits.maxTotalBytes - actualTotalBytes)
      const written = await streamZipCdEntryToSink(zipBuf, entry, budget, (chunk) =>
        writeFullBuffer(fh, chunk),
      )
      actualTotalBytes += written
      if (process.platform !== 'win32' && mode === 0o755) {
        await fh.chmod(0o755)
      }
    } finally {
      await fh.close()
    }
  }

  await materializePendingSymlinks(realOutput, pendingSymlinks, limits.platform)
}

async function extractTarBz2Safely(
  file: string,
  output: string,
  limits: ResolvedLimits,
): Promise<void> {
  const compressed = await readFile(file)
  const decompress = await loadDecompressInMemory()
  const rawEntries = await decompress(compressed)
  if (rawEntries.length > limits.maxEntries) {
    throw new Error(`Archive exceeds maximum entry count (${limits.maxEntries}).`)
  }

  const registry = new EntryRegistry(limits.platform)
  const normalized = rawEntries.map((entry) => normalizeArchiveEntry(entry))
  let totalBytes = 0
  const validatedEntries: {
    entry: DecompressFile
    type: ArchiveEntryKind
    validated: ValidatedArchivePath
  }[] = []

  for (const entry of normalized) {
    if (entry.type === 'link') {
      throw new Error(`Refusing to extract hardlink entry "${entry.path}".`)
    }
    if (entry.type !== 'file' && entry.type !== 'directory' && entry.type !== 'symlink') {
      throw new Error(`Refusing to extract unsupported archive entry "${entry.path}".`)
    }
    const validated = validateArchiveEntryPath(
      entry.path,
      entry.type === 'directory',
      limits.platform,
    )
    if (validated.kind === 'root') continue
    const reg = registry.register(validated.relPath, validated.parts, entry.type)
    if (reg === 'duplicate_dir') continue
    if (entry.type === 'file') {
      const size = entry.data?.byteLength ?? 0
      if (size > limits.maxEntryBytes) {
        throw new Error(`Archive entry "${entry.path}" exceeds maximum file size limit.`)
      }
      totalBytes += size
      if (totalBytes > limits.maxTotalBytes) {
        throw new Error('Archive exceeds maximum total decompressed size limit.')
      }
    }
    validatedEntries.push({ entry, type: entry.type, validated })
  }

  const pendingSymlinks: PendingSymlink[] = []
  for (const { entry, type, validated } of validatedEntries) {
    if (type !== 'symlink') continue
    const safeTarget = validateRelativeSymlinkTarget(
      validated.parts,
      entry.linkname ?? '',
      limits.platform,
    )
    pendingSymlinks.push({
      relPath: validated.relPath,
      parts: validated.parts,
      target: safeTarget,
    })
  }
  verifyLogicalSymlinkChains(pendingSymlinks, limits.platform)

  await mkdir(output, { recursive: true })
  const realOutput = await realpath(output)

  for (const { entry, type, validated } of validatedEntries) {
    if (type === 'symlink') continue
    if (type === 'directory') {
      await ensureSafeDirectory(realOutput, validated.parts)
      continue
    }
    await ensureSafeParentDir(realOutput, validated.parts)
    const dest = path.resolve(realOutput, ...validated.parts)
    if (!isStrictlyInside(realOutput, dest)) {
      throw new Error(`Archive file escapes extraction root: "${validated.relPath}"`)
    }
    const mode = safeFileMode(entry.mode)
    const fh = await open(dest, 'wx', mode)
    try {
      await writeFullBuffer(fh, entry.data ?? Buffer.alloc(0))
      if (process.platform !== 'win32' && mode === 0o755) {
        await fh.chmod(0o755)
      }
    } finally {
      await fh.close()
    }
  }

  await materializePendingSymlinks(realOutput, pendingSymlinks, limits.platform)
}

async function detectArchiveFormat(file: string): Promise<'gzip' | 'zip' | 'bzip2' | 'tar'> {
  const fh = await open(file, 'r')
  const header = Buffer.alloc(TAR_BLOCK_BYTES)
  let bytesRead: number
  try {
    const res = await fh.read(header, 0, TAR_BLOCK_BYTES, 0)
    bytesRead = res.bytesRead
  } finally {
    await fh.close()
  }
  if (bytesRead >= 2 && header[0] === 0x1f && header[1] === 0x8b) return 'gzip'
  if (
    bytesRead >= 4 &&
    header[0] === 0x50 &&
    header[1] === 0x4b &&
    ((header[2] === 0x03 && header[3] === 0x04) ||
      (header[2] === 0x05 && header[3] === 0x06) ||
      (header[2] === 0x07 && header[3] === 0x08))
  ) {
    return 'zip'
  }
  if (bytesRead >= 3 && header[0] === 0x42 && header[1] === 0x5a && header[2] === 0x68) {
    return 'bzip2'
  }
  if (bytesRead >= TAR_BLOCK_BYTES) {
    if (header.subarray(257, 262).toString('ascii') === 'ustar') return 'tar'
    try {
      verifyTarChecksum(header)
      return 'tar'
    } catch {
      // Fall through to unsupported error below.
    }
  }
  throw new Error('Unsupported or corrupted archive format.')
}

/**
 * Safely extracts a `.zip`, `.tar.gz`, `.tar`, or `.tar.bz2` archive into `output`.
 * Enforces strict path containment, rejects traversal/absolute/backslash/drive paths,
 * hardlinks, escaping symlinks, case-insensitive collisions, and size/entry limits.
 */
export async function extractArchive(
  file: string,
  output: string,
  limits?: ArchiveExtractLimits,
): Promise<void> {
  const resolvedLimits = resolveLimits(limits)
  const format = await detectArchiveFormat(file)
  const outputExisted = await lstat(output).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false
      throw err
    },
  )
  const existingEntries = outputExisted ? new Set(await readdir(output)) : null
  try {
    if (format === 'zip') {
      await extractZipFileSafely(file, output, resolvedLimits)
      return
    }
    if (format === 'gzip') {
      await extractTarFileSafely(file, output, true, resolvedLimits)
      return
    }
    if (format === 'tar') {
      await extractTarFileSafely(file, output, false, resolvedLimits)
      return
    }
    await extractTarBz2Safely(file, output, resolvedLimits)
  } catch (error) {
    if (!outputExisted) {
      await rm(output, { recursive: true, force: true }).catch(() => {})
    } else if (existingEntries !== null) {
      const current = await readdir(output).catch(() => [] as string[])
      await Promise.all(
        current
          .filter((name) => !existingEntries.has(name))
          .map((name) =>
            rm(path.join(output, name), { recursive: true, force: true }).catch(() => {}),
          ),
      )
    }
    throw error
  }
}

/**
 * Streams a `.tar.gz` archive, validates every entry against Tar Slip, hardlink, symlink escape,
 * and bomb limits, and extracts only the expected regular binary entry directly to `stagedFile`
 * (matching `entryName` at top level or one directory level down).
 */
export async function extractSingleTarGzEntry(
  archiveFile: string,
  stagedFile: string,
  entryName: string,
  limits?: ArchiveExtractLimits,
): Promise<boolean> {
  if (
    !entryName ||
    entryName === '.' ||
    entryName === '..' ||
    entryName.includes('/') ||
    entryName.includes('\\') ||
    entryName.includes('\0')
  ) {
    throw new Error(`Invalid archive binary entry name: "${entryName}"`)
  }

  const resolvedLimits = resolveLimits(limits)
  const format = await detectArchiveFormat(archiveFile)
  if (format !== 'gzip') {
    throw new Error('Expected a gzip-compressed tar archive.')
  }

  const registry = new EntryRegistry(resolvedLimits.platform)
  const pendingSymlinks: PendingSymlink[] = []
  let matched = false
  let matchedTopLevel = false

  const fileStream = createReadStream(archiveFile)
  const gunzip = createGunzip()
  fileStream.on('error', (err) => gunzip.destroy(err))
  fileStream.pipe(gunzip)

  try {
    await streamTarEntries(gunzip, resolvedLimits, async (entry, validated, reader) => {
      if (validated.kind === 'root') {
        if (entry.size > 0) await reader.skipExact(entry.size)
        return
      }
      const reg = registry.register(validated.relPath, validated.parts, entry.type)
      if (reg === 'duplicate_dir') {
        if (entry.size > 0) await reader.skipExact(entry.size)
        return
      }

      if (entry.type === 'symlink') {
        if (entry.size > 0) await reader.skipExact(entry.size)
        const safeTarget = validateRelativeSymlinkTarget(
          validated.parts,
          entry.linkname ?? '',
          resolvedLimits.platform,
        )
        pendingSymlinks.push({
          relPath: validated.relPath,
          parts: validated.parts,
          target: safeTarget,
        })
        return
      }

      if (entry.type !== 'file') {
        if (entry.size > 0) await reader.skipExact(entry.size)
        return
      }

      const isTopLevel = validated.parts.length === 1 && validated.parts[0] === entryName
      const isNested = validated.parts.length === 2 && validated.parts[1] === entryName
      if ((!isTopLevel && !isNested) || (matched && (matchedTopLevel || !isTopLevel))) {
        await reader.skipExact(entry.size)
        return
      }

      if (matched) {
        await rm(stagedFile, { force: true })
      }
      const fh = await open(stagedFile, 'wx', 0o600)
      try {
        await reader.pipeExact(entry.size, (chunk) => writeFullBuffer(fh, chunk))
      } finally {
        await fh.close()
      }
      matched = true
      matchedTopLevel = isTopLevel
    })

    verifyLogicalSymlinkChains(pendingSymlinks, resolvedLimits.platform)
    return matched
  } catch (error) {
    await rm(stagedFile, { force: true }).catch(() => {})
    throw error
  } finally {
    gunzip.destroy()
    fileStream.destroy()
  }
}

interface Download {
  sha256: string
}

/** Streams the file to disk while hashing it, so a large archive costs no second read. */
async function download(
  options: ArchiveInstallOptions,
  file: string,
  timeout: AbortSignal,
): Promise<Download> {
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  options.onOutput?.(
    `${t('agent.binaryInstall.downloadStart', { name: downloadName(options.url) })}\n`,
  )
  let response: Response
  try {
    response = await (options.fetch ?? fetchThrough(() => options.env, options.platform))(
      options.url,
      {
        signal,
        redirect: 'follow',
      },
    )
  } catch (error) {
    throw failedDownload(options, timeout, error)
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel()
    throw new Error(
      t('agent.binaryInstall.downloadFailed', {
        url: options.url,
        status: String(response.status),
      }),
    )
  }
  const hash = createHash('sha256')
  let bytes = 0
  let reported = 0
  const source = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>)
  source.on('data', (chunk: Buffer) => {
    hash.update(chunk)
    bytes += chunk.length
    if (bytes - reported < REPORT_BYTES) return
    reported = bytes
    options.onOutput?.(`${t('agent.binaryInstall.downloading', { size: formatSize(bytes) })}\n`)
  })
  try {
    await pipeline(source, createWriteStream(file, { mode: 0o600 }))
  } catch (error) {
    throw failedDownload(options, timeout, error, response)
  }
  const sha256 = hash.digest('hex')
  const expected = options.sha256?.toLowerCase()
  if (expected && sha256 !== expected) {
    throw new Error(t('agent.binaryInstall.hashMismatch', { expected, actual: sha256 }))
  }
  return { sha256 }
}

/** Why a download stopped: the user cancelled it, it ran past the limit, or the network failed. */
function failedDownload(
  options: ArchiveInstallOptions,
  timeout: AbortSignal,
  error: unknown,
  answer?: Response,
): Error {
  if (options.signal?.aborted) return new Error(t('agent.installStopped'))
  if (timeout.aborted) {
    return new DownloadError(
      t('agent.binaryInstall.downloadTimedOut', {
        name: downloadName(options.url),
        seconds: formatSeconds(options.timeoutMs),
      }),
    )
  }
  const name = downloadName(options.url)
  const failure = downloadFailure(error, options.url, answer)
  return downloadError(
    t('agent.binaryInstall.downloadError', { name, reason: failure.message }),
    failure,
    error,
  )
}

function isRecord(value: unknown): value is ArchiveRecord {
  const record = value as ArchiveRecord | null
  return (
    typeof record === 'object' &&
    record !== null &&
    typeof record.version === 'string' &&
    typeof record.url === 'string' &&
    typeof record.sha256 === 'string' &&
    typeof record.cmd === 'string' &&
    typeof record.installedAt === 'number'
  )
}

async function readRecord(dir: string): Promise<InstalledArchive | null> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path.join(dir, INSTALLED_FILE), 'utf8')) as unknown
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const record = parsed
  return {
    version: record.version,
    dir,
    url: record.url,
    sha256: record.sha256,
    cmd: record.cmd,
    args: Array.isArray(record.args) ? record.args : [],
    ...(record.bare ? { bare: true as const } : {}),
    installedAt: record.installedAt,
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/** The archive installs for an agent, oldest first; a directory without its record is no install. */
export async function listArchiveInstalls(
  root: string,
  agentId: AgentId,
): Promise<InstalledArchive[]> {
  const agentDir = path.join(root, agentId)
  const names = await readdir(agentDir).catch(() => [] as string[])
  const found = await Promise.all(
    names
      .filter((name) => !name.startsWith(PARTIAL_PREFIX))
      .map((name) => readRecord(path.join(agentDir, name))),
  )
  return found.filter((install) => install !== null).sort((a, b) => a.installedAt - b.installedAt)
}

/**
 * Deletes the installs `staleInstalls` names once `keep` runs, so the one before it stays to fall
 * back to, and returns their folder names. Any folder that holds no install record stays.
 */
export async function removeStaleArchives(
  root: string,
  agentId: AgentId,
  keep: InstalledArchive,
): Promise<string[]> {
  const stale = staleInstalls(await listArchiveInstalls(root, agentId), keep)
  await Promise.all(stale.map((install) => removeTree(install.dir)))
  return stale.map((install) => path.basename(install.dir))
}

/**
 * Downloads and installs one archive in a partial directory, then renames it into place. A failed
 * or cancelled install deletes the directory, so nothing is left behind.
 */
export async function installArchive(options: ArchiveInstallOptions): Promise<InstalledArchive> {
  const { root, agentId } = options
  const p = platformPath(options.platform)
  const agentDir = p.join(root, agentId)
  await mkdir(agentDir, { recursive: true })
  await removeStalePartials(agentDir, options.timeoutMs)
  const partial = p.join(agentDir, `${PARTIAL_PREFIX}${randomBytes(6).toString('hex')}`)
  const file = `${partial}.download`
  const timeout = AbortSignal.timeout(options.timeoutMs)
  await mkdir(partial)
  try {
    // Refused before anything is downloaded, when the catalog names a path outside the install.
    const program = programPath(partial, options.cmd, options.platform)
    const downloaded = await download(options, file, timeout)
    if (options.signal?.aborted) throw new Error(t('agent.installStopped'))
    if (options.bare) {
      await mkdir(p.dirname(program), { recursive: true })
      await renameWithRetry(file, program, options.platform)
      if (options.platform !== 'win32') await chmod(program, 0o755)
    } else {
      options.onOutput?.(`${t('agent.binaryInstall.extracting')}\n`)
      await extractArchive(file, partial, { platform: options.platform })
      await rm(file, { force: true })
      if (!(await isFile(program))) {
        throw new Error(t('agent.binaryInstall.programMissing', { command: options.cmd }))
      }
    }
    if (timeout.aborted) {
      throw new Error(
        t('agent.binaryInstall.downloadTimedOut', {
          name: downloadName(options.url),
          seconds: formatSeconds(options.timeoutMs),
        }),
      )
    }
    if (options.signal?.aborted) throw new Error(t('agent.installStopped'))
    const record: ArchiveRecord = {
      version: options.version,
      url: options.url,
      sha256: downloaded.sha256,
      cmd: options.cmd,
      ...(options.args && options.args.length > 0 ? { args: options.args } : {}),
      ...(options.bare ? { bare: true as const } : {}),
      installedAt: Date.now(),
    }
    await writeFile(path.join(partial, INSTALLED_FILE), `${JSON.stringify(record, null, 2)}\n`)
    const target = p.join(agentDir, options.version)
    const existing = await stat(target).catch(() => null)
    if (existing) {
      // A complete install of this version is kept; an incomplete one is replaced.
      const current = await readRecord(target)
      if (current?.version === options.version) {
        await removeTree(partial)
        return current
      }
      await removeTree(target)
    }
    await renameWithRetry(partial, target, options.platform)
    const installed = await readRecord(target)
    if (installed?.version !== options.version) {
      throw new Error(t('agent.incompleteInstall', { name: options.version }))
    }
    return installed
  } catch (error) {
    await removeTree(partial).catch(() => {})
    await rm(file, { force: true }).catch(() => {})
    throw error
  }
}
