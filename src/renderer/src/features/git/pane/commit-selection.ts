// Which changed files the next commit takes. A file is ticked unless the user left it out, so a
// file an agent writes meanwhile joins the commit; a conflicted file never can.

import { changeEntryKey, type ChangedFile } from '@shared/git'

// What the user left out is kept by path, so staging, unstaging or editing a file never ticks it
// again. Only while one path has two entries that differ, such as a staged deletion beside a new
// file, does an entry have a key with its status. Once that entry is gone, its key counts for the
// whole path.

/** The paths a commit of `file` takes: a rename takes its old one along. */
function pathsOf(file: ChangedFile): string[] {
  return file.status === 'renamed' && file.oldPath !== null
    ? [file.path, file.oldPath]
    : [file.path]
}

/** The path a kept key is for, which is the key itself unless it names an entry. */
function pathOfKey(key: string): string {
  return key.slice(key.indexOf('\0') + 1)
}

/** Those of `files` the user left out. */
export function leftOutFiles(
  files: readonly ChangedFile[],
  leftOut: readonly string[],
): ReadonlySet<ChangedFile> {
  if (leftOut.length === 0) return new Set()
  const present = new Set(files.map(changeEntryKey))
  const entries = new Set(leftOut.filter((key) => present.has(key)))
  const paths = new Set(leftOut.filter((key) => !present.has(key)).map(pathOfKey))
  return new Set(
    files.filter(
      (file) => entries.has(changeEntryKey(file)) || pathsOf(file).some((path) => paths.has(path)),
    ),
  )
}

/** The keys that leave out exactly `out` of `files`; keys of files no longer changed stay. */
function keysFor(
  files: readonly ChangedFile[],
  out: ReadonlySet<ChangedFile>,
  leftOut: readonly string[],
): string[] {
  const changed = new Set(files.flatMap(pathsOf))
  const ticked = new Set(files.filter((file) => !out.has(file)).flatMap(pathsOf))
  const keys = new Set(leftOut.filter((key) => !changed.has(pathOfKey(key))))
  for (const file of out) {
    if (ticked.has(file.path)) keys.add(changeEntryKey(file))
    for (const path of pathsOf(file)) if (!ticked.has(path)) keys.add(path)
  }
  return [...keys]
}

/**
 * `leftOut` in terms of the changes as they are now, or `leftOut` itself when it says the same.
 * Kept up with every list, a file stays left out through a rename and through undoing it.
 */
export function followChanges(
  files: readonly ChangedFile[],
  leftOut: readonly string[],
): readonly string[] {
  const next = keysFor(files, leftOutFiles(files, leftOut), leftOut)
  return next.length === leftOut.length && next.every((key) => leftOut.includes(key))
    ? leftOut
    : next
}

/** The files a commit can take: everything changed but a conflicted file. */
export function committable(files: readonly ChangedFile[]): ChangedFile[] {
  return files.filter((file) => file.status !== 'conflicted')
}

/** The files the next commit takes. */
export function tickedFiles(
  files: readonly ChangedFile[],
  leftOut: readonly string[],
): ChangedFile[] {
  const out = leftOutFiles(files, leftOut)
  return committable(files).filter((file) => !out.has(file))
}

/**
 * What to leave out so that only `only` is ticked; with none given, every file is ticked.
 * Conflicted files are not listed, since they cannot be ticked anyway.
 */
export function leftOutExcept(
  files: readonly ChangedFile[],
  only: readonly string[] | null,
): string[] {
  if (only === null) return []
  const keep = new Set(only)
  return keysFor(files, new Set(committable(files).filter((file) => !keep.has(file.path))), [])
}

export type TickState = 'all' | 'some' | 'none'

/** How the check box above the list reads: all of the files ticked, some or none. */
export function tickState(files: readonly ChangedFile[], leftOut: readonly string[]): TickState {
  const all = committable(files).length
  const ticked = tickedFiles(files, leftOut).length
  return ticked === 0 ? 'none' : ticked === all ? 'all' : 'some'
}

/** `leftOut` with one entry of `files` ticked or left out. */
export function toggled(
  files: readonly ChangedFile[],
  leftOut: readonly string[],
  entry: ChangedFile,
  ticked: boolean,
): string[] {
  const key = changeEntryKey(entry)
  const out = leftOutFiles(files, leftOut)
  const next = files.filter((file) => (changeEntryKey(file) === key ? !ticked : out.has(file)))
  return keysFor(files, new Set(next), leftOut)
}

/** `leftOut` with every entry in `entries` ticked or left out at once (e.g. a folder checkbox). */
export function toggledMany(
  files: readonly ChangedFile[],
  leftOut: readonly string[],
  entries: readonly ChangedFile[],
  ticked: boolean,
): string[] {
  if (entries.length === 0) return [...leftOut]
  const targets = new Set(entries.map(changeEntryKey))
  const out = leftOutFiles(files, leftOut)
  const next = files.filter((file) => (targets.has(changeEntryKey(file)) ? !ticked : out.has(file)))
  return keysFor(files, new Set(next), leftOut)
}

/** `leftOut` after the ticked files were committed: only entries that are still changed stay in. */
export function afterCommit(
  files: readonly ChangedFile[],
  leftOut: readonly string[],
  committed: readonly string[],
): string[] {
  const done = new Set(committed)
  const remaining = new Set(files.filter((file) => !done.has(file.path)).flatMap(pathsOf))
  return leftOut.filter((key) => remaining.has(pathOfKey(key)))
}

export type CommitCheck =
  | { kind: 'ok'; paths: string[] }
  /** The files changed so that the commit would no longer take exactly what was shown as ticked. */
  | { kind: 'changed' }
  /** One path has a ticked and a left out entry, and a commit takes the path as a whole. */
  | { kind: 'split'; path: string }

/**
 * Checks the files `shown` as ticked against the changes read just before the commit. A file that
 * appeared since is not in the way: it was not shown, so it is not committed.
 */
export function checkCommit(
  shown: readonly ChangedFile[],
  files: readonly ChangedFile[],
  leftOut: readonly string[],
): CommitCheck {
  const expected = new Set(shown.flatMap(pathsOf))
  const ticked = tickedFiles(files, leftOut).filter((file) =>
    pathsOf(file).some((path) => expected.has(path)),
  )
  const taken = new Set(ticked.flatMap(pathsOf))
  if (taken.size !== expected.size || [...taken].some((path) => !expected.has(path))) {
    return { kind: 'changed' }
  }
  const paths = new Set(ticked.map((file) => file.path))
  const kept = new Set(ticked)
  const split = files.find((file) => paths.has(file.path) && !kept.has(file))
  return split ? { kind: 'split', path: split.path } : { kind: 'ok', paths: [...paths] }
}

/** What a run of several steps commits: the files ticked when it began, and what was left out. */
export interface CommitSelection {
  ticked: readonly ChangedFile[]
  leftOut: readonly string[]
}

/**
 * As `checkCommit`, for a selection an earlier step was started with: a ticked file that is no
 * longer changed is skipped.
 */
export function checkSelection(
  { ticked, leftOut }: CommitSelection,
  files: readonly ChangedFile[],
): CommitCheck {
  const changed = new Set(files.flatMap(pathsOf))
  const present = ticked.filter((file) => pathsOf(file).some((path) => changed.has(path)))
  return checkCommit(present, files, leftOut)
}

/** The changed files that are not among the `ticked` ones a run of several steps commits. */
export function notIncluded(
  ticked: readonly ChangedFile[],
  files: readonly ChangedFile[],
): ChangedFile[] {
  const paths = new Set(ticked.flatMap(pathsOf))
  return committable(files).filter((file) => !pathsOf(file).some((path) => paths.has(path)))
}

export type ChangesDisplayMode =
  | { kind: 'loading' }
  | { kind: 'error'; error: string }
  | { kind: 'empty' }
  | { kind: 'list'; error: string | null; listActionsPaused: boolean }

/**
 * Determines what the Changes page renders from a loaded changes snapshot:
 * - Never hides a load error behind an empty or stale list.
 * - Pauses list-dependent actions (such as discard) while `error` is non-null.
 */
export function resolveChangesDisplay(changes: {
  data: readonly ChangedFile[] | null
  error: string | null
}): ChangesDisplayMode {
  const { data, error } = changes
  if (!data) {
    return error !== null ? { kind: 'error', error } : { kind: 'loading' }
  }
  if (data.length === 0) {
    return error !== null ? { kind: 'error', error } : { kind: 'empty' }
  }
  return { kind: 'list', error, listActionsPaused: error !== null }
}

export interface CommitPlanInput {
  files: readonly ChangedFile[] | null
  changesError: string | null
  leftOut: readonly string[]
  message: string
  blocked: boolean
  running: boolean
}

export type CommitBlockReason = 'blocked' | 'changesError' | 'noFiles' | 'emptyMessage' | 'running'

export interface CommitPlan {
  ticked: ChangedFile[]
  total: number
  paths: string[]
  canCommit: boolean
  blockReason: CommitBlockReason | null
}

/**
 * Resolves the selected files, commit paths, and readiness for the active repository.
 * Pauses committing whenever the changes list is unavailable (`files === null`) or failed
 * (`changesError !== null`), preventing stale or cross-repository paths from being submitted.
 */
export function planCommit(input: CommitPlanInput): CommitPlan {
  const { files, changesError, leftOut, message, blocked, running } = input
  const total = files ? committable(files).length : 0
  const ticked = files ? tickedFiles(files, leftOut) : []
  const paths = changesError === null ? [...new Set(ticked.map((file) => file.path))] : []
  const blockReason: CommitBlockReason | null = blocked
    ? 'blocked'
    : changesError !== null
      ? 'changesError'
      : !files || ticked.length === 0
        ? 'noFiles'
        : message.trim() === ''
          ? 'emptyMessage'
          : running
            ? 'running'
            : null
  return {
    ticked,
    total,
    paths,
    canCommit: blockReason === null && paths.length > 0,
    blockReason,
  }
}
