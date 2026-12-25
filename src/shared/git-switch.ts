// Shared contracts, structured failure payloads, and Git branch-name validation for the unified
// branch switcher and in-place branch creation flow.

import { MAX_BRANCH_LENGTH } from './branch-name'
import {
  MAX_BRANCH_NAME_LENGTH,
  type BranchInfo,
  type ChangeStatus,
  type GitOperation,
  type GitStatus,
} from './git'

/** A local branch enriched with merge state and recent checkout time when the host provides them. */
export interface DetailedBranchInfo extends BranchInfo {
  /** True when the branch is merged into the repository's default branch (never true for the default branch itself). */
  merged?: boolean
  /** Unix ms timestamp of the most recent checkout involving this branch from HEAD's reflog, if known. */
  lastUsedAt?: number | null
}

/** A file whose local changes would be overwritten by switching branches. */
export interface SwitchOverwriteFile {
  path: string
  status: ChangeStatus
  insertions: number | null
  deletions: number | null
  /** True when Git reported this path as an untracked working-tree file that would be overwritten. */
  untracked: boolean
}

/** Syntax problems Git refuses for a branch name, plus leading `-` option protection. */
export type SwitchBranchSyntaxProblem =
  | 'empty'
  | 'tooLong'
  | 'dash'
  | 'reserved'
  | 'space'
  | 'special'
  | 'dots'
  | 'atBrace'
  | 'emptyComponent'
  | 'endsDot'
  | 'componentDot'
  | 'componentLock'

/** All reasons a candidate new branch name cannot be created. */
export type SwitchBranchNameProblem = SwitchBranchSyntaxProblem | 'exists' | 'refConflict'

export type BranchNameCheckResult =
  | { ok: true }
  | { ok: false; problem: Exclude<SwitchBranchNameProblem, 'refConflict'> }
  | { ok: false; problem: 'refConflict'; conflictBranch: string }

/** Options accepted by host branch-switching operations. */
export interface SwitchBranchOptions {
  /** Remote name when checking out a remote-only branch (creates a local tracking branch). */
  remote?: string
  /** Remote branch name when it differs from the local branch name (defaults to `branch`). */
  remoteBranch?: string
  /** Stash uncommitted changes before switching; any failure afterwards reports the stash. */
  stash?: boolean
  /** Include untracked files when stashing before switching. */
  includeUntracked?: boolean
  /** Optional message saved on the stash entry. */
  stashMessage?: string
  /** When `create` is true, whether uncommitted changes follow to the new branch (defaults to true). */
  bringChanges?: boolean
}

/** RPC params for `git.switchBranch`. */
export interface SwitchBranchParams extends SwitchBranchOptions {
  projectPath: string
  branch: string
  create: boolean
}

/** RPC params for `git.createBranchWorktree`. */
export interface CreateBranchWorktreeParams {
  projectPath: string
  branch: string
  /** Optional commit id to cut the new worktree branch from; defaults to HEAD. */
  from?: string
  bringChanges?: boolean
  stashMessage?: string
}

/** RPC contract entries for branch switching and new-worktree branch creation. */
export interface GitSwitchContract {
  // Switches to a local/remote branch or creates one from HEAD, optionally stashing first.
  'git.switchBranch': { params: SwitchBranchParams; result: GitOperation }
  // Creates a new branch inside a fresh linked Git worktree, optionally moving uncommitted changes.
  'git.createBranchWorktree': {
    params: CreateBranchWorktreeParams
    result: CreateBranchWorktreeResult
  }
}

/** Result of creating a new branch inside a fresh linked Git worktree. */
export interface CreateBranchWorktreeResult {
  status: GitStatus
  log: string
  worktree: {
    path: string
    branch: string
  }
  /** Present when the worktree was created, but applying stashed changes into it did not complete cleanly. */
  stashApplyFailed?: string
  /** Stash reference still holding the uncommitted changes when `stashApplyFailed` is set. */
  stashRef?: string | null
}

/** Structured `HostError.data` returned when switching or creating a branch stops for a known reason. */
export type SwitchBranchFailure =
  | {
      reason: 'localChanges'
      branch: string
      files: SwitchOverwriteFile[]
      hasUntracked: boolean
    }
  | {
      reason: 'stashedThenFailed'
      branch: string
      stashRef: string | null
      stashOid: string | null
      detail: string
    }
  | {
      reason: 'usedByWorktree'
      branch: string
      worktree: string
    }
  | {
      reason: 'invalidBranchName'
      branch: string
      problem: SwitchBranchSyntaxProblem
    }

const SYNTAX_PROBLEMS: ReadonlySet<string> = new Set<SwitchBranchSyntaxProblem>([
  'empty',
  'tooLong',
  'dash',
  'reserved',
  'space',
  'special',
  'dots',
  'atBrace',
  'emptyComponent',
  'endsDot',
  'componentDot',
  'componentLock',
])

/**
 * Explains why `git check-ref-format --branch` (or leading-`-` option protection, or `maxLength`)
 * refuses `name`, or returns `null` when the name is syntactically valid.
 */
export function switchBranchNameProblem(
  name: string,
  maxLength: number = MAX_BRANCH_NAME_LENGTH,
): SwitchBranchSyntaxProblem | null {
  if (name === '') return 'empty'
  if (name.startsWith('-')) return 'dash'
  if (name === '@' || name === 'HEAD') return 'reserved'
  if (/\s/.test(name)) return 'space'
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f~^:?*[\\]/.test(name)) return 'special'
  if (name.includes('..')) return 'dots'
  if (name.includes('@{')) return 'atBrace'
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) return 'emptyComponent'
  if (name.endsWith('.')) return 'endsDot'
  for (const segment of name.split('/')) {
    if (segment.startsWith('.')) return 'componentDot'
    if (segment.endsWith('.lock')) return 'componentLock'
  }
  if (name.length > maxLength) return 'tooLong'
  return null
}

/**
 * Validates a candidate new branch name against Git's ref-format rules, length limits
 * (`100` for new worktrees, `250` otherwise), existing local branches, and Git's ref-hierarchy
 * file/directory conflicts (e.g. `feat` vs `feat/foo`).
 */
export function validateNewBranchName(
  rawName: string,
  existingBranches: readonly string[],
  options?: { newWorktree?: boolean; maxLength?: number },
): BranchNameCheckResult {
  const name = rawName.trim()
  const maxLength =
    options?.maxLength ?? (options?.newWorktree ? MAX_BRANCH_LENGTH : MAX_BRANCH_NAME_LENGTH)
  const syntax = switchBranchNameProblem(name, maxLength)
  if (syntax !== null) return { ok: false, problem: syntax }

  for (const existing of existingBranches) {
    if (existing === name) return { ok: false, problem: 'exists' }
  }
  for (const existing of existingBranches) {
    if (name.startsWith(`${existing}/`) || existing.startsWith(`${name}/`)) {
      return { ok: false, problem: 'refConflict', conflictBranch: existing }
    }
  }
  return { ok: true }
}

function isOverwriteFile(value: unknown): value is SwitchOverwriteFile {
  if (typeof value !== 'object' || value === null) return false
  const f = value as Record<string, unknown>
  return (
    typeof f.path === 'string' &&
    typeof f.status === 'string' &&
    (f.insertions === null || typeof f.insertions === 'number') &&
    (f.deletions === null || typeof f.deletions === 'number') &&
    typeof f.untracked === 'boolean'
  )
}

/** Type guard for structured `SwitchBranchFailure` payloads carried in `HostError.data`. */
export function isSwitchBranchFailure(value: unknown): value is SwitchBranchFailure {
  if (typeof value !== 'object' || value === null) return false
  const data = value as Record<string, unknown>
  if (typeof data.branch !== 'string' || typeof data.reason !== 'string') return false
  switch (data.reason) {
    case 'localChanges':
      return (
        Array.isArray(data.files) &&
        data.files.every(isOverwriteFile) &&
        typeof data.hasUntracked === 'boolean'
      )
    case 'stashedThenFailed':
      return (
        (data.stashRef === null || typeof data.stashRef === 'string') &&
        (data.stashOid === null || typeof data.stashOid === 'string') &&
        typeof data.detail === 'string'
      )
    case 'usedByWorktree':
      return typeof data.worktree === 'string'
    case 'invalidBranchName':
      return typeof data.problem === 'string' && SYNTAX_PROBLEMS.has(data.problem)
    default:
      return false
  }
}
