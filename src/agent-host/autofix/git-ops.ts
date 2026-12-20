import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { branchFormatProblem } from '@shared/branch-name'
import type { WorktreeInspection } from '@shared/git'
import type { Platform } from '@shared/platform'
import {
  commandFailureText,
  failureText,
  GIT_TIMEOUT_MS,
  type Exec,
  type ExecResult,
} from '../git/exec'
import { canonicalizePath, isAbsolutePath, isInside, samePath } from '../paths'
import type { WorktreeRecord } from '../storage'
import { resolveGitPath } from '../worktrees/git'

export const PROTECTED_BRANCHES = new Set(['main', 'master'])
const NOT_A_GIT_REPO_RE = /\bnot a git repository\b/i

export interface AutoFixWorktrees {
  create(
    projectPath: string,
    request: { base: string; text: string; singleRepository?: boolean },
  ): Promise<WorktreeRecord>
  inspect(projectPath: string, record: WorktreeRecord): Promise<WorktreeInspection>
  remove(
    projectPath: string,
    record: WorktreeRecord,
    options: { branch: 'keep' | 'delete'; expected: WorktreeInspection },
  ): Promise<{ branchDeleted?: boolean } | unknown>
}

export interface PreparedAutoFixWorkspace {
  workPath: string
  projectPath: string
  isolated: boolean
  worktreeRecord: WorktreeRecord | null
  headBranch: string
  baseBranch: string
  baseSha: string | null
}

function ok(result: ExecResult): boolean {
  return result.failure === null && result.code === 0
}

function assertValidBranchRef(branch: string, label: string): string {
  const trimmed = branch.trim()
  if (!trimmed || trimmed !== branch) {
    throw new Error(`Invalid PR ${label} branch for AutoFix: ${JSON.stringify(branch)}`)
  }
  const problem = branchFormatProblem(trimmed)
  if (problem !== null) {
    throw new Error(`Invalid PR ${label} branch for AutoFix (${problem}): ${trimmed}`)
  }
  return trimmed
}

function normalizePushTarget(
  headBranch: string,
  baseBranch: string,
): { head: string; base: string } {
  const head = assertValidBranchRef(headBranch, 'head')
  const base = assertValidBranchRef(baseBranch, 'base')
  if (head.toLowerCase() === base.toLowerCase() || PROTECTED_BRANCHES.has(head.toLowerCase())) {
    throw new Error(`Refusing AutoFix push to protected branch: ${head}`)
  }
  return { head, base }
}

/** Rejects unsafe, empty, flag-injected, refspec-injected, or protected push targets. */
export function assertSafePushTarget(headBranch: string, baseBranch: string): void {
  normalizePushTarget(headBranch, baseBranch)
}

/** Builds strictly non-force push arguments targeting the PR head branch only. */
export function buildNonForcePushArgs(headBranch: string, baseBranch: string): string[] {
  const { head } = normalizePushTarget(headBranch, baseBranch)
  return ['push', 'origin', '--', `HEAD:refs/heads/${head}`]
}

/** Identifies permanent permission, auth, conflict, or non-fast-forward errors that must halt AutoFix. */
export function classifyPermanentHaltReason(message: string): string | null {
  const lower = message.toLowerCase()
  if (
    lower.includes('permission denied') ||
    /\bhttp\s+403\b|\bstatus(?:\s+code)?\s*[:=]?\s*403\b|returned error:\s*403\b/i.test(message) ||
    lower.includes('authentication failed') ||
    lower.includes('protected branch')
  ) {
    return 'Permission or branch protection rejected AutoFix'
  }
  if (
    lower.includes('cross-repository') ||
    lower.includes('fork pull request') ||
    lower.includes('from a fork')
  ) {
    return 'Cross-repository (fork) pull requests are not supported by AutoFix'
  }
  if (
    lower.includes('non-fast-forward') ||
    lower.includes('fetch first') ||
    lower.includes('conflict')
  ) {
    return 'Branch diverged or has merge conflicts'
  }
  return null
}

async function git(
  exec: Exec,
  cwd: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<ExecResult> {
  return exec('git', args, { cwd, timeoutMs })
}

async function revParse(exec: Exec, cwd: string, ref: string): Promise<string | null> {
  const result = await git(exec, cwd, ['rev-parse', '--verify', '--quiet', ref])
  return ok(result) ? result.stdout.trim() || null : null
}

function workspaceGitError(command: string, cwd: string, result: ExecResult): Error {
  const detail = `${result.stderr}\n${result.message}`
  if (NOT_A_GIT_REPO_RE.test(detail)) {
    return new Error(`AutoFix workspace is not a Git repository (${cwd}): ${failureText(result)}`)
  }
  return new Error(commandFailureText(command, result))
}

async function readHeadSha(exec: Exec, cwd: string): Promise<string> {
  const result = await git(exec, cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (!ok(result)) {
    throw workspaceGitError('git rev-parse HEAD', cwd, result)
  }
  const sha = result.stdout.trim()
  if (!sha) {
    throw new Error(`AutoFix workspace has no readable HEAD commit (${cwd})`)
  }
  return sha
}

async function isDirty(exec: Exec, cwd: string): Promise<boolean> {
  const result = await git(exec, cwd, ['status', '--porcelain=v1', '-z'])
  if (!ok(result)) return true
  return result.stdout.trim().length > 0
}

async function readDirty(exec: Exec, cwd: string): Promise<boolean> {
  const result = await git(exec, cwd, ['status', '--porcelain=v1', '-z'])
  if (!ok(result)) {
    throw workspaceGitError('git status', cwd, result)
  }
  return result.stdout.trim().length > 0
}

async function readCurrentBranch(exec: Exec, cwd: string): Promise<string | null> {
  const result = await git(exec, cwd, ['branch', '--show-current'])
  if (!ok(result)) {
    throw workspaceGitError('git branch --show-current', cwd, result)
  }
  return result.stdout.trim() || null
}

async function canonicalizeOrResolve(value: string, platform: Platform): Promise<string> {
  const p = platform === 'win32' ? path.win32 : path.posix
  return canonicalizePath(value, platform, realpath).catch(() => p.resolve(value))
}

function pickMostSpecificMatch<T>(
  candidates: readonly { entry: T; canonicalDir: string }[],
  platform: Platform,
): T | null {
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]!.entry
  let best = candidates[0]!
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i]!
    if (
      isInside(candidate.canonicalDir, best.canonicalDir, platform) ||
      (!isInside(best.canonicalDir, candidate.canonicalDir, platform) &&
        candidate.canonicalDir.length > best.canonicalDir.length)
    ) {
      best = candidate
    }
  }
  return best.entry
}

async function isInsideGitWorkTree(exec: Exec, cwd: string): Promise<boolean> {
  const result = await git(exec, cwd, ['rev-parse', '--is-inside-work-tree'])
  return ok(result) && result.stdout.trim() === 'true'
}

async function readGitTopLevel(
  exec: Exec,
  cwd: string,
  platform: Platform,
): Promise<string | null> {
  const result = await git(exec, cwd, ['rev-parse', '--show-toplevel'])
  if (!ok(result)) return null
  const raw = result.stdout.trim()
  if (!raw) return null
  if (
    !isAbsolutePath(raw, platform) &&
    !(platform === 'win32' && /^\/[A-Za-z](?:\/|$)/.test(raw))
  ) {
    return null
  }
  const resolved = resolveGitPath(cwd, raw, platform)
  return canonicalizeOrResolve(resolved, platform)
}

async function readGitCommonDir(
  exec: Exec,
  cwd: string,
  platform: Platform,
): Promise<string | null> {
  const result = await git(exec, cwd, ['rev-parse', '--git-common-dir'])
  if (!ok(result)) return null
  const raw = result.stdout.trim()
  if (!raw) return null
  if (
    raw !== '.git' &&
    !raw.includes('/') &&
    !raw.includes('\\') &&
    !isAbsolutePath(raw, platform)
  ) {
    return null
  }
  const resolved = resolveGitPath(cwd, raw, platform)
  return canonicalizeOrResolve(resolved, platform)
}

/**
 * Resolves the target repository worktree directory for AutoFix from a WorktreeRecord.
 * For multi-repo task-folder records, selects the linked worktree matching `projectPath`
 * separately from the container directory (`record.path`) used for WorktreeManager cleanup.
 */
export async function resolveWorktreeTargetPath(params: {
  exec: Exec
  projectPath: string
  record: WorktreeRecord
  platform?: Platform
}): Promise<string> {
  const { exec, projectPath, record } = params
  const platform = params.platform ?? process.platform

  if (record.repositories && record.repositories.length > 0) {
    const canonicalProject = await canonicalizeOrResolve(projectPath, platform)
    const entries = await Promise.all(
      record.repositories.map(async (entry) => ({
        entry,
        canonicalRepo: await canonicalizeOrResolve(entry.repo, platform),
        canonicalPath: await canonicalizeOrResolve(entry.path, platform),
      })),
    )

    const exactRepo = entries.find((item) =>
      samePath(canonicalProject, item.canonicalRepo, platform),
    )
    if (exactRepo) return exactRepo.entry.path

    const enclosingRepos = entries
      .filter((item) => isInside(canonicalProject, item.canonicalRepo, platform))
      .map((item) => ({ entry: item.entry, canonicalDir: item.canonicalRepo }))
    const deepestRepo = pickMostSpecificMatch(enclosingRepos, platform)
    if (deepestRepo) return deepestRepo.path

    const projectTop = await readGitTopLevel(exec, projectPath, platform)
    if (projectTop) {
      const byTop = entries.find((item) => samePath(projectTop, item.canonicalRepo, platform))
      if (byTop) return byTop.entry.path
    }

    const projectCommon = await readGitCommonDir(exec, projectPath, platform)
    if (projectCommon) {
      for (const item of entries) {
        const entryCommon = await readGitCommonDir(exec, item.entry.repo, platform)
        if (entryCommon && samePath(projectCommon, entryCommon, platform)) {
          return item.entry.path
        }
      }
    }

    if (record.cwd) {
      const canonicalCwd = await canonicalizeOrResolve(record.cwd, platform)
      const exactCwd = entries.find((item) => samePath(canonicalCwd, item.canonicalPath, platform))
      if (exactCwd) return exactCwd.entry.path

      const enclosingWorktrees = entries
        .filter((item) => isInside(canonicalCwd, item.canonicalPath, platform))
        .map((item) => ({ entry: item.entry, canonicalDir: item.canonicalPath }))
      const deepestWorktree = pickMostSpecificMatch(enclosingWorktrees, platform)
      if (deepestWorktree) return deepestWorktree.path
    }

    throw new Error(
      `AutoFix worktree container (${record.path}) does not include target repository ${projectPath}`,
    )
  }

  if (record.cwd && !samePath(record.cwd, record.path, platform)) {
    const rootIsWorkTree = await isInsideGitWorkTree(exec, record.path)
    if (!rootIsWorkTree) {
      const cwdIsWorkTree = await isInsideGitWorkTree(exec, record.cwd)
      if (cwdIsWorkTree) {
        return (await readGitTopLevel(exec, record.cwd, platform)) ?? record.cwd
      }
    }
  }

  return record.path
}

/**
 * Spawns an isolated temporary worktree for PR AutoFix whenever a worktree manager is present,
 * falling back to verified clean in-place execution only when no worktree manager is provided.
 */
export async function prepareAutoFixWorkspace(params: {
  exec: Exec
  worktrees: AutoFixWorktrees | null
  projectPath: string
  prNumber: number
  headBranch: string
  baseBranch: string
  hasActiveSiblingWrites: boolean
  platform?: Platform
}): Promise<PreparedAutoFixWorkspace> {
  const { exec, worktrees, projectPath, prNumber, headBranch, baseBranch, hasActiveSiblingWrites } =
    params
  const platform = params.platform ?? process.platform
  const { head, base } = normalizePushTarget(headBranch, baseBranch)

  const fetchRes = await git(exec, projectPath, [
    'fetch',
    'origin',
    '--',
    `+refs/heads/${head}:refs/remotes/origin/${head}`,
  ])
  if (!ok(fetchRes)) {
    throw new Error(commandFailureText('git fetch', fetchRes))
  }
  const remoteRef = `origin/${head}`
  const remoteSha = await revParse(exec, projectPath, remoteRef)
  const startRef = remoteSha ? remoteRef : head

  if (worktrees) {
    const record = await worktrees.create(projectPath, {
      base: startRef,
      text: `autofix pr-${prNumber} ${head}`,
      singleRepository: true,
    })
    try {
      const workPath = await resolveWorktreeTargetPath({
        exec,
        projectPath,
        record,
        platform,
      })
      const baseSha = await readHeadSha(exec, workPath)
      return {
        workPath,
        projectPath,
        isolated: true,
        worktreeRecord: record,
        headBranch: head,
        baseBranch: base,
        baseSha,
      }
    } catch (error) {
      await cleanupAutoFixWorkspace(
        worktrees,
        {
          workPath: record.path,
          projectPath,
          isolated: true,
          worktreeRecord: record,
          headBranch: head,
          baseBranch: base,
          baseSha: null,
        },
        exec,
        platform,
      )
      throw error
    }
  }

  const [dirty, branch] = await Promise.all([
    isDirty(exec, projectPath),
    readCurrentBranch(exec, projectPath),
  ])
  const canWorkInPlace = !dirty && !hasActiveSiblingWrites && branch === head
  if (!canWorkInPlace) {
    throw new Error('Isolated AutoFix requested while worktree manager is unavailable')
  }

  if (remoteSha) {
    const mergeRes = await git(exec, projectPath, ['merge', '--ff-only', remoteRef])
    if (!ok(mergeRes)) {
      throw new Error(commandFailureText('git merge --ff-only', mergeRes))
    }
  }
  const baseSha = await readHeadSha(exec, projectPath)
  return {
    workPath: projectPath,
    projectPath,
    isolated: false,
    worktreeRecord: null,
    headBranch: head,
    baseBranch: base,
    baseSha,
  }
}

async function assertExpectedWorkspaceBranch(
  exec: Exec,
  workspace: PreparedAutoFixWorkspace,
): Promise<void> {
  const { head, base } = normalizePushTarget(workspace.headBranch, workspace.baseBranch)
  const current = await readCurrentBranch(exec, workspace.workPath)
  if (!current) {
    throw new Error('AutoFix workspace is on a detached HEAD')
  }
  if (
    PROTECTED_BRANCHES.has(current.toLowerCase()) ||
    current.toLowerCase() === base.toLowerCase()
  ) {
    throw new Error(`Refusing AutoFix push from protected branch checkout: ${current}`)
  }
  if (!workspace.isolated && current !== head) {
    throw new Error(`AutoFix workspace switched branch unexpectedly (${current} != ${head})`)
  }
  if (
    workspace.isolated &&
    workspace.worktreeRecord?.branch &&
    current !== workspace.worktreeRecord.branch &&
    current !== head
  ) {
    throw new Error(
      `Isolated AutoFix worktree switched branch unexpectedly (${current} != ${workspace.worktreeRecord.branch})`,
    )
  }
  if (workspace.baseSha) {
    const ancestorRes = await git(exec, workspace.workPath, [
      'merge-base',
      '--is-ancestor',
      workspace.baseSha,
      'HEAD',
    ])
    if (!ok(ancestorRes)) {
      if (ancestorRes.failure === null && ancestorRes.code === 1) {
        throw new Error('AutoFix HEAD diverged from base commit; refusing rewrite/push')
      }
      throw workspaceGitError('git merge-base --is-ancestor', workspace.workPath, ancestorRes)
    }
  }
}

/** Commits remaining changes if any, pushes non-force to the PR head branch, and returns pushed SHA. */
export async function commitAndPushAutoFix(params: {
  exec: Exec
  workspace: PreparedAutoFixWorkspace
  prNumber: number
}): Promise<{ pushed: boolean; sha: string | null }> {
  const { exec, workspace, prNumber } = params
  const { workPath, headBranch, baseBranch, baseSha } = workspace
  const pushArgs = buildNonForcePushArgs(headBranch, baseBranch)
  await assertExpectedWorkspaceBranch(exec, workspace)

  if (await readDirty(exec, workPath)) {
    const addRes = await git(exec, workPath, ['add', '-A'])
    if (!ok(addRes)) throw new Error(commandFailureText('git add', addRes))
    const commitRes = await git(exec, workPath, ['commit', '-m', `fix: autofix PR #${prNumber}`])
    if (!ok(commitRes)) throw new Error(commandFailureText('git commit', commitRes))
  }

  const headSha = await readHeadSha(exec, workPath)
  if (headSha === baseSha) {
    return { pushed: false, sha: headSha }
  }

  const pushRes = await git(exec, workPath, pushArgs, 120_000)
  if (!ok(pushRes)) {
    throw new Error(commandFailureText('git push', pushRes))
  }
  return { pushed: true, sha: headSha }
}

function keptWorktreeDirs(removed: unknown): string[] {
  if (!removed || typeof removed !== 'object' || !('kept' in removed)) return []
  const kept = (removed as { kept?: unknown }).kept
  if (!Array.isArray(kept)) return []
  return kept
    .map((entry) =>
      entry && typeof entry === 'object' && 'path' in entry && typeof entry.path === 'string'
        ? entry.path
        : null,
    )
    .filter((entry): entry is string => entry !== null)
}

function cleanupWorktreeDirs(workspace: PreparedAutoFixWorkspace, platform: Platform): string[] {
  const record = workspace.worktreeRecord
  if (!record) return []
  if (record.repositories && record.repositories.length > 0) {
    return record.repositories
      .filter((entry) => !samePath(entry.path, entry.repo, platform))
      .map((entry) => entry.path)
  }
  const target = workspace.workPath || record.path
  return samePath(target, workspace.projectPath, platform) ? [] : [target]
}

/** Removes temporary isolated worktrees and force-deletes their ephemeral local branches. */
export async function cleanupAutoFixWorkspace(
  worktrees: AutoFixWorktrees | null,
  workspace: PreparedAutoFixWorkspace | null,
  exec?: Exec,
  platform: Platform = process.platform,
): Promise<void> {
  if (!workspace?.isolated || !workspace.worktreeRecord || !worktrees) return
  const record = workspace.worktreeRecord
  let branchDeleted = false
  let needsRetry: boolean
  let keptDirs: string[] = []
  try {
    const expected = await worktrees.inspect(workspace.projectPath, record)
    const removed = await worktrees.remove(workspace.projectPath, record, {
      branch: 'delete',
      expected,
    })
    if (removed && typeof removed === 'object' && 'branchDeleted' in removed) {
      branchDeleted = (removed as { branchDeleted?: unknown }).branchDeleted === true
    }
    keptDirs = keptWorktreeDirs(removed)
    needsRetry = keptDirs.length > 0
  } catch {
    needsRetry = true
  }

  // Retry once after discarding temporary worktree dirt (for example failed multi-repo runs).
  if (needsRetry && exec) {
    const allManagedDirs = cleanupWorktreeDirs(workspace, platform)
    const dirsToReset =
      keptDirs.length > 0
        ? allManagedDirs.filter((dir) => keptDirs.some((kept) => samePath(dir, kept, platform)))
        : allManagedDirs
    const resetTargets = dirsToReset.length > 0 ? dirsToReset : allManagedDirs
    if (resetTargets.length > 0) {
      try {
        for (const dir of resetTargets) {
          await git(exec, dir, ['reset', '--hard'])
          await git(exec, dir, ['clean', '-fd'])
        }
        const refreshed = await worktrees.inspect(workspace.projectPath, record)
        const removed = await worktrees.remove(workspace.projectPath, record, {
          branch: 'delete',
          expected: refreshed,
        })
        if (removed && typeof removed === 'object' && 'branchDeleted' in removed) {
          branchDeleted = (removed as { branchDeleted?: unknown }).branchDeleted === true
        }
      } catch {
        // Cleanup stays best-effort so it never masks the AutoFix result.
      }
    }
  }

  const branch = record.branch?.trim()
  const branchLower = branch?.toLowerCase()
  if (
    !branchDeleted &&
    exec &&
    branch &&
    branchLower &&
    !PROTECTED_BRANCHES.has(branchLower) &&
    branchLower !== workspace.headBranch.trim().toLowerCase() &&
    branchLower !== workspace.baseBranch.trim().toLowerCase()
  ) {
    const repoDirs =
      record.repositories && record.repositories.length > 0
        ? record.repositories.map((entry) => entry.repo)
        : [workspace.projectPath]
    for (const repoDir of repoDirs) {
      await git(exec, repoDir, ['branch', '-D', '--', branch]).catch(() => {})
    }
  }
}
