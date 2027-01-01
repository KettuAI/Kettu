// What the routines pages do beyond a single request, such as opening a run's session or
// duplicating a routine into a prefilled new-routine draft.

import type { SessionSummary } from '@shared/agent-host'
import { newRoutineDraftKey } from '@shared/routine-new-draft'
import type { RoutineRun, RoutineView } from '@shared/routines'
import { host, routineHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { clearNewRoutineDraft, useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openRoutine, openSession } from '@renderer/stores/view'
import { windowHost } from '@renderer/stores/window-host'
import { openSessionHome } from '@renderer/features/bots/open-bot-chat'
import type { RoutineExampleId } from './examples'
import { duplicateRoutineDraft, type RoutineDuplicateDraft } from './model'

/** Opens the session of one of the routine's runs, from the session list or the routine's runs. */
export async function openRoutineRun(
  routine: RoutineView,
  run: Pick<RoutineRun, 'id' | 'sessionId' | 'targetSessionId'>,
): Promise<void> {
  if (!run.sessionId) {
    // A run of a routine bound to a session went into the user's own session, which is listed.
    const target = run.targetSessionId && useSessionsStore.getState().byId[run.targetSessionId]
    if (run.targetSessionId && !target) throw new Error(i18n.t('routines:target.openFailed'))
    if (target) openSessionHome(target)
    return
  }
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

/** Opens the session of the routine's last run; its host counts that run as seen once it shows. */
export async function openLastRun(routine: RoutineView): Promise<void> {
  if (!routine.lastRun) return
  await openRoutineRun(routine, routine.lastRun)
}

/** Opens New routine prefilled with a full copy of the given routine's configuration. */
export function duplicateRoutine(routine: RoutineView): void {
  openFilledRoutine({
    duplicate: {
      sourceId: routine.id,
      hostId: routineHost(routine.id),
      draft: duplicateRoutineDraft(routine),
    },
  })
}

/** Opens New routine with what an example or a copy brings, over what was left of it last time. */
export function openFilledRoutine(
  from: { example: RoutineExampleId } | { duplicate: RoutineDuplicateDraft },
): void {
  const window = windowHost()
  clearNewRoutineDraft(
    newRoutineDraftKey({
      fixedHost: window.kind === 'one' ? window.hostId : undefined,
      ...('example' in from
        ? { example: from.example }
        : { duplicateSourceId: from.duplicate.sourceId }),
    }),
  )
  openRoutine(null, from)
}
