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
