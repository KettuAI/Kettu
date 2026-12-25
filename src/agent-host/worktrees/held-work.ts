// What a worktree holds that removing it would lose. Every removal asks here.

import type { WorktreeHold, WorktreeInspection, WorktreeRepositoryInspection } from '@shared/git'
import type { WorktreeRecord } from '../storage'

/** Why a worktree still holds work that removing it could lose. */
export type WorktreeUnsettled = 'uncommitted' | 'unpushed' | 'unknown'

type Checked = WorktreeInspection | WorktreeRepositoryInspection

function heldIn(state: Checked, finishLeftover: boolean): WorktreeUnsettled | null {
  if (state.uncommitted > 0) return 'uncommitted'
  if (state.unreachable || (state.unlisted && !finishLeftover)) return 'unknown'
  if (state.unsavedHead || (state.unpushed > 0 && !state.merged)) return 'unpushed'
  return null
}

/** What in the worktree is not kept anywhere else; null when its folder can go. */
export function worktreeHeld(
  state: WorktreeInspection,
  finishLeftover = false,
): WorktreeUnsettled | null {
  if (state.uncommitted > 0) return 'uncommitted'
  const parts: Checked[] = state.repositories?.length ? state.repositories : [state]
  const held = parts.map((part) => heldIn(part, finishLeftover)).filter((why) => why !== null)
  return held.includes('unknown') ? 'unknown' : (held[0] ?? null)
}

/** As `worktreeHeld`, for work that also counts as unfinished until its branch is merged. */
export function worktreeUnsettled(
  state: WorktreeInspection,
  finishLeftover = false,
): WorktreeUnsettled | null {
  const held = worktreeHeld(state, finishLeftover)
  if (held !== null) return held
  if (!state.branchExists) return 'unknown'
  if (state.repositories?.some((entry) => entry.exists && !entry.branchExists)) return 'unknown'
  return state.merged ? null : 'unpushed'
}

/**
 * Whether `state` proves that a worktree folder is already gone from disk (never because the
 * repository or parent directory is unmounted/unreachable) AND that none of its work would be
 * lost: no uncommitted files, no unsaved detached commits, and every repository's branch is
 * either deleted or already merged into its target branch.
 */
export function isWorktreeExternallyGone(state: WorktreeInspection): boolean {
  if (state.exists || state.unreachable || state.unlisted || state.unsavedHead) return false
  if (state.uncommitted > 0) return false
  const parts: Checked[] = state.repositories?.length ? state.repositories : [state]
  return parts.every(
    (part) =>
      !part.exists &&
      !part.unreachable &&
      !part.unlisted &&
      !part.unsavedHead &&
      part.uncommitted === 0 &&
      (!part.branchExists || part.merged),
  )
}

/** Which repositories keep a worktree on disk, and why. */
export function worktreeHolds(
  projectPath: string,
  record: WorktreeRecord,
  state: WorktreeInspection,
): WorktreeHold[] {
  const parts: { repo: string; path: string; state: Checked }[] = state.repositories?.length
    ? state.repositories.map((entry) => ({ repo: entry.repo, path: entry.path, state: entry }))
    : [{ repo: projectPath, path: record.path, state }]
  const holds = parts.flatMap(({ repo, path, state: part }): WorktreeHold[] => {
    const why = heldIn(part, false)
    if (why === null) return []
    const count =
      why === 'uncommitted'
        ? part.uncommitted
        : why === 'unpushed'
          ? (part.unsaved?.count ?? 0) + (part.merged ? 0 : part.unpushed)
          : 0
    return [{ repo, path, why, ...(count > 0 ? { count } : {}) }]
  })
  // Files a multi-repository folder has beside its repositories.
  const counted = parts.reduce((sum, part) => sum + part.state.uncommitted, 0)
  if (state.uncommitted > counted) {
    const count = state.uncommitted - counted
    holds.push({ repo: projectPath, path: record.path, why: 'uncommitted', count })
  }
  return holds
}

function same(now: Checked, shown: Checked): boolean {
  return (
    now.exists === shown.exists &&
    now.head === shown.head &&
    now.uncommitted === shown.uncommitted &&
    now.unpushed === shown.unpushed &&
    // A client that does not know of these commits never showed them.
    Boolean(now.unsavedHead) === Boolean(shown.unsavedHead) &&
    // Nor of what is checked out, unless it said there was nothing it could read.
    (now.checkout === shown.checkout || (shown.checkout === undefined && !shown.unsavedHead)) &&
    (now.merged || !shown.merged)
  )
}

/** Whether the worktree is still as it was shown. */
export function sameWorktreeState(
  now: WorktreeInspection,
  shown: WorktreeInspection,
  keyOf: (path: string) => string,
): boolean {
  if (!same(now, shown)) return false
  // An older client does not send the repositories.
  if (!shown.repositories) return true
  const byPath = new Map(shown.repositories.map((entry) => [keyOf(entry.path), entry]))
  const current = now.repositories ?? []
  return (
    current.length === byPath.size &&
    current.every((entry) => {
      const before = byPath.get(keyOf(entry.path))
      return before !== undefined && same(entry, before)
    })
  )
}
