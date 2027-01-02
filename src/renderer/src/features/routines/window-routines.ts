import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { RoutineView } from '@shared/routines'
import { routineHost } from '@renderer/lib/host'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import { routinesRead, useRoutinesStore, type RoutinesRead } from '@renderer/stores/routines'
import {
  useShowsHost,
  useWindowHost,
  useWindowHostAway,
  windowHosts,
} from '@renderer/stores/window-host'
import { filterOnlineRoutines } from './signal'

export interface WindowRoutines {
  /** The routines of the host the window shows, or of every host while it shows them all. */
  routines: RoutineView[]
  /** The chosen host's last read; this computer's while every host shows. */
  read: RoutinesRead
  /** The host the window shows, null being this computer; undefined while it shows them all. */
  hostId: string | null | undefined
  /** The window is narrowed to a host that is away: the list is what was last read from it. */
  away: boolean
}

function routinesOn(
  shows: (hostId: string | null) => boolean,
  { order, byId }: ReturnType<typeof useRoutinesStore.getState>,
): RoutineView[] {
  return order
    .filter((id) => shows(routineHost(id)))
    .map((id) => byId[id])
    .filter((routine): routine is RoutineView => !!routine)
}

/** The routines of the hosts the window shows, in the store's order. */
export function useShownRoutines(): RoutineView[] {
  const shows = useShowsHost()
  return useRoutinesStore(useShallow((s) => routinesOn(shows, s)))
}

/** The same list as it is now, for readers outside React. */
export function shownRoutines(): RoutineView[] {
  const hosts = windowHosts()
  return routinesOn((hostId) => hosts.includes(hostId), useRoutinesStore.getState())
}

/** Visible routines excluding offline remote hosts, used for actionable sidebar status signals. */
export function useOnlineShownRoutines(): RoutineView[] {
  const routines = useShownRoutines()
  const otherHosts = useOtherHosts()
  return useMemo(() => {
    const awayHostIds = new Set(
      otherHosts.filter((item) => isAway(item.connection)).map((item) => item.id),
    )
    return filterOnlineRoutines(routines, awayHostIds, routineHost)
  }, [routines, otherHosts])
}

export function useWindowRoutines(): WindowRoutines {
  const host = useWindowHost()
  const hostId = host.kind === 'one' ? host.hostId : undefined
  const away = useWindowHostAway() !== null
  const routines = useShownRoutines()
  const read = useRoutinesStore(useShallow((s) => routinesRead(s, hostId ?? null)))
  return { routines, read, hostId, away }
}
