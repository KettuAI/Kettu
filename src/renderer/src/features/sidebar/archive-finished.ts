import type { TFunction } from 'i18next'
import { rootSessionIds } from '@shared/session-archive'
import { archiveMany, archiveSession, treeIds, unarchiveSession } from '@renderer/app/actions'
import { isGoneSession } from '@renderer/app/gone-sessions'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, sessionHost } from '@renderer/lib/host'
import { useSessionsStore } from '@renderer/stores/sessions'
import { archivedToast, countTitle } from './archive-toast'
import { isArchiveChecking } from './archive-confirm-model'
import { workAtStake, type WorkAtStake } from './running-work'

const inFlightFinished = new Set<string>()

export interface PartitionedFinishedSessions {
  /** Sessions verified to have no running agent work, busy terminals, or unverified subtree state. */
  archivable: string[]
  /** Sessions skipped because they or a descendant have running work, busy terminals, or unverified state. */
  skipped: string[]
}

export interface FilteredFinishedSessions extends PartitionedFinishedSessions {
  /** Set when `workAtStake` itself rejected; all targets stay in `skipped` (fail-closed). */
  checkError: unknown | null
}

/** Resets in-flight batch archive guards; intended for tests. */
export function resetArchiveFinishedState(): void {
  inFlightFinished.clear()
}

/**
 * Splits candidate session IDs into verified-idle (`archivable`) and blocked/unverified (`skipped`)
 * using a fail-closed check across every candidate's full session subtree (`treeIds`).
 */
export function partitionFinishedByWork(
  targets: readonly string[],
  stake: WorkAtStake,
): PartitionedFinishedSessions {
  const uniqueTargets = [...new Set(targets)].filter((id) => id.length > 0)
  if (uniqueTargets.length === 0) return { archivable: [], skipped: [] }

  const treeByTarget = new Map<string, string[]>()
  const knownMemberIds = new Set<string>()
  for (const id of uniqueTargets) {
    const members = treeIds(id)
    treeByTarget.set(id, members)
    for (const member of members) knownMemberIds.add(member)
  }

  const blockedMemberIds = new Set<string>()
  const blockedHosts = new Set<string | null>()
  let blockAll = false

  for (const item of stake.items) {
    if (item.sessionId !== null && knownMemberIds.has(item.sessionId)) {
      blockedMemberIds.add(item.sessionId)
    } else if (item.sessionId !== null) {
      // A running item from an unseen descendant on the host cannot be attributed safely; fail
      // closed for every candidate on that host.
      blockedHosts.add(item.hostId ?? sessionHost(item.sessionId))
    } else {
      blockAll = true
    }
  }

  for (const id of stake.unverifiedSessionIds) {
    if (knownMemberIds.has(id)) {
      blockedMemberIds.add(id)
    } else {
      blockedHosts.add(sessionHost(id))
    }
  }

  for (const failure of stake.failedHosts) {
    if (failure.sessionIds.length === 0) {
      blockedHosts.add(failure.hostId)
      continue
    }
    for (const id of failure.sessionIds) {
      let matched = false
      for (const member of treeIds(id)) {
        if (knownMemberIds.has(member)) {
          blockedMemberIds.add(member)
          matched = true
        }
      }
      if (!matched) blockedHosts.add(failure.hostId)
    }
  }

  if (
    stake.unverified &&
    stake.failedHosts.length === 0 &&
    stake.unverifiedSessionIds.length === 0
  ) {
    blockAll = true
  }

  const archivable: string[] = []
  const skipped: string[] = []
  for (const id of uniqueTargets) {
    if (
      blockAll ||
      blockedHosts.has(sessionHost(id)) ||
      treeByTarget.get(id)!.some((member) => blockedMemberIds.has(member))
    ) {
      skipped.push(id)
    } else {
      archivable.push(id)
    }
  }
  return { archivable, skipped }
}

/**
 * Checks `workAtStake` for `ids` and separates sessions confirmed idle from those with running
 * agent work, busy terminals, or unverified host/terminal state. Fails closed if the check throws.
 */
export async function filterArchivableFinishedSessions(
  ids: readonly string[],
): Promise<FilteredFinishedSessions> {
  const uniqueTargets = [...new Set(ids)].filter((id) => id.length > 0)
  if (uniqueTargets.length === 0) {
    return { archivable: [], skipped: [], checkError: null }
  }
  try {
    const stake = await workAtStake(uniqueTargets)
    return { ...partitionFinishedByWork(uniqueTargets, stake), checkError: null }
  } catch (error) {
    return { archivable: [], skipped: uniqueTargets, checkError: error }
  }
}

function claimTargets(ids: readonly string[]): { targets: string[]; guarded: string[] } {
  const targets = [...new Set(ids)].filter((id) => {
    if (id.length === 0) return false
    const members = treeIds(id)
    return !members.some((member) => inFlightFinished.has(member)) && !isArchiveChecking(members)
  })
  if (targets.length === 0) return { targets: [], guarded: [] }
  const guarded = [...new Set(targets.flatMap((id) => treeIds(id)))]
  for (const id of guarded) inFlightFinished.add(id)
  return { targets, guarded }
}

function releaseGuarded(guarded: readonly string[]): void {
  for (const id of guarded) inFlightFinished.delete(id)
}

function readyRoots(ids: readonly string[]): { ready: string[]; deferred: number } {
  const ready: string[] = []
  let deferred = 0
  for (const id of ids) {
    if (isArchiveChecking(treeIds(id))) deferred += 1
    else ready.push(id)
  }
  return {
    ready: rootSessionIds(ready, useSessionsStore.getState().byId),
    deferred,
  }
}

/** Waits for all of them, and resolves to what went wrong. */
async function restoreAll(work: readonly Promise<unknown>[]): Promise<readonly unknown[]> {
  const results = await Promise.allSettled(work)
  return results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
}

/** Says why some were left out or did not archive, with an Undo for those that did. */
function partlyArchivedToast(
  title: string,
  undo: string,
  restore: () => Promise<readonly unknown[]>,
): void {
  toast(
    title,
    {
      label: undo,
      onClick: () => {
        void restore().then((failed) => {
          if (failed.length > 0) toast(errorMessage(failed[0]), undefined, { tone: 'warning' })
        })
      },
    },
    { tone: 'warning' },
  )
}

/**
 * Archives the finished sessions `ids` together after verifying via `workAtStake` that none of
 * their subtrees has running agent work, busy terminals, or unverified status. Sessions with live
 * or unverified work are skipped instead of being terminated. Overlapping triggers skip sessions
 * already being archived or confirmed.
 */
export function archiveFinishedSessions(ids: readonly string[], t: TFunction<'sidebar'>): void {
  const { targets, guarded } = claimTargets(ids)
  if (targets.length === 0) return
  void (async () => {
    try {
      const { archivable, skipped, checkError } = await filterArchivableFinishedSessions(targets)
      const { ready: toArchive } = readyRoots(archivable)
      const skippedCount = skipped.length

      if (toArchive.length === 0) {
        if (checkError !== null) {
          toast(errorMessage(checkError), undefined, { tone: 'warning' })
        } else if (skippedCount > 0) {
          toast(t('project.archivedFinishedSkippedOnly', { count: skippedCount }), undefined, {
            tone: 'warning',
          })
        }
        return
      }

      const results = await Promise.allSettled(toArchive.map((id) => archiveSession(id, true)))
      const done: string[] = []
      let firstError: string | null = null
      results.forEach((res, idx) => {
        if (res.status === 'fulfilled') {
          if (!isGoneSession(toArchive[idx]!)) done.push(toArchive[idx]!)
        } else if (firstError === null) firstError = errorMessage(res.reason)
      })
      if (done.length === 0) {
        if (firstError) toast(firstError, undefined, { tone: 'warning' })
        else if (skippedCount > 0) {
          toast(t('project.archivedFinishedSkippedOnly', { count: skippedCount }), undefined, {
            tone: 'warning',
          })
        }
        return
      }
      const restore = () => restoreAll(done.map((id) => unarchiveSession(id)))
      if (firstError || skippedCount > 0) {
        partlyArchivedToast(
          firstError
            ? t('row.archivedSome', {
                done: done.length,
                total: toArchive.length,
                error: firstError,
              })
            : t('project.archivedFinishedWithSkipped', {
                count: done.length,
                skipped: skippedCount,
              }),
          t('project.archivedFinishedUndo'),
          restore,
        )
      } else {
        archivedToast({
          title: countTitle((count) => t('project.archivedFinished', { count }), done.length),
          sessions: done,
          restore,
        })
      }
    } finally {
      releaseGuarded(guarded)
    }
  })()
}

export interface ArchiveCompletedActivityOptions {
  sessionIds: readonly string[]
  taskIds: readonly string[]
  archiveTask: (id: string) => Promise<void>
  unarchiveTask: (id: string) => Promise<void>
  t: TFunction<'sidebar'>
}

/**
 * Archives completed sessions and ended workflow tasks from Activity View after verifying via
 * `workAtStake` that candidate sessions have no running work, busy terminals, or unverified state.
 */
export async function archiveCompletedActivityBatch({
  sessionIds,
  taskIds,
  archiveTask,
  unarchiveTask,
  t,
}: ArchiveCompletedActivityOptions): Promise<void> {
  const { targets: claimedSessions, guarded } = claimTargets(sessionIds)
  const uniqueTasks = [...new Set(taskIds)].filter((id) => id.length > 0)
  if (claimedSessions.length === 0 && uniqueTasks.length === 0) return

  try {
    const checked =
      claimedSessions.length > 0
        ? await filterArchivableFinishedSessions(claimedSessions)
        : { archivable: [], skipped: [], checkError: null }
    const { ready: toArchiveSessions } = readyRoots(checked.archivable)
    const skippedCount = checked.skipped.length

    if (toArchiveSessions.length === 0 && uniqueTasks.length === 0) {
      if (checked.checkError !== null) {
        toast(errorMessage(checked.checkError), undefined, { tone: 'warning' })
      } else if (skippedCount > 0) {
        toast(t('project.archivedFinishedSkippedOnly', { count: skippedCount }), undefined, {
          tone: 'warning',
        })
      }
      return
    }

    const [sessionResults, taskResults] = await Promise.all([
      toArchiveSessions.length > 0 ? archiveMany(toArchiveSessions, true) : Promise.resolve([]),
      Promise.allSettled(uniqueTasks.map((id) => archiveTask(id))),
    ])

    const results = [...sessionResults, ...taskResults]
    const doneSessions: string[] = []
    const doneTasks: string[] = []
    let firstError: string | null =
      checked.checkError !== null ? errorMessage(checked.checkError) : null
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        if (index < toArchiveSessions.length) {
          if (!isGoneSession(toArchiveSessions[index]!))
            doneSessions.push(toArchiveSessions[index]!)
        } else doneTasks.push(uniqueTasks[index - toArchiveSessions.length]!)
      } else if (firstError === null) {
        firstError = errorMessage(result.reason)
      }
    })

    const doneCount = doneSessions.length + doneTasks.length
    if (doneCount === 0) {
      if (firstError) toast(firstError, undefined, { tone: 'warning' })
      else if (skippedCount > 0) {
        toast(t('project.archivedFinishedSkippedOnly', { count: skippedCount }), undefined, {
          tone: 'warning',
        })
      }
      return
    }

    const total =
      toArchiveSessions.length +
      uniqueTasks.length +
      (checked.checkError !== null ? skippedCount : 0)
    const restore = () =>
      restoreAll([
        ...doneSessions.map((id) => unarchiveSession(id)),
        ...doneTasks.map((id) => unarchiveTask(id)),
      ])
    if (firstError || skippedCount > 0) {
      partlyArchivedToast(
        firstError
          ? t('activity.archivedSome', { done: doneCount, total, error: firstError })
          : t('activity.archivedCompletedWithSkipped', {
              count: doneCount,
              skipped: skippedCount,
            }),
        t('row.undo'),
        restore,
      )
    } else {
      archivedToast({
        title: countTitle((count) => t('activity.archivedCompleted', { count }), doneCount),
        sessions: doneSessions,
        tasks: doneTasks,
        restore,
      })
    }
  } finally {
    releaseGuarded(guarded)
  }
}
