// What an agent used beyond the messages in its logs. Claude Code writes no message for some of its
// requests, such as auto mode's permission checks, but two sources count them: the running total
// its log gets when a process ends, and Kettu's own record of a turn. Each covers a span of the
// session, and what its messages leave of it is stored as rows of their own, so the page adds up
// to everything the session used. Kettu's record also stands in for a session whose log is gone.

import { harnessOf } from '@shared/agents'
import type { AgentId } from '@shared/thread'
import type { ModelTotal, RunningTotal, UsageRow } from './model'
import { baselineSessionContext, isUnknownGapRow } from './unknown-usage'

/** Starts the key of every row that fills a gap in Claude Code's logs. */
export const GAP_PREFIX = 'claude-gap:'
/** Starts the key of a row that shows one of Kettu's own small requests among the logs. */
export const HIDDEN_PREFIX = 'hidden-gap:'

/** Kettu's own requests: a suggestion, a side question, or a small task such as a commit message. */
const HIDDEN_KEY = /^ob:.*:(?:suggest|side|task)-/

export const isHiddenKey = (key: string): boolean => HIDDEN_KEY.test(key)

/** Whether an agent's hidden sessions are never written to its logs, whatever they are. */
export const leavesNoLog = (agentId: AgentId): boolean => {
  const harness = harnessOf(agentId)
  return harness === 'claude-code' || harness === 'codex'
}

const PARTS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h'] as const
type Part = (typeof PARTS)[number]
type Parts = Record<Part, number>

/** What a session is known to have used, from every source. */
export interface SessionUsage {
  sessionId: string
  /** The rows of its messages. */
  messages: readonly UsageRow[]
  /** Kettu's record of its turns. */
  turns: readonly UsageRow[]
  agentId: AgentId
  project: string | null
  totals: readonly RunningTotal[]
  /** Its messages are partly stored under another session, so what its first total holds is unsure. */
  shared: boolean
}

function sumByModel(rows: readonly ModelTotal[]): Map<string, Parts> {
  const sums = new Map<string, Parts>()
  for (const row of rows) {
    const sum = sums.get(row.model)
    if (sum) for (const part of PARTS) sum[part] += row[part]
    else {
      const { input, output, cacheRead, cacheWrite, cacheWrite1h } = row
      sums.set(row.model, { input, output, cacheRead, cacheWrite, cacheWrite1h })
    }
  }
  return sums
}

/**
 * What `total` holds beyond `known`, by model. A gateway may answer under another name than the
 * one asked for, so the names need not agree: each kind of token is limited to what the two leave
 * over all models, and is shared out among the models that have more in the total.
 */
export function beyond(
  total: readonly ModelTotal[],
  known: readonly ModelTotal[],
): Map<string, Parts> {
  const wanted = sumByModel(total)
  const have = sumByModel(known)
  const result = new Map<string, Parts>()
  for (const part of PARTS) {
    let left = 0
    for (const sum of wanted.values()) left += sum[part]
    for (const sum of have.values()) left -= sum[part]
    if (left <= 0) continue
    const more = [...wanted]
      .map(([model, sum]) => ({ model, over: sum[part] - (have.get(model)?.[part] ?? 0) }))
      .filter((item) => item.over > 0)
    let over = more.reduce((sum, item) => sum + item.over, 0)
    for (const item of more) {
      const share = Math.round((left * item.over) / over)
      left -= share
      over -= item.over
      if (share === 0) continue
      const parts = result.get(item.model) ?? {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
      }
      parts[part] = share
      result.set(item.model, parts)
    }
  }
  // The hour's writes are part of all cache writes.
  for (const parts of result.values()) {
    parts.cacheWrite1h = Math.min(parts.cacheWrite1h, parts.cacheWrite)
  }
  return result
}

/** `now` without what `before` already held; null when it holds less, so the two do not follow. */
function since(now: readonly ModelTotal[], before: readonly ModelTotal[]): ModelTotal[] | null {
  const sums = sumByModel(before)
  const result: ModelTotal[] = []
  for (const [model, parts] of sumByModel(now)) {
    const old = sums.get(model)
    sums.delete(model)
    if (old) for (const part of PARTS) parts[part] -= old[part]
    if (PARTS.some((part) => parts[part] < 0)) return null
    result.push({ model, ...parts })
  }
  return sums.size > 0 ? null : result
}

function rowsOf(
  parts: Map<string, Parts>,
  row: Pick<UsageRow, 'key' | 'agentId' | 'sessionId' | 'project' | 'at'>,
  classify?: (model: string, tokens: Parts) => boolean,
): UsageRow[] {
  return [...parts].map(([model, tokens]) => ({
    ...row,
    ...tokens,
    key: `${row.key}:${model}`,
    source: 'log',
    model,
    reasoning: null,
    turn: 0,
    cost: null,
    ...(classify?.(model, tokens) ? { usageUnknown: true } : {}),
  }))
}

/** The rows that fill what a session's messages leave open; the same every time it is worked out. */
export function sessionGaps(session: SessionUsage): UsageRow[] {
  const { sessionId, messages } = session
  // The messages count for one account, and so does what is missing beside them.
  const agentId = messages[0]?.agentId
  const gaps: UsageRow[] = []
  const classifyGap =
    (known: readonly UsageRow[]) =>
    (model: string, tokens: Parts): boolean =>
      isUnknownGapRow(tokens, {
        hasUnknownInSpan: known.some((row) => row.usageUnknown === true),
        baselineContext: baselineSessionContext(messages, model),
      })

  const turns = new Map<number, UsageRow[]>()
  for (const row of session.turns) {
    const rows = turns.get(row.at)
    if (rows) rows.push(row)
    else turns.set(row.at, [row])
  }
  // What Claude Code reports with a turn is all it used since it last reported.
  let from = -Infinity
  for (const [at, rows] of [...turns].sort(([a], [b]) => a - b)) {
    const known = messages.filter((row) => row.at > from && row.at <= at)
    const first = rows[0]!
    gaps.push(
      ...rowsOf(
        beyond(rows, known),
        {
          key: `${GAP_PREFIX}turn:${sessionId}:${at}`,
          agentId: agentId ?? first.agentId,
          sessionId,
          project: first.project,
          at,
        },
        classifyGap(known),
      ),
    )
    from = at
  }

  let previous: RunningTotal | null = null
  for (const total of [...session.totals].sort((a, b) => a.seq - b.seq)) {
    const before: RunningTotal | null = previous
    const used = before ? since(total.models, before.models) : total.models
    // Claude Code also writes the last total again, as when it takes a session up; what came
    // between the two is in neither, so the span goes on.
    if (before && used?.every((model) => PARTS.every((part) => model[part] === 0))) continue
    previous = total
    if (!used || total.base || (!before && session.shared)) continue
    const start = before ? (before.until ?? Infinity) : (total.start ?? -Infinity)
    const end = total.until ?? Infinity
    const known = [...messages, ...gaps].filter((row) => row.at >= start && row.at < end)
    gaps.push(
      ...rowsOf(
        beyond(used, known),
        {
          key: `${GAP_PREFIX}total:${sessionId}:${total.seq}`,
          agentId: session.agentId,
          sessionId,
          project: session.project,
          at: total.at,
        },
        classifyGap(known),
      ),
    )
  }
  return gaps
}
