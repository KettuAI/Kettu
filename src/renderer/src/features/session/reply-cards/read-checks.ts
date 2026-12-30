import { stateOf, type CardState, type ReplyCard } from '@shared/reply-cards'
import { checkFraction, checkState } from './check-fraction'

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

const STATE_HEADERS = ['状态', '结果', 'status', 'result', 'state']
const COUNT_HEADERS = ['数量', '项数', '个数', 'count', 'tests', 'cases']
const PASSED = ['通过', '全部通过', 'pass', 'passed', 'all pass', 'all passed']
const TIME_UNITS = ['ms', 's', 'sec', 'min', 'm', '秒', '毫秒', '分', '分钟', '小时']

function isDuration(text: string): boolean {
  let end = 0
  while (end < text.length && '0123456789.,'.includes(text[end]!)) end++
  return end > 0 && TIME_UNITS.includes(text.slice(end).trimStart().toLowerCase())
}

export function readChecks(card: ReplyCard): Check[] {
  const head = card.head?.map((name) => name.toLowerCase()) ?? []
  const columns = head.map((_, i) => i).slice(1)
  const stateColumn =
    columns.find((i) => STATE_HEADERS.includes(head[i]!)) ??
    columns.find(
      (i) => card.rows.length > 0 && card.rows.every((row) => stateOf(row[i]) !== null),
    ) ??
    1
  const countColumn = columns.find((i) => COUNT_HEADERS.includes(head[i]!))
  return card.rows.map((row) => {
    const said = row[stateColumn] ?? ''
    const rest = columns
      .filter((i) => i !== stateColumn && i !== countColumn)
      .map((i) => row[i] ?? '')
      .filter((cell) => cell !== '')
    const score = checkFraction(said)
    const part = score ?? rest.map(checkFraction).find((value) => value !== null)
    // A detail can supply the count, but its description is not the row's status.
    let state = checkState(said) ?? score?.state ?? (part ? 'ok' : 'wait')
    if (part && part.lost > 0 && state === 'ok') state = 'bad'
    const took = rest.find(isDuration)
    const alone = part && !rest.some((cell) => cell.includes(part.raw) && cell !== part.raw)
    return {
      name: row[0] ?? '',
      state,
      aside: [alone ? `${part.passed}/${part.passed + part.lost}` : '', took ?? '']
        .filter(Boolean)
        .join(' · '),
      detail: rest
        .filter(
          (cell) =>
            cell !== took &&
            cell !== part?.raw &&
            !(state === 'ok' && PASSED.includes(cell.toLowerCase())),
        )
        .join(' · '),
      count:
        part || countColumn === undefined ? 1 : Number.parseInt(row[countColumn] ?? '', 10) || 1,
      parts: part ? { passed: part.passed, lost: part.lost } : null,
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
