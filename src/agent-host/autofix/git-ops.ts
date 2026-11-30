import { branchFormatProblem } from '@shared/branch-name'
import type { WorktreeInspection } from '@shared/git'
import { commandFailureText, GIT_TIMEOUT_MS, type Exec, type ExecResult } from '../git/exec'
import type { WorktreeRecord } from '../storage'

export const PROTECTED_BRANCHES = new Set(['main', 'master'])

export interface AutoFixWorktrees {
  create(projectPath: string, request: { base: string; text: string }): Promise<WorktreeRecord>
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

async function isDirty(exec: Exec, cwd: string): Promise<boolean> {
  const result = await git(exec, cwd, ['status', '--porcelain=v1', '-z'])
  if (!ok(result)) return true
  return result.stdout.trim().length > 0
}

async function currentBranchName(exec: Exec, cwd: string): Promise<string | null> {
  const result = await git(exec, cwd, ['branch', '--show-current'])
  return ok(result) ? result.stdout.trim() || null : null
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
}): Promise<PreparedAutoFixWorkspace> {
  const { exec, worktrees, projectPath, prNumber, headBranch, baseBranch, hasActiveSiblingWrites } =
    params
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
    })
    const baseSha = await revParse(exec, record.path, 'HEAD')
    return {
      workPath: record.path,
      projectPath,
      isolated: true,
      worktreeRecord: record,
      headBranch: head,
      baseBranch: base,
      baseSha,
    }
  }

  const [dirty, branch] = await Promise.all([
    isDirty(exec, projectPath),
    currentBranchName(exec, projectPath),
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
  const baseSha = await revParse(exec, projectPath, 'HEAD')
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
  const current = await currentBranchName(exec, workspace.workPath)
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
      throw new Error('AutoFix HEAD diverged from base commit; refusing rewrite/push')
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

  if (await isDirty(exec, workPath)) {
    const addRes = await git(exec, workPath, ['add', '-A'])
    if (!ok(addRes)) throw new Error(commandFailureText('git add', addRes))
    const commitRes = await git(exec, workPath, ['commit', '-m', `fix: autofix PR #${prNumber}`])
    if (!ok(commitRes)) throw new Error(commandFailureText('git commit', commitRes))
  }

  const headSha = await revParse(exec, workPath, 'HEAD')
  if (!headSha || headSha === baseSha) {
    return { pushed: false, sha: headSha }
  }

  const pushRes = await git(exec, workPath, pushArgs, 120_000)
  if (!ok(pushRes)) {
    throw new Error(commandFailureText('git push', pushRes))
  }
  return { pushed: true, sha: headSha }
}

/** Removes temporary isolated worktrees and force-deletes their ephemeral local branches. */
export async function cleanupAutoFixWorkspace(
  worktrees: AutoFixWorktrees | null,
  workspace: PreparedAutoFixWorkspace | null,
  exec?: Exec,
): Promise<void> {
  if (!workspace?.isolated || !workspace.worktreeRecord || !worktrees) return
  const record = workspace.worktreeRecord
  let branchDeleted = false
  try {
    const expected = await worktrees.inspect(workspace.projectPath, record)
    const removed = await worktrees.remove(workspace.projectPath, record, {
      branch: 'delete',
      expected,
    })
    if (removed && typeof removed === 'object' && 'branchDeleted' in removed) {
      branchDeleted = (removed as { branchDeleted?: unknown }).branchDeleted === true
    }
  } catch {
    // Retry once after discarding temporary worktree dirt (for example failed multi-repo runs).
    if (exec && record.path !== workspace.projectPath) {
      try {
        await git(exec, record.path, ['reset', '--hard'])
        await git(exec, record.path, ['clean', '-fd'])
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
    await git(exec, workspace.projectPath, ['branch', '-D', '--', branch]).catch(() => {})
  }
}
