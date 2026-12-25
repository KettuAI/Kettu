// What the branch popover asks for on demand: a commit's details, the working tree's files,
// commits to pull, and the two sides of one file's change.

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  GIT_CHANGES_LIMIT,
  type CommitDetails,
  type DiffImage,
  type DiffImages,
  type FileDiff,
  type FileDiffTooLargeReason,
  type LogCommit,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import type { ShownDiffEncoding } from '@shared/text-encoding'
import { LocalizedError } from '../localized-error'
import { imageType } from '../media'
import { pathKey } from '../paths'
import {
  decodePatch,
  decodeSides,
  NO_CHOICE,
  passedOverIn,
  type EncodingChoice,
} from '../text-encoding/decode'
import { expectOk, GIT_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import {
  parseAuthoredLog,
  parseCommitHeader,
  parseNameStatus,
  parseNumstat,
  parsePorcelainFiles,
  withLineCounts,
  type PorcelainFiles,
} from './parse'
import { countUntrackedFileLines, UNTRACKED_LINE_COUNT_LIMIT } from './untracked-lines'

/** A side of a diff larger than this is not sent. */
export const DIFF_SIDE_LIMIT = 1024 * 1024
/** Maximum UTF-8 byte size accepted for a bounded fallback unified patch on >1 MB files. */
export const DIFF_PATCH_MAX_BYTES = 256 * 1024
/** Maximum content length of any single hunk line in a bounded fallback patch (filters minified files). */
export const DIFF_PATCH_MAX_LINE_CHARS = 4_000
const DIFF_PATCH_MAX_BUFFER = DIFF_PATCH_MAX_BYTES + 4096
const BINARY_SNIFF = 8 * 1024
/** The most of one side of a picture's change; both, in base64, fit one message to a device. */
export const DIFF_IMAGE_LIMIT = 8 * 1024 * 1024
// Smudge filters may write more than the blob holds.
const BLOB_MAX_BUFFER = DIFF_IMAGE_LIMIT * 2
/** The start of a >1 MB file that is read when the lines of its patch do not tell its encoding. */
const ENCODING_SAMPLE = 64 * 1024
const CHANGES_LIMIT = GIT_CHANGES_LIMIT
const LOG_LIMIT = 20
const DIFF_HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m
const DIFF_SECTION_HEADER_RE = /^diff --git /gm

function git(exec: Exec, cwd: string, args: string[]): Promise<ExecResult> {
  return exec('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS })
}

/** The full message, author and changed files of one commit, against its first parent. */
export async function readCommitDetails(
  exec: Exec,
  cwd: string,
  oid: string,
): Promise<CommitDetails> {
  const show = (...args: string[]): Promise<ExecResult> =>
    git(exec, cwd, ['show', '--no-show-signature', '--encoding=UTF-8', ...args, oid, '--'])
  const [header, names, numbers] = await Promise.all([
    show('-s', '--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%B'),
    show('--format=', '-z', '-M', '--diff-merges=first-parent', '--name-status'),
    show('--format=', '-z', '-M', '--diff-merges=first-parent', '--numstat'),
  ])
  const parsed = parseCommitHeader(expectOk('git show', header).stdout)
  if (!parsed) throw new LocalizedError({ key: 'git.unexpected.show', params: { oid } })
  const files = withLineCounts(
    parseNameStatus(expectOk('git show', names).stdout),
    parseNumstat(expectOk('git show', numbers).stdout),
  )
  return {
    oid: parsed.oid,
    parents: parsed.parents,
    subject: parsed.subject,
    body: parsed.body,
    authorName: parsed.authorName,
    authorEmail: parsed.authorEmail,
    coAuthors: parsed.coAuthors,
    authoredAt: parsed.time * 1000,
    files,
  }
}

export interface ReadChangesOptions {
  /** Max entries to return; pass `null` to read the complete working-tree status without truncation. */
  limit?: number | null
  /** Whether to run `git diff --numstat HEAD` and count untracked text lines. Defaults to `true`. */
  lineCounts?: boolean
  /** Repository root used to resolve untracked paths when `cwd` is a nested subdirectory. */
  repoRoot?: string
}

/** The working tree's changed files against `HEAD`, at most 500 by default, and which are submodules. */
export async function readChanges(
  exec: Exec,
  cwd: string,
  unborn: boolean,
  options?: ReadChangesOptions,
): Promise<PorcelainFiles> {
  const limit = options?.limit === undefined ? CHANGES_LIMIT : options.limit
  const includeLineCounts = options?.lineCounts ?? true
  const repoRoot = options?.repoRoot ?? cwd
  const [status, numbers] = await Promise.all([
    git(exec, cwd, ['status', '--porcelain=v2', '-z', '--untracked-files=all']),
    unborn || !includeLineCounts
      ? null
      : git(exec, cwd, ['diff', '--no-ext-diff', '-z', '-M', '--numstat', 'HEAD', '--']),
  ])
  const { files, submodules, stagedDeletedWithUntracked, stagedDeletedUntrackedCandidates } =
    parsePorcelainFiles(expectOk('git status', status).stdout)
  const listed = limit === null ? files : files.slice(0, limit)

  let stagedNumbers: ExecResult | null = null
  if (
    unborn &&
    includeLineCounts &&
    listed.some((file) => file.status !== 'untracked' && file.status !== 'conflicted')
  ) {
    stagedNumbers = await git(exec, cwd, [
      'diff',
      '--no-ext-diff',
      '-z',
      '-M',
      '--numstat',
      '--cached',
      '--',
    ])
  }

  const diffNumbers = numbers ?? stagedNumbers
  let resultFiles = diffNumbers
    ? withLineCounts(listed, parseNumstat(expectOk('git diff', diffNumbers).stdout))
    : listed

  if (includeLineCounts) {
    let totalUntracked = 0
    for (const file of files) {
      if (file.status === 'untracked' && !submodules.has(file.path) && !file.path.endsWith('/')) {
        totalUntracked += 1
      }
    }
    if (totalUntracked > 0 && totalUntracked <= UNTRACKED_LINE_COUNT_LIMIT) {
      const untrackedPaths = resultFiles
        .filter(
          (file) =>
            file.status === 'untracked' && !submodules.has(file.path) && !file.path.endsWith('/'),
        )
        .map((file) => file.path)
      if (untrackedPaths.length > 0) {
        const counts = await countUntrackedFileLines(repoRoot, untrackedPaths)
        resultFiles = resultFiles.map((file) => {
          if (file.status !== 'untracked' || submodules.has(file.path)) return file
          const lines = counts.get(file.path)
          return typeof lines === 'number' ? { ...file, insertions: lines, deletions: 0 } : file
        })
      }
    }
  }

  return {
    files: resultFiles,
    submodules,
    stagedDeletedWithUntracked,
    stagedDeletedUntrackedCandidates,
  }
}

/** Commits on `ref` that `HEAD` does not have, newest first. */
export async function readIncoming(exec: Exec, cwd: string, ref: string): Promise<LogCommit[]> {
  const result = await git(exec, cwd, [
    'log',
    '-n',
    String(LOG_LIMIT),
    '--no-show-signature',
    '--encoding=UTF-8',
    '--format=%H%x00%s%x00%at%x00%an',
    `HEAD..${ref}`,
    '--',
  ])
  return parseAuthoredLog(expectOk('git log', result).stdout).map((line) => ({
    oid: line.oid,
    subject: line.subject,
    authoredAt: line.time * 1000,
    pushed: true,
    authorName: line.author,
  }))
}

/** Lowercase 64-char SHA-256 hex digest of raw bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** A side as its bytes, null for one that is missing, or not read as it is binary or too large. */
export type Side = { present: boolean; bytes: Buffer | null; binary: boolean; tooLarge: boolean }
const MISSING: Side = { present: false, bytes: null, binary: false, tooLarge: false }
const TOO_LARGE: Side = { present: true, bytes: null, binary: false, tooLarge: true }

const NOTHING = Buffer.alloc(0)
const UNREAD: ShownDiffEncoding = { before: null, after: null, chosen: null }

const bytesSide = (bytes: Buffer): Side => ({
  present: true,
  bytes,
  binary: false,
  tooLarge: false,
})

const bytesOf = (result: ExecResult): Buffer => result.stdoutBytes ?? Buffer.from(result.stdout)

// A blob that does not exist at `rev`, or a non-blob object such as a directory's `tree` or a
// submodule's `commit` gitlink, is a missing side. `checkout` gives the blob as a checkout writes
// it, with its line endings converted, so it compares with the working tree; LFS objects stay
// pointers rather than being downloaded.
export async function blobSide(
  exec: Exec,
  cwd: string,
  rev: string,
  path: string,
  checkout = false,
  limit = DIFF_SIDE_LIMIT,
): Promise<Side> {
  const spec = `${rev}:${path}`
  const type = await git(exec, cwd, ['cat-file', '-t', spec])
  if (type.failure !== null) expectOk('git cat-file', type)
  if (type.code !== 0 || type.stdout.trim() !== 'blob') return MISSING
  const size = await git(exec, cwd, ['cat-file', '-s', spec])
  if (size.failure !== null) expectOk('git cat-file', size)
  if (size.code !== 0) return MISSING
  const rawSize = size.stdout.trim()
  const bytes = rawSize === '' ? Number.NaN : Number(rawSize)
  if (!Number.isFinite(bytes) || bytes < 0) return MISSING
  if (bytes > limit) return TOO_LARGE
  const blob = expectOk(
    'git cat-file',
    checkout
      ? await exec('git', ['cat-file', '--filters', spec], {
          cwd,
          timeoutMs: GIT_TIMEOUT_MS,
          bytes: true,
          maxBuffer: BLOB_MAX_BUFFER,
          env: { GIT_LFS_SKIP_SMUDGE: '1' },
        })
      : await exec('git', ['cat-file', 'blob', spec], {
          cwd,
          timeoutMs: GIT_TIMEOUT_MS,
          bytes: true,
          maxBuffer: BLOB_MAX_BUFFER,
        }),
  )
  return bytesSide(bytesOf(blob))
}

/** The start of the file at `rev`, or in the working tree when that is null. */
async function startOf(
  exec: Exec,
  root: string,
  rev: string | null,
  path: string,
): Promise<Buffer | null> {
  if (rev === null) {
    const side = await diskSide(root, path, ENCODING_SAMPLE).catch(() => MISSING)
    return side.bytes
  }
  // Git is stopped once it has written this much, which leaves what it wrote.
  const blob = await exec('git', ['cat-file', 'blob', `${rev}:${path}`], {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBuffer: ENCODING_SAMPLE,
    bytes: true,
  })
  return blob.failure === 'max-buffer' || blob.code === 0 ? bytesOf(blob) : null
}

/** Resolves a repository-relative path inside `root`, or throws when it leaves it. */
export function insideRoot(root: string, path: string): string {
  if (isAbsolute(path) || path.includes('\0')) throw new Error(`Not a repository path: ${path}`)
  const full = resolve(root, path)
  const rel = relative(root, full)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    throw new Error(`Not a repository path: ${path}`)
  }
  return full
}

const PLATFORM = process.platform as Platform

export function withinRoot(root: string, path: string): boolean {
  const rootKey = pathKey(root, PLATFORM)
  const key = pathKey(path, PLATFORM)
  return key === rootKey || key.startsWith(rootKey.endsWith(sep) ? rootKey : rootKey + sep)
}

// The working tree's side as git sees it: a symbolic link is its target, never followed, and
// the folders on the way must stay in the repository, as for project files.
async function diskSide(
  root: string,
  path: string,
  start?: number,
  limit = DIFF_SIDE_LIMIT,
): Promise<Side> {
  const full = insideRoot(root, path)
  let folder: string
  try {
    folder = await realpath(dirname(full))
  } catch {
    return MISSING
  }
  if (!withinRoot(await realpath(root), folder)) throw new Error(`Not a repository path: ${path}`)
  const file = join(folder, basename(full))
  let info
  try {
    info = await lstat(file)
  } catch {
    return MISSING
  }
  if (info.isSymbolicLink()) return bytesSide(Buffer.from(await readlink(file)))
  if (!info.isFile()) return MISSING
  // Opened without following a link, in case one replaced the file since it was looked at.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (start !== undefined) {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(start), 0, start, 0)
      return bytesSide(buffer.subarray(0, bytesRead))
    }
    if (info.size > limit) {
      // Sniff only the leading 8 KB so >1 MB working-tree binaries are still classified as binary.
      const probe = Buffer.alloc(BINARY_SNIFF)
      const { bytesRead } = await handle.read(probe, 0, BINARY_SNIFF, 0)
      if (probe.subarray(0, bytesRead).includes(0)) {
        return { present: true, bytes: null, binary: true, tooLarge: false }
      }
      return TOO_LARGE
    }
    const buffer = Buffer.alloc(info.size)
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0)
    return bytesSide(buffer.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
}

type BoundedPatchResult =
  | { kind: 'patch'; patch: string; encoding: ShownDiffEncoding }
  | { kind: 'binary' }
  | { kind: 'rejected'; reason: Exclude<FileDiffTooLargeReason, 'file-too-large'> }
  | { kind: 'unavailable' }

function isBinaryGitDiff(output: string): boolean {
  if (output.includes('\0')) return true
  const lines = output.split('\n')
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.startsWith('@@ ')) return false
    if (
      line === 'GIT binary patch' ||
      (line.startsWith('Binary files ') && line.endsWith(' differ'))
    ) {
      return true
    }
  }
  return false
}

function hasLongPatchLine(output: string, maxLineChars = DIFF_PATCH_MAX_LINE_CHARS): boolean {
  let inHunk = false
  let start = 0
  while (start < output.length) {
    let end = output.indexOf('\n', start)
    if (end === -1) end = output.length
    const lineEnd = end > start && output.charCodeAt(end - 1) === 13 ? end - 1 : end
    const lineLen = lineEnd - start
    if (output.startsWith('diff --git ', start)) {
      inHunk = false
    } else if (output.startsWith('@@ ', start)) {
      const closing = output.indexOf(' @@', start + 3)
      if (closing > start && closing < lineEnd) {
        inHunk = true
      }
    } else if (inHunk && lineLen > 0) {
      const prefix = output.charCodeAt(start)
      // Check '+', '-', and ' ' hunk content lines, excluding the 1-char unified diff marker.
      if ((prefix === 43 || prefix === 45 || prefix === 32) && lineLen - 1 > maxLineChars) {
        return true
      }
    }
    start = end + 1
  }
  return false
}

async function readBoundedPatch(
  exec: Exec,
  root: string,
  path: string,
  oldPath: string | null,
  ref: string | null,
  choice: EncodingChoice,
  baseRef: string | null = null,
  toWorkingTree = false,
): Promise<BoundedPatchResult> {
  const renamed = oldPath !== null && oldPath !== path
  const oldRev = ref === null ? 'HEAD' : toWorkingTree ? ref : (baseRef ?? `${ref}^`)
  const args = [
    '-c',
    'core.quotepath=false',
    '--literal-pathspecs',
    'diff',
    '--no-ext-diff',
    '--no-color',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    ...(renamed ? ['-C'] : []),
    '-U3',
    ...(ref === null ? ['HEAD'] : toWorkingTree ? [ref] : [oldRev, ref]),
    '--',
    ...(renamed ? [oldPath, path] : [path]),
  ]
  const result = await exec('git', args, {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBuffer: DIFF_PATCH_MAX_BUFFER,
    bytes: true,
    env: { GIT_LFS_SKIP_SMUDGE: '1' },
  })
  if (result.failure === 'max-buffer') {
    if (isBinaryGitDiff(result.stdout)) return { kind: 'binary' }
    if (hasLongPatchLine(result.stdout)) return { kind: 'rejected', reason: 'long-lines' }
    return { kind: 'rejected', reason: 'diff-too-large' }
  }
  if (result.failure !== null || result.code !== 0) return { kind: 'unavailable' }

  if (result.stdout === '') return { kind: 'unavailable' }
  if (isBinaryGitDiff(result.stdout)) return { kind: 'binary' }
  const bytes = bytesOf(result)
  const { patch, ...encoding } = await decodePatch(bytes, choice, (side) =>
    side === 'before'
      ? startOf(exec, root, oldRev, oldPath ?? path)
      : startOf(exec, root, toWorkingTree ? null : ref, path),
  )
  if (bytes.length > DIFF_PATCH_MAX_BYTES) {
    if (hasLongPatchLine(patch)) return { kind: 'rejected', reason: 'long-lines' }
    return { kind: 'rejected', reason: 'diff-too-large' }
  }
  const sections = patch.match(DIFF_SECTION_HEADER_RE)
  if (!sections || sections.length !== 1 || !DIFF_HUNK_HEADER_RE.test(patch)) {
    return { kind: 'unavailable' }
  }
  if (hasLongPatchLine(patch)) return { kind: 'rejected', reason: 'long-lines' }
  return { kind: 'patch', patch, encoding }
}

/**
 * The two sides of a file's change: `HEAD` against the working tree when `ref` is null, else
 * `ref` against `baseRef` (or its first parent when `baseRef` is null). `oldPath` names the file
 * before a rename. The text is only for showing: each side is decoded from its own encoding, or
 * from the one of `choice`.
 */
export async function readFileDiff(
  exec: Exec,
  root: string,
  path: string,
  oldPath: string | null,
  ref: string | null,
  unborn: boolean,
  choice: EncodingChoice = NO_CHOICE,
  baseRef: string | null = null,
  toWorkingTree = false,
): Promise<FileDiff> {
  insideRoot(root, path)
  if (oldPath !== null) insideRoot(root, oldPath)
  const oldName = oldPath ?? path
  const workingTree = ref === null || toWorkingTree
  const oldRev = ref === null ? 'HEAD' : toWorkingTree ? ref : (baseRef ?? `${ref}^`)
  const [oldSide, newSide] = await Promise.all([
    ref === null
      ? unborn
        ? MISSING
        : blobSide(exec, root, 'HEAD', oldName, true)
      : blobSide(exec, root, oldRev, oldName, toWorkingTree),
    workingTree ? diskSide(root, path) : blobSide(exec, root, ref, path),
  ])
  const decoded = decodeSides(oldSide.bytes ?? NOTHING, newSide.bytes ?? NOTHING, choice)
  const binary =
    oldSide.binary || newSide.binary || decoded.before === null || decoded.after === null
  const tooLarge = !binary && (oldSide.tooLarge || newSide.tooLarge)
  if (tooLarge && oldSide.present && newSide.present) {
    const fallback = await readBoundedPatch(
      exec,
      root,
      path,
      oldPath,
      ref,
      choice,
      baseRef,
      toWorkingTree,
    )
    if (fallback.kind === 'binary') {
      return {
        path,
        oldText: null,
        newText: null,
        binary: true,
        tooLarge: false,
        encoding: UNREAD,
      }
    }
    if (fallback.kind === 'patch') {
      return {
        path,
        oldText: null,
        newText: null,
        binary: false,
        tooLarge: true,
        patch: fallback.patch,
        encoding: fallback.encoding,
      }
    }
    if (fallback.kind === 'rejected') {
      return {
        path,
        oldText: null,
        newText: null,
        binary: false,
        tooLarge: true,
        tooLargeReason: fallback.reason,
        encoding: UNREAD,
      }
    }
  }
  const shown = !binary && !tooLarge
  const before = shown && oldSide.bytes ? decoded.before : null
  const after = shown && newSide.bytes ? decoded.after : null
  return {
    path,
    oldText: before?.text ?? null,
    newText: after?.text ?? null,
    binary,
    tooLarge,
    encoding: {
      before: before?.encoding ?? null,
      after: after?.encoding ?? null,
      chosen: before?.chosen ?? after?.chosen ?? (binary ? choice.file : null),
      ...passedOverIn({ before, after }),
    },
    ...(shown
      ? {
          oldVersion: oldSide.bytes ? sha256Hex(oldSide.bytes) : null,
          newVersion: newSide.bytes ? sha256Hex(newSide.bytes) : null,
        }
      : {}),
  }
}

function imageSide(side: Side): DiffImage | null | 'unreadable' {
  if (!side.present) return null
  const mimeType = side.bytes && imageType(side.bytes)
  if (!side.bytes || !mimeType || side.bytes.length > DIFF_IMAGE_LIMIT) return 'unreadable'
  return { mimeType, size: side.bytes.length, data: side.bytes.toString('base64') }
}

/**
 * The two pictures of a file's change, as `readFileDiff` finds its sides. Null when either side is
 * no picture, such as an LFS pointer, or too large, since half a comparison would mislead.
 */
export async function readDiffImages(
  exec: Exec,
  root: string,
  path: string,
  oldPath: string | null,
  ref: string | null,
  unborn: boolean,
  baseRef: string | null = null,
  toWorkingTree = false,
): Promise<DiffImages | null> {
  insideRoot(root, path)
  if (oldPath !== null) insideRoot(root, oldPath)
  const oldName = oldPath ?? path
  const workingTree = ref === null || toWorkingTree
  const [oldSide, newSide] = await Promise.all([
    ref === null && unborn
      ? MISSING
      : blobSide(
          exec,
          root,
          ref === null ? 'HEAD' : toWorkingTree ? ref : (baseRef ?? `${ref}^`),
          oldName,
          workingTree,
          DIFF_IMAGE_LIMIT,
        ),
    workingTree
      ? diskSide(root, path, undefined, DIFF_IMAGE_LIMIT)
      : blobSide(exec, root, ref, path, false, DIFF_IMAGE_LIMIT),
  ])
  const before = imageSide(oldSide)
  const after = imageSide(newSide)
  if (before === 'unreadable' || after === 'unreadable' || (!before && !after)) return null
  return { before, after }
}
