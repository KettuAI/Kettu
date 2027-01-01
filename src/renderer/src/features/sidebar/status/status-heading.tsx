import { useMemo, type ReactNode } from 'react'
import { StatusHeadingMenuItems } from './status-menu'
import { useStatusScope, useStatusSections } from './use-status-model'

/** The status list heading's menu, for a More button or a right-click. */
export const statusMenu = (): ReactNode => <StatusHeadingMenuItems />

/** How many rows the status list shows, Settled aside; 0 while not `enabled`. */
export function useStatusListedCount(enabled = true): number {
  const sections = useStatusSections(enabled)
  return sections.needs.length + sections.running.length + sections.active.length
}

/** The computers Open project... reaches from the status list's heading. */
export function useStatusOpenHosts(): (string | null)[] {
  const { hosts, away } = useStatusScope()
  return useMemo(
    () => (hosts ?? [null]).filter((hostId) => hostId === null || !away.includes(hostId)),
    [hosts, away],
  )
}
