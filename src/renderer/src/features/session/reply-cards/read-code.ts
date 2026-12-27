import { toNumber, type ReplyCard } from '@shared/reply-cards'

/** "// (1)" at the end of a line, in the comment of most languages, or the bare "(1)". */
const MARK =
  /\s*(?:\/\/|#|--|\/\*|<!--|;)\s*[(（]?(\d{1,2})[)）]?\s*(?:\*\/|-->)?\s*$|\s*[(（](\d{1,2})[)）]\s*$/
/** The start of such a mark at the end of what has arrived. */
const HALF_MARK =
  /\s+(?:(?:\/\/|#|--|\/\*|<!--|;)\s*[(（]?|[(（])\d{0,2}$|\s+(?:\/\*|<!--)\s*[(（]?\d{1,2}[)）]?\s*(?:\*|--?)$/

interface CodeLine {
  text: string
  mark?: number
}
interface CodeNote {
  mark: number
  text: string
}

export function readCode(card: ReplyCard): { lines: CodeLine[]; notes: CodeNote[] } {
  const raw = (card.raw ?? '').replace(/^\n+|\s+$/g, '').split('\n')
  const lines = raw.map((line, i): CodeLine => {
    const text = !card.done && i === raw.length - 1 ? line.replace(HALF_MARK, '') : line
    const match = MARK.exec(text)
    return match
      ? { text: text.slice(0, match.index), mark: Number(match[1] ?? match[2]) }
      : { text }
  })
  const notes = card.rows.map((row, i): CodeNote => {
    const number = toNumber(row[0])
    return {
      mark: Number.isFinite(number) ? number : i + 1,
      text: row.slice(1).filter(Boolean).join(' · '),
    }
  })
  // Notes that name lines instead of marks.
  if (notes.length > 0 && !lines.some((line) => line.mark !== undefined)) {
    notes.forEach((note, i) => {
      const line = lines[note.mark - 1]
      if (!line) return
      line.mark = i + 1
      note.mark = i + 1
    })
  }
  return { lines, notes }
}
