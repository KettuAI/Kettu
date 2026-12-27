// Comparing summaries, so that only a real change is sent.

import type { SessionSummary, StillRunning } from '@shared/agent-host'
import { cloneSessionGoal } from '@shared/session-goal'
import type { SessionUsage } from '@shared/thread'

export function sameStillRunning(a: StillRunning | null, b: StillRunning | null): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return (
    a.commands === b.commands &&
    a.subagents === b.subagents &&
    a.monitors === b.monitors &&
    a.workflows === b.workflows &&
    a.scheduled === b.scheduled &&
    a.nextScheduledAt === b.nextScheduledAt &&
    a.reportsBack === b.reportsBack &&
    a.unnamed === b.unnamed
  )
}

export function sameSummaryValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!sameSummaryValue(a[i], b[i])) return false
    }
    return true
  }
  if (Array.isArray(b)) return false
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  let countA = 0
  for (const key in recA) {
    if (!Object.hasOwn(recA, key) || recA[key] === undefined) continue
    countA++
    if (!sameSummaryValue(recA[key], recB[key])) return false
  }
  let countB = 0
  for (const key in recB) {
    if (!Object.hasOwn(recB, key) || recB[key] === undefined) continue
    countB++
  }
  return countA === countB
}

/**
 * Merges cumulative `.jsonl` usage collected for a Pi subagent into its existing `SessionUsage`,
 * returning `null` when nothing changed so repeated terminal syncs are strictly idempotent.
 */
export function mergePiSubagentUsage(
  existing: SessionUsage | null | undefined,
  computed: SessionUsage,
): SessionUsage | null {
  const next: SessionUsage = {
    used: computed.used > 0 ? computed.used : (existing?.used ?? 0),
    size: computed.size > 0 ? computed.size : (existing?.size ?? 0),
    cost: computed.cost ?? existing?.cost ?? null,
    tokens: computed.tokens ?? existing?.tokens ?? null,
    ...(existing?.cache ? { cache: existing.cache } : {}),
    ...(computed.pending
      ? { pending: true }
      : existing?.pending && !(computed.used > 0)
        ? { pending: true }
        : {}),
  }
  if (existing && sameSummaryValue(existing, next)) return null
  return next
}

/** Decouples fields that may be mutated in place on a record or live session before caching. */
export function snapshotSummaryForDiff(summary: SessionSummary): SessionSummary {
  if (
    !summary.lastTurn &&
    !summary.bot &&
    !summary.routine &&
    !summary.task &&
    !summary.cache &&
    !summary.activity &&
    !summary.prepared &&
    !summary.importInfo &&
    !summary.goal
  ) {
    return summary
  }
  return {
    ...summary,
    ...(summary.lastTurn
      ? {
          lastTurn: {
            ...summary.lastTurn,
            ...(summary.lastTurn.limit ? { limit: { ...summary.lastTurn.limit } } : {}),
          },
        }
      : {}),
    ...(summary.bot ? { bot: { ...summary.bot } } : {}),
    ...(summary.routine ? { routine: { ...summary.routine } } : {}),
    ...(summary.task ? { task: { ...summary.task } } : {}),
    ...(summary.cache ? { cache: { ...summary.cache } } : {}),
    ...(summary.activity ? { activity: { ...summary.activity } } : {}),
    ...(summary.prepared ? { prepared: structuredClone(summary.prepared) } : {}),
    ...(summary.importInfo ? { importInfo: { ...summary.importInfo } } : {}),
    ...(summary.goal ? { goal: cloneSessionGoal(summary.goal) } : {}),
  }
}
