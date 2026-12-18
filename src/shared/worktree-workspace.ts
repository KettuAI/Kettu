// Policy and precedence helpers for choosing whether a new project session starts in the local
// project folder or in a new git worktree.

/** Global default policy for new project sessions in Settings > Git > Worktrees. */
export const NEW_SESSION_WORKSPACES = ['local', 'worktree', 'remember'] as const
export type NewSessionWorkspace = (typeof NEW_SESSION_WORKSPACES)[number]

export const DEFAULT_NEW_SESSION_WORKSPACE: NewSessionWorkspace = 'local'

/** Project-level override in Project Worktree Settings. */
export const PROJECT_NEW_SESSION_WORKSPACES = ['inherit', 'local', 'worktree'] as const
export type ProjectNewSessionWorkspace = (typeof PROJECT_NEW_SESSION_WORKSPACES)[number]

export const DEFAULT_PROJECT_NEW_SESSION_WORKSPACE: ProjectNewSessionWorkspace = 'inherit'

/** Concrete workspace destination for a new project session. */
export type WorkspaceWhere = 'local' | 'worktree'

export function isNewSessionWorkspace(value: unknown): value is NewSessionWorkspace {
  return (NEW_SESSION_WORKSPACES as readonly unknown[]).includes(value)
}

export function isProjectNewSessionWorkspace(value: unknown): value is ProjectNewSessionWorkspace {
  return (PROJECT_NEW_SESSION_WORKSPACES as readonly unknown[]).includes(value)
}

export function normalizeNewSessionWorkspace(value: unknown): NewSessionWorkspace {
  return isNewSessionWorkspace(value) ? value : DEFAULT_NEW_SESSION_WORKSPACE
}

export function normalizeProjectNewSessionWorkspace(value: unknown): ProjectNewSessionWorkspace {
  return isProjectNewSessionWorkspace(value) ? value : DEFAULT_PROJECT_NEW_SESSION_WORKSPACE
}

export interface WorktreeEligibilityInput {
  /** True for scratch / no-project sessions. */
  noProject: boolean
  /** True for sub-sessions, which inherit their parent's workspace or worktree. */
  isSubSession: boolean
  /** True when the composer is in Workflow mode. */
  workflowMode: boolean
  /** Target working directory path (null when no project is selected). */
  workingPath: string | null
  /** True when workingPath has a confirmed Git repository with at least one commit. */
  hasValidGitStatus: boolean
  /** True when the project uses multi-repo task-folder worktrees. */
  multiRepoWorktree: boolean
  /** Number of valid (existing, non-unborn, non-failed) Git sub-repositories in the project. */
  repoCandidateCount: number
}

/**
 * Whether a new session target is eligible to use a worktree. Non-Git directories, empty Git
 * repositories without commits, plain folders with zero valid Git sub-repos, scratch sessions,
 * sub-sessions, and workflow mode return false so they safely stay local and never block sending.
 */
export function isWorktreeEligible(input: WorktreeEligibilityInput): boolean {
  if (input.noProject || input.isSubSession || input.workflowMode || !input.workingPath) {
    return false
  }
  return input.hasValidGitStatus || (input.multiRepoWorktree && input.repoCandidateCount > 0)
}

export interface ResolveNewSessionWorkspaceInput {
  /** Whether the session can use a worktree (see isWorktreeEligible). */
  eligible: boolean
  /** Current composer manual selection for this draft/send (highest precedence). */
  manualSelection?: WorkspaceWhere | null
  /** Project-level override from Project Worktree Settings ('inherit' follows global). */
  projectOverride?: ProjectNewSessionWorkspace | null
  /** Global default policy from Settings > Git > Worktrees. */
  globalPolicy?: NewSessionWorkspace | null
  /** Last remembered per-project choice from client storage (used when globalPolicy is 'remember'). */
  rememberedChoice?: WorkspaceWhere | null
}

/**
 * Resolves the desired workspace for a new project session before checking Git eligibility:
 * 1. Current composer manual selection (highest, for this draft/send)
 * 2. Project-level override ('local' or 'worktree')
 * 3. Global default policy ('local', 'worktree', or 'remember' using rememberedChoice ?? 'local')
 */
export function resolveDesiredNewSessionWorkspace({
  manualSelection,
  projectOverride,
  globalPolicy,
  rememberedChoice,
}: Omit<ResolveNewSessionWorkspaceInput, 'eligible'>): WorkspaceWhere {
  if (manualSelection === 'local' || manualSelection === 'worktree') {
    return manualSelection
  }
  const override = normalizeProjectNewSessionWorkspace(projectOverride)
  if (override === 'local' || override === 'worktree') {
    return override
  }
  const policy = normalizeNewSessionWorkspace(globalPolicy)
  if (policy === 'worktree') return 'worktree'
  if (policy === 'remember') {
    return rememberedChoice === 'worktree' ? 'worktree' : 'local'
  }
  return 'local'
}

/**
 * Resolves the effective workspace for a new session, falling back safely to 'local' whenever
 * the target session is not eligible for worktrees.
 */
export function resolveNewSessionWorkspace(input: ResolveNewSessionWorkspaceInput): WorkspaceWhere {
  if (!input.eligible) return 'local'
  return resolveDesiredNewSessionWorkspace(input)
}

/**
 * Whether a manual switch in the composer should also be persisted to per-project client memory.
 * Only persists when the project follows global and the global policy is 'remember', so temporary
 * per-send overrides under 'local' / 'worktree' policies or project overrides never corrupt defaults.
 */
export function shouldRememberWorkspaceChoice({
  projectOverride,
  globalPolicy,
}: {
  projectOverride?: ProjectNewSessionWorkspace | null
  globalPolicy?: NewSessionWorkspace | null
}): boolean {
  return (
    normalizeProjectNewSessionWorkspace(projectOverride) === 'inherit' &&
    normalizeNewSessionWorkspace(globalPolicy) === 'remember'
  )
}

/** Minimal `git.status` fields needed to distinguish real non-Git / unborn repos from probe errors. */
export interface WorktreeGitStatusSnapshot {
  repo: { root: string; gitDir: string } | null
  head: { oid: string | null }
  stale: boolean
  error?: string
}

export type WorktreeGitStatusKind = 'eligible' | 'not-repo' | 'unborn' | 'probe-failed' | 'unknown'

/** Confirmed reasons a desired worktree session safely falls back to the local project folder. */
export type WorktreeFallbackReason = 'not-repo' | 'unborn'

/**
 * Classifies a `git.status` snapshot for new-session worktree eligibility, distinguishing a
 * confirmed non-Git folder or unborn repository from a failed or unread probe.
 */
export function classifyWorktreeGitStatus(
  status: WorktreeGitStatusSnapshot | null | undefined,
): WorktreeGitStatusKind {
  if (!status) return 'unknown'
  if (status.repo && status.head.oid) return 'eligible'
  if (status.stale) return 'probe-failed'
  if (!status.repo) return 'not-repo'
  return 'unborn'
}

export interface MultiRepoWorktreeEntrySnapshot {
  live?: WorktreeGitStatusSnapshot | null
  summary?: { failed?: boolean; unborn?: boolean } | null
}

/**
 * Classifies a multi-repo project whose eligible candidate list is currently empty, distinguishing
 * confirmed non-Git / unborn repositories from failed repository probes.
 */
export function classifyEmptyMultiRepoWorktree(
  gitEntries: readonly MultiRepoWorktreeEntrySnapshot[],
): WorktreeFallbackReason | 'probe-failed' {
  if (gitEntries.length === 0) return 'not-repo'
  let hasUnborn = false
  for (const entry of gitEntries) {
    const liveKind = classifyWorktreeGitStatus(entry.live)
    if (liveKind === 'unborn') {
      hasUnborn = true
      continue
    }
    if (liveKind === 'not-repo') continue
    if (entry.summary && !entry.summary.failed && entry.summary.unborn) {
      hasUnborn = true
      continue
    }
    // Fail closed: any failed, stale, or unresolved repository probe refuses silent local fallback.
    return 'probe-failed'
  }
  return hasUnborn ? 'unborn' : 'not-repo'
}

export interface ResolveNewSessionWorkspaceForSendInput<
  TStatus extends WorktreeGitStatusSnapshot = WorktreeGitStatusSnapshot,
> {
  /** True when the session cannot use worktrees structurally (scratch, sub-session, workflow, no path). */
  structurallyIneligible: boolean
  /** Desired workspace from manual choice, project override, global policy, or remembered choice. */
  desiredWhere: WorkspaceWhere
  /** True when eligibility is already confirmed before sending. */
  alreadyEligible: boolean
  /** True when host repository discovery already confirmed there are no Git repositories. */
  knownNonGit: boolean
  /** Latest cached raw `git.status` for the target path, including `repo: null` and `stale: true`. */
  cachedStatus: TStatus | null | undefined
  /** Live `git.status` probe invoked only when eligibility is unknown or previously failed. */
  probeStatus: () => Promise<TStatus>
  /** Optional callback invoked with a live `git.status` response before classification. */
  onLiveStatus?: (status: TStatus) => void
  /** Formats a rejected probe error into a user-facing string. */
  formatError?: (error: unknown) => string
}

export type ResolveNewSessionWorkspaceForSendResult<
  TStatus extends WorktreeGitStatusSnapshot = WorktreeGitStatusSnapshot,
> =
  | {
      kind: 'start'
      where: 'worktree'
      status: TStatus | null
      fallbackReason: null
    }
  | {
      kind: 'start'
      where: 'local'
      status: null
      fallbackReason: WorktreeFallbackReason | null
    }
  | {
      kind: 'probe-failed'
      error: string | null
    }

/**
 * Resolves the concrete workspace when sending a new session. Only host-confirmed non-Git folders
 * or unborn repositories fall back to `'local'`; RPC errors, timeouts, and stale host probes return
 * `{ kind: 'probe-failed' }` so the caller keeps the draft and worktree choice intact for retry.
 */
export async function resolveNewSessionWorkspaceForSend<
  TStatus extends WorktreeGitStatusSnapshot = WorktreeGitStatusSnapshot,
>({
  structurallyIneligible,
  desiredWhere,
  alreadyEligible,
  knownNonGit,
  cachedStatus,
  probeStatus,
  onLiveStatus,
  formatError,
}: ResolveNewSessionWorkspaceForSendInput<TStatus>): Promise<
  ResolveNewSessionWorkspaceForSendResult<TStatus>
> {
  if (structurallyIneligible || desiredWhere !== 'worktree') {
    return { kind: 'start', where: 'local', status: null, fallbackReason: null }
  }
  const cachedKind = classifyWorktreeGitStatus(cachedStatus)
  if (alreadyEligible || cachedKind === 'eligible') {
    return {
      kind: 'start',
      where: 'worktree',
      status: cachedKind === 'eligible' ? cachedStatus! : null,
      fallbackReason: null,
    }
  }
  if (cachedKind === 'not-repo') {
    return { kind: 'start', where: 'local', status: null, fallbackReason: 'not-repo' }
  }
  if (cachedKind === 'unborn') {
    return { kind: 'start', where: 'local', status: null, fallbackReason: 'unborn' }
  }
  if (cachedKind === 'unknown' && knownNonGit) {
    return { kind: 'start', where: 'local', status: null, fallbackReason: 'not-repo' }
  }

  let live: TStatus
  try {
    live = await probeStatus()
  } catch (error) {
    const raw = formatError
      ? formatError(error)
      : error instanceof Error
        ? error.message
        : String(error)
    const detail = raw.trim()
    return { kind: 'probe-failed', error: detail || null }
  }

  if (live) onLiveStatus?.(live)
  const liveKind = classifyWorktreeGitStatus(live)
  if (liveKind === 'eligible') {
    return { kind: 'start', where: 'worktree', status: live, fallbackReason: null }
  }
  if (liveKind === 'not-repo') {
    return { kind: 'start', where: 'local', status: null, fallbackReason: 'not-repo' }
  }
  if (liveKind === 'unborn') {
    return { kind: 'start', where: 'local', status: null, fallbackReason: 'unborn' }
  }
  const detail = live?.error?.trim() ?? ''
  return { kind: 'probe-failed', error: detail || null }
}
