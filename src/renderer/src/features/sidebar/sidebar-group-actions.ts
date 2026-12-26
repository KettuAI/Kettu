import type { KeyboardEvent } from 'react'
import { setSidebarGroupsCollapsed, toggleSidebarGroupCollapse } from '@shared/sidebar-collapsed'
import { newSessionDraftId, useHasSessionDraft } from '@renderer/features/session/composer/drafts'
import { isOutOfReach } from '@renderer/lib/covered'
import { reorderHostOrder } from '@renderer/stores/hosts'
import { hasNoProjectSessions, useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'

/** Whether `hostId` has an unsent New session draft targeting No project. */
export function useHasNoProjectDraft(hostId: string | null): boolean {
  return useHasSessionDraft(newSessionDraftId({ noProject: true, hostId }))
}

/** Whether `hostId` should display the No project group (has sessions or an unsent scratch draft). */
export function useHasNoProjectRow(hostId: string | null): boolean {
  const hasSessions = useSessionsStore((s) => hasNoProjectSessions(s.byId, hostId))
  const hasDraft = useHasNoProjectDraft(hostId)
  return hasSessions || hasDraft
}

/** `hosts` with the one at `from` moved to `to`, kept as this window's order. */
export function moveHost(hosts: readonly (string | null)[], from: number, to: number): void {
  const order = reorderHostOrder(useViewStore.getState().hostOrder, hosts, from, to)
  useViewStore.setState({ hostOrder: order })
}

export function toggleGroup(key: string): void {
  useViewStore.setState((s) => toggleSidebarGroupCollapse(s, key))
}

export function setAllGroupsCollapsed(keys: readonly string[], collapsed: boolean): void {
  useViewStore.setState((s) => setSidebarGroupsCollapsed(s, keys, collapsed) ?? s)
}

/** The list is one Tab stop; the arrow keys move between rows. */
export function moveRowFocus(event: KeyboardEvent<HTMLDivElement>): void {
  // A row being renamed is a text field, which keeps its own Home and End; a row being dragged
  // from the keyboard takes the arrows.
  if (event.target instanceof HTMLInputElement || event.defaultPrevented) return
  if (
    event.key !== 'ArrowDown' &&
    event.key !== 'ArrowUp' &&
    event.key !== 'Home' &&
    event.key !== 'End'
  ) {
    return
  }
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[data-sidebar-row]'),
  ).filter((row) => !isOutOfReach(row))
  if (!rows.length) return
  const at = rows.indexOf(document.activeElement as HTMLElement)
  let next = at
  if (event.key === 'ArrowDown') next = at < 0 ? 0 : Math.min(rows.length - 1, at + 1)
  if (event.key === 'ArrowUp') next = at < 0 ? rows.length - 1 : Math.max(0, at - 1)
  if (event.key === 'Home') next = 0
  if (event.key === 'End') next = rows.length - 1
  event.preventDefault()
  rows[next]?.focus()
}
