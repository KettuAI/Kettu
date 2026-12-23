// Shared persistence for plan-quota card custom order and sort mode, synchronized between
// the Usage page's quota view and the sidebar's quota ring popover.

import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { currentCardOrder } from '@shared/plan-accounts'
import { isQuotaSortMode, reorderCardKeys, type QuotaSortMode } from '@shared/plan-quota'
import type { HostAgentList } from '@renderer/lib/plan-readings'
import { readJson, writeJson } from '@renderer/lib/storage'

export const PLAN_CARD_ORDER_KEY = 'plan-card-order'
export const PLAN_QUOTA_SORT_KEY = 'plan-quota-sort'

function readCardOrder(): string[] {
  const stored = readJson<unknown>(PLAN_CARD_ORDER_KEY, [])
  return Array.isArray(stored) ? stored.filter((key): key is string => typeof key === 'string') : []
}

function readQuotaSort(): QuotaSortMode {
  const stored = readJson<unknown>(PLAN_QUOTA_SORT_KEY, 'risk')
  return isQuotaSortMode(stored) ? stored : 'risk'
}

interface PlanOrderStore {
  order: string[]
  sort: QuotaSortMode
}

export const usePlanOrderStore = create<PlanOrderStore>()(() => ({
  order: readCardOrder(),
  sort: readQuotaSort(),
}))

export function setPlanCardOrder(order: string[]): void {
  writeJson(PLAN_CARD_ORDER_KEY, order)
  usePlanOrderStore.setState({ order })
}

/** The saved order for the accounts of `hosts`, kept when a card's key starts to name its workspace. */
export function usePlanCardOrder(hosts: readonly HostAgentList[]): readonly string[] {
  const saved = usePlanOrderStore((s) => s.order)
  const order = useMemo(
    () =>
      currentCardOrder(
        saved,
        hosts.flatMap(({ agents }) => agents),
      ),
    [saved, hosts],
  )
  useEffect(() => {
    if (order !== saved) setPlanCardOrder([...order])
  }, [order, saved])
  return order
}

export function movePlanCard(visibleKeys: readonly string[], from: number, to: number): string[] {
  const current = usePlanOrderStore.getState().order
  const next = reorderCardKeys(visibleKeys, current, from, to)
  setPlanCardOrder(next)
  return next
}

export function setPlanQuotaSort(sort: QuotaSortMode): void {
  writeJson(PLAN_QUOTA_SORT_KEY, sort)
  usePlanOrderStore.setState({ sort })
}
