import { stateOf, type CardState } from '@shared/reply-cards'

const UNITS = ['test', 'tests', 'check', 'checks', 'case', 'cases', 'scenario', 'scenarios']
const COUNTERS = ['项', '个', '条', '用例', '测试', '检查', '场景']
const NEGATIVE = ['未通过', '不通过', '没通过', '没过', '失败', '出错']
const RESULTS = [...NEGATIVE, '通过', '警告', '进行中', '运行中', '跳过']
const ERRORS = ['错误', '异常', '故障']
const ATTACHED = [...RESULTS, ...ERRORS]
const AMBIGUOUS = ['error', 'fail', 'broken', ...ERRORS]
const REPORTS = ['detected', 'found', 'reported', 'occurred']

function unitLength(text: string, start: number): number {
  for (const word of COUNTERS) {
    if (text.startsWith(word, start)) return word.length
  }
  if (start && text[start - 1]!.trim() && !isDigit(text[start - 1])) return 0
  for (const word of UNITS) {
    const end = start + word.length
    if (text.slice(start, end).toLowerCase() !== word) continue
    const next = text[end]
    if (!next || !next.trim() || next === ',' || next === '，') return word.length
  }
  return 0
}

export function checkState(text: string): CardState | null {
  const state = stateOf(text)
  if (state) return state
  const rest = text.slice(unitLength(text, 0)).trimStart()
  if (rest.startsWith(',') || rest.startsWith('，')) return stateOf(rest.slice(1))
  return rest === text ? null : stateOf(rest)
}

// The subject in "error handling tests" is not itself a failure.
function outcome(label: string, tail: string): CardState | null {
  const state = stateOf(label)
  if (state === 'ok' && tail) return stateOf(label + tail)
  if (state !== 'bad') return state
  const [first = '', next] = label.split(' ', 2)
  if (['fail', 'failed', 'failing'].includes(first) || label === 'broken') return 'bad'
  if (['error', 'errors', 'failure', 'failures'].includes(first)) {
    return !next || REPORTS.includes(next) ? 'bad' : null
  }
  if (ERRORS.some((word) => label === word || label === word + '发生')) return 'bad'
  return AMBIGUOUS.some((word) => first.startsWith(word)) ? null : state
}

// Keep a result phrase intact after the name. Reading just its last word would
// turn "not failed" into a failure and "failed to pass" into a pass.
function countLabel(clause: string, tail = ''): CardState | null {
  let end = 0
  while (end < clause.length && !':：(（.。!！'.includes(clause[end]!)) end++
  const text = clause
    .slice(0, end)
    .toLowerCase()
    .replaceAll('\t', ' ')
    .split(' ')
    .filter(Boolean)
    .join(' ')
  for (let i = 0; i < text.length; i++) {
    const length = unitLength(text, i)
    if (!length || (i > 0 && length === 1) || i + length === text.length) continue
    const state = outcome(text.slice(i + length).trimStart(), tail)
    if (state) return state
  }
  return outcome(text, tail)
}

// A comma starts a separate row status. A second tally ("0 failed") has no such status.
function rowStatus(tail: string): CardState | null {
  const text = tail.trim().toLowerCase()
  const state = checkState(text)
  if (state !== 'bad') return state
  const named =
    UNITS.some((word) => text.endsWith(' ' + word)) ||
    COUNTERS.some((word) => text.endsWith(word)) ||
    text.endsWith(' handling') ||
    text.endsWith('处理')
  return countLabel(text) ?? (named ? null : state)
}

function isDigit(c: string | undefined): boolean {
  return c !== undefined && c >= '0' && c <= '9'
}

function endsCount(text: string, at: number): boolean {
  const next = text[at]
  if (!next || !next.trim() || next === ',' || next === '，') return true
  return unitLength(text, at) > 0 || ATTACHED.some((word) => text.startsWith(word, at))
}

interface Fraction {
  raw: string
  passed: number
  lost: number
  state: CardState | null
}

/** Read the first standalone fraction, skipping dates, paths and partial numbers. */
export function checkFraction(cell: string): Fraction | null {
  if (!cell.includes('/')) return null
  for (let start = 0; start < cell.length; start++) {
    if (!isDigit(cell[start]) || (start > 0 && cell[start - 1]!.trim())) continue
    let end = start + 1
    while (isDigit(cell[end])) end++
    const got = Number(cell.slice(start, end))
    while (cell[end]?.trim() === '') end++
    if (cell[end] !== '/') continue
    end++
    while (cell[end]?.trim() === '') end++
    const denominator = end
    while (isDigit(cell[end])) end++
    if (end === denominator || !endsCount(cell, end)) continue
    const total = Number(cell.slice(denominator, end))
    if (!Number.isSafeInteger(got) || !Number.isSafeInteger(total)) continue

    // A separate clause describes the row, never the numerator.
    const suffix = cell.slice(end).trim().replaceAll('，', ',')
    const comma = suffix.indexOf(',')
    const label =
      comma < 0 ? countLabel(suffix) : countLabel(suffix.slice(0, comma), suffix.slice(comma))
    const lost = label === 'bad' ? Math.min(got, total) : Math.max(0, total - got)
    const row = comma < 0 ? null : rowStatus(suffix.slice(comma + 1))
    let state = label
    if (label === 'bad' && got === 0 && total > 0) state = 'ok'
    if (row && state !== 'bad') state = row
    return { raw: cell.slice(start, end), passed: total - lost, lost, state }
  }
  return null
}
