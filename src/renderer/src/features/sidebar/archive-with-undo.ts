import { Archive03Icon } from '@hugeicons/core-free-icons'
import type { SessionPinScope, SessionSummary } from '@shared/agent-host'
import { sessionPinScope } from '@shared/session-pin'
import { archiveMany, archiveSession, pinSession, unarchiveSession } from '@renderer/app/actions'
import { isGoneSession } from '@renderer/app/gone-sessions'
import type { ToastId } from '@renderer/components/affect/toaster'
import { toast, undoToast } from '@renderer/components/ui/toast'
import { setTaskArchived, updateTask } from '@renderer/features/tasks/actions'
import { offerWorktreeRemoval } from '@renderer/features/worktrees/remove-worktree-model'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { listedSubSessions, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { confirmArchive } from './archive-confirm-model'
import { markReturning } from './row-exit'
import { archiveWavesForAlone, rootSessionIds, settle } from './session-menu-model'

/**
 * Archives with a toast that undoes it for six seconds, with their sub-sessions as `subSessions`
 * says, once the user said whether they go when it does not, and confirmed when anything of theirs
 * runs, which archiving stops. Undo takes back the ones that archived, with the sub-sessions they
 * left; the toast names the failure when some did not, since a second toast would replace it.
 */
export function archiveWithUndo(
  ids: readonly string[],
  title: string,
  subSessions?: boolean,
): void {
  void confirmArchive(ids, subSessions).then(
    (answer) => {
      if (answer) archiveNow(ids, title, answer.subSessions)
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
  toast(
    failure
      ? i18n.t('sidebar:activity.archivedSome', {
          done,
          total: sessionIds.length + taskIds.length,
          error: failure,
        })
      : i18n.t('sidebar:activity.archivedCompleted', { count: done }),
    {
      label: i18n.t('sidebar:row.undo'),
      onClick: () => {
        markReturning([...sessions, ...tasks.done])
        void Promise.all([
          settle(sessions, async (id) => {
            await unarchiveSession(id)
            const prevScope = sessionPins.get(id)
            if (prevScope) await pinSession(id, true, prevScope).catch(() => {})
          }),
          settle(tasks.done, async (id) => {
            await setTaskArchived(id, false)
            const prevScope = taskPins.get(id)
            if (prevScope) {
              await updateTask(id, { pinned: true, pinScope: prevScope }).catch(() => {})
            }
          }),
        ]).then((results) => {
          const failed = results.flatMap((result) => result.errors)
          if (failed.length > 0) toast(errorMessage(failed[0]))
        })
      },
    },
    { icon: Archive03Icon },
  )
  void offerWorktreeRemoval(
    before.filter((s) => sessions.includes(s.id)),
    'archived',
  )
  return failure === null
}

/** The rows' Archive tool's sessions while its toast is up, which one Undo brings back together. */
let quickBatch: { toastId: ToastId; ids: string[]; pins: Map<string, SessionPinScope> } | null =
  null
/** Until when the rows' Archive tool ignores clicks. */
let quickQuietUntil = 0
/**
 * A row leaves in row-exit's 0.15 s slide and 0.18 s close, which brings the next row under the
 * pointer: clicks that soon after are a double click's second, not a second archive.
 */
const QUICK_QUIET_MS = 350

/**
 * Archives a session from its row's Archive tool as the menu's Archive does, with its sub-sessions
 * when it has any (the menu's first item), since a tool asks nothing more. Archives from the tool
 * while its toast is up add up in that toast, whose Undo brings them all back.
 */
export function quickArchiveSession(summary: SessionSummary): void {
  const now = performance.now()
  if (now < quickQuietUntil) return
  quickQuietUntil = now + QUICK_QUIET_MS
  const withSubSessions =
    listedSubSessions(useSessionsStore.getState().byId, summary.id).length > 0 ? true : undefined
  const title = i18n.t('sidebar:row.archived', { title: sessionTitle(summary) })
  void confirmArchive([summary.id], withSubSessions).then(
    (answer) => {
      if (answer) archiveNow([summary.id], title, answer.subSessions, true)
    },
    (error: unknown) => {
      toast(errorMessage(error))
    },
  )
}

function quickArchiveToast(
  done: readonly string[],
  pins: ReadonlyMap<string, SessionPinScope>,
  title: string,
): void {
  const ids = [...(quickBatch?.ids ?? []), ...done]
  const mergedPins = new Map(quickBatch?.pins ?? [])
  for (const [id, scope] of pins) mergedPins.set(id, scope)
  const toastId = undoToast(
    {
      title: ids.length === 1 ? title : i18n.t('sidebar:row.archivedCount', { count: ids.length }),
    },
    {
      label: i18n.t('sidebar:row.undo'),
      onClick: () => {
        if (quickBatch?.toastId === toastId) quickBatch = null
        markReturning(ids)
        void settle(ids, async (id) => {
          await unarchiveSession(id)
          const prevScope = mergedPins.get(id)
          if (prevScope) await pinSession(id, true, prevScope).catch(() => {})
        }).then(({ errors: failed }) => {
          if (failed.length > 0) toast(errorMessage(failed[0]))
        })
      },
    },
    {
      ...(quickBatch && { id: quickBatch.toastId }),
      duration: 6000,
      icon: Archive03Icon,
      onDismiss: () => {
        if (quickBatch?.toastId === toastId) quickBatch = null
      },
    },
  )
  quickBatch = { toastId, ids, pins: mergedPins }
}

function archiveNow(
  ids: readonly string[],
  title: string,
  subSessions: boolean,
  quick = false,
): void {
  // Read before archiving: the question names the sessions as they were, and Undo restores pins.
  const { byId } = useSessionsStore.getState()
  const before = ids.flatMap((id) => (byId[id] ? [byId[id]] : []))
  const priorPins = new Map<string, SessionPinScope>()
  for (const s of before) {
    const scope = sessionPinScope(s)
    if (scope !== null) priorPins.set(s.id, scope)
  }
  const subCount = ids.length === 1 && subSessions ? listedSubSessions(byId, ids[0]!).length : 0
  const effectiveTitle =
    ids.length === 1 && subCount > 0 && before[0]
      ? i18n.t('sidebar:row.archivedWithSubs', {
          title: sessionTitle(before[0]),
          count: subCount,
        })
      : title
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
    if (quick && !failure) {
      // The row leaves now, whatever the confirmation took.
      quickQuietUntil = performance.now() + QUICK_QUIET_MS
      quickArchiveToast(done, priorPins, effectiveTitle)
      void offerWorktreeRemoval(
        before.filter((s) => done.includes(s.id)),
        'archived',
      )
      return
    }
    const archived = failure
      ? i18n.t('sidebar:row.archivedSome', { done: done.length, total, error: failure })
      : effectiveTitle
    toast(
      archived,
      {
        label: i18n.t('sidebar:row.undo'),
        onClick: () => {
          markReturning(done)
          void settle(done, async (id) => {
            await unarchiveSession(id)
            const prevScope = priorPins.get(id)
            if (prevScope) await pinSession(id, true, prevScope).catch(() => {})
          }).then(({ errors: failed }) => {
            if (failed.length > 0) toast(errorMessage(failed[0]))
          })
        },
      },
      { icon: Archive03Icon },
    )
    void offerWorktreeRemoval(
      before.filter((s) => done.includes(s.id)),
      'archived',
    )
  })
}
