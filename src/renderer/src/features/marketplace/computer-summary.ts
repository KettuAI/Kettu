// How many things need the person and how many can be updated across every computer, for the
// badge on Installed and the dots beside its kinds while the Marketplace shows every computer.

import { useMemo } from 'react'
import { isAttention, type MatrixKind } from '@shared/marketplace-computers'
import type { MarketplaceKindCounts, MarketplaceUpdateKind } from '@shared/marketplace-updates'
import { useInstallFailures } from './computer-failures'
import { useComputerThings } from './computer-things'

export interface ComputerSummary {
  needsAttention: number
  updatesCount: number
  readyUpdateCount: number
  installedCount: number
  byKind: Record<MarketplaceUpdateKind, MarketplaceKindCounts>
}

const EMPTY_KINDS = (): Record<MarketplaceUpdateKind, MarketplaceKindCounts> => ({
  plugins: { attention: 0, updates: 0 },
  skills: { attention: 0, updates: 0 },
  mcp: { attention: 0, updates: 0 },
  workflows: { attention: 0, updates: 0 },
  themes: { attention: 0, updates: 0 },
})

/**
 * Counts over the computers that are online, since nothing can be done on one that is away: the
 * things that need the person, an install that failed among them, and the updates waiting.
 */
export function useComputerSummary(enabled: boolean): ComputerSummary {
  const { computers, things } = useComputerThings(enabled)
  const failures = useInstallFailures((state) => state.failures)
  return useMemo(() => {
    const byKind = EMPTY_KINDS()
    let needsAttention = 0
    let updatesCount = 0
    let reviewUpdates = 0
    const uniqueThings = new Set<string>()
    const bump = (kind: MatrixKind, field: keyof MarketplaceKindCounts) => {
      byKind[kind][field] += 1
      if (field === 'attention') needsAttention += 1
      else updatesCount += 1
    }
    for (const computer of computers) {
      if (!computer.online || !computer.owned) continue
      const here = new Set<string>()
      for (const thing of things.get(computer.id) ?? []) {
        here.add(thing.key)
        uniqueThings.add(thing.key)
        if (isAttention(thing.state)) {
          bump(thing.kind, 'attention')
          if (thing.state === 'review') reviewUpdates += 1
        } else if (thing.state === 'update') {
          bump(thing.kind, 'updates')
        }
      }
      for (const failure of Object.values(failures)) {
        if (failure.hostId === computer.id && !here.has(failure.key)) {
          bump(failure.kind, 'attention')
        }
      }
    }
    return {
      needsAttention,
      updatesCount,
      readyUpdateCount: updatesCount + reviewUpdates,
      installedCount: uniqueThings.size,
      byKind,
    }
  }, [computers, things, failures])
}

/** Per-computer attention counts (things needing the user on each online computer). */
export function useNeedsCountByHost(enabled: boolean): Map<string | null, number> {
  const { computers, things } = useComputerThings(enabled)
  const failures = useInstallFailures((state) => state.failures)
  return useMemo(() => {
    const counts = new Map<string | null, number>()
    if (!enabled) return counts
    for (const computer of computers) {
      if ((!computer.thisComputer && !computer.online) || !computer.owned) continue
      const here = new Set<string>()
      let count = 0
      for (const thing of things.get(computer.id) ?? []) {
        here.add(thing.key)
        if (isAttention(thing.state)) count += 1
      }
      for (const failure of Object.values(failures)) {
        if (failure.hostId === computer.id && !here.has(failure.key)) count += 1
      }
      if (count > 0) counts.set(computer.id, count)
    }
    return counts
  }, [enabled, computers, things, failures])
}
