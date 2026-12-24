// Reverts a single contiguous change block in a working-tree file back to HEAD (and supports
// short-lived, version-checked undo). Operates directly on raw byte slices so encoding, BOM,
// line endings (LF/CRLF), missing final line endings, and file mode bits stay intact.

import { randomBytes } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath, rename, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  revertChangeInLines,
  splitLinesKeepEol,
  validateChangesAgainstLines,
  type DiffChangeRef,
  type DiffRevertOutcome,
  type DiffUndoRevertOutcome,
} from '@shared/diff-change'
import type { Platform } from '@shared/platform'
import type { TextEncoding } from '@shared/text-encoding'
import { HostError, invalidParams } from '../errors'
import {
  atomicWriteTempPathFor,
  preserveFileMode,
  writeHandleInPlace,
  type FilesService,
} from '../files'
import { t } from '../i18n'
import { decodeSides, NO_CHOICE, type EncodingChoice } from '../text-encoding/decode'
import { blobSide, DIFF_SIDE_LIMIT, insideRoot, sha256Hex, withinRoot } from './details'
import type { Exec } from './exec'

export type FileWriteLock = Pick<FilesService, 'exclusive' | 'replaceAllowed'>

export interface RevertDiffChangeRequest {
  path: string
  oldPath: string | null
  oldVersion: string
  newVersion: string
  change: DiffChangeRef
}

export interface UndoRevertDiffChangeRequest {
  path: string
  oldPath: string | null
  oldVersion: string
  currentVersion: string
  undoToken: string
}

export interface RevertDiffChangeOptions {
  choice?: EncodingChoice
  writer?: FileWriteLock
  platform?: Platform
  /** Test hook invoked right before the atomic rename/write commits to simulate races. */
  beforeCommit?: () => Promise<void>
}

interface UndoRecord {
  token: string
  repoRoot: string
  path: string
  oldPath: string | null
  oldVersion: string
  afterVersion: string
  restoreBytes: Buffer
  restoreVersion: string
  createdAt: number
}

const UNDO_TTL_MS = 60_000
const UNDO_MAX_ENTRIES = 24
const UNDO_MAX_BYTES = 16 * 1024 * 1024
const EMPTY = Buffer.alloc(0)
const RENAME_REFUSED = new Set(['EPERM', 'EACCES', 'EBUSY'])

/** Bounded, short-lived store holding exact pre-revert bytes for version-verified undo. */
export class RevertUndoStore {
  private readonly records = new Map<string, UndoRecord>()
  private totalBytes = 0

  constructor(private readonly now: () => number = () => Date.now()) {}

  put(record: Omit<UndoRecord, 'token' | 'createdAt'>): string {
    this.prune()
    const token = randomBytes(16).toString('hex')
    const entry: UndoRecord = { ...record, token, createdAt: this.now() }
    this.records.set(token, entry)
    this.totalBytes += entry.restoreBytes.byteLength
    this.trim()
    return token
  }

  get(token: string): UndoRecord | null {
    this.prune()
    return this.records.get(token) ?? null
  }

  delete(token: string): void {
    const existing = this.records.get(token)
    if (!existing) return
    this.records.delete(token)
    this.totalBytes -= existing.restoreBytes.byteLength
  }

  clear(): void {
    this.records.clear()
    this.totalBytes = 0
  }

  private prune(): void {
    const cutoff = this.now() - UNDO_TTL_MS
    for (const [token, entry] of this.records) {
      if (entry.createdAt < cutoff) {
        this.records.delete(token)
        this.totalBytes -= entry.restoreBytes.byteLength
      }
    }
  }

  private trim(): void {
    for (const [token, entry] of this.records) {
      if (this.records.size <= UNDO_MAX_ENTRIES && this.totalBytes <= UNDO_MAX_BYTES) break
      this.records.delete(token)
      this.totalBytes -= entry.restoreBytes.byteLength
    }
  }
}

function staleError(path: string, undo = false): HostError {
  return new HostError(
    'conflict',
    t(undo ? 'git.revertChange.undoStale' : 'git.revertChange.stale', { path }),
    { reason: 'stale' },
  )
}

function assertRepoRelativePath(root: string, relPath: string): string[] {
  insideRoot(root, relPath)
  const segments = relPath.split('/')
  if (segments.length === 0)
    throw invalidParams(t('git.revertChange.invalidPath', { path: relPath }))
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw invalidParams(t('git.revertChange.invalidPath', { path: relPath }))
    }
  }
  return segments
}

async function hasNestedGitMarker(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, '.git'))
    return true
  } catch {
    return false
  }
}

/**
 * Verifies that `relPath` lies inside `root` without crossing or ending at any symbolic link,
 * and resolves to a regular file inside `realpath(root)` (never a submodule or nested repo).
 */
async function resolveStrictRegularFile(
  root: string,
  relPath: string,
  undo = false,
): Promise<{ realRoot: string; realFile: string }> {
  const segments = assertRepoRelativePath(root, relPath)
  const realRoot = await realpath(root)
  let current = realRoot
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]!)
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') throw staleError(relPath, undo)
      throw error
    }
    if (info.isSymbolicLink()) {
      throw invalidParams(t('git.revertChange.symlink', { path: relPath }))
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) {
        throw invalidParams(t('git.revertChange.notRegularFile', { path: relPath }))
      }
      if (await hasNestedGitMarker(current)) {
        throw invalidParams(t('git.nestedRepository', { path: segments.slice(0, i + 1).join('/') }))
      }
    } else if (!info.isFile()) {
      if (info.isDirectory() && (await hasNestedGitMarker(current))) {
        throw invalidParams(t('git.nestedRepository', { path: relPath }))
      }
      throw invalidParams(t('git.revertChange.notRegularFile', { path: relPath }))
    }
  }
  const realFolder = await realpath(dirname(current))
  if (!withinRoot(realRoot, realFolder)) {
    throw invalidParams(t('git.revertChange.invalidPath', { path: relPath }))
  }
  return { realRoot, realFile: join(realFolder, basename(current)) }
}

interface CheckedRegularFile {
  bytes: Buffer
  version: string
  info: BigIntStats
}

async function readAllFromHandle(handle: FileHandle, size: number): Promise<Buffer | null> {
  const buffer = Buffer.allocUnsafe(size)
  let offset = 0
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, offset)
    if (bytesRead === 0) return null
    offset += bytesRead
  }
  const probe = Buffer.allocUnsafe(1)
  const { bytesRead: extra } = await handle.read(probe, 0, 1, size)
  if (extra > 0) return null
  return buffer
}

async function readCheckedRegularFile(
  realFile: string,
  relPath: string,
  undo = false,
): Promise<CheckedRegularFile> {
  let handle: FileHandle
  try {
    handle = await open(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw invalidParams(t('git.revertChange.symlink', { path: relPath }))
    if (code === 'ENOENT' || code === 'ENOTDIR') throw staleError(relPath, undo)
    throw error
  }
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) {
      throw invalidParams(t('git.revertChange.notRegularFile', { path: relPath }))
    }
    const size = Number(info.size)
    if (size > DIFF_SIDE_LIMIT) {
      throw invalidParams(t('git.revertChange.tooLarge', { path: relPath }))
    }
    const bytes = await readAllFromHandle(handle, size)
    if (bytes === null) throw staleError(relPath, undo)
    return { bytes, version: sha256Hex(bytes), info }
  } finally {
    await handle.close().catch(() => {})
  }
}

function sameFileIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function sameFileSnapshot(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  )
}

interface RawByteLines {
  bom: Buffer
  lines: Buffer[]
}

const isUtf16 = (encoding: TextEncoding): boolean =>
  encoding === 'utf-16le' || encoding === 'utf-16be'

function splitRawByteLines(bytes: Buffer, encoding: TextEncoding): RawByteLines {
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const hasBom =
      bytes.length >= 2 &&
      (encoding === 'utf-16le'
        ? bytes[0] === 0xff && bytes[1] === 0xfe
        : bytes[0] === 0xfe && bytes[1] === 0xff)
    const bom = hasBom ? bytes.subarray(0, 2) : EMPTY
    const body = bytes.subarray(bom.length)
    const lines: Buffer[] = []
    let start = 0
    for (let i = 0; i + 1 < body.length; i += 2) {
      const isLf =
        encoding === 'utf-16le'
          ? body[i] === 0x0a && body[i + 1] === 0x00
          : body[i] === 0x00 && body[i + 1] === 0x0a
      if (isLf) {
        lines.push(body.subarray(start, i + 2))
        start = i + 2
      }
    }
    if (start < body.length) lines.push(body.subarray(start))
    return { bom, lines }
  }

  // decodeText uses ignoreBOM: true for UTF-8, so keeping any UTF-8 BOM attached to line 0
  // keeps raw byte lines 1-to-1 with decoded text lines across BOM additions/removals/edits.
  const lines: Buffer[] = []
  let start = 0
  while (start < bytes.length) {
    const nl = bytes.indexOf(0x0a, start)
    if (nl === -1) {
      lines.push(bytes.subarray(start))
      break
    }
    lines.push(bytes.subarray(start, nl + 1))
    start = nl + 1
  }
  return { bom: EMPTY, lines }
}

function isPureAscii(buffers: readonly Buffer[]): boolean {
  for (let i = 0; i < buffers.length; i++) {
    const buf = buffers[i]!
    for (let j = 0; j < buf.length; j++) {
      if (buf[j]! >= 0x80) return false
    }
  }
  return true
}

function isPureAsciiStrings(lines: readonly string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    for (let j = 0; j < line.length; j++) {
      if (line.charCodeAt(j) >= 0x80) return false
    }
  }
  return true
}

function encodeDecodedLines(
  lines: readonly string[],
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be',
): Buffer[] {
  return lines.map((line) => {
    if (encoding === 'utf-8') return Buffer.from(line, 'utf8')
    const le = Buffer.from(line, 'utf16le')
    if (encoding === 'utf-16be') le.swap16()
    return le
  })
}

function buildRevertedBytes(
  oldBytes: Buffer,
  newBytes: Buffer,
  change: DiffChangeRef,
  choice: EncodingChoice,
  relPath: string,
): Buffer {
  const decoded = decodeSides(oldBytes, newBytes, choice)
  if (decoded.before === null || decoded.after === null) {
    throw invalidParams(t('git.revertChange.binary', { path: relPath }))
  }

  const oldDecodedLines = splitLinesKeepEol(decoded.before.text)
  const newDecodedLines = splitLinesKeepEol(decoded.after.text)
  if (!validateChangesAgainstLines(oldDecodedLines, newDecodedLines, [change])) {
    throw staleError(relPath)
  }

  const oldEncoding = decoded.before.encoding
  const newEncoding = decoded.after.encoding
  const oldRaw = splitRawByteLines(oldBytes, oldEncoding)
  const newRaw = splitRawByteLines(newBytes, newEncoding)
  if (
    oldRaw.lines.length !== oldDecodedLines.length ||
    newRaw.lines.length !== newDecodedLines.length
  ) {
    throw staleError(relPath)
  }

  const oldSliceRaw = oldRaw.lines.slice(change.oldStart, change.oldStart + change.oldCount)
  const keptNewRaw = [
    ...newRaw.lines.slice(0, change.newStart),
    ...newRaw.lines.slice(change.newStart + change.newCount),
  ]

  let replacementRaw: Buffer[]
  if (oldEncoding === newEncoding) {
    replacementRaw = oldSliceRaw
  } else if (!isUtf16(oldEncoding) && !isUtf16(newEncoding)) {
    if (isPureAscii(oldSliceRaw) || isPureAscii(keptNewRaw)) {
      replacementRaw = oldSliceRaw
    } else if (newEncoding === 'utf-8') {
      const sliceText = oldDecodedLines.slice(change.oldStart, change.oldStart + change.oldCount)
      replacementRaw = encodeDecodedLines(sliceText, 'utf-8')
    } else {
      throw invalidParams(t('git.revertChange.encodingMismatch', { path: relPath }))
    }
  } else {
    const oldHasUtf8Bom =
      oldEncoding === 'utf-8' &&
      oldBytes.length >= 3 &&
      oldBytes[0] === 0xef &&
      oldBytes[1] === 0xbb &&
      oldBytes[2] === 0xbf
    const sliceText = oldDecodedLines
      .slice(change.oldStart, change.oldStart + change.oldCount)
      .map((line, idx) =>
        change.oldStart === 0 &&
        idx === 0 &&
        oldHasUtf8Bom &&
        isUtf16(newEncoding) &&
        line.startsWith('\ufeff')
          ? line.slice(1)
          : line,
      )
    if (newEncoding === 'utf-8' || newEncoding === 'utf-16le' || newEncoding === 'utf-16be') {
      replacementRaw = encodeDecodedLines(sliceText, newEncoding)
    } else if (isPureAsciiStrings(sliceText)) {
      replacementRaw = encodeDecodedLines(sliceText, 'utf-8')
    } else {
      throw invalidParams(t('git.revertChange.encodingMismatch', { path: relPath }))
    }
  }

  const nextLines = revertChangeInLines(replacementRaw, newRaw.lines, {
    oldStart: 0,
    oldCount: replacementRaw.length,
    newStart: change.newStart,
    newCount: change.newCount,
  })

  const outBom =
    newRaw.bom.length > 0
      ? newRaw.bom
      : newRaw.lines.length === 0 &&
          oldRaw.bom.length > 0 &&
          change.oldStart === 0 &&
          change.oldCount === oldRaw.lines.length
        ? oldRaw.bom
        : EMPTY

  const nextBytes = Buffer.concat([outBom, ...nextLines])
  if (nextBytes.byteLength > DIFF_SIDE_LIMIT) {
    throw invalidParams(t('git.revertChange.tooLarge', { path: relPath }))
  }
  return nextBytes
}

async function atomicWriteStandalone(
  realFile: string,
  bytes: Buffer,
  mode: number,
  platform: Platform,
  check: () => Promise<void>,
): Promise<void> {
  const temp = atomicWriteTempPathFor(realFile, platform)
  const fileMode = mode & 0o7777
  const handle = await open(temp, 'wx', fileMode || 0o666)
  try {
    await handle.writeFile(bytes)
    await preserveFileMode(handle, fileMode, platform)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await unlink(temp).catch(() => {})
    throw error
  }
  await handle.close()
  try {
    await check()
    await rename(temp, realFile)
  } catch (error) {
    await unlink(temp).catch(() => {})
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
    if (platform !== 'win32' || !RENAME_REFUSED.has(code)) throw error
    await check()
    const raw = await open(realFile, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0))
    try {
      await writeHandleInPlace(raw, bytes, DIFF_SIDE_LIMIT)
    } finally {
      await raw.close().catch(() => {})
    }
  }
}

async function writeCheckedAtomic(
  root: string,
  relPath: string,
  realFile: string,
  before: CheckedRegularFile,
  nextBytes: Buffer,
  expectedVersion: string,
  undo: boolean,
  options: RevertDiffChangeOptions,
): Promise<void> {
  const platform = options.platform ?? (process.platform as Platform)
  const verifyBeforeCommit = async (): Promise<void> => {
    await options.beforeCommit?.()
    const currentLoc = await resolveStrictRegularFile(root, relPath, undo)
    if (currentLoc.realFile !== realFile) throw staleError(relPath, undo)
    const live = await readCheckedRegularFile(realFile, relPath, undo)
    if (!sameFileIdentity(live.info, before.info) || live.version !== expectedVersion) {
      throw staleError(relPath, undo)
    }
  }

  if (before.info.nlink > 1n) {
    // Hardlinked file: write in place without replacing the inode, verifying version first.
    await verifyBeforeCommit()
    const handle = await open(realFile, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0))
    try {
      const nowInfo = await handle.stat({ bigint: true })
      if (!sameFileSnapshot(nowInfo, before.info)) {
        const liveBytes = await readAllFromHandle(handle, Number(nowInfo.size))
        if (!liveBytes || sha256Hex(liveBytes) !== expectedVersion) {
          throw staleError(relPath, undo)
        }
      }
      await writeHandleInPlace(handle, nextBytes, DIFF_SIDE_LIMIT)
    } finally {
      await handle.close().catch(() => {})
    }
    return
  }

  if (options.writer) {
    await options.writer.replaceAllowed(
      realFile,
      nextBytes,
      Number(before.info.mode),
      verifyBeforeCommit,
    )
    return
  }
  await atomicWriteStandalone(
    realFile,
    nextBytes,
    Number(before.info.mode),
    platform,
    verifyBeforeCommit,
  )
}

/**
 * Reverts one contiguous change in the working-tree file at `req.path` back to its `HEAD` content
 * after verifying both sides still match `req.oldVersion` and `req.newVersion`.
 */
export async function revertDiffChange(
  exec: Exec,
  root: string,
  unborn: boolean,
  req: RevertDiffChangeRequest,
  undoStore: RevertUndoStore,
  options: RevertDiffChangeOptions = {},
): Promise<DiffRevertOutcome> {
  if (req.oldPath !== null) assertRepoRelativePath(root, req.oldPath)
  const { realRoot, realFile } = await resolveStrictRegularFile(root, req.path, false)

  const run = async (): Promise<DiffRevertOutcome> => {
    const loc = await resolveStrictRegularFile(root, req.path, false)
    if (loc.realFile !== realFile) throw staleError(req.path, false)
    if (unborn) throw staleError(req.path, false)

    const [oldSide, current] = await Promise.all([
      blobSide(exec, root, 'HEAD', req.oldPath ?? req.path, true),
      readCheckedRegularFile(realFile, req.path, false),
    ])
    if (!oldSide.present || !oldSide.bytes) throw staleError(req.path, false)
    const actualOldVersion = sha256Hex(oldSide.bytes)
    if (actualOldVersion !== req.oldVersion || current.version !== req.newVersion) {
      throw staleError(req.path, false)
    }

    const nextBytes = buildRevertedBytes(
      oldSide.bytes,
      current.bytes,
      req.change,
      options.choice ?? NO_CHOICE,
      req.path,
    )
    await writeCheckedAtomic(
      root,
      req.path,
      realFile,
      current,
      nextBytes,
      req.newVersion,
      false,
      options,
    )

    const afterVersion = sha256Hex(nextBytes)
    const undoToken = undoStore.put({
      repoRoot: realRoot,
      path: req.path,
      oldPath: req.oldPath,
      oldVersion: req.oldVersion,
      afterVersion,
      restoreBytes: current.bytes,
      restoreVersion: current.version,
    })
    return { afterVersion, undoToken }
  }

  return options.writer ? options.writer.exclusive(realRoot, [realFile], run) : run()
}

/**
 * Undoes a recent single-change revert if neither `HEAD` nor the working-tree file changed since.
 */
export async function undoRevertDiffChange(
  exec: Exec,
  root: string,
  unborn: boolean,
  req: UndoRevertDiffChangeRequest,
  undoStore: RevertUndoStore,
  options: RevertDiffChangeOptions = {},
): Promise<DiffUndoRevertOutcome> {
  if (req.oldPath !== null) assertRepoRelativePath(root, req.oldPath)
  const { realRoot, realFile } = await resolveStrictRegularFile(root, req.path, true)

  const entry = undoStore.get(req.undoToken)
  if (
    !entry ||
    entry.repoRoot !== realRoot ||
    entry.path !== req.path ||
    entry.oldPath !== req.oldPath ||
    entry.oldVersion !== req.oldVersion ||
    entry.afterVersion !== req.currentVersion
  ) {
    throw staleError(req.path, true)
  }

  const run = async (): Promise<DiffUndoRevertOutcome> => {
    const loc = await resolveStrictRegularFile(root, req.path, true)
    if (loc.realFile !== realFile) throw staleError(req.path, true)
    if (unborn) throw staleError(req.path, true)

    const [oldSide, current] = await Promise.all([
      blobSide(exec, root, 'HEAD', req.oldPath ?? req.path, true),
      readCheckedRegularFile(realFile, req.path, true),
    ])
    if (!oldSide.present || !oldSide.bytes) throw staleError(req.path, true)
    if (sha256Hex(oldSide.bytes) !== entry.oldVersion || current.version !== entry.afterVersion) {
      throw staleError(req.path, true)
    }

    await writeCheckedAtomic(
      root,
      req.path,
      realFile,
      current,
      entry.restoreBytes,
      entry.afterVersion,
      true,
      options,
    )
    undoStore.delete(req.undoToken)
    return { restoredVersion: entry.restoreVersion }
  }

  return options.writer ? options.writer.exclusive(realRoot, [realFile], run) : run()
}
