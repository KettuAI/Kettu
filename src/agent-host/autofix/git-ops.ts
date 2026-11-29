import { commandFailureText, GIT_TIMEOUT_MS, type Exec, type ExecResult } from '../git/exec'
import type { WorktreeInspection } from '@shared/git'
import type { WorktreeRecord } from '../storage'

export const PROTECTED_BRANCHES = new Set(['main', 'master'])

export interface AutoFixWorktrees {
  create(projectPath: string, request: { base: string; text: string }): Promise<WorktreeRecord>
  inspect(projectPath: string, record: WorktreeRecord): Promise<WorktreeInspection>
  remove(
    projectPath: string,
    record: WorktreeRecord,
    options: { branch: 'keep' | 'delete'; expected: WorktreeInspection },
  ): Promise<unknown>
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

/** Rejects unsafe, empty, flag-injected, or protected push targets. */
export function assertSafePushTarget(headBranch: string, baseBranch: string): void {
  const head = headBranch.trim()
  const base = baseBranch.trim()
  if (!head || head.startsWith('-')) {
    throw new Error(`Invalid PR head branch for AutoFix push: ${headBranch}`)
  }
  if (head === base || PROTECTED_BRANCHES.has(head)) {
    throw new Error(`Refusing AutoFix push to protected branch: ${head}`)
  }
}

/** Builds strictly non-force push arguments targeting the PR head branch only. */
export function buildNonForcePushArgs(headBranch: string, baseBranch: string): string[] {
  assertSafePushTarget(headBranch, baseBranch)
  return ['push', 'origin', `HEAD:refs/heads/${headBranch}`]
}

/** Identifies permanent permission, auth, conflict, or non-fast-forward errors that must halt AutoFix. */
export function classifyPermanentHaltReason(message: string): string | null {
  const lower = message.toLowerCase()
  if (
    lower.includes('permission denied') ||
    lower.includes('http 403') ||
    lower.includes('403') ||
    lower.includes('authentication failed') ||
    lower.includes('protected branch')
  ) {
    return 'Permission or branch protection rejected AutoFix'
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
 * Picks clean in-place PR execution or spawns an isolated temporary worktree when the main
 * checkout is dirty, on a different branch, or actively modified by another session.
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
  assertSafePushTarget(headBranch, baseBranch)

  // Fetch latest PR head ref so both in-place and worktree starts up-to-date when offline tests skip it gracefully.
  await git(exec, projectPath, ['fetch', 'origin', headBranch])
  const remoteRef = `origin/${headBranch}`
  const remoteSha = await revParse(exec, projectPath, remoteRef)
  const startRef = remoteSha ? remoteRef : headBranch

  const [dirty, branch] = await Promise.all([
    isDirty(exec, projectPath),
    currentBranchName(exec, projectPath),
  ])
  const canWorkInPlace = !dirty && !hasActiveSiblingWrites && branch === headBranch

  if (canWorkInPlace) {
    if (remoteSha) {
      await git(exec, projectPath, ['merge', '--ff-only', remoteRef])
    }
    const baseSha = await revParse(exec, projectPath, 'HEAD')
    return {
      workPath: projectPath,
      projectPath,
      isolated: false,
      worktreeRecord: null,
      headBranch,
      baseBranch,
      baseSha,
    }
  }

  if (!worktrees) {
    throw new Error('Isolated AutoFix requested while worktree manager is unavailable')
  }

  const record = await worktrees.create(projectPath, {
    base: startRef,
    text: `autofix pr-${prNumber} ${headBranch}`,
  })
  const baseSha = await revParse(exec, record.path, 'HEAD')
  return {
    workPath: record.path,
    projectPath,
    isolated: true,
    worktreeRecord: record,
    headBranch,
    baseBranch,
    baseSha,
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

/** Removes temporary isolated worktrees after verifying or abandoning an AutoFix attempt. */
export async function cleanupAutoFixWorkspace(
  worktrees: AutoFixWorktrees | null,
  workspace: PreparedAutoFixWorkspace | null,
): Promise<void> {
  if (!workspace?.isolated || !workspace.worktreeRecord || !worktrees) return
  try {
    const expected = await worktrees.inspect(workspace.projectPath, workspace.worktreeRecord)
    await worktrees.remove(workspace.projectPath, workspace.worktreeRecord, {
      branch: 'delete',
      expected,
    })
  } catch {
    // Cleanup is best-effort so failures do not mask the underlying AutoFix outcome.
  }
}
