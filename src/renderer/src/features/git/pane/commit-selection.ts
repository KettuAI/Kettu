// Which changed files the next commit takes. A file is ticked unless the user left it out, so a
// file an agent writes meanwhile joins the commit; a conflicted file never can.

import { changeEntryKey, type ChangedFile } from '@shared/git'

/** True when `file` is excluded by `leftOut` (matching either its typed entry key or legacy path). */
export function isFileLeftOut(
  file: Pick<ChangedFile, 'path' | 'status'>,
  leftOut: ReadonlySet<string>,
): boolean {
  return leftOut.has(changeEntryKey(file)) || leftOut.has(file.path)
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
  const out = new Set(leftOut)
  return committable(files).filter((file) => !isFileLeftOut(file, out))
}

/**
 * The entry keys to leave out so that only `only` is ticked; with none given, every file is ticked.
 * Conflicted files are not listed, since they cannot be ticked anyway.
 */
export function leftOutExcept(
  files: readonly ChangedFile[],
  only: readonly string[] | null,
): string[] {
  if (only === null) return []
  const keep = new Set(only)
  return committable(files)
    .filter((file) => !keep.has(file.path) && !keep.has(changeEntryKey(file)))
    .map(changeEntryKey)
}

export type TickState = 'all' | 'some' | 'none'

/** How the check box above the list reads: all of the files ticked, some or none. */
export function tickState(files: readonly ChangedFile[], leftOut: readonly string[]): TickState {
  const all = committable(files).length
  const ticked = tickedFiles(files, leftOut).length
  return ticked === 0 ? 'none' : ticked === all ? 'all' : 'some'
}

/** `leftOut` with `key` ticked or left out. */
export function toggled(leftOut: readonly string[], key: string, ticked: boolean): string[] {
  const rest = leftOut.filter((other) => other !== key)
  return ticked ? rest : [...rest, key]
}

/** `leftOut` after the ticked files were committed: only entries that are still changed stay in. */
export function afterCommit(
  files: readonly ChangedFile[],
  leftOut: readonly string[],
  committed: readonly string[],
): string[] {
  const done = new Set(committed)
  const remaining = new Set(
    files
      .filter((file) => !done.has(file.path) && !done.has(changeEntryKey(file)))
      .flatMap((file) => [file.path, changeEntryKey(file)]),
  )
  return leftOut.filter((key) => remaining.has(key))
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
