// The rule for a row imported again under the same key, shared by the database and the tests.

import { isAgyPlaceholderModel } from '../acp/agy-proto'
import { rowTotal, type UsageRow } from './model'

function isUnresolvedModel(model: string): boolean {
  return model === '' || isAgyPlaceholderModel(model)
}

/**
 * Whether `next` replaces `stored`: a message read half-written grows when a later scan finds
 * more of it, or gains a resolved model or reported cost once later records provide them.
 */
export function keepsNewer(stored: UsageRow, next: UsageRow): boolean {
  if (next.output !== stored.output) return next.output > stored.output
  const nextTotal = rowTotal(next)
  const storedTotal = rowTotal(stored)
  if (nextTotal !== storedTotal) return nextTotal > storedTotal
  if (next.cacheWrite1h !== stored.cacheWrite1h) return next.cacheWrite1h > stored.cacheWrite1h
  if (!stored.usageUnknown && next.usageUnknown) return true
  if (isUnresolvedModel(stored.model) && !isUnresolvedModel(next.model)) return true
  return (stored.cost ?? null) === null && (next.cost ?? null) !== null
}
