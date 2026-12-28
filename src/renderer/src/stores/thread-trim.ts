import { replacePrefixBefore, type ThreadEntry, type ThreadState } from '@shared/thread'
import type { Replica } from './threads'

export interface PageBoundary {
  entryId: string
  older: number
}

/**
 * Compacts an idle background replica whose loaded history grew past `maxEntries` back to a tail
 * window along an exact page boundary (or across an open history gap), preserving hot-switch
 * state and WeakMap caches while bounding renderer heap usage.
 */
export function trimBackgroundReplica(
  sessionId: string,
  replica: Replica,
  maxEntries: number,
  pageBoundaries: Map<string, PageBoundary[]>,
  bumpWindowEpoch: (sessionId: string) => void,
): Replica | null {
  const state = replica.state
  if (!state) return null
  if (replica.gap && replica.gap.beforeEntryId in state.byId) {
    const keptState = replacePrefixBefore(state, replica.gap.beforeEntryId, [])
    pageBoundaries.delete(sessionId)
    bumpWindowEpoch(sessionId)
    return {
      ...replica,
      state: keptState,
      older: replica.gap.before,
      loadingOlder: false,
      olderFailure: null,
      gap: null,
    }
  }
  const boundaries = pageBoundaries.get(sessionId)
  if (!boundaries || boundaries.length === 0) return null

  const { order, byId } = state
  const valid: { entryId: string; older: number; cutIndex: number }[] = []
  for (const boundary of boundaries) {
    if (!(boundary.entryId in byId)) continue
    const cutIndex = order.indexOf(boundary.entryId)
    if (cutIndex > 0 && cutIndex < order.length) {
      valid.push({ entryId: boundary.entryId, older: boundary.older, cutIndex })
    }
  }
  if (valid.length === 0) {
    pageBoundaries.delete(sessionId)
    return null
  }
  valid.sort((a, b) => a.cutIndex - b.cutIndex)

  const chosen =
    valid.find((item) => order.length - item.cutIndex <= maxEntries) ?? valid[valid.length - 1]!

  const keptOrder = order.slice(chosen.cutIndex)
  const keptById: Record<string, ThreadEntry> = {}
  for (const id of keptOrder) {
    const entry = byId[id]
    if (entry) keptById[id] = entry
  }

  let trimmedPlan = replica.plan
  for (let i = chosen.cutIndex - 1; i >= 0; i--) {
    const entry = byId[order[i]!]
    if (entry?.kind === 'plan') {
      trimmedPlan = entry
      break
    }
  }

  const remainingBoundaries = valid
    .filter((item) => item.cutIndex > chosen.cutIndex)
    .map(({ entryId, older }) => ({ entryId, older }))
  if (remainingBoundaries.length > 0) pageBoundaries.set(sessionId, remainingBoundaries)
  else pageBoundaries.delete(sessionId)

  const trimmedState: ThreadState = { session: state.session, order: keptOrder, byId: keptById }
  return {
    ...replica,
    state: trimmedState,
    older: chosen.older,
    olderFailure: null,
    plan: trimmedPlan,
  }
}
