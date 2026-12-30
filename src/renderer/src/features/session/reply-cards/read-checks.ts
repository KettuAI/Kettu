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
const PART = /(?<!\S)(\d+)\s*\/\s*(\d+)(?=$|[，,\s项个条]|(?:tests?|checks?)\b|失败|通过)/i
const UNIT = /^\s*(?:项|个|条|(?:tests?|checks?)\b)\s*/i

// "10/10 error cases" names the checks, while "10/10 errors detected" reports failures.
const CHECK_NAME =
  /^(?:error[\s-]+(?:cases?|handling|tests?|checks?)\b|(?:异常|错误|故障)\s*(?:用例|处理|测试|检查))/i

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
    const part = [said, ...rest].map((cell) => PART.exec(cell)).find((match) => match !== null)
    const [got, of] = part ? [Number(part[1]), Number(part[2])] : [0, 0]
    const suffix = part
      ? part.input
          .slice(part.index + part[0].length)
          .replace(UNIT, '')
          .trim()
      : ''
    // After a comma the status describes the row, not the numerator.
    const text = suffix.replace(/^[，,]\s*/, '')
    const label = stateOf(text.replace(CHECK_NAME, '').replace(UNIT, ''))
    const countsFailures = label === 'bad' && text === suffix
    const lost = countsFailures ? Math.min(got, of) : Math.max(0, of - got)
    // A leading status describes the row even when the fraction says "0/10 failed".
    let state = stateOf(said) ?? stateOf(said.replace(UNIT, '').replace(/^[，,]\s*/, ''))
    if (state === null && part?.input === said) {
      state = countsFailures && got === 0 && of > 0 ? 'ok' : label
    }
    if (lost > 0 && (state === null || state === 'ok')) state = 'bad'
    state ??= part ? 'ok' : 'wait'
    const took = rest.find((cell) => DURATION.test(cell))
    const alone = part && !rest.some((cell) => cell.includes(part[0]) && cell !== part[0])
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
