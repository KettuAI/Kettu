// A message a Routine bound to this session sent as one of its runs: the quoted card other
// senders get, headed by the Routine, whose name opens its page.

import type { ReactNode } from 'react'
import { ArrowTurnBackwardIcon, RepeatIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { FromRoutine } from '@shared/routine-target'
import { useRoutinesStore } from '@renderer/stores/routines'
import { openRoutine } from '@renderer/stores/view'

export function FromRoutineCard({
  routine,
  children,
}: {
  routine: FromRoutine
  children: ReactNode
}) {
  const { t } = useTranslation('session')
  // The Routine's name now, or as it was when it sent this when it is gone.
  const name = useRoutinesStore((s) => s.byId[routine.id]?.name) ?? routine.name
  const present = useRoutinesStore((s) => routine.id in s.byId)
  const label = t('routineOrigin.title', { name })
  return (
    <figure className="ks-from" data-origin="routine">
      <figcaption className="ks-from__head">
        <HugeiconsIcon icon={RepeatIcon} strokeWidth={1.9} aria-hidden className="size-3.5" />
        {present ? (
          <button
            type="button"
            className="min-w-0 truncate rounded-sm outline-none hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline"
            title={t('routineOrigin.open')}
            onClick={() => openRoutine(routine.id)}
          >
            {label}
          </button>
        ) : (
          <span className="min-w-0 truncate">{label}</span>
        )}
        <HugeiconsIcon
          icon={ArrowTurnBackwardIcon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3 shrink-0"
        />
      </figcaption>
      {children}
    </figure>
  )
}
