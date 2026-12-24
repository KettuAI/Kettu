// Commit-level git operations: branching from a commit, local tagging, cherry-pick, revert,
// and continuing or aborting a stopped cherry-pick or revert.

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  GIT_CHANGES_LIMIT,
  isValidBranchName,
  isValidTagName,
  MAX_COMMIT_ACTION_OIDS,
  MAX_TAG_MESSAGE_LENGTH,
  type ChangedFile,
  type GitCommitActionFailure,
  type GitCommitActionResult,
  type GitOperation,
  type GitResumableOperation,
  type GitStatus,
} from '@shared/git'
import type { GitServiceApi } from './api'
import { HostError } from '../errors'
import { t } from '../i18n'
import {
  commandFailureText,
  expectOk,
  failureText,
  GIT_TIMEOUT_MS,
  type Exec,
  type ExecResult,
} from './exec'
import { COMMIT_TIMEOUT_MS, logOf, SWITCH_TIMEOUT_MS } from './operations'
import { parseNameStatus, parseNumstat, withLineCounts } from './parse'
import { countUntrackedFileLines, UNTRACKED_LINE_COUNT_LIMIT } from './untracked-lines'

const COMMIT_OID_RE = /^[0-9a-f]{4,64}$/i
const FULL_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

const OVERWRITE_BLOCK_HEADER_RE =
  /^error:\s+(?:Your local changes to the following files would be overwritten by (?:checkout|merge|cherry-pick|revert)|The following untracked working tree files would be (?:overwritten|removed) by (?:checkout|merge|cherry-pick|revert)|Updating the following directories would lose untracked files in them):$/i

const OVERWRITE_SINGLE_FILE_RE =
  /^error:\s+(?:Untracked working tree file '([^']+)' would be overwritten by |Entry '([^']+)' (?:not uptodate\. Cannot merge\.|would be overwritten by ))/i

const STAGED_CHANGES_BLOCKED_RE =
  /your local changes would be overwritten by (?:cherry-pick|revert)\b|cannot (?:cherry-pick|revert):\s*Your index contains uncommitted changes\b/i

const EMPTY_OPERATION_RE =
  /The previous (?:cherry-pick|revert) is now empty|nothing to commit, working tree clean/i

/** Environment that keeps git from launching an interactive editor during revert or --continue. */
const NON_INTERACTIVE_EDITOR_ENV: NodeJS.ProcessEnv = { GIT_EDITOR: 'true' }

export interface CommitActionOutcome {
  log: string
  conflicted: boolean
  conflicts: string[]
}

/** Validates an abbreviated or full hex commit id before it ever reaches git. */
export function checkCommitOid(oid: string): string {
  if (!COMMIT_OID_RE.test(oid)) {
    throw new HostError('invalid_params', t('git.unusableCommitId', { oid }))
  }
  return oid
}

/** Validates a new local branch name against git ref-format rules and leading dashes. */
export function checkNewBranchName(branch: string): string {
  if (!isValidBranchName(branch)) {
    throw new HostError('invalid_params', t('git.unusableBranch', { branch }))
  }
  return branch
}

/** Validates a local tag name against git ref-format rules and leading dashes. */
export function checkNewTagName(name: string): string {
  if (!isValidTagName(name)) {
    throw new HostError('invalid_params', t('git.unusableTag', { tag: name }))
  }
  return name
}

/** Validates an optional tag message; blank input normalizes to a lightweight tag (`undefined`). */
export function checkTagMessage(message: string | undefined): string | undefined {
  if (message === undefined) return undefined
  if (message.length > MAX_TAG_MESSAGE_LENGTH || message.includes('\0')) {
    throw new HostError('invalid_params', t('git.unusableTagMessage'))
  }
  return message.trim() === '' ? undefined : message
}

/**
 * Extracts repository-relative file paths that git reported would be overwritten or could not be
 * reset because of local modifications. Deduplicates while preserving git's order.
 */
export function parseOverwrittenFiles(stderr: string): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  const add = (path: string): void => {
    if (path === '' || path === '...' || seen.has(path)) return
    seen.add(path)
    files.push(path)
  }

  let inList = false
  for (const rawLine of stderr.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (inList) {
      if (line.startsWith('\t')) {
        add(line.slice(1))
        continue
      }
      inList = false
    }
    if (OVERWRITE_BLOCK_HEADER_RE.test(line.trim())) {
      inList = true
      continue
    }
    const single = OVERWRITE_SINGLE_FILE_RE.exec(line.trim())
    if (single) {
      add(single[1] ?? single[2] ?? '')
    }
  }
  return files
}

/** True when git refused cherry-pick or revert for staged changes without listing file paths. */
export function isStagedChangesBlockedMessage(stderr: string): boolean {
  return STAGED_CHANGES_BLOCKED_RE.test(stderr)
}

/** True when git stopped a cherry-pick or revert because the resulting commit is empty. */
export function isEmptyOperationMessage(output: string): boolean {
  return EMPTY_OPERATION_RE.test(output)
}

function formatOverwrittenList(files: readonly string[]): string {
  const preview = files.slice(0, 5).join(', ')
  return files.length > 5 ? `${preview} (+${files.length - 5})` : preview
}

function fail(
  code: 'conflict' | 'not_found',
  message: string,
  data: GitCommitActionFailure,
): HostError {
  return new HostError(code, message, data)
}

function overwrittenError(files: string[], log: string): HostError {
  return fail('conflict', t('git.wouldOverwrite', { files: formatOverwrittenList(files) }), {
    reason: 'would-overwrite',
    files,
    log,
  })
}

export async function resolveCommitOid(exec: Exec, root: string, rawOid: string): Promise<string> {
  const oid = checkCommitOid(rawOid)
  const result = await exec('git', ['rev-parse', '--verify', '--quiet', `${oid}^{commit}`], {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (result.failure !== null) {
    throw new Error(commandFailureText('git rev-parse', result))
  }
  const resolved = result.stdout.trim().toLowerCase()
  if (result.code !== 0 || !FULL_OID_RE.test(resolved)) {
    throw fail('not_found', t('git.commitNotFound', { oid }), {
      reason: 'commit-not-found',
      oid,
    })
  }
  return resolved
}

async function refExists(exec: Exec, root: string, fullRef: string): Promise<boolean> {
  const result = await exec('git', ['show-ref', '--verify', '--quiet', fullRef], {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (result.failure !== null) {
    throw new Error(commandFailureText('git show-ref', result))
  }
  if (result.code === 0) return true
  if (result.code === 1) return false
  throw new Error(commandFailureText('git show-ref', result))
}

async function readCommitParents(exec: Exec, root: string, resolvedOid: string): Promise<string[]> {
  const result = await exec(
    'git',
    ['show', '-s', '--no-show-signature', '--format=%P', resolvedOid],
    { cwd: root, timeoutMs: GIT_TIMEOUT_MS },
  )
  if (result.failure !== null || result.code !== 0) {
    throw new Error(commandFailureText('git show', result))
  }
  const line = result.stdout.trim()
  return line === '' ? [] : line.split(/\s+/).filter(Boolean)
}

async function isCommitAncestorOfHead(
  exec: Exec,
  root: string,
  resolvedOid: string,
): Promise<boolean> {
  const result = await exec('git', ['merge-base', '--is-ancestor', resolvedOid, 'HEAD'], {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (result.failure !== null) {
    throw new Error(commandFailureText('git merge-base', result))
  }
  if (result.code === 0) return true
  if (result.code === 1) return false
  throw new Error(commandFailureText('git merge-base', result))
}

async function readUnmergedFiles(exec: Exec, root: string): Promise<string[]> {
  const result = await exec('git', ['-c', 'core.quotepath=false', 'ls-files', '--unmerged', '-z'], {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (result.failure !== null || result.code !== 0) {
    throw new Error(commandFailureText('git ls-files', result))
  }
  const files: string[] = []
  const seen = new Set<string>()
  for (const record of result.stdout.split('\0')) {
    if (record === '') continue
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const file = record.slice(tab + 1)
    if (file !== '' && !seen.has(file)) {
      seen.add(file)
      files.push(file)
    }
  }
  return files
}

async function readStagedFiles(exec: Exec, root: string): Promise<string[]> {
  const diff = await exec(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '-z', 'HEAD', '--'],
    { cwd: root, timeoutMs: GIT_TIMEOUT_MS },
  )
  if (diff.failure === null && diff.code === 0) {
    return [...new Set(diff.stdout.split('\0').filter(Boolean))]
  }
  const fallback = await exec('git', ['-c', 'core.quotepath=false', 'ls-files', '--cached', '-z'], {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (fallback.failure === null && fallback.code === 0) {
    return [...new Set(fallback.stdout.split('\0').filter(Boolean))]
  }
  return []
}

async function hasOperationHead(gitDir: string, kind: GitResumableOperation): Promise<boolean> {
  const file = kind === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD'
  try {
    await stat(join(gitDir, file))
    return true
  } catch {
    return false
  }
}

async function hasSequencer(gitDir: string): Promise<boolean> {
  try {
    await stat(join(gitDir, 'sequencer', 'todo'))
    return true
  } catch {
    return false
  }
}

/**
 * Resolves one or more raw commit OIDs, deduplicates them, and orders them topologically
 * (breaking ties by commit timestamp via `git rev-list --date-order`) so cherry-pick always runs
 * oldest-to-newest and revert always runs newest-to-oldest regardless of selection click order.
 */
export async function orderCommitOids(
  exec: Exec,
  root: string,
  raw: string | readonly string[],
  order: 'oldest-first' | 'newest-first',
): Promise<string[]> {
  const input = typeof raw === 'string' ? [raw] : [...raw]
  if (input.length === 0 || input.length > MAX_COMMIT_ACTION_OIDS) {
    throw new HostError(
      'invalid_params',
      `oids must contain 1 to ${MAX_COMMIT_ACTION_OIDS} commit ids`,
    )
  }
  // Resolve sequentially so the first invalid or missing commit is reported deterministically.
  const unique: string[] = []
  const seen = new Set<string>()
  for (const rawOid of input) {
    const resolved = await resolveCommitOid(exec, root, rawOid)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      unique.push(resolved)
    }
  }
  if (unique.length <= 1) return unique

  const filterOrdered = (stdout: string): string[] => {
    const out: string[] = []
    const added = new Set<string>()
    for (const rawLine of stdout.split(/\r?\n/)) {
      const oid = rawLine.trim().toLowerCase()
      if (oid === '' || !seen.has(oid) || added.has(oid)) continue
      added.add(oid)
      out.push(oid)
    }
    return out
  }

  let newestFirst: string[] | null = null
  const mergeBase = await exec('git', ['merge-base', '--octopus', ...unique], {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (mergeBase.failure === null && mergeBase.code === 0) {
    const baseOid = mergeBase.stdout.trim().toLowerCase()
    if (FULL_OID_RE.test(baseOid)) {
      const baseParents = await readCommitParents(exec, root, baseOid)
      const stopArgs = baseParents.map((parent) => `^${parent}`)
      const bounded = await exec('git', ['rev-list', '--date-order', ...unique, ...stopArgs], {
        cwd: root,
        timeoutMs: GIT_TIMEOUT_MS,
      })
      if (bounded.failure === null && bounded.code === 0) {
        const ordered = filterOrdered(bounded.stdout)
        if (ordered.length === unique.length) newestFirst = ordered
      }
    }
  }

  if (newestFirst === null) {
    const unbounded = await exec('git', ['rev-list', '--date-order', ...unique], {
      cwd: root,
      timeoutMs: GIT_TIMEOUT_MS,
    })
    if (unbounded.failure !== null || unbounded.code !== 0) {
      throw new Error(commandFailureText('git rev-list', unbounded))
    }
    newestFirst = filterOrdered(unbounded.stdout)
    for (const oid of unique) {
      if (!newestFirst.includes(oid)) newestFirst.push(oid)
    }
  }

  return order === 'newest-first' ? newestFirst : [...newestFirst].reverse()
}

function timeoutOrError(command: string, timeoutMs: number, result: ExecResult): Error {
  const log = logOf(result)
  if (result.failure === 'timeout') {
    return new Error(`git ${command} timed out after ${timeoutMs / 1000} s\n${log}`.trim())
  }
  return new Error(log || failureText(result))
}

/**
 * Resolves and validates the in-progress cherry-pick or revert operation before continuing or
 * aborting it; refuses when no operation is active, it is a merge/rebase, or it changed since
 * the caller checked.
 */
export function resolveResumableOperation(
  operation: GitStatus['operation'],
  expected?: GitResumableOperation,
): GitResumableOperation {
  if (operation === null) {
    throw fail('conflict', t('git.noOperationInProgress'), { reason: 'no-operation' })
  }
  if (operation.kind !== 'cherry-pick' && operation.kind !== 'revert') {
    throw fail('conflict', t('git.unsupportedOperation', { operation: operation.kind }), {
      reason: 'unsupported-operation',
    })
  }
  if (expected !== undefined && operation.kind !== expected) {
    throw fail('conflict', t('git.operationChanged'), { reason: 'operation-changed' })
  }
  return operation.kind
}

/**
 * Creates a new local branch pointing at commit `from`. Switches to it unless `checkout` is false,
 * refusing with the exact file list if uncommitted changes would be overwritten.
 */
export async function createBranchFromCommit(
  exec: Exec,
  root: string,
  rawBranch: string,
  rawFrom: string,
  checkout = true,
): Promise<string> {
  const branch = checkNewBranchName(rawBranch)
  const resolvedOid = await resolveCommitOid(exec, root, rawFrom)
  if (await refExists(exec, root, `refs/heads/${branch}`)) {
    throw fail('conflict', t('git.branchAlreadyExists', { branch }), {
      reason: 'branch-exists',
      branch,
    })
  }

  const args = checkout
    ? ['-c', 'core.quotepath=false', 'switch', '--no-track', '--create', branch, resolvedOid]
    : ['-c', 'core.quotepath=false', 'branch', '--no-track', '--', branch, resolvedOid]
  const result = await exec('git', args, { cwd: root, timeoutMs: SWITCH_TIMEOUT_MS })
  const log = logOf(result)
  if (result.failure === null && result.code === 0) return log

  if (result.failure === null) {
    const overwritten = parseOverwrittenFiles(result.stderr)
    if (overwritten.length > 0) throw overwrittenError(overwritten, log)
  }
  throw timeoutOrError(checkout ? 'switch' : 'branch', SWITCH_TIMEOUT_MS, result)
}

/**
 * Creates a local tag on commit `oid` (lightweight when `message` is omitted or blank, annotated
 * otherwise). Never overwrites an existing tag and never pushes to a remote.
 */
export async function createTagOnCommit(
  exec: Exec,
  root: string,
  rawName: string,
  rawOid: string,
  rawMessage?: string,
): Promise<string> {
  const name = checkNewTagName(rawName)
  const message = checkTagMessage(rawMessage)
  const resolvedOid = await resolveCommitOid(exec, root, rawOid)
  if (await refExists(exec, root, `refs/tags/${name}`)) {
    throw fail('conflict', t('git.tagAlreadyExists', { tag: name }), {
      reason: 'tag-exists',
      tag: name,
    })
  }

  const args =
    message === undefined
      ? ['tag', '--', name, resolvedOid]
      : ['tag', '-a', '--cleanup=whitespace', `--message=${message}`, '--', name, resolvedOid]
  const result = await exec('git', args, { cwd: root, timeoutMs: SWITCH_TIMEOUT_MS })
  const log = logOf(result)
  if (result.failure === null && result.code === 0) return log
  throw timeoutOrError('tag', SWITCH_TIMEOUT_MS, result)
}

async function runCommitOperation(
  exec: Exec,
  root: string,
  gitDir: string,
  kind: GitResumableOperation,
  resolvedOids: readonly string[],
): Promise<CommitActionOutcome> {
  const args =
    kind === 'cherry-pick'
      ? ['-c', 'core.quotepath=false', 'cherry-pick', ...resolvedOids]
      : ['-c', 'core.quotepath=false', 'revert', '--no-edit', ...resolvedOids]
  const result = await exec('git', args, {
    cwd: root,
    timeoutMs: COMMIT_TIMEOUT_MS,
    env: NON_INTERACTIVE_EDITOR_ENV,
  })
  const log = logOf(result)
  if (result.failure === null && result.code === 0) {
    return { log, conflicted: false, conflicts: [] }
  }
  if (result.failure !== null) {
    throw timeoutOrError(kind, COMMIT_TIMEOUT_MS, result)
  }

  if (await hasOperationHead(gitDir, kind)) {
    const conflicts = await readUnmergedFiles(exec, root)
    if (conflicts.length > 0) {
      return { log, conflicted: true, conflicts }
    }
    if (isEmptyOperationMessage(log)) {
      await exec('git', ['-c', 'core.quotepath=false', kind, '--abort'], {
        cwd: root,
        timeoutMs: SWITCH_TIMEOUT_MS,
      })
      throw fail(
        'conflict',
        t(kind === 'cherry-pick' ? 'git.emptyCherryPick' : 'git.emptyRevert'),
        { reason: 'empty', oid: resolvedOids[0], log },
      )
    }
  }

  let overwritten = parseOverwrittenFiles(result.stderr)
  if (overwritten.length === 0 && isStagedChangesBlockedMessage(result.stderr)) {
    overwritten = await readStagedFiles(exec, root)
  }
  // Multi-commit cherry-pick/revert leaves `.git/sequencer/` (and any earlier commits in the batch)
  // when a later commit fails with would-overwrite; abort cleanly back to the pre-batch state.
  if (await hasSequencer(gitDir)) {
    await exec('git', ['-c', 'core.quotepath=false', kind, '--abort'], {
      cwd: root,
      timeoutMs: SWITCH_TIMEOUT_MS,
    })
  }
  if (overwritten.length > 0) {
    throw overwrittenError(overwritten, log)
  }
  throw new Error(log || failureText(result))
}

/**
 * Cherry-picks one or more commits onto `HEAD` from oldest to newest, each as its own commit.
 * Refuses merge commits, commits already on the current branch, and uncommitted changes that would
 * be overwritten; stops cleanly on conflicts with sequencer state persisted for continue or abort.
 */
export async function cherryPickCommit(
  exec: Exec,
  root: string,
  gitDir: string,
  rawOids: string | readonly string[],
): Promise<CommitActionOutcome> {
  const ordered = await orderCommitOids(exec, root, rawOids, 'oldest-first')
  for (const resolvedOid of ordered) {
    const parents = await readCommitParents(exec, root, resolvedOid)
    if (parents.length > 1) {
      throw fail('conflict', t('git.mergeCommitNoCherryPick'), {
        reason: 'merge-commit',
        oid: resolvedOid,
      })
    }
    if (await isCommitAncestorOfHead(exec, root, resolvedOid)) {
      throw fail('conflict', t('git.commitAlreadyOnBranch'), {
        reason: 'already-on-branch',
        oid: resolvedOid,
      })
    }
  }
  return runCommitOperation(exec, root, gitDir, 'cherry-pick', ordered)
}

/**
 * Reverts one or more commits from newest to oldest, each as its own commit. Refuses merge commits
 * and uncommitted changes that would be overwritten; stops cleanly on conflicts.
 */
export async function revertCommit(
  exec: Exec,
  root: string,
  gitDir: string,
  rawOids: string | readonly string[],
): Promise<CommitActionOutcome> {
  const ordered = await orderCommitOids(exec, root, rawOids, 'newest-first')
  for (const resolvedOid of ordered) {
    const parents = await readCommitParents(exec, root, resolvedOid)
    if (parents.length > 1) {
      throw fail('conflict', t('git.mergeCommitNoRevert'), {
        reason: 'merge-commit',
        oid: resolvedOid,
      })
    }
  }
  return runCommitOperation(exec, root, gitDir, 'revert', ordered)
}

/**
 * Continues an in-progress cherry-pick or revert once all merge conflicts have been resolved and
 * marked in the index.
 */
export async function continueCommitOperation(
  exec: Exec,
  root: string,
  gitDir: string,
  kind: GitResumableOperation,
): Promise<CommitActionOutcome> {
  const remaining = await readUnmergedFiles(exec, root)
  if (remaining.length > 0) {
    throw fail('conflict', t('git.conflicts'), {
      reason: 'conflicts-remaining',
      files: remaining,
    })
  }

  const result = await exec('git', ['-c', 'core.quotepath=false', kind, '--continue'], {
    cwd: root,
    timeoutMs: COMMIT_TIMEOUT_MS,
    env: NON_INTERACTIVE_EDITOR_ENV,
  })
  const log = logOf(result)
  if (result.failure === null && result.code === 0) {
    return { log, conflicted: false, conflicts: [] }
  }
  if (result.failure !== null) {
    throw timeoutOrError(kind, COMMIT_TIMEOUT_MS, result)
  }

  if (await hasOperationHead(gitDir, kind)) {
    const conflicts = await readUnmergedFiles(exec, root)
    if (conflicts.length > 0) {
      return { log, conflicted: true, conflicts }
    }
    if (isEmptyOperationMessage(log)) {
      throw fail('conflict', t('git.operationEmptyContinue'), { reason: 'empty', log })
    }
  }
  let overwritten = parseOverwrittenFiles(result.stderr)
  if (overwritten.length === 0 && isStagedChangesBlockedMessage(result.stderr)) {
    overwritten = await readStagedFiles(exec, root)
  }
  if (overwritten.length > 0) {
    throw overwrittenError(overwritten, log)
  }
  throw new Error(log || failureText(result))
}

/**
 * Aborts an in-progress cherry-pick or revert, restoring the repository to the state before the
 * operation began (including previously uncommitted working-tree changes).
 */
export async function abortCommitOperation(
  exec: Exec,
  root: string,
  kind: GitResumableOperation,
): Promise<string> {
  const result = await exec('git', ['-c', 'core.quotepath=false', kind, '--abort'], {
    cwd: root,
    timeoutMs: SWITCH_TIMEOUT_MS,
  })
  const log = logOf(result)
  if (result.failure === null && result.code === 0) return log
  if (result.failure === null) {
    const overwritten = parseOverwrittenFiles(result.stderr)
    if (overwritten.length > 0) throw overwrittenError(overwritten, log)
  }
  throw timeoutOrError(kind, SWITCH_TIMEOUT_MS, result)
}

/**
 * Lists files differing between commit `rawOid` and the working tree, including untracked files
 * not present in the commit, capped at `GIT_CHANGES_LIMIT`.
 */
export async function readCommitToWorkingTreeFiles(
  exec: Exec,
  root: string,
  rawOid: string,
): Promise<ChangedFile[]> {
  const resolvedOid = await resolveCommitOid(exec, root, rawOid)
  const git = (args: readonly string[]): Promise<ExecResult> =>
    exec('git', args, { cwd: root, timeoutMs: GIT_TIMEOUT_MS })
  const [names, numbers, untracked] = await Promise.all([
    git(['diff', '--no-ext-diff', '-z', '-M', '--name-status', resolvedOid, '--']),
    git(['diff', '--no-ext-diff', '-z', '-M', '--numstat', resolvedOid, '--']),
    git(['ls-files', '--others', '--exclude-standard', '-z']),
  ])
  const tracked = withLineCounts(
    parseNameStatus(expectOk('git diff', names).stdout),
    parseNumstat(expectOk('git diff', numbers).stdout),
  )
  const files: ChangedFile[] = tracked.slice(0, GIT_CHANGES_LIMIT)
  const remaining = GIT_CHANGES_LIMIT - files.length
  if (remaining <= 0) return files

  const seen = new Set(files.map((file) => file.path))
  const untrackedPaths: string[] = []
  for (const path of expectOk('git ls-files', untracked).stdout.split('\0')) {
    if (!path || seen.has(path)) continue
    seen.add(path)
    untrackedPaths.push(path)
    if (untrackedPaths.length >= remaining) break
  }
  if (untrackedPaths.length === 0) return files

  const counts = await countUntrackedFileLines(root, untrackedPaths, {
    limit: UNTRACKED_LINE_COUNT_LIMIT,
  })
  for (const path of untrackedPaths) {
    const insertions = counts.get(path) ?? null
    files.push({
      path,
      oldPath: null,
      status: 'untracked',
      insertions,
      deletions: insertions === null ? null : 0,
    })
  }
  return files
}

/**
 * Lists files differing between commit `rawBase` and commit `rawHead`, capped at
 * `GIT_CHANGES_LIMIT`.
 */
export async function readCommitsDiffFiles(
  exec: Exec,
  root: string,
  rawBase: string,
  rawHead: string,
): Promise<ChangedFile[]> {
  const [resolvedBase, resolvedHead] = await Promise.all([
    resolveCommitOid(exec, root, rawBase),
    resolveCommitOid(exec, root, rawHead),
  ])
  const git = (args: readonly string[]): Promise<ExecResult> =>
    exec('git', args, { cwd: root, timeoutMs: GIT_TIMEOUT_MS })
  const [names, numbers] = await Promise.all([
    git(['diff', '--no-ext-diff', '-z', '-M', '--name-status', resolvedBase, resolvedHead, '--']),
    git(['diff', '--no-ext-diff', '-z', '-M', '--numstat', resolvedBase, resolvedHead, '--']),
  ])
  return withLineCounts(
    parseNameStatus(expectOk('git diff', names).stdout),
    parseNumstat(expectOk('git diff', numbers).stdout),
  ).slice(0, GIT_CHANGES_LIMIT)
}

export interface CommitActionsDeps {
  exec: Exec
  locked<T>(
    projectPath: string,
    run: (status: GitStatus) => Promise<T>,
  ): Promise<{ status: GitStatus; value: T }>
  exclusive(projectPath: string, run: (status: GitStatus) => Promise<string>): Promise<GitOperation>
  checkWorkingTree(status: GitStatus): string
  readRepo(projectPath: string): Promise<string>
}

export type CommitActionsApi = Pick<
  GitServiceApi,
  | 'createBranch'
  | 'createTag'
  | 'cherryPick'
  | 'revert'
  | 'continueOperation'
  | 'abortOperation'
  | 'compareWorkingTree'
  | 'compareCommits'
>

/** Binds commit-level write actions to the git service's per-repository lock and status checks. */
export function createCommitActions({
  exec,
  locked,
  exclusive,
  checkWorkingTree,
  readRepo,
}: CommitActionsDeps): CommitActionsApi {
  return {
    createBranch(projectPath, branch, from, checkout = true) {
      return exclusive(projectPath, (status) => {
        const root = checkout ? checkWorkingTree(status) : status.repo?.root
        if (!root) throw new Error(t('git.notRepository'))
        return createBranchFromCommit(exec, root, branch, from, checkout)
      })
    },

    createTag(projectPath, name, oid, message) {
      return exclusive(projectPath, (status) => {
        if (!status.repo) throw new Error(t('git.notRepository'))
        return createTagOnCommit(exec, status.repo.root, name, oid, message)
      })
    },

    cherryPick(projectPath, oid): Promise<GitCommitActionResult> {
      return locked(projectPath, (status) => {
        const root = checkWorkingTree(status)
        if (status.head.oid === null) {
          throw fail('conflict', t('git.noCommits'), { reason: 'no-commits' })
        }
        return cherryPickCommit(exec, root, status.repo!.gitDir, oid)
      }).then(({ status, value }) => ({ status, ...value }))
    },

    revert(projectPath, oid): Promise<GitCommitActionResult> {
      return locked(projectPath, (status) => {
        const root = checkWorkingTree(status)
        if (status.head.oid === null) {
          throw fail('conflict', t('git.noCommits'), { reason: 'no-commits' })
        }
        return revertCommit(exec, root, status.repo!.gitDir, oid)
      }).then(({ status, value }) => ({ status, ...value }))
    },

    continueOperation(projectPath, kind): Promise<GitCommitActionResult> {
      return locked(projectPath, (status) => {
        if (!status.repo) throw new Error(t('git.notRepository'))
        const active = resolveResumableOperation(status.operation, kind)
        return continueCommitOperation(exec, status.repo.root, status.repo.gitDir, active)
      }).then(({ status, value }) => ({ status, ...value }))
    },

    abortOperation(projectPath, kind) {
      return exclusive(projectPath, (status) => {
        if (!status.repo) throw new Error(t('git.notRepository'))
        const active = resolveResumableOperation(status.operation, kind)
        return abortCommitOperation(exec, status.repo.root, active)
      })
    },

    async compareWorkingTree(projectPath, oid) {
      const root = await readRepo(projectPath)
      return readCommitToWorkingTreeFiles(exec, root, oid)
    },

    async compareCommits(projectPath, base, head) {
      const root = await readRepo(projectPath)
      return readCommitsDiffFiles(exec, root, base, head)
    },
  }
}
