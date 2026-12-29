// Partial-file commit, amend, and partial-diff context generation.
// Commits are assembled in a temporary GIT_INDEX_FILE so the user's real index and working tree
// stay untouched during preparation and on any failure (stale file, hook refusal, etc.).

import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyChangesInLines,
  splitLinesKeepEol,
  validateChangesAgainstLines,
  type DiffChangeRef,
  type PartialFileCommit,
} from '@shared/diff-change'
import { diffLinesMyers, formatGitDiffPath, type DiffLineOp } from '@shared/diff-hunks'
import type { ChangedFile } from '@shared/git'
import type { TextEncoding } from '@shared/text-encoding'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { decodeSides, NO_CHOICE, type EncodingChoice } from '../text-encoding/decode'
import {
  assertRepoRelativePath,
  EMPTY_BYTES,
  readCheckedRegularFile,
  resolveStrictRegularFile,
  spliceSliceToTargetEncoding,
  splitRawByteLines,
  type ChangeByteErrors,
  type RawByteLines,
} from './change-bytes'
import { blobSide, DIFF_SIDE_LIMIT, sha256Hex } from './details'
import { failureText, type Exec } from './exec'
import {
  assertRenameOldPathsSafe,
  COMMIT_TIMEOUT_MS,
  findRecasedPaths,
  isPicking,
  logOf,
} from './operations'

export interface PreparedPartialFile {
  file: ChangedFile
  path: string
  oldPath: string | null
  oldVersion: string | null
  newVersion: string | null
  mode: '100644' | '100755'
  partialBytes: Buffer
  oldDecodedLines: string[]
  newDecodedLines: string[]
  changes: readonly DiffChangeRef[]
  headMode: string | null
  headOid: string | null
  oldBytes: Buffer
  newBytes: Buffer
  oldEncoding: TextEncoding
  newEncoding: TextEncoding
  oldRaw: RawByteLines
  newRaw: RawByteLines
  choice: EncodingChoice
}

export interface CommitWithPartialOptions {
  amend?: boolean
  choiceOf?: (relPath: string) => Promise<EncodingChoice>
}

const PARTIAL_ERRORS: ChangeByteErrors = {
  stale: (path) =>
    new HostError('conflict', t('git.partialCommit.stale', { path }), { reason: 'stale' }),
  invalidPath: (path) => invalidParams(t('git.partialCommit.invalidPath', { path })),
  symlink: (path) => invalidParams(t('git.partialCommit.symlink', { path })),
  notRegularFile: (path) => invalidParams(t('git.partialCommit.notRegularFile', { path })),
  tooLarge: (path) => invalidParams(t('git.partialCommit.tooLarge', { path })),
  binary: (path) => invalidParams(t('git.partialCommit.binary', { path })),
  encodingMismatch: (path) => invalidParams(t('git.partialCommit.encodingMismatch', { path })),
}

const literal = (command: string, ...args: string[]): string[] => [
  '--literal-pathspecs',
  command,
  ...args,
]

async function runGit(
  exec: Exec,
  cwd: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; stdin?: Buffer },
): Promise<string> {
  const result = await exec('git', args, {
    cwd,
    timeoutMs: COMMIT_TIMEOUT_MS,
    ...(options?.env ? { env: options.env } : {}),
    ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
  })
  const log = logOf(result)
  if (result.failure === 'timeout') {
    const command = args.find((arg) => !arg.startsWith('-'))
    throw new Error(`git ${command} timed out after ${COMMIT_TIMEOUT_MS / 1000} s\n${log}`.trim())
  }
  if (result.failure !== null || result.code !== 0) throw new Error(log || failureText(result))
  return log
}

async function readHeadEntry(
  exec: Exec,
  root: string,
  relPath: string,
): Promise<{ mode: string; oid: string } | null> {
  const res = await exec('git', literal('ls-tree', '-z', 'HEAD', '--', relPath), {
    cwd: root,
    timeoutMs: COMMIT_TIMEOUT_MS,
  })
  if (res.failure !== null || res.code !== 0) return null
  const record = res.stdout.split('\0').find(Boolean)
  if (!record) return null
  const match = /^(\d{6}) (\w+) ([0-9a-f]+)\t([^]*)$/.exec(record)
  if (!match || match[4] !== relPath) return null
  return { mode: match[1]!, oid: match[3]! }
}

async function readIndexStageModes(
  exec: Exec,
  root: string,
  paths: readonly string[],
): Promise<Map<string, { mode: string; oid: string }>> {
  const out = new Map<string, { mode: string; oid: string }>()
  if (paths.length === 0) return out
  const res = await exec('git', literal('ls-files', '--stage', '-z', '--', ...paths), {
    cwd: root,
    timeoutMs: COMMIT_TIMEOUT_MS,
  })
  if (res.failure !== null || res.code !== 0) return out
  for (const entry of res.stdout.split('\0')) {
    const match = /^(\d{6}) ([0-9a-f]+) (\d)\t([^]*)$/.exec(entry)
    if (match && match[3] === '0') {
      out.set(match[4]!, { mode: match[1]!, oid: match[2]! })
    }
  }
  return out
}

function buildPartialBytes(
  oldBytes: Buffer,
  newBytes: Buffer,
  hasOld: boolean,
  hasNew: boolean,
  changes: readonly DiffChangeRef[],
  choice: EncodingChoice,
  relPath: string,
): {
  partialBytes: Buffer
  oldDecodedLines: string[]
  newDecodedLines: string[]
  oldEncoding: TextEncoding
  newEncoding: TextEncoding
  oldRaw: RawByteLines
  newRaw: RawByteLines
} {
  const decoded = decodeSides(oldBytes, newBytes, choice)
  if (decoded.before === null || decoded.after === null) {
    throw PARTIAL_ERRORS.binary(relPath)
  }

  const oldDecodedLines = splitLinesKeepEol(decoded.before.text)
  const newDecodedLines = splitLinesKeepEol(decoded.after.text)
  if (!validateChangesAgainstLines(oldDecodedLines, newDecodedLines, changes)) {
    throw PARTIAL_ERRORS.stale(relPath)
  }

  const oldEncoding = decoded.before.encoding
  const newEncoding = decoded.after.encoding
  const oldRaw = splitRawByteLines(oldBytes, oldEncoding)
  const newRaw = splitRawByteLines(newBytes, newEncoding)
  if (
    oldRaw.lines.length !== oldDecodedLines.length ||
    newRaw.lines.length !== newDecodedLines.length
  ) {
    throw PARTIAL_ERRORS.stale(relPath)
  }

  // New file (`!hasOld`): every selected line comes straight from the working-tree side.
  if (!hasOld) {
    const selectedRaw: Buffer[] = []
    for (let i = 0; i < changes.length; i++) {
      const ch = changes[i]!
      for (let j = ch.newStart; j < ch.newStart + ch.newCount; j++) {
        selectedRaw.push(newRaw.lines[j]!)
      }
    }
    const partialBytes =
      selectedRaw.length === 0 ? EMPTY_BYTES : Buffer.concat([newRaw.bom, ...selectedRaw])
    if (partialBytes.byteLength > DIFF_SIDE_LIMIT) {
      throw PARTIAL_ERRORS.tooLarge(relPath)
    }
    return {
      partialBytes,
      oldDecodedLines,
      newDecodedLines,
      oldEncoding,
      newEncoding,
      oldRaw,
      newRaw,
    }
  }

  // Deleted file (`!hasNew`): every remaining line comes straight from HEAD.
  if (!hasNew) {
    const keptRaw = applyChangesInLines(oldRaw.lines, [], changes)
    const partialBytes =
      keptRaw.length === 0 ? EMPTY_BYTES : Buffer.concat([oldRaw.bom, ...keptRaw])
    if (partialBytes.byteLength > DIFF_SIDE_LIMIT) {
      throw PARTIAL_ERRORS.tooLarge(relPath)
    }
    return {
      partialBytes,
      oldDecodedLines,
      newDecodedLines,
      oldEncoding,
      newEncoding,
      oldRaw,
      newRaw,
    }
  }

  // Two-sided file: keep unchanged lines from `oldRaw` and splice selected slices from `newRaw`,
  // converting across encodings identically to single-change revert when both sides differ.
  const keptOldRaw: Buffer[] = []
  let oldCursor = 0
  for (let i = 0; i < changes.length; i++) {
    const ch = changes[i]!
    for (let j = oldCursor; j < ch.oldStart; j++) keptOldRaw.push(oldRaw.lines[j]!)
    oldCursor = ch.oldStart + ch.oldCount
  }
  for (let j = oldCursor; j < oldRaw.lines.length; j++) keptOldRaw.push(oldRaw.lines[j]!)

  const outLines: Buffer[] = []
  oldCursor = 0
  for (let i = 0; i < changes.length; i++) {
    const ch = changes[i]!
    for (let j = oldCursor; j < ch.oldStart; j++) outLines.push(oldRaw.lines[j]!)
    const rawSlice = newRaw.lines.slice(ch.newStart, ch.newStart + ch.newCount)
    const textSlice = newDecodedLines.slice(ch.newStart, ch.newStart + ch.newCount)
    const converted = spliceSliceToTargetEncoding({
      sourceBytes: newBytes,
      sourceEncoding: newEncoding,
      targetEncoding: oldEncoding,
      sliceStart: ch.newStart,
      sliceRaw: rawSlice,
      sliceText: textSlice,
      keptTargetRaw: keptOldRaw,
      relPath,
      errors: PARTIAL_ERRORS,
    })
    for (let j = 0; j < converted.length; j++) outLines.push(converted[j]!)
    oldCursor = ch.oldStart + ch.oldCount
  }
  for (let j = oldCursor; j < oldRaw.lines.length; j++) outLines.push(oldRaw.lines[j]!)

  const outBom =
    oldRaw.bom.length > 0
      ? oldRaw.bom
      : oldRaw.lines.length === 0 && newRaw.bom.length > 0
        ? newRaw.bom
        : EMPTY_BYTES

  const partialBytes = Buffer.concat([outBom, ...outLines])
  if (partialBytes.byteLength > DIFF_SIDE_LIMIT) {
    throw PARTIAL_ERRORS.tooLarge(relPath)
  }
  return {
    partialBytes,
    oldDecodedLines,
    newDecodedLines,
    oldEncoding,
    newEncoding,
    oldRaw,
    newRaw,
  }
}

/**
 * Verifies one `PartialFileCommit` against live `HEAD` and working-tree bytes (and strict path /
 * symlink / mode / encoding rules) and produces the exact blob bytes to commit.
 */
export async function preparePartialFile(
  exec: Exec,
  root: string,
  unborn: boolean,
  file: ChangedFile,
  partial: PartialFileCommit,
  choice: EncodingChoice = NO_CHOICE,
): Promise<PreparedPartialFile> {
  if (partial.changes.length === 0) {
    throw invalidParams(t('git.partialCommit.noChanges', { path: partial.path }))
  }
  assertRepoRelativePath(root, partial.path, PARTIAL_ERRORS)
  if (partial.oldPath !== null) {
    assertRepoRelativePath(root, partial.oldPath, PARTIAL_ERRORS)
  }
  const expectedOldPath = file.status === 'renamed' ? file.oldPath : null
  if (expectedOldPath !== partial.oldPath) {
    throw PARTIAL_ERRORS.stale(partial.path)
  }

  const oldName = partial.oldPath ?? partial.path
  let headMode: string | null = null
  let headOid: string | null = null
  let oldBytes: Buffer = EMPTY_BYTES
  let actualOldVersion: string | null = null

  if (!unborn) {
    const headEntry = await readHeadEntry(exec, root, oldName)
    headMode = headEntry?.mode ?? null
    headOid = headEntry?.oid ?? null
    if (headMode !== null && headMode !== '100644' && headMode !== '100755') {
      throw PARTIAL_ERRORS.notRegularFile(partial.path)
    }
    const oldSide = await blobSide(exec, root, 'HEAD', oldName, true)
    if (oldSide.tooLarge) throw PARTIAL_ERRORS.tooLarge(partial.path)
    if (oldSide.binary) throw PARTIAL_ERRORS.binary(partial.path)
    if (oldSide.present && oldSide.bytes) {
      oldBytes = oldSide.bytes
      actualOldVersion = sha256Hex(oldSide.bytes)
    }
  }
  if (actualOldVersion !== partial.oldVersion) {
    throw PARTIAL_ERRORS.stale(partial.path)
  }

  let newBytes: Buffer = EMPTY_BYTES
  let diskMode: number | null = null
  if (partial.newVersion === null) {
    // Expected deleted file: verify nothing occupies the working-tree path now.
    let exists = false
    try {
      await lstat(join(root, ...partial.path.split('/')))
      exists = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (exists) throw PARTIAL_ERRORS.stale(partial.path)
  } else {
    const { realFile } = await resolveStrictRegularFile(root, partial.path, PARTIAL_ERRORS)
    const current = await readCheckedRegularFile(realFile, partial.path, PARTIAL_ERRORS)
    if (current.version !== partial.newVersion) {
      throw PARTIAL_ERRORS.stale(partial.path)
    }
    newBytes = current.bytes
    diskMode = Number(current.info.mode)
  }

  let mode: '100644' | '100755'
  if (headMode === '100644' || headMode === '100755') {
    mode = headMode
  } else {
    const staged = (await readIndexStageModes(exec, root, [partial.path])).get(partial.path)
    if (staged && (staged.mode === '100644' || staged.mode === '100755')) {
      mode = staged.mode
    } else if (process.platform !== 'win32' && diskMode !== null && (diskMode & 0o111) !== 0) {
      mode = '100755'
    } else {
      mode = '100644'
    }
  }

  const built = buildPartialBytes(
    oldBytes,
    newBytes,
    partial.oldVersion !== null,
    partial.newVersion !== null,
    partial.changes,
    choice,
    partial.path,
  )

  return {
    file,
    path: partial.path,
    oldPath: partial.oldPath,
    oldVersion: partial.oldVersion,
    newVersion: partial.newVersion,
    mode,
    partialBytes: built.partialBytes,
    oldDecodedLines: built.oldDecodedLines,
    newDecodedLines: built.newDecodedLines,
    changes: partial.changes,
    headMode,
    headOid,
    oldBytes,
    newBytes,
    oldEncoding: built.oldEncoding,
    newEncoding: built.newEncoding,
    oldRaw: built.oldRaw,
    newRaw: built.newRaw,
    choice,
  }
}

/**
 * Verifies every entry in `partialFiles` against `files` and live repository state, returning
 * prepared blobs keyed by repository-relative path. Throws before any write runs if any entry
 * is missing, stale, binary, a symlink, or fails hash verification.
 */
export async function prepareAllPartialFiles(
  exec: Exec,
  root: string,
  unborn: boolean,
  files: readonly ChangedFile[],
  partialFiles: readonly PartialFileCommit[],
  choiceOf?: (relPath: string) => Promise<EncodingChoice>,
): Promise<Map<string, PreparedPartialFile>> {
  const byPath = new Map<string, ChangedFile>()
  for (const file of files) {
    if (byPath.has(file.path)) {
      throw new Error(t('git.ambiguousChange', { path: file.path }))
    }
    byPath.set(file.path, file)
  }
  const prepared = new Map<string, PreparedPartialFile>()
  for (const partial of partialFiles) {
    if (prepared.has(partial.path)) {
      throw invalidParams(t('git.partialCommit.duplicatePath', { path: partial.path }))
    }
    const file = byPath.get(partial.path)
    if (!file) {
      throw new Error(t('git.notAChange', { path: partial.path }))
    }
    const choice = (await choiceOf?.(partial.path)) ?? NO_CHOICE
    prepared.set(partial.path, await preparePartialFile(exec, root, unborn, file, partial, choice))
  }
  return prepared
}

async function isUnbornHead(exec: Exec, root: string): Promise<boolean> {
  const res = await exec('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    cwd: root,
    timeoutMs: COMMIT_TIMEOUT_MS,
  })
  return res.failure === null && res.code !== 0
}

interface StagedLineEdit {
  oldStart: number
  oldEnd: number
  indexStart: number
  indexEnd: number
}

function extractStagedEdits(ops: readonly DiffLineOp[]): StagedLineEdit[] {
  const edits: StagedLineEdit[] = []
  let oldIdx = 0
  let indexIdx = 0
  let i = 0
  while (i < ops.length) {
    if (ops[i]!.type === 'equal') {
      oldIdx++
      indexIdx++
      i++
      continue
    }
    const oldStart = oldIdx
    const indexStart = indexIdx
    while (i < ops.length && ops[i]!.type !== 'equal') {
      if (ops[i]!.type === 'delete') oldIdx++
      else indexIdx++
      i++
    }
    const delCount = oldIdx - oldStart
    const insCount = indexIdx - indexStart
    // Split equal-length multi-line replacements into 1-to-1 line edits so committing one line
    // preserves an adjacent staged replacement on another line.
    if (delCount === insCount && delCount > 1) {
      for (let k = 0; k < delCount; k++) {
        edits.push({
          oldStart: oldStart + k,
          oldEnd: oldStart + k + 1,
          indexStart: indexStart + k,
          indexEnd: indexStart + k + 1,
        })
      }
    } else {
      edits.push({ oldStart, oldEnd: oldIdx, indexStart, indexEnd: indexIdx })
    }
  }
  return edits
}

function editsOverlap(
  a: { oldStart: number; oldEnd: number },
  b: { oldStart: number; oldEnd: number },
): boolean {
  const aInsert = a.oldStart === a.oldEnd
  const bInsert = b.oldStart === b.oldEnd
  if (aInsert && bInsert) return a.oldStart === b.oldStart
  if (aInsert) return a.oldStart > b.oldStart && a.oldStart < b.oldEnd
  if (bInsert) return b.oldStart > a.oldStart && b.oldStart < a.oldEnd
  return a.oldStart < b.oldEnd && b.oldStart < a.oldEnd
}

function containsContiguousLines(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0) return true
  if (needle.length > haystack.length) return false
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer
    }
    return true
  }
  return false
}

// Reconciles the user's pre-commit staged bytes (`indexBytes`) with the subset of changes just
// committed in `prepared`, returning the new staged bytes to store in the real index (or `null`
// to leave the existing real index entry untouched when the staged blob cannot be merged safely).
function mergeStagedWithPartialCommit(
  prepared: PreparedPartialFile,
  indexBytes: Buffer,
): Buffer | null {
  if (indexBytes.byteLength > DIFF_SIDE_LIMIT) return null
  const hasOld = prepared.oldVersion !== null
  const hasNew = prepared.newVersion !== null

  if (!hasOld) {
    if (!hasNew) return null
    const decoded = decodeSides(prepared.newBytes, indexBytes, prepared.choice)
    if (decoded.before === null || decoded.after === null) return null
    const newDecoded = splitLinesKeepEol(decoded.before.text)
    const indexDecoded = splitLinesKeepEol(decoded.after.text)
    const indexEncoding = decoded.after.encoding
    const indexRaw = splitRawByteLines(indexBytes, indexEncoding)
    if (
      newDecoded.length !== prepared.newDecodedLines.length ||
      indexRaw.lines.length !== indexDecoded.length
    ) {
      return null
    }
    const ops = diffLinesMyers(newDecoded, indexDecoded)
    if (ops === null) return null

    const selectedMask = new Uint8Array(newDecoded.length)
    for (const ch of prepared.changes) {
      for (let j = ch.newStart; j < ch.newStart + ch.newCount; j++) {
        selectedMask[j] = 1
      }
    }

    const outLines: Buffer[] = []
    let wIdx = 0
    let iIdx = 0
    let opIdx = 0
    const convertNewSlice = (indices: readonly number[]): Buffer[] => {
      if (indices.length === 0) return []
      const sliceRaw = indices.map((idx) => prepared.newRaw.lines[idx]!)
      const sliceText = indices.map((idx) => prepared.newDecodedLines[idx]!)
      return spliceSliceToTargetEncoding({
        sourceBytes: prepared.newBytes,
        sourceEncoding: prepared.newEncoding,
        targetEncoding: indexEncoding,
        sliceStart: indices[0]!,
        sliceRaw,
        sliceText,
        keptTargetRaw: indexRaw.lines,
        relPath: prepared.path,
        errors: PARTIAL_ERRORS,
      })
    }

    try {
      while (opIdx < ops.length) {
        if (ops[opIdx]!.type === 'equal') {
          outLines.push(indexRaw.lines[iIdx]!)
          wIdx++
          iIdx++
          opIdx++
          continue
        }
        const wStart = wIdx
        const iStart = iIdx
        while (opIdx < ops.length && ops[opIdx]!.type !== 'equal') {
          if (ops[opIdx]!.type === 'delete') wIdx++
          else iIdx++
          opIdx++
        }
        const selectedIndices: number[] = []
        for (let j = wStart; j < wIdx; j++) {
          if (selectedMask[j] === 1) selectedIndices.push(j)
        }
        if (selectedIndices.length === 0) {
          for (let j = iStart; j < iIdx; j++) outLines.push(indexRaw.lines[j]!)
        } else if (selectedIndices.length === wIdx - wStart) {
          for (const line of convertNewSlice(selectedIndices)) outLines.push(line)
        } else {
          for (let j = iStart; j < iIdx; j++) outLines.push(indexRaw.lines[j]!)
          for (const line of convertNewSlice(selectedIndices)) outLines.push(line)
        }
      }
    } catch {
      return null
    }

    const outBom =
      indexRaw.bom.length > 0
        ? indexRaw.bom
        : prepared.newEncoding === indexEncoding
          ? prepared.newRaw.bom
          : EMPTY_BYTES
    const merged = Buffer.concat([outBom, ...outLines])
    return merged.byteLength > DIFF_SIDE_LIMIT ? null : merged
  }

  const decoded = decodeSides(prepared.oldBytes, indexBytes, prepared.choice)
  if (decoded.before === null || decoded.after === null) return null
  const oldDecoded = splitLinesKeepEol(decoded.before.text)
  const indexDecoded = splitLinesKeepEol(decoded.after.text)
  const indexEncoding = decoded.after.encoding
  const indexRaw = splitRawByteLines(indexBytes, indexEncoding)
  if (
    oldDecoded.length !== prepared.oldDecodedLines.length ||
    indexRaw.lines.length !== indexDecoded.length
  ) {
    return null
  }
  const ops = diffLinesMyers(oldDecoded, indexDecoded)
  if (ops === null) return null

  const stagedEdits = extractStagedEdits(ops)
  const committedEdits = prepared.changes.map((ch) => ({
    oldStart: ch.oldStart,
    oldEnd: ch.oldStart + ch.oldCount,
    newStart: ch.newStart,
    newEnd: ch.newStart + ch.newCount,
  }))

  const suppressedCommitted = new Set<number>()
  const keptStaged: StagedLineEdit[] = []
  for (const s of stagedEdits) {
    const overlappingIndices: number[] = []
    for (let ci = 0; ci < committedEdits.length; ci++) {
      if (editsOverlap(s, committedEdits[ci]!)) overlappingIndices.push(ci)
    }
    if (overlappingIndices.length === 0) {
      keptStaged.push(s)
      continue
    }
    // If user staged an insertion block and committed a contiguous subset of those inserted lines
    // at the same point, keep the full staged insertion so the unselected lines remain staged.
    if (overlappingIndices.length === 1) {
      const ci = overlappingIndices[0]!
      const c = committedEdits[ci]!
      if (
        s.oldStart === s.oldEnd &&
        c.oldStart === c.oldEnd &&
        s.oldStart === c.oldStart &&
        hasNew &&
        containsContiguousLines(
          indexDecoded.slice(s.indexStart, s.indexEnd),
          prepared.newDecodedLines.slice(c.newStart, c.newEnd),
        )
      ) {
        keptStaged.push(s)
        suppressedCommitted.add(ci)
      }
    }
  }

  type MergedEdit =
    | { kind: 'staged'; oldStart: number; oldEnd: number; indexStart: number; indexEnd: number }
    | { kind: 'committed'; oldStart: number; oldEnd: number; newStart: number; newEnd: number }

  const mergedEdits: MergedEdit[] = [
    ...keptStaged.map((s) => ({ kind: 'staged' as const, ...s })),
    ...committedEdits.flatMap((c, ci) =>
      suppressedCommitted.has(ci) ? [] : [{ kind: 'committed' as const, ...c }],
    ),
  ].sort((a, b) => a.oldStart - b.oldStart || a.oldEnd - b.oldEnd)

  const keptTargetRaw = indexRaw.lines
  const convertOldSlice = (start: number, end: number): Buffer[] => {
    if (start >= end) return []
    const sliceRaw = prepared.oldRaw.lines.slice(start, end)
    if (prepared.oldEncoding === indexEncoding) return sliceRaw
    return spliceSliceToTargetEncoding({
      sourceBytes: prepared.oldBytes,
      sourceEncoding: prepared.oldEncoding,
      targetEncoding: indexEncoding,
      sliceStart: start,
      sliceRaw,
      sliceText: prepared.oldDecodedLines.slice(start, end),
      keptTargetRaw,
      relPath: prepared.path,
      errors: PARTIAL_ERRORS,
    })
  }
  const convertCommittedSlice = (start: number, end: number): Buffer[] => {
    if (!hasNew || start >= end) return []
    const sliceRaw = prepared.newRaw.lines.slice(start, end)
    if (prepared.newEncoding === indexEncoding) return sliceRaw
    return spliceSliceToTargetEncoding({
      sourceBytes: prepared.newBytes,
      sourceEncoding: prepared.newEncoding,
      targetEncoding: indexEncoding,
      sliceStart: start,
      sliceRaw,
      sliceText: prepared.newDecodedLines.slice(start, end),
      keptTargetRaw,
      relPath: prepared.path,
      errors: PARTIAL_ERRORS,
    })
  }

  const outLines: Buffer[] = []
  let oldCursor = 0
  try {
    for (const edit of mergedEdits) {
      if (edit.oldStart < oldCursor) return null
      for (const line of convertOldSlice(oldCursor, edit.oldStart)) outLines.push(line)
      if (edit.kind === 'staged') {
        for (let j = edit.indexStart; j < edit.indexEnd; j++) outLines.push(indexRaw.lines[j]!)
      } else {
        for (const line of convertCommittedSlice(edit.newStart, edit.newEnd)) outLines.push(line)
      }
      oldCursor = edit.oldEnd
    }
    for (const line of convertOldSlice(oldCursor, prepared.oldRaw.lines.length)) {
      outLines.push(line)
    }
  } catch {
    return null
  }

  const outBom =
    indexRaw.bom.length > 0
      ? indexRaw.bom
      : prepared.oldEncoding === indexEncoding
        ? prepared.oldRaw.bom
        : EMPTY_BYTES
  const merged = Buffer.concat([outBom, ...outLines])
  return merged.byteLength > DIFF_SIDE_LIMIT ? null : merged
}

async function syncPartialRealIndex(
  exec: Exec,
  root: string,
  prepared: PreparedPartialFile,
  committedOid: string | null,
  preCommitIndexEntry: { mode: string; oid: string } | undefined,
): Promise<void> {
  // File was completely deleted in the new HEAD: remove it from the real index too.
  if (committedOid === null) {
    await runGit(exec, root, literal('update-index', '--force-remove', '--', prepared.path))
    return
  }

  if (!preCommitIndexEntry) {
    // If the file existed at this same path in HEAD before commit and was absent from the index,
    // the user had explicitly staged its deletion; leave it absent so that staged deletion stays.
    if (prepared.oldPath === null && prepared.oldVersion !== null) return
    await runGit(exec, root, literal('reset', '--quiet', 'HEAD', '--', prepared.path))
    return
  }

  // Already holds the exact committed content (keep any staged mode difference intact).
  if (preCommitIndexEntry.oid === committedOid) return

  // No staged content change before commit: sync content to HEAD while keeping any staged chmod.
  const hasOld = prepared.oldVersion !== null
  if (hasOld && prepared.headOid !== null && preCommitIndexEntry.oid === prepared.headOid) {
    const targetMode =
      prepared.headMode !== null && preCommitIndexEntry.mode !== prepared.headMode
        ? preCommitIndexEntry.mode
        : prepared.mode
    if (targetMode === prepared.mode) {
      await runGit(exec, root, literal('reset', '--quiet', 'HEAD', '--', prepared.path))
    } else {
      await runGit(exec, root, [
        'update-index',
        '--add',
        '--replace',
        '--cacheinfo',
        targetMode,
        committedOid,
        prepared.path,
      ])
    }
    return
  }

  const indexSide = await blobSide(exec, root, ':0', prepared.path, true)
  if (!indexSide.present || indexSide.binary || indexSide.tooLarge || !indexSide.bytes) return

  const mergedBytes = mergeStagedWithPartialCommit(prepared, indexSide.bytes)
  if (mergedBytes === null || mergedBytes.equals(indexSide.bytes)) return

  const nextOid = mergedBytes.equals(prepared.partialBytes)
    ? committedOid
    : (
        await runGit(exec, root, ['hash-object', '-w', `--path=${prepared.path}`, '--stdin'], {
          stdin: mergedBytes,
        })
      ).trim()
  if (nextOid === preCommitIndexEntry.oid) return

  if (nextOid === committedOid && preCommitIndexEntry.mode === prepared.mode) {
    await runGit(exec, root, literal('reset', '--quiet', 'HEAD', '--', prepared.path))
    return
  }
  await runGit(exec, root, [
    'update-index',
    '--add',
    '--replace',
    '--cacheinfo',
    preCommitIndexEntry.mode,
    nextOid,
    prepared.path,
  ])
}

/**
 * Commits a mix of whole files (`files`) and partial files (`partialFiles`) inside an isolated
 * temporary index (`GIT_INDEX_FILE`). Leaves the user's real index and working tree completely
 * untouched on failure, runs commit hooks normally, and after a successful commit syncs whole
 * paths to `HEAD` while preserving unselected staged changes in partially committed files.
 */
export async function commitWithPartialFiles(
  exec: Exec,
  root: string,
  message: string,
  files: readonly ChangedFile[],
  partialFiles: readonly PartialFileCommit[],
  options?: CommitWithPartialOptions,
): Promise<string> {
  const amend = options?.amend === true
  if (await isPicking(exec, root)) {
    throw new Error(t('git.operationInProgress'))
  }
  const coveredDirectoryOldPaths = await assertRenameOldPathsSafe(root, files, 'commit')
  const unborn = await isUnbornHead(exec, root)
  const preparedMap = await prepareAllPartialFiles(
    exec,
    root,
    unborn,
    files,
    partialFiles,
    options?.choiceOf,
  )

  const selectedNonDeleted = new Set(
    files.filter((file) => file.status !== 'deleted').map((file) => file.path),
  )
  const wholeFiles = files.filter((file) => !preparedMap.has(file.path))
  const wholePaths = [
    ...new Set(
      wholeFiles.flatMap((file) =>
        file.status === 'renamed' &&
        file.oldPath !== null &&
        !coveredDirectoryOldPaths.has(file.oldPath)
          ? [file.path, file.oldPath]
          : [file.path],
      ),
    ),
  ]
  const recased = await findRecasedPaths(root, wholeFiles, wholePaths)
  const recasedFromSet = new Set(recased.from)
  const recasedToSet = new Set(recased.to)
  const recasedStageModes = await readIndexStageModes(exec, root, recased.to)
  const knownCacheinfo: string[] = []
  for (const [path, info] of recasedStageModes) {
    knownCacheinfo.push('--cacheinfo', info.mode, info.oid, path)
  }

  const wholeRemovePaths = new Set<string>(recased.from)
  const wholePresentPaths: string[] = []
  for (const file of wholeFiles) {
    if (file.status === 'deleted') {
      if (!selectedNonDeleted.has(file.path) && !recasedToSet.has(file.path)) {
        wholeRemovePaths.add(file.path)
      }
      continue
    }
    if (
      file.status === 'renamed' &&
      file.oldPath !== null &&
      !coveredDirectoryOldPaths.has(file.oldPath) &&
      !selectedNonDeleted.has(file.oldPath)
    ) {
      wholeRemovePaths.add(file.oldPath)
    }
    if (!recasedFromSet.has(file.path)) {
      wholePresentPaths.push(file.path)
    }
  }

  const partialRemoveOldPaths: string[] = []
  for (const prepared of preparedMap.values()) {
    if (
      prepared.oldPath !== null &&
      prepared.oldPath !== prepared.path &&
      !coveredDirectoryOldPaths.has(prepared.oldPath) &&
      !selectedNonDeleted.has(prepared.oldPath)
    ) {
      partialRemoveOldPaths.push(prepared.oldPath)
    }
  }

  const preCommitPartialIndex = await readIndexStageModes(exec, root, [...preparedMap.keys()])
  const committedPartialOids = new Map<string, string | null>()

  const folder = await mkdtemp(join(tmpdir(), 'kettu-commit-'))
  let committed: string
  try {
    const tempIndex = join(folder, 'index')
    const indexEnv: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tempIndex }

    if (!unborn) {
      // Populate the temporary index fresh from HEAD rather than copying `.git/index`: copying an
      // index file gives the copy a newer mtime and breaks Git's racy-git stat detection, which
      // can cause `git update-index` to skip re-hashing a same-size, same-tick edit.
      await runGit(exec, root, ['read-tree', 'HEAD'], { env: indexEnv })
    }

    const toRemove = [...new Set([...wholeRemovePaths, ...partialRemoveOldPaths])]
    if (toRemove.length > 0) {
      await runGit(exec, root, literal('update-index', '--force-remove', '--', ...toRemove), {
        env: indexEnv,
      })
    }

    if (knownCacheinfo.length > 0 || wholePresentPaths.length > 0) {
      await runGit(
        exec,
        root,
        literal(
          'update-index',
          '--add',
          '--remove',
          '--replace',
          ...knownCacheinfo,
          ...(wholePresentPaths.length > 0 ? ['--', ...wholePresentPaths] : []),
        ),
        { env: indexEnv },
      )
    }

    for (const prepared of preparedMap.values()) {
      if (prepared.newVersion === null && prepared.partialBytes.byteLength === 0) {
        committedPartialOids.set(prepared.path, null)
        await runGit(exec, root, literal('update-index', '--force-remove', '--', prepared.path), {
          env: indexEnv,
        })
        continue
      }
      const oid = (
        await runGit(exec, root, ['hash-object', '-w', `--path=${prepared.path}`, '--stdin'], {
          stdin: prepared.partialBytes,
        })
      ).trim()
      committedPartialOids.set(prepared.path, oid)
      await runGit(
        exec,
        root,
        ['update-index', '--add', '--replace', '--cacheinfo', prepared.mode, oid, prepared.path],
        { env: indexEnv },
      )
    }

    committed = await runGit(exec, root, ['commit', ...(amend ? ['--amend'] : []), '-m', message], {
      env: indexEnv,
    })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }

  // Sync non-partial committed paths in the real index to the new HEAD, using exact-path removal
  // for removed paths so directory replacements never unstage unselected children.
  const wholePresentSet = new Set(wholePresentPaths)
  const removedNonPartial = [...new Set([...wholeRemovePaths, ...partialRemoveOldPaths])].filter(
    (path) => !preparedMap.has(path) && !wholePresentSet.has(path),
  )
  const resetWholePaths = [...new Set(wholePresentPaths)].filter((path) => !preparedMap.has(path))
  if (removedNonPartial.length > 0) {
    await runGit(exec, root, literal('update-index', '--force-remove', '--', ...removedNonPartial))
  }
  if (resetWholePaths.length > 0) {
    await runGit(exec, root, literal('reset', '--quiet', 'HEAD', '--', ...resetWholePaths))
  }

  // Reconcile each partially committed file in the real index so unselected staged changes stay.
  for (const prepared of preparedMap.values()) {
    await syncPartialRealIndex(
      exec,
      root,
      prepared,
      committedPartialOids.get(prepared.path) ?? null,
      preCommitPartialIndex.get(prepared.path),
    )
  }
  return committed
}

const UNIFIED_CONTEXT = 3
const NO_NEWLINE_MARKER = '\\ No newline at end of file'

function appendDiffLine(out: string[], prefix: ' ' | '-' | '+', line: string): void {
  if (line.endsWith('\n')) {
    out.push(`${prefix}${line.slice(0, -1)}`)
  } else {
    out.push(`${prefix}${line}`)
    out.push(NO_NEWLINE_MARKER)
  }
}

/**
 * Formats a standard unified diff showing ONLY the selected `changes` of `prepared` (with
 * unchanged context drawn strictly from `HEAD`, never leaking unticked working-tree edits).
 */
export function buildPartialUnifiedDiff(prepared: PreparedPartialFile): string {
  const { file, oldPath, oldVersion, oldDecodedLines, newDecodedLines, changes } = prepared
  if (changes.length === 0) return ''

  const isNew = oldVersion === null
  const aPath = formatGitDiffPath('a', oldPath ?? file.path)
  const bPath = formatGitDiffPath('b', file.path)
  const out: string[] = [
    `diff --git ${aPath} ${bPath}`,
    `--- ${isNew ? '/dev/null' : aPath}`,
    `+++ ${bPath}`,
  ]

  // Group nearby changes whose 3-line old-side context windows touch or overlap into one hunk.
  interface HunkGroup {
    startOld: number
    endOld: number
    items: DiffChangeRef[]
  }
  const groups: HunkGroup[] = []
  for (let i = 0; i < changes.length; i++) {
    const ch = changes[i]!
    const ctxStart = Math.max(0, ch.oldStart - UNIFIED_CONTEXT)
    const ctxEnd = Math.min(oldDecodedLines.length, ch.oldStart + ch.oldCount + UNIFIED_CONTEXT)
    const prev = groups[groups.length - 1]
    if (prev && ctxStart <= prev.endOld) {
      prev.endOld = Math.max(prev.endOld, ctxEnd)
      prev.items.push(ch)
    } else {
      groups.push({ startOld: ctxStart, endOld: ctxEnd, items: [ch] })
    }
  }

  // Track cumulative line delta from earlier applied changes so new-side hunk line numbers match
  // the partially committed blob (not the full working tree with unticked hunks).
  let delta = 0
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]!
    const hunkLines: string[] = []
    let oldCount = 0
    let newCount = 0
    let cursor = group.startOld
    const newStartZero = group.startOld + delta

    for (let i = 0; i < group.items.length; i++) {
      const ch = group.items[i]!
      while (cursor < ch.oldStart) {
        appendDiffLine(hunkLines, ' ', oldDecodedLines[cursor]!)
        oldCount++
        newCount++
        cursor++
      }
      for (let j = ch.oldStart; j < ch.oldStart + ch.oldCount; j++) {
        appendDiffLine(hunkLines, '-', oldDecodedLines[j]!)
        oldCount++
      }
      for (let j = ch.newStart; j < ch.newStart + ch.newCount; j++) {
        appendDiffLine(hunkLines, '+', newDecodedLines[j]!)
        newCount++
      }
      cursor = ch.oldStart + ch.oldCount
      delta += ch.newCount - ch.oldCount
    }
    while (cursor < group.endOld) {
      appendDiffLine(hunkLines, ' ', oldDecodedLines[cursor]!)
      oldCount++
      newCount++
      cursor++
    }

    const oldHeaderStart = oldCount === 0 ? group.startOld : group.startOld + 1
    const newHeaderStart = newCount === 0 ? newStartZero : newStartZero + 1
    out.push(`@@ -${oldHeaderStart},${oldCount} +${newHeaderStart},${newCount} @@`)
    for (let i = 0; i < hunkLines.length; i++) out.push(hunkLines[i]!)
  }

  return `${out.join('\n')}\n`
}
