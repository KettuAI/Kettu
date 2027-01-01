// The Routines whose runs come into a session as new turns, and the menu that lists them.

import { Add01Icon, RepeatIcon } from '@hugeicons/core-free-icons'
import { useShallow } from 'zustand/react/shallow'
import type { RoutineView } from '@shared/routines'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { useRoutinesStore } from '@renderer/stores/routines'
import { openRoutine } from '@renderer/stores/view'

/** The Routines bound to the session, by name. */
export function useBoundRoutines(sessionId: string): RoutineView[] {
  return useRoutinesStore(
    useShallow((s) =>
      Object.values(s.byId)
        .filter((routine) => routine.targetSessionId === sessionId)
        .sort((a, b) => a.name.localeCompare(b.name)),
    ),
  )
}

/** The menu of the bound Routines: each one's page, then a new Routine bound to the session. */
export function boundRoutineItems(
  sessionId: string,
  routines: readonly RoutineView[],
  words: { lost: string; off: string; add: string },
): MenuItem[] {
  return [
    ...routines.map((routine) => ({
      label: routine.name,
      icon: RepeatIcon,
      value: routine.targetLost ? words.lost : routine.enabled ? undefined : words.off,
      onSelect: () => openRoutine(routine.id),
    })),
    {
      label: words.add,
      icon: Add01Icon,
      divider: true,
      onSelect: () => openRoutine(null, { targetSessionId: sessionId }),
    },
  ]
}
