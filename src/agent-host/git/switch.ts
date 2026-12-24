// Host-side branch switching, remote-tracking checkout, stash-and-switch recovery, overwrite file
// extraction, and new-worktree branch creation.

import { realpath } from 'node:fs/promises'
import { MAX_BRANCH_LENGTH } from '@shared/branch-name'
import { MAX_BRANCH_NAME_LENGTH, type ChangedFile } from '@shared/git'
import {
  switchBranchNameProblem,
  type SwitchBranchFailure,
  type SwitchBranchOptions,
  type SwitchBranchSyntaxProblem,
  type SwitchOverwriteFile,
} from '@shared/git-switch'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { canonicalizePath } from '../paths'
import { failureText, GIT_TIMEOUT_MS, type Exec } from './exec'
import { logOf, SWITCH_TIMEOUT_MS } from './operations'
import { stashApply, stashDrop, stashPush } from './stash'

const PLATFORM = process.platform as Platform

const UNTRACKED_OVERWRITE_HEADER_RE =
  /untracked working tree files would be (?:overwritten|removed) by (?:checkout|switch|merge):/i
const TRACKED_OVERWRITE_HEADER_RE =
  /would be (?:overwritten|removed) by (?:checkout|switch|merge):/i
const OVERWRITE_STOP_RE = /^(?:please\b|aborting\b|error:|fatal:|hint:|updating files:|branch\b)/i
const WORKTREE_USED_RE = /'([^']+)' is already (?:used by worktree|checked out) at '([^']+)'/i

export interface ParsedOverwriteEntry {
  path: string
  untracked: boolean
}

export interface ParsedOverwriteError {
  files: ParsedOverwriteEntry[]
  hasUntracked: boolean
}

/** Decodes a C-quoted git path (including UTF-8 octal escapes) if git emitted one. */
function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw
  const inner = raw.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (ch !== '\\' || i + 1 >= inner.length) {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b)
      continue
    }
    const next = inner[i + 1]!
    if (next >= '0' && next <= '7' && i + 3 < inner.length) {
      const oct = inner.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8))
        i += 3
        continue
      }
    }
    const escaped: Record<string, number> = {
      '"': 0x22,
      '\\': 0x5c,
      a: 0x07,
      b: 0x08,
      f: 0x0c,
      n: 0x0a,
      r: 0x0d,
      t: 0x09,
      v: 0x0b,
    }
    const code = escaped[next]
    if (code !== undefined) {
      bytes.push(code)
      i += 1
    } else {
      for (const b of Buffer.from(next, 'utf8')) bytes.push(b)
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/**
 * Extracts tracked and untracked file paths that Git reported would be overwritten or removed by
 * `git switch` / `git checkout`. Handles both blocks appearing together in one error output.
 */
export function parseSwitchOverwriteError(log: string): ParsedOverwriteError {
  const entries = new Map<string, ParsedOverwriteEntry>()
  let mode: 'tracked' | 'untracked' | null = null

  for (const rawLine of log.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (UNTRACKED_OVERWRITE_HEADER_RE.test(trimmed)) {
      mode = 'untracked'
      continue
    }
    if (TRACKED_OVERWRITE_HEADER_RE.test(trimmed)) {
      mode = 'tracked'
      continue
    }
    if (mode === null) continue
    if (trimmed === '' || OVERWRITE_STOP_RE.test(trimmed) || !/^\s+/.test(rawLine)) {
      mode = null
      continue
    }
    const filePath = unquoteGitPath(trimmed)
    const existing = entries.get(filePath)
    if (!existing) {
      entries.set(filePath, { path: filePath, untracked: mode === 'untracked' })
    } else if (mode === 'untracked') {
      existing.untracked = true
    }
  }

  const files = [...entries.values()]
  return {
    files,
    hasUntracked: files.some((file) => file.untracked),
  }
}

/** Extracts the branch name and worktree path when Git refuses a switch due to another worktree. */
export function parseWorktreeUsedError(log: string): { branch: string; worktree: string } | null {
  const match = WORKTREE_USED_RE.exec(log)
  if (!match) return null
  return { branch: match[1]!, worktree: match[2]! }
}

/** Matches overwritten paths against working-tree `ChangedFile` stats (status and +/- line counts). */
export function enrichOverwriteFiles(
  parsed: readonly ParsedOverwriteEntry[],
  changes: readonly ChangedFile[],
): SwitchOverwriteFile[] {
  const byPath = new Map<string, ChangedFile>()
  for (const change of changes) {
    if (!byPath.has(change.path)) byPath.set(change.path, change)
  }
  return parsed.map((entry) => {
    const match = byPath.get(entry.path)
    if (match) {
      return {
        path: entry.path,
        status: match.status,
        insertions: match.insertions,
        deletions: match.deletions,
        untracked: entry.untracked || match.status === 'untracked',
      }
    }
    return {
      path: entry.path,
      status: entry.untracked ? 'untracked' : 'modified',
      insertions: null,
      deletions: null,
      untracked: entry.untracked,
    }
  })
}

type HostBranchProblemKey = `worktree.branchProblem.${SwitchBranchSyntaxProblem}`

function problemKey(problem: SwitchBranchSyntaxProblem): HostBranchProblemKey {
  return `worktree.branchProblem.${problem}`
}

function invalidBranchError(
  branch: string,
  problem: SwitchBranchSyntaxProblem,
  maxLength: number,
): HostError {
  const reason = t(problemKey(problem), { max: maxLength })
  const data: SwitchBranchFailure = { reason: 'invalidBranchName', branch, problem }
  return invalidParams(t('worktree.unusableBranch', { name: branch, reason }), data)
}

function checkRemoteName(remote: string): string {
  if (
    remote === '' ||
    remote.startsWith('-') ||
    remote.includes('..') ||
    remote.includes('@{') ||
    // eslint-disable-next-line no-control-regex
    /[\s\x00-\x1f\x7f~^:?*[\\]/.test(remote)
  ) {
    throw invalidParams(t('git.unusableRemote', { remote }))
  }
  return remote
}

async function readTopStashOid(exec: Exec, root: string): Promise<string | null> {
  const res = await exec('git', ['rev-parse', '--verify', '--quiet', 'refs/stash'], {
    cwd: root,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (res.failure !== null || res.code !== 0) return null
  const oid = res.stdout.trim()
  return oid === '' ? null : oid
}

async function canonicalWorktreePath(rawPath: string): Promise<string> {
  try {
    return await canonicalizePath(rawPath, PLATFORM, realpath)
  } catch {
    return rawPath
  }
}

function stashedThenFailedError(
  branch: string,
  stashRef: string | null,
  stashOid: string | null,
  detail: string,
): HostError {
  const where = stashRef ?? 'stash'
  const summary =
    detail.split('\n').find((line) => /^(?:fatal|error):/i.test(line.trim())) ?? detail
  const message = t('git.switchStashedThenFailed', {
    stash: where,
    branch,
    detail: summary.trim(),
  })
  const data: SwitchBranchFailure = {
    reason: 'stashedThenFailed',
    branch,
    stashRef,
    stashOid,
    detail,
  }
  return new HostError('git_error', message, data)
}

export interface ExecuteSwitchBranchParams extends SwitchBranchOptions {
  branch: string
  create: boolean
  /** Whether the working tree currently has uncommitted changes (staged, unstaged, or untracked). */
  hasChanges?: boolean
  /** Whether the working tree currently has untracked files. */
  hasUntracked?: boolean
  /** True when the repository has no commits yet (unborn HEAD). */
  unborn?: boolean
  /** Lazy reader called only when Git refuses to overwrite local changes. */
  readChanges?: () => Promise<ChangedFile[]>
}

export interface ExecuteSwitchBranchResult {
  log: string
  stashed: boolean
  stashRef: string | null
  stashOid: string | null
}

/**
 * Switches to a local branch, checks out a remote-only branch with upstream tracking, or creates
 * a new branch from HEAD (optionally stashing uncommitted changes first).
 *
 * Security & recovery guarantees:
 * - Rejects invalid branch names and option-like remote names before spawning Git.
 * - Verifies remote-tracking targets exist before stashing so a bad target never stashes needlessly.
 * - When stashing succeeds and switching fails afterwards, throws a structured `stashedThenFailed`
 *   error explaining that the user's changes remain safely in the stash.
 * - When switching would overwrite local changes, returns structured `localChanges` with enriched
 *   file paths and diff stats.
 * - When a branch is checked out in another worktree, returns structured `usedByWorktree`.
 */
export async function executeSwitchBranch(
  exec: Exec,
  root: string,
  params: ExecuteSwitchBranchParams,
): Promise<ExecuteSwitchBranchResult> {
  const { branch, create } = params
  const branchProblem = switchBranchNameProblem(branch, MAX_BRANCH_NAME_LENGTH)
  if (branchProblem !== null) {
    throw invalidBranchError(branch, branchProblem, MAX_BRANCH_NAME_LENGTH)
  }

  let remoteRef: string | null = null
  if (params.remote !== undefined) {
    if (create) throw invalidParams(t('git.createWithRemote'))
    const remote = checkRemoteName(params.remote)
    const remoteBranch = params.remoteBranch ?? branch
    const remoteBranchProblem = switchBranchNameProblem(remoteBranch, MAX_BRANCH_NAME_LENGTH)
    if (remoteBranchProblem !== null) {
      throw invalidBranchError(remoteBranch, remoteBranchProblem, MAX_BRANCH_NAME_LENGTH)
    }
    remoteRef = `refs/remotes/${remote}/${remoteBranch}`
    const verify = await exec(
      'git',
      ['rev-parse', '--verify', '--quiet', `${remoteRef}^{commit}`],
      {
        cwd: root,
        timeoutMs: GIT_TIMEOUT_MS,
      },
    )
    if (verify.failure !== null || verify.code !== 0) {
      throw invalidParams(t('git.remoteBranchNotFound', { remote, branch: remoteBranch }))
    }
  }

  const shouldStash =
    params.stash === true || (create && params.bringChanges === false && params.hasChanges === true)

  let stashed = false
  let stashRef: string | null = null
  let stashOid: string | null = null
  let stashLog = ''

  if (shouldStash) {
    if (params.unborn) throw new Error(t('git.stashNoCommits'))
    const includeUntracked = params.includeUntracked ?? params.hasUntracked ?? false
    stashLog = await stashPush(exec, root, {
      ...(params.stashMessage !== undefined ? { message: params.stashMessage } : {}),
      ...(includeUntracked ? { includeUntracked: true } : {}),
    })
    stashed = true
    stashRef = 'stash@{0}'
    stashOid = await readTopStashOid(exec, root)
  }

  const args =
    remoteRef !== null
      ? ['-c', 'core.quotepath=false', 'switch', '--track', '--create', branch, remoteRef]
      : create
        ? ['-c', 'core.quotepath=false', 'switch', '--create', branch]
        : ['-c', 'core.quotepath=false', 'switch', '--no-guess', branch]

  const result = await exec('git', args, { cwd: root, timeoutMs: SWITCH_TIMEOUT_MS })
  const switchLog = logOf(result)
  const combinedLog = [stashLog, switchLog].filter(Boolean).join('\n')

  if (result.failure === 'timeout') {
    const detail = `git switch timed out after ${SWITCH_TIMEOUT_MS / 1000} s\n${switchLog}`.trim()
    if (stashed) throw stashedThenFailedError(branch, stashRef, stashOid, detail)
    throw new Error(detail)
  }

  if (result.failure !== null || result.code !== 0) {
    const detail = switchLog || failureText(result)
    if (stashed) {
      throw stashedThenFailedError(branch, stashRef, stashOid, detail)
    }

    const overwrite = parseSwitchOverwriteError(detail)
    if (overwrite.files.length > 0) {
      const changes = (await params.readChanges?.().catch(() => [])) ?? []
      const files = enrichOverwriteFiles(overwrite.files, changes)
      const data: SwitchBranchFailure = {
        reason: 'localChanges',
        branch,
        files,
        hasUntracked: overwrite.hasUntracked || files.some((file) => file.untracked),
      }
      throw new HostError('conflict', detail, data)
    }

    const used = parseWorktreeUsedError(detail)
    if (used !== null) {
      const worktree = await canonicalWorktreePath(used.worktree)
      const data: SwitchBranchFailure = {
        reason: 'usedByWorktree',
        branch: used.branch,
        worktree,
      }
      throw new HostError('conflict', detail, data)
    }

    throw new Error(detail)
  }

  return { log: combinedLog, stashed, stashRef, stashOid }
}

export interface CreateBranchWorktreeParams {
  branch: string
  bringChanges: boolean
  hasChanges: boolean
  hasUntracked: boolean
  unborn: boolean
  stashMessage?: string
  createWorktree: (branch: string) => Promise<{ path: string; branch: string }>
}

export interface CreateBranchWorktreeOutcome {
  worktree: { path: string; branch: string }
  log: string
  stashApplyFailed?: string
  stashRef?: string | null
}

/**
 * Creates a new branch in a fresh linked worktree. When `bringChanges` is true and the current
 * working tree has uncommitted changes, stashes them first, creates the worktree, applies the
 * stash inside the new worktree, and only drops the stash after a clean apply. Any failure after
 * stashing reports that the changes remain safely in the stash.
 */
export async function createBranchInWorktree(
  exec: Exec,
  root: string,
  params: CreateBranchWorktreeParams,
): Promise<CreateBranchWorktreeOutcome> {
  const problem = switchBranchNameProblem(params.branch, MAX_BRANCH_LENGTH)
  if (problem !== null) {
    throw invalidBranchError(params.branch, problem, MAX_BRANCH_LENGTH)
  }
  if (params.unborn) {
    throw invalidParams(t('worktree.repoUnborn', { path: root }))
  }
  // Check whether the requested branch already exists before stashing so we never stash needlessly.
  const existingBranch = await exec(
    'git',
    ['show-ref', '--verify', '--quiet', `refs/heads/${params.branch}`],
    {
      cwd: root,
      timeoutMs: GIT_TIMEOUT_MS,
    },
  )
  if (existingBranch.failure === null && existingBranch.code === 0) {
    throw invalidParams(t('git.branchAlreadyExists', { branch: params.branch }))
  }

  let stashed = false
  let stashRef: string | null = null
  let stashOid: string | null = null
  const logs: string[] = []

  if (params.bringChanges && params.hasChanges) {
    const pushed = await stashPush(exec, root, {
      ...(params.stashMessage !== undefined ? { message: params.stashMessage } : {}),
      ...(params.hasUntracked ? { includeUntracked: true } : {}),
    })
    if (pushed) logs.push(pushed)
    stashed = true
    stashRef = 'stash@{0}'
    stashOid = await readTopStashOid(exec, root)
  }

  let created: { path: string; branch: string }
  try {
    created = await params.createWorktree(params.branch)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (stashed) {
      throw stashedThenFailedError(params.branch, stashRef, stashOid, detail)
    }
    throw error
  }

  if (stashed && stashRef !== null) {
    try {
      const applied = await stashApply(exec, created.path, stashRef, stashOid ?? undefined)
      if (applied) logs.push(applied)
      // Drop the temporary stash only after it applied cleanly to the new worktree.
      await stashDrop(exec, created.path, stashRef, stashOid ?? undefined).catch(() => {})
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        worktree: created,
        log: logs.join('\n'),
        stashApplyFailed: detail,
        stashRef,
      }
    }
  }

  return { worktree: created, log: logs.join('\n') }
}
