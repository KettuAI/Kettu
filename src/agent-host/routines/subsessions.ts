// Multi-turn child-session lifecycle helpers for `allowSubsessions: true` routine runs.

import type { Routine, RoutineRun, RunStatus } from '@shared/routines'
import type { TokenTotals } from '@shared/thread'
import type { RunTurnResult } from './hooks'

/** Accumulated output, token usage, and changed files across turns of one routine run. */
export interface SavedRoutineTurn {
  stopReason: RoutineRun['stopReason']
  output: string | null
  usage: TokenTotals | null
  changedFiles: string[]
}

function addNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return a + b
}

/** Sums token counts across multiple turns of a routine run. */
export function mergeTokenTotals(
  prev: TokenTotals | null,
  next: TokenTotals | null,
): TokenTotals | null {
  if (!prev) return next
  if (!next) return prev
  return {
    total: prev.total + next.total,
    input: prev.input + next.input,
    output: prev.output + next.output,
    thought: addNullable(prev.thought, next.thought),
    cacheRead: addNullable(prev.cacheRead, next.cacheRead),
    cacheWrite: addNullable(prev.cacheWrite, next.cacheWrite),
  }
}

/** Deduplicates changed file paths across turns while preserving first-seen order. */
export function mergeChangedFiles(prev: readonly string[], next: readonly string[]): string[] {
  if (prev.length === 0) return [...next]
  if (next.length === 0) return [...prev]
  const seen = new Set(prev)
  const out = [...prev]
  for (const file of next) {
    if (seen.has(file)) continue
    seen.add(file)
    out.push(file)
  }
  return out
}

/** Merges a newly ended turn into any prior turns recorded for the same routine run. */
export function mergeRoutineTurn(
  prev: SavedRoutineTurn | null | undefined,
  next: RunTurnResult,
): SavedRoutineTurn {
  return {
    stopReason: next.stopReason,
    output: next.output !== null ? next.output : (prev?.output ?? null),
    usage: mergeTokenTotals(prev?.usage ?? null, next.usage),
    changedFiles: mergeChangedFiles(prev?.changedFiles ?? [], next.changedFiles),
  }
}

export type RoutineTurnDecision =
  | { action: 'wait'; merged: SavedRoutineTurn }
  | {
      action: 'finish'
      status: RunStatus
      end: {
        stopReason: RoutineRun['stopReason']
        error: RoutineRun['error']
        output: string | null
        usage: RoutineRun['usage']
        changedFiles: string[]
      }
    }

/**
 * Decides whether a finished turn settles the routine run or keeps it open waiting for active
 * `report: true` child sessions within `timeLimitMinutes`.
 */
export function evaluateRoutineTurnEnd(params: {
  routine: Routine | undefined
  intent: 'timed_out' | 'cancelled' | null
  previousTurn: SavedRoutineTurn | null | undefined
  result: RunTurnResult
  hasOpenChildWork: boolean
}): RoutineTurnDecision {
  const { routine, intent, previousTurn, result, hasOpenChildWork } = params
  const merged = mergeRoutineTurn(previousTurn, result)
  const wait =
    routine?.allowSubsessions === true &&
    intent === null &&
    result.error === null &&
    result.stopReason === 'end_turn' &&
    hasOpenChildWork
  if (wait) return { action: 'wait', merged }
  const status: RunStatus =
    intent ??
    (result.error
      ? 'failed'
      : result.stopReason === 'end_turn'
        ? 'succeeded'
        : result.stopReason === 'cancelled'
          ? 'cancelled'
          : 'failed')
  return {
    action: 'finish',
    status,
    end: {
      stopReason: merged.stopReason,
      error: status === 'cancelled' ? null : result.error,
      output: merged.output,
      usage: merged.usage,
      changedFiles: merged.changedFiles,
    },
  }
}

/** Extracts output/usage/changedFiles from a saved intermediate turn for timeout/cancel settlement. */
export function savedTurnRunEnd(saved: SavedRoutineTurn | null | undefined): {
  output?: string | null
  usage?: RoutineRun['usage']
  changedFiles?: string[]
} {
  if (!saved) return {}
  return { output: saved.output, usage: saved.usage, changedFiles: saved.changedFiles }
}

/** Final child/parent work outcome observed when settling an idle waiting routine run. */
export interface SettledWaitingOutcome {
  status: 'succeeded' | 'failed' | 'cancelled'
  error?: string | null
  output?: string | null
}

/**
 * Checks whether an idle routine run waiting on child work can now settle because no open
 * `report: true` child work remains (for example, when a child report was dropped).
 */
export function settleWaitingRoutineRun(params: {
  waitingChildren?: boolean
  intent: 'timed_out' | 'cancelled' | null
  sessionIdleOrGone: boolean
  sessionArchived: boolean
  sessionStatus?: string | null
  hasOpenChildWork: boolean
  childOutcome?: SettledWaitingOutcome | null
  lastTurn?: SavedRoutineTurn | null
}): {
  status: RunStatus
  end: ReturnType<typeof savedTurnRunEnd> & {
    stopReason?: RoutineRun['stopReason']
    error?: RoutineRun['error']
  }
} | null {
  if (!params.waitingChildren || params.intent !== null || !params.sessionIdleOrGone) return null
  if (params.sessionArchived) {
    return { status: 'cancelled', end: savedTurnRunEnd(params.lastTurn) }
  }
  if (params.hasOpenChildWork) return null
  const baseEnd = {
    ...(params.lastTurn ? { stopReason: params.lastTurn.stopReason } : {}),
    ...savedTurnRunEnd(params.lastTurn),
  }
  if (params.childOutcome?.status === 'failed') {
    const message = params.childOutcome.error?.trim() || 'Delegated child work failed.'
    return {
      status: 'failed',
      end: { ...baseEnd, error: { message } },
    }
  }
  if (params.childOutcome?.status === 'cancelled') {
    return { status: 'cancelled', end: baseEnd }
  }
  if (params.sessionStatus === 'failed' || params.sessionStatus === 'auth_required') {
    return {
      status: 'failed',
      end: {
        ...baseEnd,
        error: {
          message:
            params.sessionStatus === 'auth_required'
              ? 'Routine session requires authentication.'
              : 'Routine session failed.',
        },
      },
    }
  }
  return {
    status: 'succeeded',
    end: {
      ...baseEnd,
      ...(baseEnd.output === undefined && params.childOutcome?.output !== undefined
        ? { output: params.childOutcome.output }
        : {}),
    },
  }
}
