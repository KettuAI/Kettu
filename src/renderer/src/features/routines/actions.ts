// What the routines pages do beyond a single request, such as opening a run's session or
// duplicating a routine into a prefilled new-routine draft.

import type { SessionSummary } from '@shared/agent-host'
import type { RoutineRun, RoutineView } from '@shared/routines'
import { host, routineHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openRoutine, openSession } from '@renderer/stores/view'
import { duplicateRoutineDraft, routineUnseenKind } from './model'

/** Opens the session of one of the routine's runs, from the session list or the routine's runs. */
export async function openRoutineRun(
  routine: RoutineView,
  run: Pick<RoutineRun, 'id' | 'sessionId'>,
): Promise<void> {
  if (!run.sessionId) return
  const fromRuns = () =>
    useRoutinesStore.getState().runs[routine.id]?.items.find((item) => item.id === run.id)
      ?.session ?? null
  let session: SessionSummary | null = useSessionsStore.getState().byId[run.sessionId] ?? fromRuns()
  if (!session) {
    await useRoutinesStore.getState().loadRuns(routine.id)
    session = fromRuns()
  }
  if (!session) {
    // Fallback when an in-flight loadRuns skipped our call above before resolving.
    const page = await host('routines.runs', { routineId: routine.id })
    session = page.runs.find((item) => item.id === run.id)?.session ?? null
  }
  if (!session) throw new Error(i18n.t('routines:routine.openRunFailed'))
  useSessionsStore.getState().upsert(session)
  openSession(session.id, session.projectPath)
}

/**
 * Opens the session of the routine's run at work. The session list leaves out routine runs, so a
 * window that did not see the run start finds its session among the routine's runs.
 */
export async function openActiveRun(routine: RoutineView): Promise<void> {
  if (!routine.activeRun) return
  await openRoutineRun(routine, routine.activeRun)
}

/** Opens the session of the routine's last run and clears unseen results on that routine. */
export async function openLastRun(routine: RoutineView): Promise<void> {
  if (!routine.lastRun) return
  await openRoutineRun(routine, routine.lastRun)
  if (routineUnseenKind(routine) !== null) {
    void useRoutinesStore
      .getState()
      .markSeen(routine.id)
      .catch(() => {})
  }
}

/** Opens New routine prefilled with a full copy of the given routine's configuration. */
export function duplicateRoutine(routine: RoutineView): void {
  openRoutine(null, {
    duplicate: {
      sourceId: routine.id,
      hostId: routineHost(routine.id),
      draft: duplicateRoutineDraft(routine),
    },
  })
}
