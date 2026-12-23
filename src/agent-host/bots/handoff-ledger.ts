// Reads the file of hand-offs entry by entry, so one that is damaged never costs the others.

import type { BotHandoffView } from '@shared/bots'
import type { UnreadableEntries, UnreadableEntry } from '../unreadable'
import type { BotChildHandoffOutcome, BotHandoffRecord } from './storage'

export interface HandoffLedger {
  handoffs: BotHandoffRecord[]
  history: BotHandoffView[]
  requestChildHandoffs: Record<string, BotChildHandoffOutcome[]>
}

interface Parsers {
  handoff: (raw: unknown) => BotHandoffRecord | null
  view: (raw: unknown) => BotHandoffView | null
  outcome: (raw: unknown) => BotChildHandoffOutcome | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** The settled child hand-offs one by one, each with the request it belongs to. */
function outcomesOf(raw: unknown): { request: string; outcome: unknown }[] {
  if (!isRecord(raw)) return []
  return Object.entries(raw).flatMap(([request, outcomes]) => {
    if (!request) return []
    const items: unknown[] = Array.isArray(outcomes) ? outcomes : [outcomes]
    return items.map((outcome) => ({ request, outcome }))
  })
}

/**
 * The file's hand-offs with those `kept` from earlier starts, and what did not read of them.
 * `whole` is false for a file that is no ledger, or has a list that is none; one that is not there (null) is empty.
 */
export function readHandoffLedger(
  text: string | null,
  kept: UnreadableEntries,
  parse: Parsers,
): { ledger: HandoffLedger; left: UnreadableEntry[]; whole: boolean } {
  const raw = text === null ? {} : parsed(text)
  const file = isRecord(raw) ? raw : {}
  const lists = [file.handoffs, file.history]
  const { requestChildHandoffs: children } = file
  const whole =
    isRecord(raw) &&
    lists.every((list) => list === undefined || Array.isArray(list)) &&
    (children === undefined || isRecord(children))
  const joined = kept.join({
    handoffs: Array.isArray(file.handoffs) ? file.handoffs : [],
    history: Array.isArray(file.history) ? file.history : [],
    outcomes: outcomesOf(children),
  }) as Record<'handoffs' | 'history' | 'outcomes', unknown[]>
  const left: UnreadableEntry[] = []
  const read = <T>(list: keyof typeof joined, one: (value: unknown) => T | null): T[] =>
    joined[list].flatMap((value) => {
      const entry = one(value)
      if (entry === null) left.push({ list, value })
      return entry === null ? [] : [entry]
    })
  const ledger: HandoffLedger = {
    handoffs: read('handoffs', parse.handoff),
    history: read('history', parse.view),
    requestChildHandoffs: {},
  }
  const outcomes = read('outcomes', (value) => {
    if (!isRecord(value) || typeof value.request !== 'string') return null
    const outcome = parse.outcome(value.outcome)
    return outcome && { request: value.request, outcome }
  })
  for (const { request, outcome } of outcomes) {
    const of = (ledger.requestChildHandoffs[request] ??= [])
    if (!of.some((item) => item.id === outcome.id)) of.push(outcome)
  }
  return { ledger, left, whole }
}
