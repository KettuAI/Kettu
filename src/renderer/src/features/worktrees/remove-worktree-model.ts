import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import { dedupeWorktreeRemovalSessions } from '@shared/existing-worktree'
import {
  SAVED_COMMITS_DAYS,
  type WorktreeCommit,
  type WorktreeInspection,
  type WorktreeRepositoryInspection,
  type WorktreeSavedCommits,
} from '@shared/git'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, host } from '@renderer/lib/host'
import { copyOrTell } from '@renderer/lib/clipboard'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { allowsTerminal } from '@renderer/stores/hosts'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { killTerminal, loadTerminals, useTerminalsStore } from '@renderer/stores/terminals'

export type Inspected = WorktreeInspection & { others: string[] }

/** What led to the question about a session: its menu, or its archive or delete. */
export type RemovalReason = 'menu' | 'archived' | 'deleting'

/** The worktree a question is about, and what its answer does. */
export interface RemovalTarget {
  heading: string
  description: string
  path: string
  branch: string
  base: string
  /** The branch goes too, whatever it holds. */
  dropsBranch?: true
  /** The answer's label, unless it is about the worktree alone. */
  confirm?: string
  inspect(): Promise<Inspected>
  /** Does it, as the user was shown it; answers with what the window then says. */
  remove(branch: 'keep' | 'delete', inspected: Inspected): Promise<RemovalOutcome | null>
}

export interface RemovalOutcome {
  text: string
  saved?: readonly WorktreeSavedCommits[]
}

export interface RemovalQuestion {
  id: number
  target: RemovalTarget
  /** Read before asking, when the question is only asked for a worktree no one else uses. */
  inspected: Inspected | null
  done: () => void
}

export const useWorktreeRemoval = create<{ question: RemovalQuestion | null; busy: boolean }>(
  () => ({ question: null, busy: false }),
)

/** A worktree Kettu made that is still on disk, or should be: not yet removed by Kettu. */
export function hasLiveWorktree(summary: Pick<SessionSummary, 'worktree'>): boolean {
  const worktree = summary.worktree
  return (
    !!worktree && worktree.path !== '' && worktree.state !== 'removed' && worktree.state !== 'gone'
  )
}

/** Whether the session menu offers Remove worktree: not while it is being made or prepared. */
export function canRemoveWorktree(summary: Pick<SessionSummary, 'worktree'>): boolean {
  const state = summary.worktree?.state
  return (
    hasLiveWorktree(summary) &&
    (state === 'ready' || state === 'setup-failed' || state === 'missing')
  )
}

type Checked = WorktreeInspection | WorktreeRepositoryInspection

const partsOf = (inspected: WorktreeInspection): Checked[] =>
  inspected.repositories?.length ? inspected.repositories : [inspected]

/** Whether the worktree holds anything that is neither pushed nor merged, or cannot be checked. */
export function worktreeAtStake(inspected: WorktreeInspection): boolean {
  return (
    inspected.uncommitted > 0 ||
    [inspected, ...partsOf(inspected)].some(
      (part) =>
        (part.unpushed > 0 && !part.merged) ||
        part.unsavedHead ||
        part.unlisted ||
        part.unreachable,
    )
  )
}

/** What becomes of the worktree's commits when it is removed. */
export interface CommitsAtStake {
  /** No branch leads to them afterwards. */
  lost: { count: number; commits: WorktreeCommit[] }
  /** They stay on the worktree's own branch. */
  onBranch: number
  /** They stay on another branch, checked out in the folder. */
  elsewhere: { branch: string; count: number }[]
  /** Something in it could not be read, so there may be more. */
  unknown: boolean
}

export function commitsAtStake(inspected: WorktreeInspection, dropsBranch = false): CommitsAtStake {
  const stake: CommitsAtStake = {
    lost: { count: 0, commits: [] },
    onBranch: 0,
    elsewhere: [],
    unknown: false,
  }
  const lose = (count: number, commits: readonly WorktreeCommit[]) => {
    stake.lost.count += count
    stake.lost.commits.push(...commits)
  }
  for (const part of partsOf(inspected)) {
    if (part.unlisted || part.unreachable || (part.unsavedHead && !part.unsaved)) {
      stake.unknown = true
    }
    if (part.unsaved) {
      const { branch, count, commits } = part.unsaved
      if (branch === null) lose(count, commits)
      else stake.elsewhere.push({ branch, count })
    }
    if (part.unpushed > 0 && !part.merged) {
      if (dropsBranch) lose(part.unpushed, part.commits ?? [])
      else stake.onBranch += part.unpushed
    }
  }
  return stake
}

/**
 * What the question offers: `branch` removes the worktree and its merged branch, `worktree` only
 * the folder, and `atStake` the folder after a warning about what it loses. Unpushed commits count
 * as safe once the branch is merged, since its changes are in the base then.
 */
export function removalChoice(inspected: WorktreeInspection): 'branch' | 'worktree' | 'atStake' {
  if (worktreeAtStake(inspected)) return 'atStake'
  return inspected.merged && inspected.branchExists ? 'branch' : 'worktree'
}

let nextId = 1
let queue: Promise<void> = Promise.resolve()

/** Shows a question; resolves once it closes. Questions wait their turn. */
export function askRemoval(
  target: RemovalTarget,
  inspected: Inspected | null = null,
): Promise<void> {
  const asked = queue.then(
    () =>
      new Promise<void>((resolve) => {
        useWorktreeRemoval.setState({
          question: { id: nextId++, target, inspected, done: resolve },
        })
      }),
  )
  queue = asked
  return asked
}

/** Asks whether to remove a session's worktree. */
export function askRemoveWorktree(
  summary: SessionSummary,
  reason: RemovalReason = 'menu',
  inspected: Inspected | null = null,
): Promise<void> {
  const { worktree } = summary
  if (!worktree) return Promise.resolve()
  const title = sessionTitle(summary)
  const target: RemovalTarget = {
    heading: i18n.t('sidebar:worktree.removeTitle', { title }),
    description:
      reason === 'archived'
        ? i18n.t('sidebar:worktree.afterArchive', { title })
        : reason === 'deleting'
          ? i18n.t('sidebar:worktree.afterDelete', { title })
          : i18n.t('sidebar:worktree.keepsConversation'),
    path: worktree.path,
    branch: worktree.branch,
    base: worktree.base,
    inspect: () => host('worktrees.inspect', { sessionId: summary.id }),
    remove: async (branch, shown) => {
      const next = await removeWorktree(summary, branch, shown)
      const kept = next.worktree?.kept?.map((item) => item.reason).join('; ')
      const text = kept
        ? kept
        : next.worktree?.state === 'gone'
          ? i18n.t('sidebar:worktree.removedWithBranch', { branch: worktree.branch })
          : branch === 'delete'
            ? i18n.t('sidebar:worktree.branchKept', { branch: worktree.branch })
            : i18n.t('sidebar:worktree.removed', { title })
      return { text, ...(next.worktree?.saved ? { saved: next.worktree.saved } : {}) }
    },
  }
  return askRemoval(target, inspected)
}

/** Says what was removed and, when commits lost their last branch, how to get them back. */
export function toastRemoval({ text, saved }: RemovalOutcome): void {
  const [first] = saved ?? []
  if (!saved || !first) return toast(text)
  const count = saved.reduce((sum, entry) => sum + entry.count, 0)
  const command = saved
    .map((entry, index) => {
      const name = index === 0 ? 'recovered' : `recovered-${index + 1}`
      return `git -C ${JSON.stringify(hostPath(entry.repo))} branch ${name} ${entry.ref}`
    })
    .join('\n')
  toast(
    text,
    {
      label: i18n.t('sidebar:worktree.copyRecover'),
      onClick: () => void copyOrTell(command),
    },
    {
      description: i18n.t('sidebar:worktree.savedToast', { count, days: SAVED_COMMITS_DAYS }),
      duration: 15_000,
    },
  )
}

/** What the user was shown, as the host checks it again before it removes anything. */
export function shownState(inspected: WorktreeInspection): WorktreeInspection {
  const of = (part: Checked) => ({
    exists: part.exists,
    branchExists: part.branchExists,
    head: part.head,
    uncommitted: part.uncommitted,
    unpushed: part.unpushed,
    merged: part.merged,
    ...(part.checkout !== undefined ? { checkout: part.checkout } : {}),
    ...(part.unsavedHead ? { unsavedHead: true as const } : {}),
  })
  return {
    ...of(inspected),
    ...(inspected.repositories
      ? {
          repositories: inspected.repositories.map((entry) => ({
            repo: entry.repo,
            path: entry.path,
            ...of(entry),
          })),
        }
      : {}),
  }
}

/** Closes the open question. */
export function closeRemoval(): void {
  const { question } = useWorktreeRemoval.getState()
  if (!question) return
  useWorktreeRemoval.setState({ question: null, busy: false })
  question.done()
}

/**
 * After sessions are archived, or before they are deleted: asks about each top-level session's
 * worktree that no other session still works in. Nothing is removed without the user's choice.
 */
export async function offerWorktreeRemoval(
  summaries: readonly SessionSummary[],
  reason: Exclude<RemovalReason, 'menu'>,
): Promise<void> {
  const candidates = dedupeWorktreeRemovalSessions(
    summaries.filter(
      (summary) =>
        summary.parentId === null &&
        summary.origin !== 'subagent' &&
        summary.origin !== 'bot_work' &&
        hasLiveWorktree(summary),
    ),
  )
  for (const summary of candidates) {
    const latest = useSessionsStore.getState().byId[summary.id] ?? summary
    if (!hasLiveWorktree(latest)) continue
    let inspected: Inspected
    try {
      inspected = await host('worktrees.inspect', { sessionId: summary.id })
    } catch (error) {
      toast(i18n.t('sidebar:worktree.inspectFailed', { error: errorMessage(error) }))
      continue
    }
    if (inspected.others.length > 0) continue
    if (!inspected.exists && !inspected.branchExists) continue
    await askRemoveWorktree(latest, reason, inspected)
  }
}

/**
 * Ends the terminals of the sessions in the worktree and those open in its folder, then removes
 * it with what the user was shown, and takes the host's new summary.
 */
export async function removeWorktree(
  summary: SessionSummary,
  branch: 'keep' | 'delete',
  inspected: Inspected,
): Promise<SessionSummary> {
  const path = summary.worktree?.path ?? ''
  const users = new Set([summary.id, ...inspected.others])
  const all = Object.values(useSessionsStore.getState().byId)
  // Sub-sessions share their parent's worktree, at any depth.
  for (let grew = true; grew;) {
    grew = false
    for (const s of all) {
      if (s.parentId !== null && users.has(s.parentId) && !users.has(s.id)) {
        users.add(s.id)
        grew = true
      }
    }
  }
  if (path !== '' && allowsTerminal(hostOfPath(path))) {
    await loadTerminals(path, undefined, { onlyIfRunning: true })
  }
  const ending = Object.values(useTerminalsStore.getState().byId).filter(
    (t) =>
      !t.stale &&
      t.exitCode === null &&
      (t.projectPath === path || (t.sessionId !== null && users.has(t.sessionId))),
  )
  await Promise.all(ending.map((t) => killTerminal(t.id)))
  const expected = shownState(inspected)
  const next = await host('worktrees.remove', { sessionId: summary.id, branch, expected })
  useSessionsStore.getState().upsert(next)
  return next
}
