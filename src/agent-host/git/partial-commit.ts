// Partial-file commit, amend, and partial-diff context generation.
// Commits are assembled in a temporary GIT_INDEX_FILE so the user's real index and working tree
// stay untouched during preparation and on any failure (stale file, hook refusal, etc.).

import { copyFile, lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  applyChangesInLines,
  splitLinesKeepEol,
  validateChangesAgainstLines,
  type DiffChangeRef,
  type PartialFileCommit,
} from '@shared/diff-change'
import { formatGitDiffPath } from '@shared/diff-hunks'
import type { ChangedFile } from '@shared/git'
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
} from './change-bytes'
import { blobSide, DIFF_SIDE_LIMIT, sha256Hex } from './details'
import { expectOk, failureText, type Exec } from './exec'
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

async function readHeadEntryMode(
  exec: Exec,
  root: string,
  relPath: string,
): Promise<string | null> {
  const res = await exec('git', literal('ls-tree', '-z', 'HEAD', '--', relPath), {
    cwd: root,
    timeoutMs: COMMIT_TIMEOUT_MS,
  })
  if (res.failure !== null || res.code !== 0) return null
  const record = res.stdout.split('\0').find(Boolean)
  if (!record) return null
  const match = /^(\d{6}) (\w+) [0-9a-f]+\t([^]*)$/.exec(record)
  if (!match || match[3] !== relPath) return null
  return match[1]!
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
): { partialBytes: Buffer; oldDecodedLines: string[]; newDecodedLines: string[] } {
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
    const partialBytes = Buffer.concat([newRaw.bom, ...selectedRaw])
    if (partialBytes.byteLength > DIFF_SIDE_LIMIT) {
      throw PARTIAL_ERRORS.tooLarge(relPath)
    }
    return { partialBytes, oldDecodedLines, newDecodedLines }
  }

  // Deleted file (`!hasNew`): every remaining line comes straight from HEAD.
  if (!hasNew) {
    const keptRaw = applyChangesInLines(oldRaw.lines, [], changes)
    const partialBytes = Buffer.concat([oldRaw.bom, ...keptRaw])
    if (partialBytes.byteLength > DIFF_SIDE_LIMIT) {
      throw PARTIAL_ERRORS.tooLarge(relPath)
    }
    return { partialBytes, oldDecodedLines, newDecodedLines }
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
  return { partialBytes, oldDecodedLines, newDecodedLines }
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
  let oldBytes: Buffer = EMPTY_BYTES
  let actualOldVersion: string | null = null

  if (!unborn) {
    headMode = await readHeadEntryMode(exec, root, oldName)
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

/**
 * Commits a mix of whole files (`files`) and partial files (`partialFiles`) inside an isolated
 * temporary index (`GIT_INDEX_FILE`). Leaves the user's real index and working tree completely
 * untouched on failure, runs commit hooks normally, and after a successful commit syncs only the
 * committed paths in the real index to `HEAD` so unselected staged changes stay intact and the
 * remaining working-tree hunks show cleanly as unstaged changes.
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

  const allCommittedPaths = [
    ...new Set([...wholePaths, ...partialRemoveOldPaths, ...[...preparedMap.keys()]]),
  ]

  const indexPathRaw = expectOk(
    'git rev-parse',
    await exec('git', ['rev-parse', '--git-path', 'index'], {
      cwd: root,
      timeoutMs: COMMIT_TIMEOUT_MS,
    }),
  ).stdout.replace(/\r?\n$/, '')
  const realIndexPath = resolve(root, indexPathRaw)

  const folder = await mkdtemp(join(tmpdir(), 'kettu-commit-'))
  let committed: string
  try {
    const tempIndex = join(folder, 'index')
    const indexEnv: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tempIndex }

    if (!unborn) {
      // Copying the existing index preserves stat caches for untouched files, then `read-tree`
      // resets the temporary index's tree to HEAD without touching the real index.
      let copied = false
      try {
        await copyFile(realIndexPath, tempIndex)
        copied = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      await runGit(
        exec,
        root,
        copied ? ['read-tree', '--reset', '-i', 'HEAD'] : ['read-tree', 'HEAD'],
        {
          env: indexEnv,
        },
      )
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

  // Sync only the committed paths in the real index to the new HEAD, leaving unselected staged
  // paths and every working-tree file completely untouched.
  if (allCommittedPaths.length > 0) {
    await runGit(exec, root, literal('reset', '--quiet', 'HEAD', '--', ...allCommittedPaths))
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
