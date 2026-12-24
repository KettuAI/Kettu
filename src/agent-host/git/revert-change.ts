// Reverts a single contiguous change block in a working-tree file back to HEAD (and supports
// short-lived, version-checked undo). Operates directly on raw byte slices so encoding, BOM,
// line endings (LF/CRLF), missing final line endings, and file mode bits stay intact.

import { randomBytes } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import {
  revertChangeInLines,
  splitLinesKeepEol,
  validateChangesAgainstLines,
  type DiffChangeRef,
  type DiffRevertOutcome,
  type DiffUndoRevertOutcome,
} from '@shared/diff-change'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams } from '../errors'
import {
  atomicWriteTempPathFor,
  preserveFileMode,
  writeHandleInPlace,
  type FilesService,
} from '../files'
import { t } from '../i18n'
import { decodeSides, NO_CHOICE, type EncodingChoice } from '../text-encoding/decode'
import {
  assertRepoRelativePath,
  EMPTY_BYTES,
  readAllFromHandle,
  readCheckedRegularFile,
  resolveStrictRegularFile,
  spliceSliceToTargetEncoding,
  splitRawByteLines,
  type ChangeByteErrors,
  type CheckedRegularFile,
} from './change-bytes'
import { blobSide, DIFF_SIDE_LIMIT, sha256Hex } from './details'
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
const RENAME_REFUSED = new Set(['EPERM', 'EACCES', 'EBUSY'])

function staleError(path: string, undo = false): HostError {
  return new HostError(
    'conflict',
    t(undo ? 'git.revertChange.undoStale' : 'git.revertChange.stale', { path }),
    { reason: 'stale' },
  )
}

function revertByteErrors(undo = false): ChangeByteErrors {
  return {
    stale: (path) => staleError(path, undo),
    invalidPath: (path) => invalidParams(t('git.revertChange.invalidPath', { path })),
    symlink: (path) => invalidParams(t('git.revertChange.symlink', { path })),
    notRegularFile: (path) => invalidParams(t('git.revertChange.notRegularFile', { path })),
    tooLarge: (path) => invalidParams(t('git.revertChange.tooLarge', { path })),
    binary: (path) => invalidParams(t('git.revertChange.binary', { path })),
    encodingMismatch: (path) => invalidParams(t('git.revertChange.encodingMismatch', { path })),
  }
}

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

function buildRevertedBytes(
  oldBytes: Buffer,
  newBytes: Buffer,
  change: DiffChangeRef,
  choice: EncodingChoice,
  relPath: string,
): Buffer {
  const errors = revertByteErrors(false)
  const decoded = decodeSides(oldBytes, newBytes, choice)
  if (decoded.before === null || decoded.after === null) {
    throw errors.binary(relPath)
  }

  const oldDecodedLines = splitLinesKeepEol(decoded.before.text)
  const newDecodedLines = splitLinesKeepEol(decoded.after.text)
  if (!validateChangesAgainstLines(oldDecodedLines, newDecodedLines, [change])) {
    throw errors.stale(relPath)
  }

  const oldEncoding = decoded.before.encoding
  const newEncoding = decoded.after.encoding
  const oldRaw = splitRawByteLines(oldBytes, oldEncoding)
  const newRaw = splitRawByteLines(newBytes, newEncoding)
  if (
    oldRaw.lines.length !== oldDecodedLines.length ||
    newRaw.lines.length !== newDecodedLines.length
  ) {
    throw errors.stale(relPath)
  }

  const oldSliceRaw = oldRaw.lines.slice(change.oldStart, change.oldStart + change.oldCount)
  const keptNewRaw = [
    ...newRaw.lines.slice(0, change.newStart),
    ...newRaw.lines.slice(change.newStart + change.newCount),
  ]
  const sliceText = oldDecodedLines.slice(change.oldStart, change.oldStart + change.oldCount)
  const replacementRaw = spliceSliceToTargetEncoding({
    sourceBytes: oldBytes,
    sourceEncoding: oldEncoding,
    targetEncoding: newEncoding,
    sliceStart: change.oldStart,
    sliceRaw: oldSliceRaw,
    sliceText,
    keptTargetRaw: keptNewRaw,
    relPath,
    errors,
  })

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
        : EMPTY_BYTES

  const nextBytes = Buffer.concat([outBom, ...nextLines])
  if (nextBytes.byteLength > DIFF_SIDE_LIMIT) {
    throw errors.tooLarge(relPath)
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
  const errors = revertByteErrors(undo)
  const verifyBeforeCommit = async (): Promise<void> => {
    await options.beforeCommit?.()
    const currentLoc = await resolveStrictRegularFile(root, relPath, errors)
    if (currentLoc.realFile !== realFile) throw staleError(relPath, undo)
    const live = await readCheckedRegularFile(realFile, relPath, errors)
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
  const errors = revertByteErrors(false)
  if (req.oldPath !== null) assertRepoRelativePath(root, req.oldPath, errors)
  const { realRoot, realFile } = await resolveStrictRegularFile(root, req.path, errors)

  const run = async (): Promise<DiffRevertOutcome> => {
    const loc = await resolveStrictRegularFile(root, req.path, errors)
    if (loc.realFile !== realFile) throw staleError(req.path, false)
    if (unborn) throw staleError(req.path, false)

    const [oldSide, current] = await Promise.all([
      blobSide(exec, root, 'HEAD', req.oldPath ?? req.path, true),
      readCheckedRegularFile(realFile, req.path, errors),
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
  const errors = revertByteErrors(true)
  if (req.oldPath !== null) assertRepoRelativePath(root, req.oldPath, errors)
  const { realRoot, realFile } = await resolveStrictRegularFile(root, req.path, errors)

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
    const loc = await resolveStrictRegularFile(root, req.path, errors)
    if (loc.realFile !== realFile) throw staleError(req.path, true)
    if (unborn) throw staleError(req.path, true)

    const [oldSide, current] = await Promise.all([
      blobSide(exec, root, 'HEAD', req.oldPath ?? req.path, true),
      readCheckedRegularFile(realFile, req.path, errors),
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
