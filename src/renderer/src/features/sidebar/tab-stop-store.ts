import { create } from 'zustand'
import { isOutOfReach } from '@renderer/lib/covered'
import type { SidebarTabStop } from '@renderer/stores/sessions'

interface SidebarTabStopState {
  stopKey: string
}

export const useSidebarTabStopStore = create<SidebarTabStopState>()(() => ({
  stopKey: '',
}))

/** Encodes a sidebar tab stop as a comparable string key. */
export function tabStopKey(stop: SidebarTabStop | null): string {
  return stop ? `${stop.kind}:${stop.kind === 'session' ? stop.id : stop.key}` : ''
}

/** The stop asked for last, which the list may not show, or not yet. */
let wanted = ''

function commit(stopKey: string): void {
  if (useSidebarTabStopStore.getState().stopKey !== stopKey) {
    useSidebarTabStopStore.setState({ stopKey })
  }
}

/** Asks for the sidebar's Tab stop; a list without that row gives it to the first row it shows. */
export function setSidebarTabStopKey(stopKey: string): void {
  wanted = stopKey
  const list = document.querySelector<HTMLElement>('.kettu-side-list')
  if (list) resolveSidebarTabStop(list)
  else commit(stopKey)
}

function keyOf(row: HTMLElement): string {
  const { rowStop, sidebarGroup } = row.dataset
  return rowStop !== undefined ? `session:${rowStop}` : `group:${sidebarGroup}`
}

/**
 * Gives the Tab stop to the row asked for, or while the list does not show it to the first that can
 * take it, so the keyboard always has a way into a list with rows.
 */
export function resolveSidebarTabStop(list: HTMLElement): void {
  let first: string | null = null
  for (const row of list.querySelectorAll<HTMLElement>('[data-row-stop], [data-sidebar-group]')) {
    if (isOutOfReach(row)) continue
    const key = keyOf(row)
    if (key === wanted) return commit(key)
    first ??= key
  }
  commit(first ?? wanted)
}

/** Subscribes a sidebar row (session, task, or step) to a boolean indicating whether it owns the Tab stop. */
export function useIsSessionTabStop(id: string, enabled = true): boolean {
  const target = `session:${id}`
  return useSidebarTabStopStore((s) => enabled && s.stopKey === target)
}

/** Subscribes a sidebar group header to a boolean indicating whether it owns the Tab stop. */
export function useIsGroupTabStop(key: string, enabled = true): boolean {
  const target = `group:${key}`
  return useSidebarTabStopStore((s) => enabled && s.stopKey === target)
}
