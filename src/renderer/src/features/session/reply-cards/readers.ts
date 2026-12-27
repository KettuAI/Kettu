import { isNumeric, stateOf, type CardState, type ReplyCard } from '@shared/reply-cards'
import { isStateColumn, type ColumnKind } from './series'

// What the cards read out of the tables agents write, whose columns seldom are quite as asked for.

const MANY_CLAUSE = new RegExp(
  '^(?:' +
    '(?:(?:可(?:以)?|支持|允许|请)\\s*)?多选(?:项|题)?' +
    '|複数(?:選択)?(?:可|可能|できます|OK)?' +
    '|(?:(?:(?:you\\s+)?can|please)\\s+)?(?:(?:pick|choose|select)\\s+)?' +
    '(?:multiple|pick\\s+many|select\\s+all(?:\\s+that\\s+apply)?)' +
    '(?:\\s+(?:answers?|options?|choices?|selections?))?(?:\\s+(?:allowed|ok))?' +
    ')$',
  'i',
)
const CLAUSE_SPLIT = /[，,；;。.？?！!：:、—–-]+/
const CLAUSE_PARTS = /([^，,；;。.？?！!：:、—–-]+)([，,；;。.？?！!：:、—–-]*)/g
const PAREN_GROUP = /\s*[（(]([^()（）]*)[)）]/g
const TRAILING_AFTER_SENTENCE = /([?？.。!！])\s*([^，,；;。.？?！!：:、—–-]+?)\s*[.。!！]?$/
const TRAILING_AFTER_PUNCT = /\s*[，,；;：:、—–-]\s*([^，,；;。.？?！!：:、—–-]+?)\s*[.。!！]?$/
const LEADING_SENTENCE = /^\s*([^，,；;。.？?！!：:、—–-]+?)\s*[.。!！]\s+/
const RECOMMENDED = /\s*[（(](?:推荐|建议|おすすめ|recommended)[)）]/i

function isManyClause(clause: string): boolean {
  const clean = clause.trim()
  return clean !== '' && MANY_CLAUSE.test(clean)
}

function readManyHint(raw: string, clearWhole: boolean): { text: string; many: boolean } {
  const trimmed = raw.trim()
  if (trimmed === '') return { text: '', many: false }

  let many = false
  let text = trimmed.replace(PAREN_GROUP, (full, inner: string) => {
    const clauses = inner
      .split(CLAUSE_SPLIT)
      .map((part) => part.trim())
      .filter(Boolean)
    if (clauses.length === 0 || !clauses.some(isManyClause)) return full
    many = true
    return clauses.every(isManyClause) ? '' : full
  })

  const outside = trimmed.replace(PAREN_GROUP, ' ')
  let outsideMany = false
  for (const [, segment = '', punct = ''] of outside.matchAll(CLAUSE_PARTS)) {
    if (/[?？]/.test(punct)) continue
    if (isManyClause(segment)) {
      many = true
      outsideMany = true
    }
  }

  if (!many) return { text: trimmed, many: false }

  if (clearWhole) {
    const allClauses = trimmed
      .replace(/[()（）]/g, ' ')
      .split(CLAUSE_SPLIT)
      .map((part) => part.trim())
      .filter(Boolean)
    if (allClauses.length > 0 && allClauses.every(isManyClause)) return { text: '', many: true }
    return { text: trimmed, many: true }
  }

  text = text.trim()
  if (outsideMany) {
    const afterSentence = TRAILING_AFTER_SENTENCE.exec(text)
    if (afterSentence && isManyClause(afterSentence[2]!)) {
      text = text.replace(TRAILING_AFTER_SENTENCE, '$1').trim()
    } else {
      const afterPunct = TRAILING_AFTER_PUNCT.exec(text)
      if (afterPunct && isManyClause(afterPunct[1]!)) {
        text = text.replace(TRAILING_AFTER_PUNCT, '').trim()
      } else {
        const leading = LEADING_SENTENCE.exec(text)
        if (leading && isManyClause(leading[1]!)) {
          text = text.replace(LEADING_SENTENCE, '').trim()
        }
      }
    }
  }

  return { text: text || trimmed, many: true }
}

/** The options of a question, split at the strongest separator the cell uses. */
export function optionsOf(cell: string): string[] {
  const by = /,/.test(cell)
    ? /\s*,\s*/
    : /[;；]/.test(cell)
      ? /\s*[;；]\s*/
      : /\s\/\s/.test(cell)
        ? /\s+\/\s+/
        : /、/.test(cell)
          ? /\s*、\s*/
          : /\s*，\s*/
  return cell
    .split(by)
    .map((option) => option.trim())
    .filter((option) => option !== '')
}

interface Question {
  text: string
  many: boolean
  options: string[]
  suggested: string[]
  detail: string
}

function suggestedFromCell(suggested: string, plain: readonly string[]): string[] {
  const whole = suggested.trim()
  if (whole === '') return []
  if (plain.includes(whole)) return [whole]
  const matched: string[] = []
  for (const part of optionsOf(whole)) {
    if (plain.includes(part)) {
      matched.push(part)
      continue
    }
    for (const piece of part.split(/\s+[+＋]\s+/)) {
      if (plain.includes(piece)) {
        matched.push(piece)
        continue
      }
      const tight = piece.split(/\s*[+＋]\s*/)
      if (tight.length > 1 && tight.every((token) => token !== '')) {
        matched.push(...tight.filter((token) => plain.includes(token)))
      }
    }
  }
  return matched
}

export function readQuestions(card: ReplyCard): Question[] {
  return card.rows.map(([asked = '', offered = '', suggested = '', detail = '']) => {
    const askedHint = readManyHint(asked, false)
    const detailHint = readManyHint(detail, true)
    const many = askedHint.many || detailHint.many
    const options = optionsOf(offered)
    const plain = options.map((option) => option.replace(RECOMMENDED, ''))
    const said = new Set([
      ...suggestedFromCell(suggested, plain),
      ...options
        .filter((option) => RECOMMENDED.test(option))
        .map((o) => o.replace(RECOMMENDED, '')),
    ])
    return {
      text: askedHint.text,
      many,
      options: plain,
      suggested: plain.filter((option) => said.has(option)).slice(0, many ? undefined : 1),
      detail: detailHint.text,
    }
  })
}

type FileChange = 'added' | 'deleted' | 'modified'

export interface ChangedFile {
  path: string
  target?: string
  change: FileChange
  added: number
  removed: number
  note: string
}

const COUNTS = /[+−–-]\s*\d/
const ONLY_KIND =
  /^(?:新增|新建|修改|改动|删除|重命名|added|new|modified|changed|updated|deleted|removed)$/i
const count = (text: string, sign: RegExp): number =>
  Number((sign.exec(text)?.[1] ?? '0').replaceAll(',', ''))

function readFileCell(raw: string): { path: string; target?: string } {
  const cell = raw.trim()
  if (cell.startsWith('[') && cell.endsWith(')')) {
    let depth = 0
    let close = -1
    for (let i = 0; i < cell.length; i++) {
      if (cell[i] === '[') depth++
      else if (cell[i] === ']') {
        depth--
        if (depth === 0) {
          close = i
          break
        }
      }
    }
    if (close > 1 && cell[close + 1] === '(') {
      const label = cell.slice(1, close).replaceAll('`', '').trim()
      let dest = cell.slice(close + 2, -1).trim()
      let valid = true
      if (dest.startsWith('<')) {
        const end = dest.indexOf('>')
        if (end < 0) valid = false
        else {
          const rest = dest.slice(end + 1).trim()
          if (rest !== '' && !/^(?:"[^"]*"|'[^']*')$/.test(rest)) valid = false
          else dest = dest.slice(1, end).trim()
        }
      } else {
        dest = dest.replace(/\s+(?:"[^"]*"|'[^']*')$/, '').trim()
        let parens = 0
        for (const ch of dest) {
          if (ch === '(') parens++
          else if (ch === ')') {
            parens--
            if (parens < 0) {
              valid = false
              break
            }
          }
        }
        if (parens !== 0) valid = false
      }
      if (valid) {
        const path = label || dest
        return dest ? { path, target: dest } : { path }
      }
    }
  }
  return { path: cell.replaceAll('`', '') }
}

export function readFiles(card: ReplyCard): ChangedFile[] {
  const found = (card.head ?? []).findIndex(
    (_, i) => i > 0 && card.rows.some((row) => COUNTS.test(row[i] ?? '')),
  )
  const column = Math.max(1, found)
  return card.rows.map((row) => {
    const counts = row[column] ?? ''
    const said = row.slice(1).join(' ')
    const added = count(counts, /\+\s*([\d,]+)/)
    const removed = count(counts, /[−–-]\s*([\d,]+)/)
    const notes = row.filter(
      (cell, i) => i > 0 && i !== column && cell !== '' && !ONLY_KIND.test(cell),
    )
    const beside = counts.replace(/[+−–-]\s*[\d,]+|[,/，]/g, '').trim()
    const file = readFileCell(row[0] ?? '')
    return {
      ...file,
      change: /新增|新建|\badded\b|\bnew\b/i.test(said)
        ? 'added'
        : /删除|删掉|移除|\bdeleted\b|\bremoved\b/i.test(said) && added === 0
          ? 'deleted'
          : 'modified',
      added,
      removed,
      note: notes.join(' · ') || (ONLY_KIND.test(beside) ? '' : beside),
    }
  })
}

/** Whether a chart can be drawn from the table: some cell after the first column is a number. */
export function hasNumbers(card: ReplyCard): boolean {
  return card.rows.some((row) => row.slice(1).some((cell) => /\d/.test(cell)))
}

/** What each column holds, which decides how it is set and sorted. */
export function columnKinds(card: ReplyCard, bars: readonly string[] = []): ColumnKind[] {
  return (card.head ?? []).map((name, i) => {
    const cells = card.rows.map((row) => row[i] ?? '')
    const filled = cells.filter((cell) => cell !== '')
    if (i > 0 && (card.set.status === name || isStateColumn(cells))) return 'state'
    if (i > 0 && filled.length >= 2 && filled.every(isNumeric)) {
      return bars.includes(name) ? 'bar' : 'number'
    }
    return 'text'
  })
}

/** How far each step of a `steps` card is. */
export const stepStates = (card: ReplyCard): CardState[] =>
  card.rows.map((row) => stateOf(row[1]) ?? 'wait')

/** The text of a draft as the agent wrote it. */
export const draftBody = (card: ReplyCard): string => (card.raw ?? '').replace(/^\n+|\s+$/g, '')

/** A cell that says a thing is done already. */
export const DONE = /^(?:完成|已完成|做完|x|✅|✓|done|yes)$/i
const PROGRAM =
  /^(?:pnpm|npm|npx|yarn|bun|bunx|git|gh|docker|kubectl|curl|cd|sudo|brew|apt|python3?|pip3?|uv|go|cargo|make|ssh|psql|open|wrangler|node|\.\/)(?:\s|$)/

/** How to do it: a command, a value to copy, or words. */
export type How =
  | { kind: 'command'; command: string; note: string }
  | { kind: 'value'; value: string }
  | { kind: 'text'; text: string }

export function readHow(cell: string): How {
  const bare = /^\$\s*(.+)$/.exec(cell)
  if (bare) return { kind: 'command', command: bare[1]!.replace(/`$/, ''), note: '' }
  const quoted = /^`(\$?)\s*([^`]+)`(?:\s*(?:[（(，,：:—–-]\s*)?(.+?)[)）]?)?$/.exec(cell)
  if (!quoted) return { kind: 'text', text: cell }
  const [, dollar, code, note = ''] = quoted
  if (dollar || PROGRAM.test(code!)) return { kind: 'command', command: code!.trim(), note }
  return note === '' ? { kind: 'value', value: code! } : { kind: 'text', text: cell }
}
