// Comparisons of session summaries and of the sidebar's tree nodes: what lets a row, the list around
// it or a session's own view stand as it is.

import type { SessionSummary } from '@shared/agent-host'
import { sameSideList } from './session-sides'
import type { SessionNode } from './sessions'

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!sameJsonValue(a[i], b[i])) return false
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
    if (!sameJsonValue(recA[key], recB[key])) return false
  }
  let countB = 0
  for (const key in recB) {
    if (!Object.hasOwn(recB, key) || recB[key] === undefined) continue
    countB++
  }
  return countA === countB
}

/** Structural equality for session summaries so identical `session.summary` pushes keep `byId` stable. */
export function sameSummary(a: SessionSummary, b: SessionSummary): boolean {
  return sameJsonValue(a, b)
}

/**
 * `next` with every node that shows the same as in `previous` taken from there, so a row whose
 * session did not change keeps its node and skips its render.
 */
export function keepSameNodes(
  previous: readonly SessionNode[],
  next: readonly SessionNode[],
): SessionNode[] {
  const before = new Map(previous.map((node) => [node.summary.id, node]))
  return next.map((node) => {
    const old = before.get(node.summary.id)
    return old && sameNode(old, node) ? old : node
  })
}

export function sameNode(a: SessionNode, b: SessionNode): boolean {
  return (
    a.summary === b.summary &&
    a.permissionCount === b.permissionCount &&
    a.running === b.running &&
    a.latestAt === b.latestAt &&
    a.own.permissionCount === b.own.permissionCount &&
    a.own.running === b.own.running &&
    a.subagents.length === b.subagents.length &&
    a.subagents.every((agent, i) => agent === b.subagents[i]) &&
    sameSideList(a.sides, b.sides) &&
    a.children.length === b.children.length &&
    a.children.every((child, i) => sameNode(child, b.children[i]!))
  )
}

/**
 * A session without what changes at each step of a running turn, for what shows none of it. Its
 * `phase` tells only whether the turn waits for background work.
 */
export type SteadySummary = Omit<
  SessionSummary,
  'updatedAt' | 'activity' | 'modelWait' | 'cache' | 'plan'
>

export function steadySummary(summary: SessionSummary): SteadySummary {
  const steady: SessionSummary = {
    ...summary,
    updatedAt: 0,
    activity: null,
    modelWait: null,
    cache: null,
    plan: null,
    phase: summary.phase === 'waiting_background' ? summary.phase : null,
  }
  return steady
}

/** Whether both are the same but for the steps of a running turn; any other field counts. */
export const sameSteady = (a: SessionSummary, b: SessionSummary): boolean =>
  a === b || sameJsonValue(steadySummary(a), steadySummary(b))

export const sameSteadyList = (
  a: readonly SessionSummary[],
  b: readonly SessionSummary[],
): boolean => a === b || (a.length === b.length && a.every((item, i) => sameSteady(item, b[i]!)))

/**
 * Whether the list around a row reads the same from both nodes, so that only the row has to show
 * the newer one: a step of a turn is the row's alone, and when a session last worked only orders
 * the list.
 */
export function sameInList(a: SessionNode, b: SessionNode): boolean {
  return (
    a === b ||
    (sameSteady(a.summary, b.summary) &&
      a.permissionCount === b.permissionCount &&
      a.running === b.running &&
      a.own.permissionCount === b.own.permissionCount &&
      a.own.running === b.own.running &&
      sameSteadyList(a.subagents, b.subagents) &&
      sameSteadyList(a.sides ?? [], b.sides ?? []) &&
      a.children.length === b.children.length &&
      a.children.every((child, i) => sameInList(child, b.children[i]!)))
  )
}
