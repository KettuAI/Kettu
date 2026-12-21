// What the branch popover asks for on demand: a commit's details, the working tree's files,
// commits to pull, and the two sides of one file's change.

import { constants } from 'node:fs'
import { lstat, open, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  GIT_CHANGES_LIMIT,
  type CommitDetails,
  type FileDiff,
  type FileDiffTooLargeReason,
  type LogCommit,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import { LocalizedError } from '../localized-error'
import { pathKey } from '../paths'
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

/** A side of a diff larger than this is not sent. */
export const DIFF_SIDE_LIMIT = 1024 * 1024
/** Maximum UTF-8 byte size accepted for a bounded fallback unified patch on >1 MB files. */
export const DIFF_PATCH_MAX_BYTES = 256 * 1024
/** Maximum content length of any single hunk line in a bounded fallback patch (filters minified files). */
export const DIFF_PATCH_MAX_LINE_CHARS = 4_000
const DIFF_PATCH_MAX_BUFFER = DIFF_PATCH_MAX_BYTES + 4096
const BINARY_SNIFF = 8 * 1024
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
    authoredAt: parsed.time * 1000,
    files,
  }
}

export interface ReadChangesOptions {
  /** Max entries to return; pass `null` to read the complete working-tree status without truncation. */
  limit?: number | null
  /** Whether to run `git diff --numstat HEAD` for line counts. Defaults to `true`. */
  lineCounts?: boolean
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
  const [status, numbers] = await Promise.all([
    git(exec, cwd, ['status', '--porcelain=v2', '-z', '--untracked-files=all']),
    unborn || !includeLineCounts
      ? null
      : git(exec, cwd, ['diff', '--no-ext-diff', '-z', '-M', '--numstat', 'HEAD', '--']),
  ])
  const { files, submodules, stagedDeletedWithUntracked, stagedDeletedUntrackedCandidates } =
    parsePorcelainFiles(expectOk('git status', status).stdout)
  const listed = limit === null ? files : files.slice(0, limit)
  return {
    files: numbers
      ? withLineCounts(listed, parseNumstat(expectOk('git diff', numbers).stdout))
      : listed,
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

type Side = { present: boolean; text: string | null; binary: boolean; tooLarge: boolean }
const MISSING: Side = { present: false, text: null, binary: false, tooLarge: false }

function textSide(text: string, size: number): Side {
  if (size > DIFF_SIDE_LIMIT) return { present: true, text: null, binary: false, tooLarge: true }
  if (text.slice(0, BINARY_SNIFF).includes('\0'))
    return { present: true, text: null, binary: true, tooLarge: false }
  return { present: true, text, binary: false, tooLarge: false }
}

// A blob that does not exist at `rev`, or a non-blob object such as a directory's `tree` or a
// submodule's `commit` gitlink, is a missing side. `checkout` gives the blob as a checkout writes
// it, with its line endings converted, so it compares with the working tree; LFS objects stay
// pointers rather than being downloaded.
async function blobSide(
  exec: Exec,
  cwd: string,
  rev: string,
  path: string,
  checkout = false,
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
  if (bytes > DIFF_SIDE_LIMIT) return { present: true, text: null, binary: false, tooLarge: true }
  const blob = expectOk(
    'git cat-file',
    checkout
      ? await exec('git', ['cat-file', '--filters', spec], {
          cwd,
          timeoutMs: GIT_TIMEOUT_MS,
          env: { GIT_LFS_SKIP_SMUDGE: '1' },
        })
      : await git(exec, cwd, ['cat-file', 'blob', spec]),
  )
  return textSide(blob.stdout, bytes)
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

function within(root: string, path: string): boolean {
  const rootKey = pathKey(root, PLATFORM)
  const key = pathKey(path, PLATFORM)
  return key === rootKey || key.startsWith(rootKey.endsWith(sep) ? rootKey : rootKey + sep)
}

// The working tree's side as git sees it: a symbolic link is its target, never followed, and
// the folders on the way must stay in the repository, as for project files.
async function diskSide(root: string, path: string): Promise<Side> {
  const full = insideRoot(root, path)
  let folder: string
  try {
    folder = await realpath(dirname(full))
  } catch {
    return MISSING
  }
  if (!within(await realpath(root), folder)) throw new Error(`Not a repository path: ${path}`)
  const file = join(folder, basename(full))
  let info
  try {
    info = await lstat(file)
  } catch {
    return MISSING
  }
  if (info.isSymbolicLink())
    return { present: true, text: await readlink(file), binary: false, tooLarge: false }
  if (!info.isFile()) return MISSING
  // Opened without following a link, in case one replaced the file since it was looked at.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (info.size > DIFF_SIDE_LIMIT) {
      // Sniff only the leading 8 KB so >1 MB working-tree binaries are still classified as binary.
      const probe = Buffer.alloc(BINARY_SNIFF)
      const { bytesRead } = await handle.read(probe, 0, BINARY_SNIFF, 0)
      if (probe.subarray(0, bytesRead).includes(0)) {
        return { present: true, text: null, binary: true, tooLarge: false }
      }
      return { present: true, text: null, binary: false, tooLarge: true }
    }
    const buffer = Buffer.alloc(info.size)
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0)
    return textSide(buffer.subarray(0, bytesRead).toString('utf8'), bytesRead)
  } finally {
    await handle.close()
  }
}

type BoundedPatchResult =
  | { kind: 'patch'; patch: string }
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
): Promise<BoundedPatchResult> {
  const renamed = oldPath !== null && oldPath !== path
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
    ...(ref === null ? ['HEAD'] : [`${ref}^`, ref]),
    '--',
    ...(renamed ? [oldPath, path] : [path]),
  ]
  const result = await exec('git', args, {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBuffer: DIFF_PATCH_MAX_BUFFER,
    env: { GIT_LFS_SKIP_SMUDGE: '1' },
  })
  if (result.failure === 'max-buffer') {
    if (isBinaryGitDiff(result.stdout)) return { kind: 'binary' }
    if (hasLongPatchLine(result.stdout)) return { kind: 'rejected', reason: 'long-lines' }
    return { kind: 'rejected', reason: 'diff-too-large' }
  }
  if (result.failure !== null || result.code !== 0) return { kind: 'unavailable' }

  const patch = result.stdout
  if (patch === '') return { kind: 'unavailable' }
  if (isBinaryGitDiff(patch)) return { kind: 'binary' }
  if (Buffer.byteLength(patch, 'utf8') > DIFF_PATCH_MAX_BYTES) {
    if (hasLongPatchLine(patch)) return { kind: 'rejected', reason: 'long-lines' }
    return { kind: 'rejected', reason: 'diff-too-large' }
  }
  const sections = patch.match(DIFF_SECTION_HEADER_RE)
  if (!sections || sections.length !== 1 || !DIFF_HUNK_HEADER_RE.test(patch)) {
    return { kind: 'unavailable' }
  }
  if (hasLongPatchLine(patch)) return { kind: 'rejected', reason: 'long-lines' }
  return { kind: 'patch', patch }
}

/**
 * The two sides of a file's change: `HEAD` against the working tree when `ref` is null, else
 * the commit against its first parent. `oldPath` names the file before a rename.
 */
export async function readFileDiff(
  exec: Exec,
  root: string,
  path: string,
  oldPath: string | null,
  ref: string | null,
  unborn: boolean,
): Promise<FileDiff> {
  insideRoot(root, path)
  if (oldPath !== null) insideRoot(root, oldPath)
  const before = oldPath ?? path
  const [oldSide, newSide] = await Promise.all([
    ref === null
      ? unborn
        ? MISSING
        : blobSide(exec, root, 'HEAD', before, true)
      : blobSide(exec, root, `${ref}^`, before),
    ref === null ? diskSide(root, path) : blobSide(exec, root, ref, path),
  ])
  const binary = oldSide.binary || newSide.binary
  const tooLarge = !binary && (oldSide.tooLarge || newSide.tooLarge)
  if (tooLarge && oldSide.present && newSide.present) {
    const fallback = await readBoundedPatch(exec, root, path, oldPath, ref)
    if (fallback.kind === 'binary') {
      return { path, oldText: null, newText: null, binary: true, tooLarge: false }
    }
    if (fallback.kind === 'patch') {
      return {
        path,
        oldText: null,
        newText: null,
        binary: false,
        tooLarge: true,
        patch: fallback.patch,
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
      }
    }
  }
  return {
    path,
    oldText: tooLarge ? null : oldSide.text,
    newText: tooLarge ? null : newSide.text,
    binary,
    tooLarge,
  }
}
