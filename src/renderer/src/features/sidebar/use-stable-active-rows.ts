import { useState } from 'react'
import type { SessionSortMode } from '@shared/agent-host'
import { orderSidebarRowsActiveFirst, type ActiveSessionOrderSnapshot } from '@shared/sidebar-view'
import type { SidebarRow } from '@renderer/stores/sessions'

interface ActiveOrder {
  rows: SidebarRow[]
  sortMode: SessionSortMode
  customOrder: readonly string[] | undefined
  away: boolean
  result: SidebarRow[]
  snapshot: ActiveSessionOrderSnapshot | null
}

/**
 * Applies `"Show active sessions first"` stably across streaming/progress updates: active rows
 * preserve their relative order within the same tier and only move when their status tier changes
 * (or when the project's sort mode or custom order changes). Off, it returns `rows` as they are.
 */
export function useStableActiveRows(
  rows: SidebarRow[],
  enabled: boolean,
  sortMode: SessionSortMode,
  customOrder: readonly string[] | undefined,
  away: boolean,
): SidebarRow[] {
  const order = (previous: ActiveSessionOrderSnapshot | null): ActiveOrder => {
    const next = orderSidebarRowsActiveFirst(rows, { enabled: true, away, previous })
    return { rows, sortMode, customOrder, away, result: next.rows, snapshot: next.snapshot }
  }
  const [state, setState] = useState(() => (enabled ? order(null) : null))
  if (!enabled) {
    // Forgotten once, so turning the option on again starts from a fresh order.
    if (state) setState(null)
    return rows
  }
  const sameSort = state?.sortMode === sortMode && state.customOrder === customOrder
  if (state && sameSort && state.rows === rows && state.away === away) return state.result
  const next = order(state && sameSort ? state.snapshot : null)
  setState(next)
  return next.result
}
