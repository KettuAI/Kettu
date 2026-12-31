import { Archive03Icon } from '@hugeicons/core-free-icons'
import type { SessionPinScope, SessionSummary } from '@shared/agent-host'
import { sessionPinScope } from '@shared/session-pin'
import { archiveMany, archiveSession, pinSession, unarchiveSession } from '@renderer/app/actions'
import { isGoneSession } from '@renderer/app/gone-sessions'
import { namedTitle, toast, type ToastTitle } from '@renderer/components/ui/toast'
import { setTaskArchived, updateTask } from '@renderer/features/tasks/actions'
import { offerWorktreeRemoval } from '@renderer/features/worktrees/remove-worktree-model'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { ownSession } from '@renderer/lib/window-role'
import { listedSubSessions, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { confirmArchive } from './archive-confirm-model'
import { archivedTitle, archivedToast, countTitle } from './archive-toast'
import { markReturning } from './row-exit'
import { archiveWavesForAlone, rootSessionIds, settle } from './session-menu-model'

/**
 * Archives with a toast that undoes it for six seconds, with their sub-sessions as `subSessions`
 * says, once the user said whether they go when it does not, and confirmed when anything of theirs
 * runs, which archiving stops. Undo takes back the ones that archived, with the sub-sessions they
 * left; when some did not, their toast names the failure and stands on its own.
 */
export function archiveWithUndo(ids: readonly string[], subSessions?: boolean): void {
  void confirmArchive(ids, subSessions).then(
    (answer) => {
      if (answer) archiveNow(ids, answer.subSessions)
    },
    (error: unknown) => {
      toast(errorMessage(error))
    },
  )
}

/**
 * Archives the sessions, with their sub-sessions, and workflow tasks picked in Activity's Completed
 * section, confirmed first when anything of theirs runs. One toast undoes them all. Resolves to
 * whether every one archived, so a selection the user kept or that failed stays picked.
 */
export async function archivePickedWithUndo(
  sessionIds: readonly string[],
  taskIds: readonly string[],
): Promise<boolean> {
  let subSessions = true
  if (sessionIds.length > 0) {
    try {
      const answer = await confirmArchive(sessionIds, true)
      if (!answer) return false
      subSessions = answer.subSessions
    } catch (error) {
      toast(errorMessage(error))
      return false
    }
  }
  const { byId } = useSessionsStore.getState()
  const before = sessionIds.flatMap((id) => (byId[id] ? [byId[id]] : []))
  const sessionPins = new Map<string, SessionPinScope>()
  for (const s of before) {
    const scope = sessionPinScope(s)
    if (scope !== null) sessionPins.set(s.id, scope)
  }
  const taskSummaries = useTasksStore.getState().summaries
  const taskPins = new Map<string, SessionPinScope>()
  for (const id of taskIds) {
    const task = taskSummaries[id]
    const scope = task ? sessionPinScope(task) : null
    if (scope !== null) taskPins.set(id, scope)
  }
  const [sessionResults, tasks] = await Promise.all([
    archiveMany(sessionIds, subSessions),
    settle(taskIds, (id) => setTaskArchived(id, true)),
  ])
  const sessions = sessionIds.filter(
    (id, index) => sessionResults[index]?.status === 'fulfilled' && !isGoneSession(id),
  )
  const errors = [
    ...sessionResults.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
    ...tasks.errors,
  ]
  const failure = errors.length > 0 ? errorMessage(errors[0]) : null
  const done = sessions.length + tasks.done.length
  if (done === 0) {
    if (failure) toast(failure)
    return failure === null
  }
  const restore = async (): Promise<readonly unknown[]> => {
    markReturning([...sessions, ...tasks.done])
    const results = await Promise.all([
      restoreSessions(sessions, sessionPins),
      settle(tasks.done, async (id) => {
        await setTaskArchived(id, false)
        const prevScope = taskPins.get(id)
        if (prevScope) await updateTask(id, { pinned: true, pinScope: prevScope }).catch(() => {})
      }),
    ])
    return results.flatMap((result) => result.errors)
  }
  if (failure) {
    archivedSomeToast(
      i18n.t('sidebar:activity.archivedSome', {
        done,
        total: sessionIds.length + taskIds.length,
        error: failure,
      }),
      restore,
    )
  } else {
    archivedToast({
      title: countTitle((count) => i18n.t('sidebar:activity.archivedCompleted', { count }), done),
      sessions,
      tasks: tasks.done,
      restore,
    })
  }
  void offerWorktreeRemoval(
    before.filter((s) => sessions.includes(s.id)),
    'archived',
  )
  return failure === null
}

/** Brings the sessions back, each to the pin it had. */
const restoreSessions = (ids: readonly string[], pins: ReadonlyMap<string, SessionPinScope>) =>
  settle(ids, async (id) => {
    await unarchiveSession(id)
    const prevScope = pins.get(id)
    if (prevScope) await pinSession(id, true, prevScope).catch(() => {})
  })

/** Says why some did not archive, with an Undo for those that did. */
function archivedSomeToast(title: string, restore: () => Promise<readonly unknown[]>): void {
  toast(
    title,
    {
      label: i18n.t('sidebar:row.undo'),
      onClick: () => {
        void restore().then((failed) => {
          if (failed.length > 0) toast(errorMessage(failed[0]), undefined, { tone: 'warning' })
        })
      },
    },
    { icon: Archive03Icon },
  )
}

/** Until when the rows' Archive tool ignores clicks. */
let quickQuietUntil = 0
/**
 * A row leaves in row-exit's 0.15 s slide and 0.18 s close, which brings the next row under the
 * pointer: clicks that soon after are a double click's second, not a second archive.
 */
const QUICK_QUIET_MS = 350

/**
 * Archives a session from its row's Archive tool as the menu's Archive does, with its sub-sessions
 * when it has any (the menu's first item), since a tool asks nothing more.
 */
export function quickArchiveSession(summary: SessionSummary): void {
  const now = performance.now()
  if (now < quickQuietUntil) return
  quickQuietUntil = now + QUICK_QUIET_MS
  const withSubSessions =
    listedSubSessions(useSessionsStore.getState().byId, summary.id).length > 0 ? true : undefined
  void confirmArchive([summary.id], withSubSessions).then(
    (answer) => {
      if (answer) archiveNow([summary.id], answer.subSessions, true)
    },
    (error: unknown) => {
      toast(errorMessage(error))
    },
  )
}

/** What the toast says of `archived` sessions that archived, `before` as they were. */
function titleOf(
  before: readonly SessionSummary[],
  archived: number,
  subCount: number,
): ToastTitle {
  const [first] = before
  if (archived !== 1 || before.length !== 1 || !first) {
    return countTitle((count) => i18n.t('sidebar:row.archivedCount', { count }), archived)
  }
  return subCount > 0
    ? namedTitle(
        (title) => i18n.t('sidebar:row.archivedWithSubs', { title, count: subCount }),
        sessionTitle(first),
      )
    : archivedTitle(sessionTitle(first))
}

/** Archives the sessions as the user said to; a session's own window leaves it to the main one. */
export function archiveNow(ids: readonly string[], subSessions: boolean, quick = false): void {
  const own = ownSession()
  if (own && ids.includes(own.sessionId)) {
    window.kettu.sessionWindows?.archive(subSessions)
    return
  }
  // Read before archiving: the question names the sessions as they were, and Undo restores pins.
  const { byId } = useSessionsStore.getState()
  const before = ids.flatMap((id) => (byId[id] ? [byId[id]] : []))
  const priorPins = new Map<string, SessionPinScope>()
  for (const s of before) {
    const scope = sessionPinScope(s)
    if (scope !== null) priorPins.set(s.id, scope)
  }
  const subCount = ids.length === 1 && subSessions ? listedSubSessions(byId, ids[0]!).length : 0
  const waves = subSessions ? [rootSessionIds(ids, byId)] : archiveWavesForAlone(ids, byId)
  const total = waves.reduce((sum, wave) => sum + wave.length, 0)
  const run = async (): Promise<{ done: string[]; errors: unknown[] }> => {
    const done: string[] = []
    const errors: unknown[] = []
    for (const wave of waves) {
      const result = await settle(wave, (id) => archiveSession(id, subSessions))
      // One its host no longer has just leaves: there is nothing to undo.
      done.push(...result.done.filter((id) => !isGoneSession(id)))
      errors.push(...result.errors)
    }
    return { done, errors }
  }
  void run().then(({ done, errors }) => {
    const failure = errors.length > 0 ? errorMessage(errors[0]) : null
    if (done.length === 0) {
      if (failure) toast(failure)
      return
    }
    // The row leaves now, whatever the confirmation took.
    if (quick) quickQuietUntil = performance.now() + QUICK_QUIET_MS
    const restore = async (): Promise<readonly unknown[]> => {
      markReturning(done)
      return (await restoreSessions(done, priorPins)).errors
    }
    if (failure) {
      archivedSomeToast(
        i18n.t('sidebar:row.archivedSome', { done: done.length, total, error: failure }),
        restore,
      )
    } else {
      // A picked sub-session goes with its picked parent, and counts as picked.
      const sessions = ids.filter((id) => !isGoneSession(id))
      archivedToast({ title: titleOf(before, sessions.length, subCount), sessions, restore })
    }
    void offerWorktreeRemoval(
      before.filter((s) => done.includes(s.id)),
      'archived',
    )
  })
}
