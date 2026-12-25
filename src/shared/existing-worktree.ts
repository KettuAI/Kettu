// Pure contracts and decision helpers for starting a new session on an existing active worktree.

import type { SessionCreateWorktree, SessionSummary } from '@shared/agent-host'
import type { SessionWorktree } from '@shared/git'
import { SESSION_EXISTING_WORKTREE_FEATURE } from '@shared/remote/protocol'
import type { WorkspaceWhere } from '@shared/worktree-workspace'

/** Pre-selected existing worktree held in a New session draft. */
export interface ExistingWorktreeSelection {
  /** Qualified path (host-prefixed for remote hosts, raw path for this computer). */
  path: string
  /** Branch name shown on the New session tray control and in its popover. */
  branch: string
}

/** Concrete per-draft workspace mode in New session (persisted policies remain `'local' | 'worktree'`). */
export type DraftWorkspaceWhere = WorkspaceWhere | 'existing'

/** Type guard distinguishing `sessions.create`'s `{ path }` form from its new-worktree form. */
export function isExistingWorktreeRequest(
  worktree:
    | SessionCreateWorktree
    | { base?: string; branch?: string; repositories?: string[] }
    | { path: string }
    | null
    | undefined,
): worktree is { path: string } {
  return (
    typeof worktree === 'object' &&
    worktree !== null &&
    'path' in worktree &&
    typeof worktree.path === 'string'
  )
}

/**
 * Whether a session's worktree is live and usable for starting another session in it.
 * Rejects removed, gone, missing, and setup-failed worktrees.
 */
export function isUsableExistingWorktree(
  worktree: Pick<SessionWorktree, 'path' | 'state'> | null | undefined,
): worktree is Pick<SessionWorktree, 'path' | 'state'> {
  if (!worktree || worktree.path === '') return false
  return (
    worktree.state !== 'removed' &&
    worktree.state !== 'gone' &&
    worktree.state !== 'missing' &&
    worktree.state !== 'setup-failed'
  )
}

/**
 * Whether a session row menu should offer "New session in this worktree":
 * top-level non-scratch user/routine session with a usable live worktree on a host that advertises
 * `SESSION_EXISTING_WORKTREE_FEATURE`.
 */
export function canStartNewSessionInWorktree(
  summary: Pick<SessionSummary, 'parentId' | 'origin' | 'scratch' | 'worktree'>,
  hostSupportsExistingWorktree: boolean,
): boolean {
  if (!hostSupportsExistingWorktree) return false
  if (summary.parentId !== null || summary.scratch) return false
  if (
    summary.origin === 'task' ||
    summary.origin === 'subagent' ||
    summary.origin === 'bot_main' ||
    summary.origin === 'bot_work'
  ) {
    return false
  }
  return isUsableExistingWorktree(summary.worktree)
}

export interface HostExistingWorktreeCapabilityInput {
  isWeb: boolean
  hostId: string | null
  webOnline?: boolean
  webFeatures?: readonly string[] | null
  remoteHosts?:
    | readonly {
        id: string
        online: boolean
        features?: readonly string[] | null
      }[]
    | null
}

/**
 * Whether `hostId` advertises `SESSION_EXISTING_WORKTREE_FEATURE` (the local desktop host always
 * does; paired remote hosts and web-connected hosts require the welcome feature flag).
 */
export function hostAdvertisesExistingWorktree(
  input: HostExistingWorktreeCapabilityInput,
): boolean {
  if (input.hostId === null) {
    if (!input.isWeb) return true
    return (
      input.webOnline === true &&
      input.webFeatures?.includes(SESSION_EXISTING_WORKTREE_FEATURE) === true
    )
  }
  const match = input.remoteHosts?.find((host) => host.id === input.hostId)
  return (
    match?.online === true && match.features?.includes(SESSION_EXISTING_WORKTREE_FEATURE) === true
  )
}

/** Whether two folder paths refer to the same directory (case-insensitive on Windows paths). */
export function sameWorktreeFolder(a: string, b: string): boolean {
  const windows = a.includes('\\') || b.includes('\\') || /^[a-z]:/i.test(a) || /^[a-z]:/i.test(b)
  const norm = (folder: string): string => {
    const slashed = folder.replace(/\\/g, '/').replace(/\/+$/, '')
    return windows ? slashed.toLowerCase() : slashed
  }
  return norm(a) === norm(b)
}

/**
 * Counts active sessions currently running (or awaiting permission) in `worktreePath`,
 * excluding archived, prepared, and `excludeSessionId` (plus its subagents), and deduplicating
 * subagents under their parent session.
 */
export function runningSessionsInWorktree(
  sessions: readonly Pick<
    SessionSummary,
    'id' | 'parentId' | 'origin' | 'status' | 'archivedAt' | 'prepared' | 'worktree' | 'side'
  >[],
  worktreePath: string,
  excludeSessionId?: string | null,
): number {
  if (!worktreePath) return 0
  const roots = new Set<string>()
  for (const session of sessions) {
    if (session.archivedAt !== null || session.prepared || !session.worktree?.path) continue
    if (session.side || (excludeSessionId && session.id === excludeSessionId)) continue
    if (
      excludeSessionId &&
      session.origin === 'subagent' &&
      session.parentId === excludeSessionId
    ) {
      continue
    }
    if (session.status !== 'running' && session.status !== 'awaiting_permission') continue
    if (!sameWorktreeFolder(session.worktree.path, worktreePath)) continue
    roots.add(session.origin === 'subagent' && session.parentId ? session.parentId : session.id)
  }
  return roots.size
}

export interface ResolveWorktreeTrayStateInput {
  /** Pre-selected existing worktree stored for this project draft, if any. */
  existing: ExistingWorktreeSelection | null
  /** Explicit per-draft selection in the composer. */
  manual: DraftWorkspaceWhere | null
  /** Fallback `'local' | 'worktree'` workspace resolved from project/global policy. */
  fallbackWhere: WorkspaceWhere
  /** Whether the target host supports `sessions.create({ worktree: { path } })`. */
  hostSupportsExistingWorktree: boolean
}

export interface WorktreeTrayState {
  /** Active workspace mode rendered by the tray trigger and sent on submit. */
  effectiveWhere: DraftWorkspaceWhere
  /** Active existing worktree when `effectiveWhere === 'existing'`, otherwise null. */
  activeExisting: ExistingWorktreeSelection | null
  /** Pre-selected existing worktree kept visible inside the popover so the user can switch back. */
  listedExisting: ExistingWorktreeSelection | null
}

/**
 * Resolves the active tray workspace and popover existing-worktree listing.
 * Switching to `'local'` or `'worktree'` keeps `listedExisting` available so the user can switch
 * back to the pre-selected worktree without re-opening it from the session menu.
 */
export function resolveWorktreeTrayState({
  existing,
  manual,
  fallbackWhere,
  hostSupportsExistingWorktree,
}: ResolveWorktreeTrayStateInput): WorktreeTrayState {
  const listedExisting = hostSupportsExistingWorktree ? existing : null
  if (listedExisting && manual === 'existing') {
    return {
      effectiveWhere: 'existing',
      activeExisting: listedExisting,
      listedExisting,
    }
  }
  const effectiveWhere: WorkspaceWhere =
    manual === 'local' || manual === 'worktree' ? manual : fallbackWhere
  return {
    effectiveWhere,
    activeExisting: null,
    listedExisting,
  }
}

export type WorktreeBranchSession = Pick<
  SessionSummary,
  | 'id'
  | 'projectPath'
  | 'title'
  | 'parentId'
  | 'origin'
  | 'scratch'
  | 'archivedAt'
  | 'updatedAt'
  | 'prepared'
  | 'worktree'
>

export interface WorktreeBranchTarget {
  projectPath: string
  worktreePath: string
  branch: string
}

export interface WorktreeBranchResolution {
  /** `'actions'` shows Open its session + New session there; `'jump'` falls back to legacy jump. */
  mode: 'actions' | 'jump'
  /** Latest unarchived non-subagent session currently in that worktree folder, if any. */
  openSession: WorktreeBranchSession | null
  /** Live Kettu-managed worktree target for "New session there", when supported by the host. */
  newSessionTarget: WorktreeBranchTarget | null
}

function sessionMatchesWorktreeFolder(
  session: WorktreeBranchSession,
  qualifiedFolder: string,
): boolean {
  const folder = session.worktree
    ? (session.worktree.cwd ?? session.worktree.path)
    : session.projectPath
  if (sameWorktreeFolder(folder, qualifiedFolder)) return true
  if (session.worktree && sameWorktreeFolder(session.worktree.path, qualifiedFolder)) return true
  return Boolean(
    session.worktree?.repositories?.some((repo) => sameWorktreeFolder(repo.path, qualifiedFolder)),
  )
}

/**
 * Resolves what selecting a branch checked out in another worktree offers in BranchSwitcher /
 * LocalBranchPage:
 * - On hosts supporting `SESSION_EXISTING_WORKTREE_FEATURE`, when the folder belongs to a usable
 *   Kettu worktree, returns `mode: 'actions'` with both the session to open and the worktree target
 *   for creating a new session there.
 * - On older hosts or external worktrees not managed by Kettu, returns `mode: 'jump'` so older
 *   hosts hide the new-session-in-worktree UI and preserve legacy jump-to-session behavior.
 */
export function resolveWorktreeBranchActions({
  branchName,
  qualifiedWorktreeFolder,
  sessions,
  hostSupportsExistingWorktree,
}: {
  branchName: string
  qualifiedWorktreeFolder: string
  sessions: readonly WorktreeBranchSession[]
  hostSupportsExistingWorktree: boolean
}): WorktreeBranchResolution {
  const matching = sessions
    .filter(
      (session) =>
        session.origin !== 'subagent' &&
        !session.prepared &&
        sessionMatchesWorktreeFolder(session, qualifiedWorktreeFolder),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const openSession = matching.find((session) => session.archivedAt === null) ?? null

  if (!hostSupportsExistingWorktree) {
    return { mode: 'jump', openSession, newSessionTarget: null }
  }

  const usableOwners = matching.filter(
    (session) =>
      !session.scratch &&
      session.worktree &&
      isUsableExistingWorktree(session.worktree) &&
      (sameWorktreeFolder(session.worktree.path, qualifiedWorktreeFolder) ||
        sameWorktreeFolder(
          session.worktree.cwd ?? session.worktree.path,
          qualifiedWorktreeFolder,
        ) ||
        Boolean(
          session.worktree.repositories?.some((repo) =>
            sameWorktreeFolder(repo.path, qualifiedWorktreeFolder),
          ),
        )),
  )
  const owner =
    usableOwners.find((session) => session.archivedAt === null && session.parentId === null) ??
    usableOwners.find((session) => session.archivedAt === null) ??
    usableOwners[0] ??
    null

  if (!owner?.worktree) {
    return { mode: 'jump', openSession, newSessionTarget: null }
  }

  return {
    mode: 'actions',
    openSession,
    newSessionTarget: {
      projectPath: owner.projectPath,
      worktreePath: owner.worktree.path,
      branch: branchName || owner.worktree.branch,
    },
  }
}

/**
 * Deduplicates sessions sharing the same live worktree path so batch archive/delete removal checks
 * never prompt twice for the same worktree.
 */
export function dedupeWorktreeRemovalSessions<T extends Pick<SessionSummary, 'worktree'>>(
  summaries: readonly T[],
): T[] {
  const out: T[] = []
  const seenPaths: string[] = []
  for (const summary of summaries) {
    const wtPath = summary.worktree?.path
    if (!wtPath) continue
    if (seenPaths.some((existing) => sameWorktreeFolder(existing, wtPath))) continue
    seenPaths.push(wtPath)
    out.push(summary)
  }
  return out
}
