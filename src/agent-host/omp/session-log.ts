// What OMP's session `.jsonl` says of each request to a model, for the speed of a running turn
// (`request-log.ts`) and for the Requests pane (`../model-requests/omp.ts`).

import { nonNegInt, nonNegNum, parseIsoMs, parsePiTimes } from '../pi/usage'

type Rec = Record<string, unknown>

const obj = (value: unknown): Rec | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Rec) : null

export interface OmpTokens {
  input: number | null
  cacheRead: number | null
  cacheWrite: number | null
  /** The part of `cacheWrite` kept for an hour, where the provider says. */
  cacheWrite1h: number | null
  /** Holds the reasoning. */
  output: number | null
  reasoning: number | null
}

/** A request's tokens. OMP writes zeros when the provider reported none, which are not counts. */
export function ompTokens(raw: unknown): OmpTokens {
  const usage = obj(raw)
  const known = usage !== null && usage.tokensMissing !== true ? usage : {}
  return {
    input: nonNegInt(known.input),
    cacheRead: nonNegInt(known.cacheRead),
    cacheWrite: nonNegInt(known.cacheWrite),
    cacheWrite1h: nonNegInt(obj(known.cttl)?.ephemeral1h),
    output: nonNegInt(known.output),
    reasoning: nonNegInt(known.reasoningTokens),
  }
}

/** When a request ran. Its entry is written once it ended, and `duration` is all of its time. */
export function ompTimes(
  entry: Rec,
  message: Rec,
): { sentAt: number | null; endedAt: number | null; ms: number | null } {
  const ms = nonNegNum(message.duration)
  const endedAt = parseIsoMs(entry.timestamp)
  if (endedAt !== null && ms) return { sentAt: endedAt - ms, endedAt, ms }
  const times = parsePiTimes(entry.timestamp, message.timestamp, ms)
  return { sentAt: times.sentAt, endedAt: times.endedAt, ms }
}
