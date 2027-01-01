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
const COUNT_UNIT =
  /[项个条](?=通过|失败|完成|测试|检查|用例|$|[\s，,。.!！])|(?:tests?|checks?|cases?)(?=$|[\s，,;:!?。]|\.(?!\w))/
const PART = new RegExp(
  String.raw`(?<![^\s:\uff1a,\uff0c])(\d+)\s*\/\s*(\d+)(?=\s*(${COUNT_UNIT.source})|$|[\uff0c,\s])`,
  'gi',
)
const MONTH_DAY = /^(?:0?[1-9]|1[0-2])\s*\/\s*(?:0?[1-9]|[12]\d|3[01])$/
const MONTH_LENGTHS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
const YEAR_DATE = /^(?:0?[1-9]|1[0-2]|[12]\d{3})\s*\/\s*[12]\d{3}$/
const COUNT_PREFIX =
  /(?<!\S)(?:tests?|checks?|cases?|项数|个数|数量|(?:done|完成)(?=[,，]))([:：,，])?\s*$/i

function withoutPart(part: RegExpExecArray): string {
  const before = part.input.slice(0, part.index)
  const after = part.input.slice(part.index + part[0].length).trimStart()
  return before + after.slice(part[3]?.length ?? 0).replace(/^[\s，,]*/, '')
}

function checkState(cell = ''): CardState | null {
  const state = stateOf(cell)
  if (state || !/^\d/.test(cell)) return state
  // A zero or impossible total still leaves a state word ("0/0 tests failed").
  const first = cell.matchAll(PART).next().value
  return first?.index === 0 ? stateOf(withoutPart(first)) : null
}

function readPart(cells: string[], stateCell: string): RegExpExecArray | null {
  for (const cell of cells) {
    for (const part of cell.matchAll(PART)) {
      const got = Number(part[1])
      const of = Number(part[2])
      if (of === 0 || got > of) continue
      const before = cell.slice(0, part.index)
      const prefix = COUNT_PREFIX.exec(before)
      if (/[:：,，]$/.test(before) && !prefix) continue
      if (part[3]) return part
      if (YEAR_DATE.test(part[0]) && !prefix) continue
      // A bare "4/5" or a ratio beside a state word in the State column is a count.
      // In prose it can be a date ("Failed 12/31"), so require a count unit or prefix.
      if (cell === part[0] || !MONTH_DAY.test(part[0]) || of > MONTH_LENGTHS[got - 1]!) return part
      if (cell === stateCell && stateOf(withoutPart(part)) !== null) return part
      if (!prefix || (!prefix[1] && prefix.index !== 0)) continue
      const after = cell.slice(part.index + part[0].length)
      // A clock after a date can also be an explicitly labelled elapsed time.
      if (
        /^\s+\d{1,2}:\d{2}/.test(after) &&
        !/项数|个数|数量/.test(prefix[0]) &&
        !/\belapsed\b/i.test(after)
      ) {
        continue
      }
      return part
    }
  }
  return null
}

export function readChecks(card: ReplyCard): Check[] {
  const head = card.head ?? []
  const columns = head.map((_, i) => i).slice(1)
  const stateColumn =
    columns.find(
      (i) => card.rows.length > 0 && card.rows.every((row) => checkState(row[i]) !== null),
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
    const part = readPart([said, ...rest], said)
    const [got, of] = part ? [Number(part[1]), Number(part[2])] : [0, 0]
    const stated = part?.input === said ? stateOf(withoutPart(part)) : null
    let state = checkState(said) ?? stated
    if (part && got < of && (state === null || state === 'ok')) state = 'bad'
    state ??= part ? 'ok' : 'wait'
    // Beside "failed" the first number may be what failed or what passed: failures are the fewer.
    const saysBad = stated === 'bad'
    const lost = !part ? 0 : saysBad ? Math.min(got, of - got) || of - got : of - got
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
