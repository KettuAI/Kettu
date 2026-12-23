// How many run sessions a routine keeps: the choices, what the setting says about them, and the
// question before a smaller number deletes sessions or one from another computer applies here.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  hostKeepsAllRuns,
  KEPT_RUNS_WITH_ALL,
  keptRunsFields,
  keptRunsOf,
  type KeptRuns,
} from '@shared/kept-runs'
import {
  KEPT_RUN_SESSIONS,
  type KeptRunSessions,
  type RoutineChanges,
  type RoutineView,
} from '@shared/routines'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { SetButton } from '@renderer/features/settings/controls'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { errorMessage, host, routineHost } from '@renderer/lib/host'

export interface KeptRunsOptions {
  value: `${KeptRuns}`
  options: { value: `${KeptRuns}`; label: string }[]
  description: string
}

export function parseKeptRuns(value: `${KeptRuns}`): KeptRuns {
  return value === 'all' ? 'all' : (Number(value) as KeptRunSessions)
}

/** The choices `hostId` takes and what it does with the sessions beyond the chosen one. */
export function useKeptRunsOptions(hostId: string | null, kept: KeptRuns): KeptRunsOptions {
  const { t } = useTranslation('routines')
  const all = hostKeepsAllRuns(useProjectHostVersion(hostId))
  return {
    // An older host leaves out the mark for all and goes by the number beside it.
    value: `${!all && kept === 'all' ? KEPT_RUNS_WITH_ALL : kept}`,
    options: [
      ...KEPT_RUN_SESSIONS.map((count) => ({
        value: String(count) as `${KeptRunSessions}`,
        label: t('routine.keptRunsOption', { count }),
      })),
      ...(all ? [{ value: 'all' as const, label: t('routine.keptRunsAll') }] : []),
    ],
    description: !all
      ? t('routine.keptRunsOlderHost')
      : kept === 'all'
        ? t('routine.keptRunsAllDescription')
        : t('routine.keptRunsDescription'),
  }
}

/** The setting of a saved routine: its value, its description, Review while a number waits. */
export function useKeptRuns(
  routine: RoutineView,
  save: (changes: RoutineChanges) => void,
  onError: (message: string | null) => void,
): KeptRunsOptions & {
  disabled: boolean
  choose: (value: `${KeptRuns}`) => void
  review: ReactNode
  dialog: ReactNode
} {
  const { t } = useTranslation('routines')
  const hostId = routineHost(routine.id)
  const counts = hostKeepsAllRuns(useProjectHostVersion(hostId))
  const [counting, setCounting] = useState(false)
  const [asked, setAsked] = useState<{ kept: KeptRunSessions; count: number } | null>(null)
  const [open, setOpen] = useState(false)
  const current = keptRunsOf(routine)
  const waiting = routine.waitingKeptRunSessions
  const { value, options, description } = useKeptRunsOptions(hostId, current)

  const ask = async (kept: KeptRunSessions, always: boolean) => {
    onError(null)
    setCounting(true)
    try {
      const { count } =
        kept >= routine.sessions
          ? { count: 0 }
          : counts
            ? await host('routines.countRemoved', { routineId: routine.id, keptRunSessions: kept })
            : { count: routine.sessions - kept }
      if (count === 0 && !always) return save(keptRunsFields(kept))
      setAsked({ kept, count })
      setOpen(true)
    } catch (error) {
      onError(errorMessage(error))
    } finally {
      setCounting(false)
    }
  }

  return {
    options,
    description:
      waiting === undefined
        ? description
        : current === 'all'
          ? t('routine.keptRunsWaitingAll', { waiting })
          : t('routine.keptRunsWaiting', { waiting, kept: current }),
    value: waiting === undefined ? value : `${waiting}`,
    disabled: counting,
    choose: (value) => {
      const kept = parseKeptRuns(value)
      if (kept === 'all') save(keptRunsFields(kept))
      else void ask(kept, false)
    },
    review:
      waiting === undefined ? null : (
        <SetButton loading={counting} onClick={() => void ask(waiting, true)}>
          {t('routine.keptRunsReview')}
        </SetButton>
      ),
    dialog: (
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        {asked && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {asked.count > 0
                  ? t('routine.keptConfirmTitle', { count: asked.count })
                  : t('routine.keptConfirmNoneTitle', { count: asked.kept })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {asked.count > 0
                  ? t(counts ? 'routine.keptConfirm' : 'routine.keptConfirmOlderHost', {
                      count: asked.kept,
                    })
                  : t('routine.keptConfirmNone')}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('routine.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                variant={asked.count > 0 ? 'destructive' : 'default'}
                onClick={() => {
                  save(keptRunsFields(asked.kept))
                  setOpen(false)
                }}
              >
                {asked.count > 0
                  ? t('routine.keptConfirmAction')
                  : t('routine.keptConfirmNoneAction')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    ),
  }
}
