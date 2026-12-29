import { stateOf, type CardState, type ReplyCard } from '@shared/reply-cards'

export interface Check {
  name: string
  state: CardState
  /** How long it took, and how many of how many passed. */
  aside: string
  /** What went wrong; lines after the first, split at a written "\n", are output. */
  detail: string
  /** How many checks the row stands for. */
  count: number
  /** For a row that says "46/48": how many passed and how many did not. */
  parts: { passed: number; lost: number } | null
}

const DURATION = /^[\d.,]+\s*(?:ms|s|sec|min|m|秒|毫秒|分|分钟|小时)$/i
const PART = /(\d+)\s*\/\s*(\d+)/
const IS_PART = /(?:^|\s)\d+\s*\/\s*\d+(?:\s*(?:项|个|条|tests?|checks?))?(?:$|[，,\s])/i

const partLabel = (part: RegExpExecArray): CardState | null =>
  stateOf(
    part.input
      .slice(part.index + part[0].length)
      .replace(/^\s*(?:项|个|条|tests?|checks?)?[\s，,]*/i, ''),
  )

export function readChecks(card: ReplyCard): Check[] {
  const head = card.head ?? []
  const columns = head.map((_, i) => i).slice(1)
  const stateColumn =
    columns.find(
      (i) => card.rows.length > 0 && card.rows.every((row) => stateOf(row[i]) !== null),
    ) ??
    columns.find((i) => /^(?:状态|结果|status|result|state)$/i.test(head[i]!)) ??
    1
  const countColumn = columns.find((i) => /^(?:数量|项数|个数|count|tests|cases)$/i.test(head[i]!))
  return card.rows.map((row) => {
    const said = row[stateColumn] ?? ''
    const rest = columns
      .filter((i) => i !== stateColumn && i !== countColumn)
      .map((i) => row[i] ?? '')
      .filter((cell) => cell !== '')
    const partCell = [said, ...rest].find((cell) => IS_PART.test(cell))
    const part = PART.exec(partCell ?? '')
    const [got, of] = part ? [Number(part[1]), Number(part[2])] : [0, 0]
    // A leading failure mark describes the row, even when the fraction says "8/10 passed".
    const label = part && partLabel(part)
    let state = stateOf(said) ?? (partCell === said ? label : null)
    const countsFailures = label === 'bad'
    const lost = countsFailures ? Math.min(got, of) : Math.max(0, of - got)
    if (countsFailures && got === 0 && of > 0) state = 'ok'
    if (lost > 0 && (state === null || state === 'ok')) state = 'bad'
    state ??= part ? 'ok' : 'wait'
    const took = rest.find((cell) => DURATION.test(cell))
    const alone = part !== null && !rest.some((cell) => cell.includes(part[0]) && cell !== part[0])
    return {
      name: row[0] ?? '',
      state,
      aside: [alone ? `${of - lost}/${of}` : '', took ?? ''].filter(Boolean).join(' · '),
      detail: rest
        .filter(
          (cell) =>
            cell !== took &&
            cell !== part?.[0] &&
            !(state === 'ok' && /^(?:全部)?通过$|^(?:all )?pass(?:ed)?$/i.test(cell)),
        )
        .join(' · '),
      count:
        part || countColumn === undefined ? 1 : Number.parseInt(row[countColumn] ?? '', 10) || 1,
      parts: part ? { passed: of - lost, lost } : null,
    }
  })
}

export const PARTS = ['bad', 'warn', 'ok', 'wait'] as const

export function countChecks(checks: readonly Check[]): Record<(typeof PARTS)[number], number> {
  const sum = { bad: 0, warn: 0, ok: 0, wait: 0 }
  for (const { state, count, parts } of checks) {
    if (!parts) sum[state === 'run' ? 'wait' : state] += count
    else {
      sum[state === 'warn' ? 'warn' : 'ok'] += parts.passed
      sum.bad += parts.lost
    }
  }
  return sum
}
